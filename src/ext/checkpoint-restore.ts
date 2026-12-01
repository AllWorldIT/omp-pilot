// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// A checkpoint is a bounded set of captured files, not a filesystem transaction or shell rollback.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { CheckpointFile } from "../shared/checkpoints";
import { EMPTY_BLOB } from "../shared/protocol";

const MAX_CURRENT_FILE_BYTES = 8 * 1024 * 1024;

interface Identity {
	dev: bigint;
	ino: bigint;
	mode: bigint;
}

interface DiskFile {
	identity: fs.BigIntStats | null;
	content: Buffer | null;
	parents: Map<string, Identity | null>;
}

interface PreparedFile {
	file: CheckpointFile;
	disk: DiskFile;
	target: Buffer | null;
}

export interface CheckpointRestoreOptions {
	files: readonly CheckpointFile[];
	side: "before" | "after";
	readBlob(hash: string): Buffer;
	isDirty(file: string): boolean;
	/** The calling session must still permit legacy file operations at each boundary. */
	assertAllowed?(): void;
	/** Confirmation authorizes only the captured disk state, never subsequent changes. */
	confirm(conflicts: readonly string[]): Promise<boolean>;
	/** Stop the turn, then recompute its captured changes. Throw if it cannot be stopped. */
	settle(): Promise<readonly CheckpointFile[]>;
	/** Branch/switch only after preflight. Revalidate again after any awaited history lookup. */
	switchConversation(revalidate: () => void): Promise<void>;
}

export type CheckpointRestoreResult =
	| { status: "cancelled" }
	| { status: "rejected"; error: string }
	| { status: "applied"; written: string[]; failed: Array<{ path: string; error: string }> };


function stat(file: string): fs.BigIntStats | null {
	try {
		return fs.lstatSync(file, { bigint: true });
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

function sameIdentity(a: Identity, b: Identity): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}

function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
	return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;
}

function parents(file: string): Map<string, Identity | null> {
	const result = new Map<string, Identity | null>();
	for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
		const entry = stat(dir);
		if (entry && !entry.isDirectory()) throw new Error(`Not a regular directory (symlinks are not restored): ${dir}`);
		result.set(dir, entry);
		if (dir === path.dirname(dir)) return result;
	}
}

function readCurrent(file: string, identity: fs.BigIntStats): Buffer {
	if (identity.size > BigInt(MAX_CURRENT_FILE_BYTES)) throw new Error(`File exceeds the 8 MiB checkpoint limit: ${file}`);
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (opened.size > BigInt(MAX_CURRENT_FILE_BYTES)) throw new Error(`File exceeds the 8 MiB checkpoint limit: ${file}`);
		if (!sameFile(identity, opened)) throw new Error(`File changed during preflight: ${file}`);
		// Allocate from the checked size, never readFileSync's potentially growing file size.
		const content = Buffer.alloc(Number(opened.size));
		let offset = 0;
		while (offset < content.length) {
			const count = fs.readSync(fd, content, offset, content.length - offset, offset);
			if (!count) throw new Error(`File changed during preflight: ${file}`);
			offset += count;
		}
		const after = stat(file);
		if (!after || !sameFile(identity, after) || !sameFile(identity, fs.fstatSync(fd, { bigint: true }))) throw new Error(`File changed during preflight: ${file}`);
		return content;
	} finally {
		fs.closeSync(fd);
	}
}

function capture(file: string): DiskFile {
	const directories = parents(file);
	const identity = stat(file);
	if (!identity) return { identity: null, content: null, parents: directories };
	if (!identity.isFile() || identity.nlink > 1n) throw new Error(`Not a private regular file (symlinks and hard links are not restored): ${file}`);
	return { identity, content: readCurrent(file, identity), parents: directories };
}

function validate(prepared: PreparedFile, isDirty: CheckpointRestoreOptions["isDirty"], created = new Map<string, Identity>()): void {
	const { file, disk } = prepared;
	if (isDirty(file.path)) throw new Error(`Unsaved editor changes: ${file.path}. Save or discard them before retrying.`);
	for (const [dir, expected] of disk.parents) {
		const current = stat(dir);
		const wanted = expected ?? created.get(dir);
		if (wanted ? !current?.isDirectory() || !sameIdentity(wanted, current) : current !== null) throw new Error(`Directory changed since confirmation: ${dir}`);
	}
	const current = stat(file.path);
	if (disk.identity === null ? current !== null : !current || !sameFile(disk.identity, current)) throw new Error(`File changed since confirmation: ${file.path}. Newer changes were preserved; retry to review them.`);
	if (disk.content !== null) {
		if (!disk.identity || !readCurrent(file.path, disk.identity).equals(disk.content)) throw new Error(`File changed since confirmation: ${file.path}. Newer changes were preserved; retry to review them.`);
	}
}

function samePlan(a: readonly CheckpointFile[], b: readonly CheckpointFile[]): boolean {
	return a.length === b.length && a.every((file, index) => file.path === b[index]?.path && file.before === b[index]?.before && file.after === b[index]?.after);
}

