// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as path from "node:path";
import { readLauncherSettings, readRawMeta } from "./launch";
import { ARCHIVED_SUFFIX, TRANSCRIPT_SUFFIX, archivedTranscriptPath, ompPathsForArgs, transcriptRoots } from "./omp-paths";
import { sessionDir, sessionsRoot } from "./protocol";
import { readLaunchArgs } from "./session-config";
import { parseTranscriptLine, readTranscriptStart } from "./transcript-files";

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Resolve aliases even when the last components of a configured path don't yet exist. */
function realLocation(file: string): string {
	try {
		return fs.realpathSync.native(file);
	} catch (error) {
		const parent = path.dirname(file);
		if (parent === file || !(missing(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR"))) throw error;
		// A dangling configured alias can still point into the tree being removed.
		if (missing(error) && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
			return realLocation(path.resolve(parent, fs.readlinkSync(file)));
		}
		return path.join(realLocation(parent), path.basename(file));
	}
}

function within(root: string, file: string): boolean {
	const rel = path.relative(root, file);
	return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function blocked(file: string, kind: string): never {
	throw new Error(`Removal would affect ${kind}: ${file}. Move or back up this OMP history outside the directories being removed and update any storage settings or references before retrying.`);
}

/** Pilot's own journals are not native transcripts. The exemption applies only at the record root. */
function pilotJournal(name: string): boolean {
	return name === "changes.jsonl" || name === "review-ledger-v1.jsonl" || name === "recorded-restore-outcomes-v1.jsonl" || /^steering-[a-f0-9]{64}\.jsonl$/.test(name);
}

const NATIVE_TRANSCRIPT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}[-:]\d{2}[-:]\d{2}[-.]\d{3}Z_.+\.jsonl(?:\.gz)?$/i;

async function scanTree(dir: string, kind: "record-root" | "record" | "blobs" | "checkout"): Promise<void> {
	// Async iteration yields between directory batches even for large dependency trees.
	for await (const entry of await fs.promises.opendir(dir)) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			await scanTree(file, kind === "checkout" ? kind : kind === "record-root" && entry.name === "blobs" ? "blobs" : "record");
			continue;
		}
		if (!entry.isFile()) continue; // Do not traverse symlinks or open devices or pipes.
		if (kind === "blobs" && /^[a-f0-9]{40}$/.test(entry.name)) continue;
		const name = entry.name.toLowerCase();
		const journal = name.endsWith(TRANSCRIPT_SUFFIX) || name.endsWith(ARCHIVED_SUFFIX);
		if (NATIVE_TRANSCRIPT_NAME.test(name) || (journal && kind !== "checkout" && !(kind === "record-root" && pilotJournal(entry.name)))) blocked(file, "an OMP transcript");
		// Native --resume accepts arbitrary filenames. Inspect a bounded prefix rather than
		// trusting an extension or treating every JSONL dataset in a checkout as history.
		let head: string;
		try { head = readTranscriptStart(file, name.endsWith(ARCHIVED_SUFFIX) ? 2048 : 8192); }
		catch (cause) { throw new Error(`Cannot check ${file} for OMP history. Move or back it up before retrying.`, { cause }); }
		if (!head.trimStart().startsWith("{")) continue;
		for (const line of head.split("\n", 4)) {
			const row = parseTranscriptLine(line);
			if ((row?.type === "session" && typeof row.id === "string" && (typeof row.cwd === "string" || typeof row.version === "number")) ||
				(row?.type === "title" && row.v === 1 && typeof row.pad === "string") ||
				(!row && /"type"\s*:\s*"(?:session|title)"/.test(line))) blocked(file, "an OMP transcript");
		}
	}
}

export type SessionLaunchCheck = () => void;

function removalRecord(id: string): string {
	if (!id || id === "." || id === ".." || id.includes("/") || id.includes("\\") || path.basename(id) !== id) throw new Error("Invalid Pilot session ID.");
	return path.resolve(sessionDir(id));
}

function launchCheck(file: string, requireRegular = false): SessionLaunchCheck {
	// Resume writes launch.json before spawning; stopped metadata can lag behind.
	const launch = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
	if (requireRegular && launch && !launch.isFile()) throw new Error(`Cannot verify the session launch: ${file} is not a regular file.`);
	return () => {
		const current = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (launch?.ino !== current?.ino || launch?.ctimeNs !== current?.ctimeNs || launch?.mtimeNs !== current?.mtimeNs) {
			throw new Error("The session launch changed during removal. Wait for startup to finish and stop the session before retrying.");
		}
	};
}

/** Snapshot a bulk candidate's launch; defer any read error to that candidate's removal preflight. */
export function captureSessionLaunch(id: string): SessionLaunchCheck {
	try { return launchCheck(path.join(removalRecord(id), "launch.json"), true); }
	catch (error) { return () => { throw error; }; }
}

/** Throws before Pilot removes a record or a worktree that may contain native history. */
export async function assertSessionRemovalSafe(id: string, extraArgs: readonly string[] = [], checkout?: string, originalLaunch?: SessionLaunchCheck): Promise<void> {
	const record = removalRecord(id);
	const managed = sessionsRoot();
	if (fs.lstatSync(managed, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing removal through a linked Pilot sessions directory: ${managed}`);
	const checkLaunch = originalLaunch ?? launchCheck(path.join(record, "launch.json"));
	originalLaunch?.();
	const trees: { dir: string; real: string; dev: number; ino: number; recordRoot: boolean }[] = [];
	for (const dir of checkout === undefined ? [record] : [record, path.resolve(checkout)]) {
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(dir);
		} catch (error) {
			if (missing(error)) continue;
			throw error;
		}
		if (!stat.isDirectory()) throw new Error(`Cannot safely remove ${dir}: it is not a directory or is a symbolic link. No link target was removed.`);
		trees.push({ dir, real: fs.realpathSync.native(dir), dev: stat.dev, ino: stat.ino, recordRoot: dir === record });
	}
	if (trees.length === 0) return;
	for (const tree of trees) await scanTree(tree.real, tree.recordRoot ? "record-root" : "checkout");
	if (fs.lstatSync(managed).isSymbolicLink()) throw new Error(`The Pilot sessions directory changed into a link: ${managed}`);
	checkLaunch();
	for (const tree of trees) {
		const stat = fs.lstatSync(tree.dir);
		if (!stat.isDirectory() || stat.dev !== tree.dev || stat.ino !== tree.ino || fs.realpathSync.native(tree.dir) !== tree.real) {
			throw new Error(`The directory changed during preflight: ${tree.dir}. Review it before retrying.`);
		}
	}

	const check = (file: string, root: boolean) => {
		const real = realLocation(file);
		for (const tree of trees) {
			if (within(tree.dir, file) || within(tree.real, real) || (root && (within(file, tree.dir) || within(real, tree.real)))) {
				blocked(file, root ? "configured OMP transcript storage" : "a recorded OMP transcript");
			}
		}
	};
	const roots = new Set<string>();
	const checkRoots = (args: readonly string[], cwd?: string) => {
		for (const { dir } of transcriptRoots(ompPathsForArgs(args, { cwd }))) {
			if (roots.has(dir)) continue;
			roots.add(dir);
			check(dir, true);
		}
	};
	const savedDefaults = readLauncherSettings().extraArgs ?? [];
	checkRoots([]);
	checkRoots(savedDefaults);
	checkRoots(extraArgs);

	for (const entry of fs.readdirSync(sessionsRoot(), { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = sessionDir(entry.name);
		const directFile = (name: string): boolean => {
			try { return fs.lstatSync(path.join(dir, name)).isFile(); }
			catch (error) { if (missing(error)) return false; throw error; }
		};
		const meta = directFile("meta.json") ? readRawMeta(entry.name) : undefined;
		if (!meta) continue;
		const cwd = typeof meta.cwd === "string" && meta.cwd ? meta.cwd : undefined;
		const checkTranscript = (file: unknown) => {
			if (typeof file !== "string" || !file) return;
			const absolute = path.resolve(cwd ?? process.cwd(), file);
			check(absolute, false);
			const archived = archivedTranscriptPath(absolute);
			if (archived) check(archived, false);
		};
		checkTranscript(meta.ompSessionFile);
		if (Array.isArray(meta.ompSessionFiles)) for (const file of meta.ompSessionFiles) checkTranscript(file);
		checkRoots([], cwd);
		checkRoots(savedDefaults, cwd);
		checkRoots(extraArgs, cwd);
		const args = directFile("launch.json") ? readLaunchArgs(entry.name) : undefined;
		if (args) checkRoots(args, cwd);
	}
}
