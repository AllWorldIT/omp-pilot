// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Cooperating Pilot launches, checkout cleanup, and review edits share one coordination lock.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { claimLock, lockOwner, processStamp, releaseLock, stampAlive } from "./process-lock";
import { stateRoot } from "./protocol";

/** Resolve existing ancestors too, so missing subdirectories retain their canonical checkout. */
export function canonicalWorktreePath(cwd: string): string {
	// Resolve filesystem traversal before lexical normalization (a symlink followed by `..`
	// can lead somewhere other than path.resolve predicts).
	let current = cwd;
	const tail: string[] = [];
	while (true) {
		try { return path.join(fs.realpathSync.native(current), ...tail.reverse()); } catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			const parent = path.dirname(current);
			if (parent === current) throw new Error(`Cannot resolve filesystem identity of ${cwd}.`);
			tail.push(path.basename(current));
			current = parent;
		}
	}
}

function canonicalPathWithin(cwd: string, worktree: string): boolean {
	const relative = path.relative(worktree, cwd);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function pathWithinWorktree(cwd: string, worktree: string): boolean {
	return canonicalPathWithin(canonicalWorktreePath(cwd), canonicalWorktreePath(worktree));
}

/** Inputs are already canonical. Both ancestor and descendant checkouts may overlap. */
export function worktreePathsOverlap(a: string, b: string): boolean {
	return canonicalPathWithin(a, b) || canonicalPathWithin(b, a);
}

function lockDirectory(): string {
	const directory = path.join(stateRoot(), "worktree-cleanup");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	return directory;
}

function cleanupFile(directory: string, cwd: string): string {
	return path.join(directory, `${crypto.createHash("sha256").update(cwd).digest("hex")}.lock`);
}

// Launch callbacks are synchronous and short. A parent spawning a host can briefly race that
// host (or another launch); wait only for this cross-process handoff, never for cleanup itself.
const LAUNCH_COORDINATION_WAIT_MS = 2_000;
const coordinationWait = new Int32Array(new SharedArrayBuffer(4));

let coordinating = false;
function coordinated<T>(action: (directory: string) => T, launchCwd?: string | null): T {
	if (coordinating) throw new Error("A checkout launch/removal operation is already in progress. Retry after it finishes.");
	const directory = lockDirectory();
	const lock = path.join(directory, "coordination.lock");
	const deadline = performance.now() + LAUNCH_COORDINATION_WAIT_MS;
	while (!claimLock(lock)) {
		if (launchCwd === undefined) throw new Error("Another process is coordinating checkout launch/removal. Retry after it finishes.");
		// Never queue behind a destructive reservation, even while its creator still holds
		// coordination.lock. Recheck after acquisition too: cleanup may win the next claim.
		if (launchCwd !== null) assertNotRemoving(directory, launchCwd);
		const remaining = deadline - performance.now();
		if (remaining <= 0) throw new Error("Timed out waiting for checkout launch/removal coordination. Retry after it finishes.");
		// No queued callback survives a timeout or caller failure; no lock is held while waiting.
		Atomics.wait(coordinationWait, 0, 0, Math.min(10, remaining));
		if (performance.now() >= deadline) throw new Error("Timed out waiting for checkout launch/removal coordination. Retry after it finishes.");
	}
	coordinating = true;
	try { return action(directory); } finally { coordinating = false; releaseLock(lock); }
}

function assertNotRemoving(directory: string, cwd: string): void {
	let current = cwd;
	while (true) {
		const file = cleanupFile(directory, current);
		if (fs.existsSync(file)) {
			const owner = lockOwner(file);
			if (!owner || stampAlive(owner)) throw new Error(`Checkout cleanup is in progress for ${current}. Wait for it to finish before launching a session.`);
		}
		const parent = path.dirname(current);
		if (parent === current) return;
		current = parent;
	}
}

function reservationNames(directory: string): string[] {
	try { return fs.readdirSync(directory); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function recordOverlaps(owner: Record<string, unknown> | undefined, cwd: string | undefined): boolean {
	return cwd === undefined || typeof owner?.cwd !== "string" || !path.isAbsolute(owner.cwd) || worktreePathsOverlap(cwd, owner.cwd);
}

function assertNoReservation(directory: string, cwd: string | undefined, message: string): void {
	for (const name of reservationNames(directory)) {
		if (!/^[a-f0-9]{64}\.lock$/.test(name)) continue;
		const file = path.join(directory, name);
		const owner = lockOwner(file);
		// Releases can run outside coordination. Only absence or known death clears a reservation.
		if (!owner && !fs.lstatSync(file, { throwIfNoEntry: false })) continue;
		if (!recordOverlaps(owner, cwd)) continue;
		const live = typeof owner?.pid !== "number" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || stampAlive(owner);
		if (live) throw new Error(message);
	}
}

function assertNoReview(directory: string, cwd?: string): void {
	assertNoReservation(path.join(directory, "review"), cwd, "A Pilot review edit is in progress in an overlapping checkout. Retry after it finishes.");
}

// The launch adapter's initial process double-detaches before the final host publishes its
// ownership. Carry the scheduler's one-minute startup reservation across that gap. A host
// delayed past the deadline must still pass withWorktreeLaunch before it can start OMP.
const LAUNCH_TICKET_ENV = "OMP_PILOT_LAUNCH_TICKET";
const LAUNCH_TICKET_TIMEOUT_MS = 60_000;

function publishReservation(file: string, record: object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
		fs.renameSync(temporary, file);
	} finally { fs.rmSync(temporary, { force: true }); }
}

function removeLaunchTicket(file: string): void {
	try { fs.rmSync(file, { force: true }); } catch { /* retained until expiry */ }
}

/** Publish under the same coordination lock as spawn, before a host or OMP can write. */
export function withWorktreeLaunchTicket<T>(cwd: string, start: (ticketEnv: NodeJS.ProcessEnv, release: () => void) => T): T {
	return runWorktreeLaunch(cwd, (directory, canonical) => {
		const tickets = path.join(directory, "launch");
		const ticket = crypto.randomBytes(16).toString("hex");
		const file = path.join(tickets, `${ticket}.json`);
		const release = (): void => { removeLaunchTicket(file); };
		try {
			publishReservation(file, { cwd: canonical, expiresAt: Date.now() + LAUNCH_TICKET_TIMEOUT_MS });
			return start({ [LAUNCH_TICKET_ENV]: ticket }, release);
		} catch (error) {
			release();
			throw error;
		}
	});
}

/** The final host consumes the inherited ticket only after publishing its live ownership. */
export function takeWorktreeLaunchTicket(): (() => void) | undefined {
	const ticket = process.env[LAUNCH_TICKET_ENV];
	delete process.env[LAUNCH_TICKET_ENV];
	if (!ticket || !/^[a-f0-9]{32}$/.test(ticket)) return undefined;
	const file = path.join(stateRoot(), "worktree-cleanup", "launch", `${ticket}.json`);
	// Best effort: a failed removal keeps the reservation until its startup deadline.
	return () => removeLaunchTicket(file);
}

function assertNoPendingLaunch(directory: string, cwd: string): void {
	const tickets = path.join(directory, "launch");
	for (const name of reservationNames(tickets)) {
		if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
		const file = path.join(tickets, name);
		const ticket = lockOwner(file);
		if (typeof ticket?.expiresAt === "number" && Number.isFinite(ticket.expiresAt) && ticket.expiresAt <= Date.now()) {
			fs.rmSync(file, { force: true });
			continue;
		}
		if (!ticket && !fs.lstatSync(file, { throwIfNoEntry: false })) continue;
		if (recordOverlaps(ticket, cwd)) throw new Error("A Pilot host launch is pending in an overlapping checkout.");
	}
}

function runWorktreeLaunch<T>(cwd: string, start: (directory: string, canonical: string) => T): T {
	return coordinated(directory => {
		const canonical = canonicalWorktreePath(cwd);
		assertNotRemoving(directory, canonical);
		assertNoReview(directory, canonical);
		return start(directory, canonical);
	}, canonicalWorktreePath(cwd));
}

/** Preserve metadata-less terminal reservations without letting unknown cwd bypass review. */
export function withUnboundWorktreeHandoff<T>(claim: () => T): T {
	return coordinated(directory => {
		assertNoReview(directory);
		return claim();
	}, null);
}

/** Validate and publish a short-lived review lease without yielding the launch mutex. */
export function reserveWorktreeReview(worktree: string, verify: (canonical: string) => boolean): (() => void) | undefined {
	return coordinated(directory => {
		const canonical = fs.realpathSync.native(worktree);
		assertNoReservation(directory, canonical, "Checkout cleanup is in progress in an overlapping checkout.");
		assertNoReview(directory, canonical);
		assertNoPendingLaunch(directory, canonical);
		if (!verify(canonical)) return undefined;
		const reviews = path.join(directory, "review");
		const file = cleanupFile(reviews, canonical);
		publishReservation(file, { ...processStamp(), cwd: canonical });
		let released = false;
		return () => {
			if (!released) releaseLock(file);
			released = true;
		};
	});
}

/** Wrap synchronous spawn/reservation; briefly wait for other processes, never hold a lock across await. */
export function withWorktreeLaunch<T>(cwd: string, start: () => T): T {
	return runWorktreeLaunch(cwd, start);
}

/** Hold until Git removal and branch/session cleanup finish; all cooperating launches fail closed. */
export function reserveWorktreeCleanup(cwd: string): () => void {
	return coordinated(directory => {
		const canonical = canonicalWorktreePath(cwd);
		assertNotRemoving(directory, canonical);
		assertNoReview(directory, canonical);
		const file = cleanupFile(directory, canonical);
		if (!claimLock(file, { cwd: canonical })) throw new Error(`Another process is removing ${canonical}. Retry after it finishes.`);
		let released = false;
		return () => {
			if (!released) releaseLock(file);
			released = true;
		};
	});
}