function write(prepared: PreparedFile, options: CheckpointRestoreOptions, created: Map<string, Identity>): void {
	const { file, disk, target } = prepared;
	validate(prepared, options.isDirty, created);
	if (target === null) {
		if (disk.identity) {
			// Portable APIs have no atomic compare-and-unlink. Move into a private same-volume
			// quarantine first, verify what moved, and never blindly unlink the user pathname.
			const quarantine = fs.mkdtempSync(path.join(path.dirname(file.path), ".pilot-checkpoint-"));
			const held = path.join(quarantine, "captured");
			try {
				validate(prepared, options.isDirty, created);
				fs.renameSync(file.path, held);
				try {
					const moved = stat(held);
					// Rename may change ctime. Identity, mtime, size and bounded content must still match.
					const matches = moved?.isFile() && sameIdentity(disk.identity, moved) && moved.size === disk.identity.size && moved.mtimeNs === disk.identity.mtimeNs && moved.nlink === disk.identity.nlink && readCurrent(held, moved).equals(disk.content!);
					if (!matches || options.isDirty(file.path)) throw new Error(`File changed during deletion: ${file.path}`);
				} catch (error) {
					try {
						// Exclusive hard-link recovery cannot overwrite a concurrently recreated path.
						fs.linkSync(held, file.path);
						fs.unlinkSync(held);
					} catch {
						throw new Error(`File changed during deletion. Preserved the moved file at ${held}; the current pathname was not overwritten.`);
					}
					throw new Error(`${error instanceof Error ? error.message : String(error)}. The moved file was recovered; retry to review it.`);
				}
				fs.unlinkSync(held);
				if (stat(file.path)) throw new Error(`File recreated during deletion: ${file.path}. The new file was preserved.`);
			} finally {
				// A failed recovery intentionally leaves its named recovery copy intact.
				if (!stat(held)) fs.rmdirSync(quarantine);
			}
		}
		return;
	}
	// Create only missing parents from the captured plan, recording our own directory identities.
	for (const [dir, expected] of [...disk.parents].reverse()) {
		if (expected || created.has(dir)) continue;
		validate(prepared, options.isDirty, created);
		fs.mkdirSync(dir);
		const identity = stat(dir);
		if (!identity?.isDirectory()) throw new Error(`Could not create directory: ${dir}`);
		created.set(dir, identity);
	}
	validate(prepared, options.isDirty, created);
	// Do not truncate until the opened inode is verified. New files must still be absent.
	const fd = fs.openSync(file.path, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | (disk.identity ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL));
	try {
		if (disk.identity) {
			if (!sameFile(disk.identity, fs.fstatSync(fd, { bigint: true }))) throw new Error(`File replaced before writing: ${file.path}`);
			validate(prepared, options.isDirty, created);
		}
		let offset = 0;
		while (offset < target.length) offset += fs.writeSync(fd, target, offset, target.length - offset, offset);
		fs.ftruncateSync(fd, target.length);
	} finally {
		fs.closeSync(fd);
	}
}

/** Preflight, obtain bounded consent, settle, revalidate, switch, then revalidate each mutation. */
export async function restoreCheckpoint(options: CheckpointRestoreOptions): Promise<CheckpointRestoreResult> {
	let prepared: PreparedFile[];
	try {
		options.assertAllowed?.();
		const blobs = new Map<string, Buffer>();
		const blob = (hash: string | null): Buffer | null => {
			if (hash === null) return null;
			let content = blobs.get(hash);
			if (!content) {
				if (hash !== EMPTY_BLOB && !/^[a-f0-9]{40}$/.test(hash)) throw new Error(`Invalid checkpoint snapshot identifier: ${hash}`);
				try {
					content = hash === EMPTY_BLOB ? Buffer.alloc(0) : options.readBlob(hash);
				} catch (error) {
					throw new Error(`Checkpoint snapshot ${hash} is unavailable: ${error instanceof Error ? error.message : String(error)}`);
				}
				if (hash !== EMPTY_BLOB && crypto.createHash("sha1").update(content).digest("hex") !== hash) throw new Error(`Checkpoint snapshot is corrupt: ${hash}`);
				blobs.set(hash, content);
			}
			return content;
		};
		const conflicts: string[] = [];
		prepared = options.files.map(file => {
			if (!path.isAbsolute(file.path)) throw new Error(`Checkpoint path is not absolute: ${file.path}`);
			if (options.isDirty(file.path)) throw new Error(`Unsaved editor changes: ${file.path}. Save or discard them before retrying.`);
			const disk = capture(file.path);
			const target = blob(file[options.side]);
			const expected = blob(file[options.side === "before" ? "after" : "before"]);
			if (disk.content === null ? expected !== null : expected === null || !disk.content.equals(expected)) conflicts.push(file.path);
			return { file: { ...file }, disk, target };
		});
		if (!(await options.confirm(conflicts))) return { status: "cancelled" };
		options.assertAllowed?.();
		const settled = await options.settle();
		if (!samePlan(prepared.map(p => p.file), settled)) throw new Error("The captured checkpoint changed while the turn stopped. Nothing was restored; retry to review the updated files.");
		const revalidate = (): void => {
			options.assertAllowed?.();
			for (const file of prepared) validate(file, options.isDirty);
		};
		revalidate();
		await options.switchConversation(revalidate);
		options.assertAllowed?.();
	} catch (error) {
		return { status: "rejected", error: error instanceof Error ? error.message : String(error) };
	}
	const written: string[] = [];
	const failed: Array<{ path: string; error: string }> = [];
	const created = new Map<string, Identity>();
	for (const file of prepared) {
		try {
			write(file, options, created);
			written.push(file.file.path);
		} catch (error) {
			failed.push({ path: file.file.path, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return { status: "applied", written, failed };
}
