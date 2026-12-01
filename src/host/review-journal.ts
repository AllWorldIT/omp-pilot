// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { REVIEW_MAX_TEXT_BYTES, reviewHunks } from "../shared/review";
import type { ReviewEntry, ReviewPair, ReviewSnapshot } from "../shared/review";

const MAX_READ = 512 * 1024;
const MAX_ROW = 448 * 1024; // v19 call scripts can contain 64K JSON-escaped UTF-16 code units.
const BLOB_OVERHEAD = 64 * 1024;
const MAX_BLOB_WORK = 2 * (REVIEW_MAX_TEXT_BYTES + BLOB_OVERHEAD);
const MAX_ENTRIES = 8_192;
const MAX_LEDGER = 32 * 1024 * 1024;
const ANCHOR = 4_096;
const MAX_RECHECKS = 3;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HEX = /^[a-f0-9]{64}$/;
const BLOB_KEY = /^(?:0|[1-9a-z][0-9a-z]{0,4})-(?:0|[1-9a-z][0-9a-z]{0,12})$/;
const OPEN_READ = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

type RecordObject = Record<string, unknown>;
type NativeRef = string | null | undefined;
type Status = ReviewSnapshot["status"];
interface NativeBinding { id: string; artifacts: string }
interface Source {
	session: string;
	identity: string;
	generation: string;
	size: number;
	mtime: number;
	ctime: number;
	offset: number;
	floor: number;
	first: string;
	last: string;
	blocked: boolean;
}
interface BlobRef { digest: string; bytes: number; stamp: string }
interface StoredPair { before: BlobRef | null; after: BlobRef | null; compatible: boolean }
interface Observation {
	id: string;
	path: string;
	tool: string;
	timestamp: number;
	agent: string;
	parent?: string;
	generation: string;
	position: number;
	aliased: boolean;
	pair?: StoredPair;
	reason?: string;
	retry?: { before: string | null; after: string | null; remaining: number };
}
interface DurableState {
	status: Status;
	gap: boolean;
	pending: boolean;
	source?: Source;
}
interface ImportBatch {
	v: 1;
	cwd: string;
	state: DurableState;
	rows: Observation[];
}
interface ReviewDecision {
	v: 1;
	cwd: string;
	decision: { id: string; hunk?: string };
}

type Batch = ImportBatch | ReviewDecision;

function object(value: unknown): value is RecordObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function label(value: unknown, max = 256): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0");
}

