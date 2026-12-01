// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// This lease excludes cooperating Pilot writers, not external editors, tools, or Auto Save.
import * as fs from "node:fs";
import * as path from "node:path";
import { readWorktreeInfo, worktreeOwnershipProblem } from "../ext/worktree-git";
import { beforeBoot, lockOwner, stampAlive } from "./process-lock";
import { sessionDir, sessionsRoot } from "./protocol";
import { slotsDir } from "./scheduler";
import { canonicalWorktreePath, reserveWorktreeReview, worktreePathsOverlap } from "./worktree-lock";

function readRecord(file: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Pilot ownership metadata");
		return value as Record<string, unknown>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function readOwner(file: string): Record<string, unknown> | undefined {
	const owner = lockOwner(file);
	// An unreadable existing lock is not evidence that there is no process.
	return owner ?? (fs.lstatSync(file, { throwIfNoEntry: false }) ? {} : undefined);
}

function isProcessId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function mayOwn(owner: Record<string, unknown> | undefined): boolean {
	return !!owner && (!isProcessId(owner.pid) || stampAlive(owner));
}

function absoluteCwd(value: unknown): string | undefined {
	return typeof value === "string" && !value.includes("\0") && path.isAbsolute(value) ? value : undefined;
}

function overlaps(a: string, b: string | undefined): boolean {
	return b === undefined || worktreePathsOverlap(a, b) || worktreePathsOverlap(a, canonicalWorktreePath(b));
}

function recordedProcessMayRun(pid: unknown, stamp: unknown): boolean {
	if (!isProcessId(pid)) return true;
	if (stamp && typeof stamp === "object" && "pid" in stamp && stamp.pid === pid) return stampAlive(stamp);
	try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
	return true;
}

function sessionMayWrite(meta: Record<string, unknown>): boolean {
	const previousBoot = typeof meta.updatedAt === "number" && Number.isFinite(meta.updatedAt) && beforeBoot(meta.updatedAt);
	if (meta.pid !== 0 && (!previousBoot || meta.hostProcess !== undefined) && recordedProcessMayRun(meta.pid, meta.hostProcess)) return true;
	if (meta.ompPid !== undefined && (!previousBoot || meta.ompProcess !== undefined) && recordedProcessMayRun(meta.ompPid, meta.ompProcess)) return true;
	if (previousBoot) return false;
	// Stopped metadata can precede host exit or leave a surviving OMP child. On Windows a
	// command shim can also leave descendants that are not represented by the child PID.
	if (meta.ompDescendantsUnknown === true || (process.platform === "win32" && meta.ompPid !== undefined && meta.ompDescendantsUnknown !== false)) return true;
	return meta.ompPid === undefined && meta.status !== "stopped";
}

function directoryEntries(directory: string): fs.Dirent[] {
	try { return fs.readdirSync(directory, { withFileTypes: true }); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function excludesPilotWriters(worktree: string, hostCwd: string, id: string): boolean {
	const sessionCwds = new Map<string, string | undefined>();
	let ownHost = false;
	for (const entry of directoryEntries(sessionsRoot())) {
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const session = sessionDir(entry.name);
		const meta = readRecord(path.join(session, "meta.json"));
		const cwd = absoluteCwd(meta?.cwd);
		const host = readOwner(path.join(session, "host.lock"));
		const terminal = readOwner(path.join(session, "terminal.lock"));
		const hostScope = absoluteCwd(host?.cwd);
		sessionCwds.set(entry.name, hostScope ?? cwd);
		if (terminal && (entry.name === id || overlaps(worktree, absoluteCwd(terminal.cwd) ?? cwd)) && mayOwn(terminal)) return false;
		if (entry.name === id) {
			// Only the exact current host is allowed to exclude its own managed OMP child.
			ownHost = host?.id === id && host.pid === process.pid && stampAlive(host) && meta?.id === id && meta.pid === process.pid
				&& meta.status !== "stopped" && meta.ompDescendantsUnknown !== true
				&& cwd !== undefined && fs.realpathSync.native(cwd) === hostCwd && (hostScope === undefined || hostScope === hostCwd);
			continue;
		}
		if (host && overlaps(worktree, hostScope ?? cwd) && mayOwn(host)) return false;
		if (meta && (overlaps(worktree, cwd) || (hostScope !== undefined && overlaps(worktree, hostScope))) && sessionMayWrite(meta)) return false;
	}
	if (!ownHost) return false;

	// Inspect without reclaiming scheduler state: its writer has separate coordination.
	const slots = slotsDir();
	for (const directory of [slots, path.join(slots, "waiting")]) {
		for (const entry of directoryEntries(directory)) {
			if (!entry.name.endsWith(".json")) continue;
			const sessionId = entry.name.slice(0, -5);
			if ((sessionId === id || overlaps(worktree, sessionCwds.get(sessionId))) && mayOwn(readRecord(path.join(directory, entry.name)))) return false;
		}
	}
	return true;
}

/**
 * Acquire the final-permit lease for an opted-in host (the caller checks opt-in and OMP idle).
 * Verify Pilot's linked-worktree creation record, then exclude overlapping hosts, OMP processes,
 * terminal handoffs, scheduled launches, and checkout removal under the launch mutex.
 * Returns undefined on any unverified authority or overlap. The release callback is idempotent.
 */
export function acquireReviewAuthority(cwd: string, id: string): (() => void) | undefined {
	if (!absoluteCwd(cwd) || !/^[a-zA-Z0-9_-]+$/.test(id)) return undefined;
	try {
		const stored = readWorktreeInfo(id);
		if (!stored?.ownership || !absoluteCwd(stored.worktree) || !absoluteCwd(stored.mainRoot) || !absoluteCwd(stored.ownership.gitDir)) return undefined;
		return reserveWorktreeReview(stored.worktree, root => {
			const current = readWorktreeInfo(id);
			if (!current?.ownership || current.worktree !== stored.worktree || current.ownership.nonce !== stored.ownership?.nonce) return false;
			const hostCwd = fs.realpathSync.native(cwd);
			return fs.statSync(hostCwd).isDirectory() && fs.statSync(root).isDirectory()
				&& fs.realpathSync.native(current.worktree) === root && worktreeOwnershipProblem(current, hostCwd) === undefined
				&& excludesPilotWriters(root, hostCwd, id);
		});
	} catch {
		return undefined;
	}
}
