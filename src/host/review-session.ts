// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as path from "node:path";
import type { ReviewSnapshot } from "../shared/review";
import { ReviewJournal } from "./review-journal";

const MAX_RECEIPTS = 32 * 1024 * 1024;
const MAX_RECORD = 4096;
const REQUEST_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const OPEN_READ = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

interface RestoreRequest {
	requestId: string;
	entryId: string;
	hunkId?: string;
	revision: number;
}

type TerminalStatus = "restored" | "refused" | "uncertain";
type RestoreReceipt = RestoreRequest & { v: 1; status: TerminalStatus };
type Attempt = RestoreRequest & { owner: number; release(): void };

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function request(value: Record<string, unknown>): RestoreRequest | undefined {
	const { requestId, entryId, hunkId, revision } = value;
	if (typeof requestId !== "string" || !REQUEST_ID.test(requestId) || typeof entryId !== "string" || !entryId || entryId.length > 256 ||
		(hunkId !== undefined && (typeof hunkId !== "string" || !hunkId || hunkId.length > 256)) ||
		typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
	return { requestId, entryId, hunkId, revision };
}

function readMetadata(file: string, limit: number): string | undefined {
	let fd: number;
	try { fd = fs.openSync(file, OPEN_READ); }
	catch (error) { if (record(error) && error.code === "ENOENT") return; throw error; }
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > limit) throw new Error("Invalid restore metadata file");
		return fs.readFileSync(fd, "utf8");
	} finally { fs.closeSync(fd); }
}

function createDurable(file: string, text: string): void {
	const fd = fs.openSync(file, "wx", 0o600);
	try {
		fs.writeFileSync(fd, text);
		fs.fsyncSync(fd);
	} finally { fs.closeSync(fd); }
}