function count(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function time(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function missing(error: unknown): boolean {
	return object(error) && error.code === "ENOENT";
}

function digest(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function fileIdentity(stat: fs.Stats): string {
	return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

function blobStamp(stat: fs.Stats): string {
	return `${fileIdentity(stat)}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function regularFile<T>(file: string, use: (fd: number, stat: fs.Stats) => T): T {
	const expected = fs.lstatSync(file);
	if (!expected.isFile()) throw new Error("Not a regular file");
	const fd = fs.openSync(file, OPEN_READ);
	try {
		const actual = fs.fstatSync(fd);
		if (!actual.isFile() || fileIdentity(actual) !== fileIdentity(expected)) throw new Error("File identity changed");
		return use(fd, actual);
	} finally { fs.closeSync(fd); }
}

function bytesAt(fd: number, offset: number, length: number): Buffer {
	const bytes = Buffer.allocUnsafe(length);
	let done = 0;
	while (done < length) {
		const read = fs.readSync(fd, bytes, done, length - done, offset + done);
		if (read === 0) throw new Error("Unexpected end of file");
		done += read;
	}
	return bytes;
}

function within(root: string, file: string): boolean {
	const relative = path.relative(root, file);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function samePath(a: string, b: string): boolean {
	return path.relative(a, b) === "";
}

function absoluteFile(value: unknown): value is string {
	if (!label(value, 4_096) || !path.isAbsolute(value)) return false;
	if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(":"))) return false;
	return !(process.platform === "win32" ? value.split(/[\\/]/) : value.split("/")).includes("..");
}

/** Resolve an existing file, or a deleted path below the nearest existing directory. */
function canonicalPath(root: string, checkout: string, raw: string): { path: string; aliased: boolean } | "outside" | undefined {
	const requested = path.resolve(raw);
	const lexicalRoot = within(root, requested) ? root : checkout;
	if (!within(lexicalRoot, requested)) return "outside";
	if (samePath(lexicalRoot, requested)) return;
	const suffix: string[] = [];
	for (let probe = requested; within(lexicalRoot, probe); probe = path.dirname(probe)) {
		let stat: fs.Stats;
		try { stat = fs.lstatSync(probe); }
		catch (error) {
			if (!missing(error) || samePath(probe, lexicalRoot)) return;
			suffix.unshift(path.basename(probe));
			continue;
		}
		try {
			const resolved = fs.realpathSync.native(probe);
			if (!within(root, resolved)) return "outside";
			const target = stat.isSymbolicLink() ? fs.statSync(resolved) : stat;
			if (suffix.length ? !target.isDirectory() : !target.isFile()) return;
			const file = path.join(resolved, ...suffix);
			return { path: file, aliased: suffix.length > 0 || !samePath(file, requested) || target.nlink !== 1 };
		} catch { return; }
	}
	return;
}

function nativeBinding(sessionFile: string, cwd: string, expectedSessionId?: string): NativeBinding | undefined {
	if (!absoluteFile(sessionFile)) return;
	const file = fs.realpathSync.native(sessionFile);
	if (!file.endsWith(".jsonl")) return;
	const header = regularFile(file, (fd, stat): unknown => {
		const bytes = bytesAt(fd, 0, Math.min(stat.size, 64 * 1024));
		const first = bytes.indexOf(10);
		if (first < 0) return;
		const record: unknown = JSON.parse(UTF8.decode(bytes.subarray(0, first)));
		if (!object(record) || record.type !== "title" || record.v !== 1) return record;
		const second = bytes.indexOf(10, first + 1);
		if (second >= 0) return JSON.parse(UTF8.decode(bytes.subarray(first + 1, second)));
	});
	if (!object(header) || header.type !== "session" || header.version !== 3 || !label(header.id) || !absoluteFile(header.cwd)) return;
	if (expectedSessionId !== undefined && header.id !== expectedSessionId) return;
	if (!samePath(cwd, fs.realpathSync.native(header.cwd))) return;
	return { id: `${file}\0${header.id}`, artifacts: file.slice(0, -".jsonl".length) };
}

function directDirectory(dir: string): void {
	if (!fs.lstatSync(dir).isDirectory() || !samePath(fs.realpathSync.native(dir), dir)) throw new Error("Unbound directory");
}

function nativeRef(value: unknown): value is NativeRef {
	if (value === null || value === undefined) return true;
	return typeof value === "string" && BLOB_KEY.test(value) && parseInt(value, 36).toString(36) === value.split("-", 1)[0] && parseInt(value, 36) <= REVIEW_MAX_TEXT_BYTES;
}

// Bun.hash's default, seed-zero Wyhash, used in v19 native blob names. Check the
// native key before trusting its payload; use SHA-256 for the independent Pilot copy.
function wyhash(bytes: Buffer): string {
	const p0 = 0xa0761d6478bd642fn;
	const p1 = 0xe7037ed1a0b428dbn;
	const p2 = 0x8ebc6af09c88c6e3n;
	const p3 = 0x589965cc75374cc3n;
	const mask = 0xffff_ffff_ffff_ffffn;
	const mix = (a: bigint, b: bigint): bigint => {
		const product = a * b;
		return (product & mask) ^ (product >> 64n);
	};
	const length = bytes.length;
	let s0 = mix(p0, p1);
	let a = 0n;
	let b = 0n;
	if (length >= 17) {
		let i = 0;
		if (length >= 48) {
			let s1 = s0;
			let s2 = s0;
			for (; i + 48 < length; i += 48) {
				s0 = mix(bytes.readBigUInt64LE(i) ^ p1, bytes.readBigUInt64LE(i + 8) ^ s0);
				s1 = mix(bytes.readBigUInt64LE(i + 16) ^ p2, bytes.readBigUInt64LE(i + 24) ^ s1);
				s2 = mix(bytes.readBigUInt64LE(i + 32) ^ p3, bytes.readBigUInt64LE(i + 40) ^ s2);
			}
			s0 ^= s1 ^ s2;
		}
		for (; i + 16 < length; i += 16) s0 = mix(bytes.readBigUInt64LE(i) ^ p1, bytes.readBigUInt64LE(i + 8) ^ s0);
		a = bytes.readBigUInt64LE(length - 16);
		b = bytes.readBigUInt64LE(length - 8);
	} else if (length >= 4) {
		const quarter = (length >> 3) << 2;
		a = (BigInt(bytes.readUInt32LE(0)) << 32n) | BigInt(bytes.readUInt32LE(quarter));
		b = (BigInt(bytes.readUInt32LE(length - 4)) << 32n) | BigInt(bytes.readUInt32LE(length - 4 - quarter));
	} else if (length !== 0) {
		a = BigInt((bytes[0] << 16) | (bytes[length >> 1] << 8) | bytes[length - 1]);
	}
	const product = (a ^ p1) * (b ^ s0);
	return mix((product & mask) ^ p0 ^ BigInt(length), (product >> 64n) ^ p1).toString(36);
}

function supportedText(bytes: Buffer): string {
	const text = UTF8.decode(bytes);
	// OMP's non-fatal decoder can already have lost bytes before journaling.
	if (text.includes("\0") || text.includes("\ufffd")) throw new Error("Unsupported recorded text");
	return text;
}

function uniformEol(text: string): boolean {
	let lf = false;
	let crlf = false;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\r") {
			if (text[++i] !== "\n") return false;
			crlf = true;
		} else if (text[i] === "\n") lf = true;
		if (lf && crlf) return false;
	}
	return true;
}

function storedRef(value: unknown): value is BlobRef | null {
	return value === null || (object(value) && typeof value.digest === "string" && HEX.test(value.digest) && count(value.bytes, REVIEW_MAX_TEXT_BYTES) && label(value.stamp));
}

function storedSource(value: unknown): value is Source {
	return object(value) && typeof value.session === "string" && value.session.length > 0 && value.session.length <= 4_353 && label(value.identity) && label(value.generation) && count(value.size) && time(value.mtime) && time(value.ctime) && count(value.offset, value.size) && count(value.floor) && typeof value.first === "string" && HEX.test(value.first) && typeof value.last === "string" && HEX.test(value.last) && typeof value.blocked === "boolean";
}

function observation(value: unknown): value is Observation {
	if (!object(value) || typeof value.id !== "string" || !HEX.test(value.id) || !absoluteFile(value.path) || !label(value.tool) || !time(value.timestamp) || !label(value.agent) || (value.parent !== undefined && !label(value.parent)) || !label(value.generation) || !count(value.position) || typeof value.aliased !== "boolean" || (value.reason !== undefined && !label(value.reason))) return false;
	if (value.pair !== undefined && (!object(value.pair) || !storedRef(value.pair.before) || !storedRef(value.pair.after) || typeof value.pair.compatible !== "boolean")) return false;
	return value.retry === undefined || (value.pair === undefined && object(value.retry) && value.retry.before !== undefined && nativeRef(value.retry.before) && value.retry.after !== undefined && nativeRef(value.retry.after) && count(value.retry.remaining, MAX_RECHECKS) && value.retry.remaining > 0);
}

function storedBatch(value: unknown): value is Batch {
	if (!object(value) || value.v !== 1 || !absoluteFile(value.cwd)) return false;
	if ("decision" in value) return object(value.decision) && typeof value.decision.id === "string" && HEX.test(value.decision.id) && (value.decision.hunk === undefined || (typeof value.decision.hunk === "string" && /^v1:\d{1,6}$/.test(value.decision.hunk)));
	const state = value.state;
	return object(state) && ["ready", "empty", "unsupported", "unavailable"].includes(String(state.status)) && typeof state.gap === "boolean" && typeof state.pending === "boolean" && (state.source === undefined || storedSource(state.source)) && Array.isArray(value.rows) && value.rows.every(observation);
}

export function reviewLedgerPath(dir: string): string {
	return path.resolve(dir, "review-ledger-v1.jsonl");
}

export interface RetainedReview {
	snapshot: ReviewSnapshot;
	read(entryId: string): ReviewPair | undefined;
}

/** Open only Pilot's retained review evidence, without importing native changes. */
export function openRetainedReview(dir: string, cwd: string): RetainedReview {
	const journal = new ReviewJournal(dir, cwd);
	return { snapshot: journal.update(), read: id => journal.read(id) };
}

export class ReviewJournal {
	readonly #cwd: string;
	readonly #checkout: string;
	readonly #ledger: string;
	readonly #blobs: string;
	readonly #rows = new Map<string, Observation>();
	readonly #latest = new Map<string, string>();
	readonly #reviewed = new Set<string>();
	readonly #hunks = new Map<string, Set<string>>();
	#state: DurableState = { status: "empty", gap: false, pending: false };
	#revision = 0;
	#ledgerBytes = 0;
	#broken = false;
	#ledgerStamp?: string;
	#loaded = false;

	constructor(dir: string, cwd: string) {
		this.#checkout = path.resolve(cwd);
		try { this.#cwd = fs.realpathSync.native(cwd); }
		catch { this.#cwd = this.#checkout; }
		this.#ledger = reviewLedgerPath(dir);
		this.#blobs = path.resolve(dir, "review-blobs-v1");
	}

	/** Refresh a bounded amount of native input; omit the path for retained evidence only. */
	update(sessionFile?: string, expectedSessionId?: string): ReviewSnapshot {
		this.#load();
		if (sessionFile && !this.#broken) {
			let binding: NativeBinding | undefined;
			try { binding = nativeBinding(sessionFile, this.#cwd, expectedSessionId); }
			catch (error) {
				this.#unavailable(missing(error) && !this.#state.source ? "empty" : "unavailable");
				return this.#snapshot(false);
			}
			if (!binding) this.#unavailable("unsupported");
			else {
				try {
					directDirectory(binding.artifacts);
					regularFile(path.join(binding.artifacts, "changes.jsonl"), (fd, stat) => this.#import(binding, fd, stat));
				} catch (error) {
					this.#unavailable(missing(error) && !this.#state.source ? "empty" : "unavailable");
				}
			}
		}
		return this.#snapshot(Boolean(sessionFile));
	}

	/** Resolve only an opaque retained entry ID, never a caller-supplied path. */
	read(entryId: string): ReviewPair | undefined {
		this.#load();
		const row = this.#rows.get(entryId);
		if (!row?.pair) return;
		try {
			const before = this.#readCopy(row.pair.before);
			const after = this.#readCopy(row.pair.after);
			return { before, after, hunks: reviewHunks(before, after) };
		} catch { return; }
	}

	/** Persist review metadata only. Unknown entry or hunk IDs are never admitted. */
	mark(entryId: string, hunkId?: string): boolean {
		this.#load();
		if (this.#broken || !this.#rows.has(entryId)) return false;
		if (hunkId === undefined ? this.#reviewed.has(entryId) : this.#hunks.get(entryId)?.has(hunkId)) return true;
		if (hunkId !== undefined && !this.read(entryId)?.hunks.some(hunk => hunk.id === hunkId)) return false;
		return this.#append({ v: 1, cwd: this.#cwd, decision: { id: entryId, hunk: hunkId } });
	}

	#snapshot(active: boolean): ReviewSnapshot {
		const { status, pending, source } = this.#state;
		const gap = this.#state.gap || this.#broken;
		const checked = new Map<string, boolean>();
		let blobDirectory: string | undefined;
		if (this.#rows.size) {
			try { blobDirectory = this.#copyDirectory(); }
			catch { /* No readable directory of retained blobs. */ }
		}
		const exists = (ref: BlobRef | null): boolean => {
			if (ref === null) return true;
			if (!blobDirectory) return false;
			const key = `${ref.digest}:${ref.stamp}`;
			const cached = checked.get(key);
			let valid = false;
			try {
				const stat = fs.lstatSync(path.join(blobDirectory, ref.digest));
				valid = stat.isFile() && stat.size === ref.bytes && blobStamp(stat) === ref.stamp;
			} catch { /* Missing or unreadable retained content. */ }
			checked.set(key, valid);
			return valid;
		};
		const entries: ReviewEntry[] = [];
		for (const row of this.#rows.values()) {
			const latest = this.#latest.get(row.path) === row.id;
			const available = Boolean(row.pair && exists(row.pair.before) && exists(row.pair.after));
			const eligible = Boolean(active && status === "ready" && !pending && !gap && latest && available && source?.generation === row.generation && row.position >= source.floor && row.pair?.compatible && !row.aliased && !row.parent && (row.tool === "edit" || row.tool === "write"));
			entries.push({ id: row.id, path: row.path, tool: row.tool, timestamp: row.timestamp, agent: row.agent, parent: row.parent, latest, available, eligible, reviewed: this.#reviewed.has(row.id), reviewedHunks: Array.from(this.#hunks.get(row.id) ?? []), reason: row.reason ?? (available ? undefined : "Recorded content is unavailable") });
		}
		return { revision: this.#revision, status: this.#broken ? "unavailable" : status, gap, pending, entries };
	}

	#load(): void {
		if (this.#loaded) return;
		this.#loaded = true;
		try {
			regularFile(this.#ledger, (fd, stat) => {
				this.#ledgerStamp = blobStamp(stat);
				if (stat.size > MAX_LEDGER) throw new Error("Review ledger exceeds its byte cap");
				const bytes = bytesAt(fd, 0, stat.size);
				for (let start = 0; start < bytes.length;) {
					const end = bytes.indexOf(10, start);
					if (end < 0) throw new Error("Incomplete durable metadata");
					const payload = bytes.subarray(start + 65, end);
					if (bytes[start + 64] !== 32 || digest(payload) !== bytes.toString("ascii", start, start + 64)) throw new Error("Durable metadata checksum mismatch");
					const batch: unknown = JSON.parse(UTF8.decode(payload));
					if (!storedBatch(batch) || !samePath(batch.cwd, this.#cwd) || !this.#apply(batch)) throw new Error("Invalid durable metadata");
					this.#ledgerBytes = start = end + 1;
				}
			});
		} catch (error) { if (!missing(error)) this.#broken = true; }
	}

	#apply(batch: Batch): boolean {
		if ("decision" in batch) {
			const { id, hunk } = batch.decision;
			if (!this.#rows.has(id)) return false;
			if (hunk === undefined) this.#reviewed.add(id);
			else {
				let set = this.#hunks.get(id);
				if (!set) this.#hunks.set(id, set = new Set());
				set.add(hunk);
			}
		} else {
			const seen = new Set<string>();
			let size = this.#rows.size;
			for (const row of batch.rows) {
				const existing = this.#rows.get(row.id);
				if (seen.has(row.id) || !within(this.#cwd, row.path) || samePath(this.#cwd, row.path) ||
					(existing ? !existing.retry || existing.path !== row.path || existing.position !== row.position || existing.generation !== row.generation : ++size > MAX_ENTRIES)) return false;
				seen.add(row.id);
			}
			for (const row of batch.rows) {
				if (!this.#rows.has(row.id)) this.#latest.set(row.path, row.id);
				this.#rows.set(row.id, row);
			}
			this.#state = batch.state;
		}
		this.#revision++;
		return true;
	}

	#append(batch: Batch): boolean {
		try {
			const payload = JSON.stringify(batch);
			const line = Buffer.from(`${digest(payload)} ${payload}\n`, "utf8");
			if (this.#ledgerBytes + line.length > MAX_LEDGER) throw new Error("Review ledger exceeds its byte cap");
			fs.mkdirSync(path.dirname(this.#ledger), { recursive: true, mode: 0o700 });
			const fd = fs.openSync(this.#ledger, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o600);
			try {
				const stat = fs.fstatSync(fd);
				if (!stat.isFile() || stat.size !== this.#ledgerBytes || (this.#ledgerStamp !== undefined && blobStamp(stat) !== this.#ledgerStamp) || fs.writeSync(fd, line) !== line.length) throw new Error("Review ledger changed");
				fs.fsyncSync(fd);
				this.#ledgerStamp = blobStamp(fs.fstatSync(fd));
			} finally { fs.closeSync(fd); }
			if (!this.#apply(batch)) throw new Error("Invalid import batch");
			this.#ledgerBytes += line.length;
			return true;
		} catch { this.#broken = true; return false; }
	}

	#publish(state: DurableState, rows: Observation[] = []): void {
		if (rows.length || JSON.stringify(state) !== JSON.stringify(this.#state)) this.#append({ v: 1, cwd: this.#cwd, state, rows });
	}

	#unavailable(status: Status): void {
		const source = this.#state.source;
		this.#publish({ status, pending: false, gap: this.#state.gap || Boolean(source), source: source ? { ...source, floor: Math.max(source.floor, source.size) } : undefined });
	}

	#import(binding: NativeBinding, fd: number, stat: fs.Stats): void {
		const previous = this.#state.source;
		const identity = fileIdentity(stat);
		const size = stat.size;
		const mtime = stat.mtimeMs;
		const ctime = stat.ctimeMs;
		const same = previous?.session === binding.id && previous.identity === identity;
		const invalidated = same && (size < previous.size || (size === previous.size && (previous.mtime !== mtime || previous.ctime !== ctime)) ||
			digest(bytesAt(fd, 0, Math.min(previous.offset, ANCHOR))) !== previous.first ||
			digest(bytesAt(fd, Math.max(0, previous.offset - ANCHOR), Math.min(previous.offset, ANCHOR))) !== previous.last);
		const reset = !same || invalidated;
		let offset = reset ? 0 : previous.offset;
		const floor = reset ? (previous ? size : 0) : previous.floor;
		const generation = reset ? randomUUID() : previous.generation;
		let gap = reset ? Boolean(previous) : this.#state.gap;
		let blocked = !reset && previous.blocked;
		const rows: Observation[] = [];
		let budget = MAX_BLOB_WORK;
		if (!blocked) {
			const bytes = bytesAt(fd, offset, Math.min(MAX_READ, size - offset));
			const start = offset;
			for (let pos = 0, examined = 0; pos < bytes.length && examined < 256; examined++) {
				const newline = bytes.indexOf(10, pos);
				if (newline < 0 && bytes.length - pos <= MAX_ROW) break;
				if (newline < 0 || newline - pos > MAX_ROW) { gap = blocked = true; break; }
				const rowBytes = bytes.subarray(pos, newline);
				let record: unknown;
				try { record = JSON.parse(UTF8.decode(rowBytes)); }
				catch { gap = blocked = true; break; }
				if (!object(record) || !label(record.agent) || (record.parent !== undefined && !label(record.parent))) { gap = blocked = true; break; }
				if (record.type === "change") {
					if (!absoluteFile(record.path) || !time(record.at) || !label(record.tool)) { gap = blocked = true; break; }
					const file = canonicalPath(this.#cwd, this.#checkout, record.path);
					if (file && file !== "outside") {
						if (this.#rows.size + rows.length >= MAX_ENTRIES) { gap = blocked = true; break; }
						const before = record.before;
						const after = record.after;
						const validRefs = nativeRef(before) && nativeRef(after);
						const cost = validRefs && before !== undefined && after !== undefined ? this.#pairCost(before, after) : 0;
						if (cost > budget) break;
						budget -= cost;
						const row: Observation = {
							id: digest(`${generation}:${offset}:${digest(rowBytes)}`), generation, position: offset,
							path: file.path, aliased: file.aliased, tool: record.tool, timestamp: record.at, agent: record.agent, parent: record.parent,
						};
						if (nativeRef(before) && nativeRef(after) && before !== undefined && after !== undefined) this.#capture(binding.artifacts, row, before, after, MAX_RECHECKS);
						else row.reason = validRefs ? "OMP did not record both versions" : "Invalid recorded content reference";
						rows.push(row);
						if (row.position >= floor) gap = false;
					} else if (file === undefined) {
						// An unresolvable in-checkout path might alias an earlier observation.
						gap = blocked = true;
						break;
					}
				} else if (record.type === "call") {
					if (!time(record.start) || !time(record.end) || !label(record.tool) || typeof record.label !== "string" || (record.script !== undefined && typeof record.script !== "string")) { gap = blocked = true; break; }
				} else if (record.type === "commit") {
					if (!time(record.at) || !label(record.sha) || !Array.isArray(record.paths) || !record.paths.every(item => label(item, 4_096))) { gap = blocked = true; break; }
				} else { gap = blocked = true; break; }
				pos = newline + 1;
				offset = start + pos;
			}
		}
		if (!blocked && offset === size && budget > 0) {
			for (const row of this.#rows.values()) {
				const retry = row.retry;
				if (!retry || row.generation !== generation || this.#pairCost(retry.before, retry.after) > budget) continue;
				const refreshed = { ...row, retry: undefined, reason: undefined };
				this.#capture(binding.artifacts, refreshed, retry.before, retry.after, retry.remaining - 1);
				rows.push(refreshed);
				break;
			}
		}
		const source: Source = {
			session: binding.id, identity, generation, size, mtime, ctime, offset, floor, blocked,
			first: digest(bytesAt(fd, 0, Math.min(offset, ANCHOR))),
			last: digest(bytesAt(fd, Math.max(0, offset - ANCHOR), Math.min(offset, ANCHOR))),
		};
		const end = fs.fstatSync(fd);
		const current = fs.lstatSync(path.join(binding.artifacts, "changes.jsonl"));
		if (!current.isFile() || fileIdentity(current) !== identity || end.size < size || (end.size === size && (end.mtimeMs !== mtime || end.ctimeMs !== ctime))) {
			this.#unavailable("unavailable");
			return;
		}
		this.#publish({ status: rows.length || this.#rows.size ? "ready" : gap ? "unavailable" : "empty", gap, pending: !blocked && offset < end.size, source }, rows);
	}

	#pairCost(before: string | null, after: string | null): number {
		return (before === null ? 0 : parseInt(before, 36) + BLOB_OVERHEAD) + (after === null ? 0 : parseInt(after, 36) + BLOB_OVERHEAD);
	}

	#capture(artifacts: string, row: Observation, before: string | null, after: string | null, retries: number): void {
		try {
			const old = this.#nativeBlob(artifacts, before);
			const next = after === before ? old : this.#nativeBlob(artifacts, after);
			row.pair = { before: old?.ref ?? null, after: next?.ref ?? null, compatible: Boolean(old && next && before !== after && old.ref.digest !== next.ref.digest && uniformEol(old.text) && uniformEol(next.text)) };
		} catch (error) {
			row.reason = missing(error) ? "Recorded content blob is missing" : "Recorded content blob is invalid or unsupported";
			if (missing(error) && retries > 0) row.retry = { before, after, remaining: retries };
		}
	}

	#nativeBlob(artifacts: string, key: string | null): { ref: BlobRef; text: string } | null {
		if (key === null) return null;
		const dir = path.join(artifacts, "blobs");
		directDirectory(dir);
		const expected = parseInt(key, 36);
		const bytes = regularFile(path.join(dir, key), (fd, stat) => {
			if (stat.size > expected + Math.ceil(expected / 1024) + 1_024) throw new Error("Compressed blob exceeds its cap");
			return gunzipSync(bytesAt(fd, 0, stat.size), { maxOutputLength: Math.max(1, expected) });
		});
		if (`${bytes.length.toString(36)}-${wyhash(bytes)}` !== key) throw new Error("Native blob key does not match content");
		const text = supportedText(bytes);
		return { ref: this.#writeCopy(bytes), text };
	}

	#writeCopy(bytes: Buffer): BlobRef {
		const hash = digest(bytes);
		fs.mkdirSync(this.#blobs, { recursive: true, mode: 0o700 });
		const directory = this.#copyDirectory();
		const file = path.join(directory, hash);
		if (!fs.existsSync(file)) {
			const temporary = path.join(directory, `.${randomUUID()}.tmp`);
			try {
				const fd = fs.openSync(temporary, "wx", 0o600);
				try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
				finally { fs.closeSync(fd); }
				// Publish only a complete file and never replace an immutable copy.
				fs.linkSync(temporary, file);
			} finally { fs.rmSync(temporary, { force: true }); }
		}
		return regularFile(file, (fd, stat) => {
			if (bytes.length !== stat.size || digest(bytesAt(fd, 0, stat.size)) !== hash) throw new Error("Retained content changed");
			return { digest: hash, bytes: bytes.length, stamp: blobStamp(stat) };
		});
	}

	#copyDirectory(): string {
		const directory = path.join(fs.realpathSync.native(path.dirname(this.#blobs)), path.basename(this.#blobs));
		directDirectory(directory);
		return directory;
	}

	#readCopy(ref: BlobRef | null): string | null {
		if (ref === null) return null;
		return regularFile(path.join(this.#copyDirectory(), ref.digest), (fd, stat) => {
			if (stat.size !== ref.bytes || blobStamp(stat) !== ref.stamp) throw new Error("Retained content changed");
			const bytes = bytesAt(fd, 0, stat.size);
			if (digest(bytes) !== ref.digest) throw new Error("Retained content digest mismatch");
			return supportedText(bytes);
		});
	}
}