function syncDirectory(file: string): void {
	const fd = fs.openSync(path.dirname(file), "r");
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Session-local editor permits. A durable issued marker is a restart fence, never a replay queue. */
export class ReviewSession {
	private readonly journal: ReviewJournal;
	private readonly intent: string;
	private readonly receiptLog: string;
	private readonly sourceFence: string;
	private readonly receipts = new Map<string, RestoreReceipt>();
	private readonly initial = new Set<string>();
	private readonly changed = new Map<string, number | null>();
	private readonly done = new Set<string>();
	private readonly restoredHunks = new Map<string, string[]>();
	private binding: string | undefined;
	private catchingUp = true;
	private revision = 0;
	private sourceRevision: number | undefined;
	private fenced = false;
	private sourceFenced = false;
	private receiptBytes = 0;
	private active: Attempt | undefined;

	constructor(dir: string, cwd: string) {
		this.journal = new ReviewJournal(dir, cwd);
		this.intent = path.join(dir, "recorded-restore.intent");
		this.receiptLog = path.join(dir, "recorded-restore-outcomes-v1.jsonl");
		this.sourceFence = path.join(dir, "recorded-restore.source-fence");
		this.recover();
	}

	get applying(): boolean { return !!this.active; }

	/** Return false if the caller must refuse a dispatch that requires lasting source invalidation. */
	invalidate(fence = false): boolean {
		this.revision++;
		if (!fence || this.sourceFenced) return true;
		this.fenced = true;
		try {
			try { createDurable(this.sourceFence, ""); }
			catch (error) { if (!record(error) || error.code !== "EEXIST") throw error; }
			syncDirectory(this.sourceFence);
			this.sourceFenced = true;
			return true;
		} catch { return false; }
	}

	snapshot(sessionFile: string | undefined, supported: boolean, expectedSessionId?: string): ReviewSnapshot {
		const snap = this.journal.update(supported ? sessionFile : undefined, expectedSessionId);
		const binding = supported && sessionFile ? `${sessionFile}\0${expectedSessionId ?? ""}` : undefined;
		if (binding !== undefined && this.binding !== binding) {
			if (this.binding !== undefined) this.invalidate(true);
			this.binding = binding;
			this.revision++;
		}
		// A bounded first import may take several polls. All of that history is inspect-only.
		if (binding !== undefined && this.catchingUp) {
			for (const row of snap.entries) this.initial.add(row.id);
			this.catchingUp = snap.pending || snap.status === "unsupported" || snap.status === "unavailable";
		}
		if (snap.revision !== this.sourceRevision) {
			this.sourceRevision = snap.revision;
			this.revision++;
		}
		return { ...snap, revision: this.revision, status: supported ? snap.status : "unsupported" };
	}

	command(cmd: Record<string, unknown>, owner: number, snapshot: ReviewSnapshot, ready: boolean, acquire: () => (() => void) | undefined): unknown {
		if (cmd.op === "snapshot") return snapshot;
		const operation = cmd.op === "permit" || cmd.op === "outcome" || cmd.op === "status" ? cmd.op : undefined;
		const attempt = operation ? request(cmd) : undefined;
		if (operation && !attempt) throw new Error("Invalid restore request identity.");
		if (attempt) {
			const current = this.active?.requestId === attempt.requestId ? this.active : undefined;
			const receipt = this.receipts.get(attempt.requestId);
			const known = receipt ?? current;
			if (known && (known.entryId !== attempt.entryId || known.hunkId !== attempt.hunkId || known.revision !== attempt.revision)) {
				throw new Error("Restore request identity already belongs to a different confirmation.");
			}
			if (operation === "outcome") {
				if (cmd.restored !== undefined && typeof cmd.restored !== "boolean") throw new Error("Invalid restore outcome.");
				const status = cmd.restored === true ? "restored" : cmd.restored === false ? "refused" : "uncertain";
				if (receipt?.status === status) return { status };
				if (!current || current.owner !== owner) throw new Error("The restore outcome does not match an issued permit.");
				return { status: this.complete(current, status) };
			}
			// An exact retry can observe a request, but only the first issuance can authorize an edit.
			if (known || operation === "status") return { status: receipt?.status ?? (current ? "issued" : "unknown") };
		}
		const row = snapshot.entries.find(row => row.id === cmd.entryId);
		if (!row) throw new Error("The recorded entry is unavailable.");
		const pair = this.journal.read(row.id);
		const hunk = typeof cmd.hunkId === "string" ? pair?.hunks.find(hunk => hunk.id === cmd.hunkId) : undefined;
		if (cmd.hunkId !== undefined && !hunk) throw new Error("The recorded hunk is unavailable.");
		const restore = ready && !this.active && !this.fenced && this.receiptBytes + MAX_RECORD <= MAX_RECEIPTS &&
			row.eligible && !this.initial.has(row.id) && pair?.before != null && pair.after != null
			&& (!this.changed.has(row.id) || this.changed.get(row.id) === owner) && !this.done.has(row.id);
		if (cmd.op === "read") return { pair, revision: snapshot.revision, restore, restoredHunks: this.restoredHunks.get(row.id) ?? [] };
		if (cmd.op === "mark" && !this.active && this.journal.mark(row.id, hunk?.id)) return undefined;
		if (operation !== "permit" || !attempt || !restore || attempt.revision !== snapshot.revision || (hunk && this.done.has(`${row.id}:${hunk.id}`))) {
			throw new Error("Restore is unavailable or the review changed. Open a new preview.");
		}
		const release = acquire();
		if (!release) throw new Error("Cannot exclude overlapping Pilot work in this checkout.");
		try {
			createDurable(this.intent, JSON.stringify({ ...attempt, v: 1, status: "issued" }));
			syncDirectory(this.intent);
			this.active = { ...attempt, owner, release };
		} catch (error) {
			this.fenced = true;
			release();
			throw error;
		}
		return { status: "granted" };
	}

	disconnect(owner: number): void {
		if (this.active?.owner === owner) this.complete(this.active, "uncertain");
	}

	private complete(attempt: Attempt, status: TerminalStatus): TerminalStatus {
		const { requestId, entryId, hunkId, revision, owner } = attempt;
		const receipt: RestoreReceipt = { requestId, entryId, hunkId, revision, v: 1, status };
		try {
			this.appendReceipt(receipt);
			this.remember(receipt, owner);
			if (status !== "uncertain") {
				fs.unlinkSync(this.intent);
				syncDirectory(this.intent);
			}
		} catch {
			// If the receipt was not durable, the durable intent remains the recovery fence.
			this.remember(this.receipts.get(requestId) ?? { ...receipt, status: "uncertain" }, owner);
			this.fenced = true;
		} finally {
			this.active = undefined;
			this.revision++;
			attempt.release();
		}
		return this.receipts.get(requestId)?.status ?? "uncertain";
	}

	private remember(receipt: RestoreReceipt, owner: number | null): void {
		const { requestId, entryId, hunkId, status } = receipt;
		if (this.receipts.has(requestId)) return;
		this.receipts.set(requestId, receipt);
		if (status === "uncertain") this.fenced = true;
		if (status !== "restored") return;
		this.changed.set(entryId, owner);
		this.done.add(hunkId === undefined ? entryId : `${entryId}:${hunkId}`);
		if (hunkId !== undefined) this.restoredHunks.set(entryId, [...(this.restoredHunks.get(entryId) ?? []), hunkId]);
	}

	private appendReceipt(receipt: RestoreReceipt): void {
		const bytes = Buffer.from(`${JSON.stringify(receipt)}\n`);
		const fd = fs.openSync(this.receiptLog, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
			(fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o600);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.size !== this.receiptBytes || bytes.length > MAX_RECORD || fs.writeSync(fd, bytes) !== bytes.length) throw new Error("Restore receipt log changed");
			fs.fsyncSync(fd);
		} finally { fs.closeSync(fd); }
		syncDirectory(this.receiptLog);
		this.receiptBytes += bytes.length;
	}

	private recover(): void {
		try { this.sourceFenced = readMetadata(this.sourceFence, 0) !== undefined; }
		catch { this.fenced = true; }
		this.fenced ||= this.sourceFenced;
		try {
			const log = readMetadata(this.receiptLog, MAX_RECEIPTS);
			if (log !== undefined) {
				const lines = log.split("\n");
				const tail = lines.pop();
				for (const line of lines) {
					const value: unknown = JSON.parse(line);
					if (!record(value) || value.v !== 1 || (value.status !== "restored" && value.status !== "refused" && value.status !== "uncertain")) throw new Error("Invalid restore receipt");
					const scope = request(value);
					if (!scope || this.receipts.has(scope.requestId)) throw new Error("Invalid restore receipt identity");
					// An owner number can be reused after restart; it proves no live editor continuity.
					this.remember({ ...scope, v: 1, status: value.status }, null);
				}
				if (tail) throw new Error("Incomplete restore receipt");
				this.receiptBytes = Buffer.byteLength(log);
			}
		} catch { this.fenced = true; }
		try {
			const marker = readMetadata(this.intent, MAX_RECORD);
			if (marker !== undefined) {
				this.fenced = true;
				const value: unknown = JSON.parse(marker);
				if (!record(value) || value.v !== 1 || value.status !== "issued") return;
				const scope = request(value);
				if (scope && !this.receipts.has(scope.requestId)) this.remember({ ...scope, v: 1, status: "uncertain" }, null);
			}
		} catch { this.fenced = true; }
	}
}
