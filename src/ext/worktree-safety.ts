// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Cleanup must observe process death, not trust a stopped label or successful signal delivery.
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionMeta } from "../shared/protocol";
import { hostLockPath, terminalHandoffActive } from "../shared/launch";
import { beforeBoot, lockOwner, stampAlive } from "../shared/process-lock";
import { pathWithinWorktree } from "../shared/worktree-lock";

export function sessionUsesWorktree(meta: SessionMeta, worktree: string): boolean {
	return pathWithinWorktree(meta.cwd, worktree);
}

/** ESRCH proves death; permission failures and invalid identities do not. */
export function processIsGone(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ESRCH";
	}
}

/** Recorded stamps distinguish the original process from a later PID reuse. */
export function sessionProcessGone(meta: SessionMeta, kind: "host" | "omp"): boolean {
	const pid = kind === "host" ? meta.pid : meta.ompPid;
	if (pid === undefined) return kind === "omp" && meta.status === "stopped";
	if (beforeBoot(meta.updatedAt)) return true;
	const recorded = kind === "host" ? meta.hostProcess : meta.ompProcess;
	const hostOwner = kind === "host" && !recorded ? lockOwner(hostLockPath(meta.id)) : undefined;
	const identity = recorded ?? (hostOwner?.pid === pid ? hostOwner : undefined);
	if (identity && identity.pid === pid) return !stampAlive(identity);
	return processIsGone(pid);
}

export interface WorktreeStopControl {
	all(): SessionMeta[];
	refresh(): void;
	stop(meta: SessionMeta): Promise<boolean>;
}

/** Stop every session sharing this checkout, including symlink/subdirectory cwd spellings. */
export async function stopWorktreeSessions(control: WorktreeStopControl, worktree: string, timeoutMs = 12_000): Promise<void> {
	control.refresh();
	const sessions = control.all().filter(meta => sessionUsesWorktree(meta, worktree));
	const assertSafeOwner = (meta: SessionMeta) => {
		if (terminalHandoffActive(meta.id)) throw new Error(`"${meta.title}" is owned by an OMP terminal. Exit that terminal and retry cleanup; ${worktree} was preserved.`);
		if (meta.ompDescendantsUnknown || (process.platform === "win32" && meta.ompPid !== undefined && meta.ompDescendantsUnknown !== false)) throw new Error(`OMP descendant-process death for "${meta.title}" cannot be verified. Do not retry automatic cleanup: close its OMP process tree and use OS-confirmed manual worktree removal. ${worktree} was preserved.`);
		if (!meta.ompPid && (meta.status !== "stopped" || !sessionProcessGone(meta, "host"))) throw new Error(`Cannot verify OMP process identity for "${meta.title}". Stop it and verify its processes have exited before removing ${worktree}.`);
	};
	for (const meta of sessions) {
		assertSafeOwner(meta);
		if (!sessionProcessGone(meta, "host")) await control.stop(meta);
	}
	const deadline = Date.now() + timeoutMs;
	while (true) {
		control.refresh();
		for (const meta of control.all().filter(meta => sessionUsesWorktree(meta, worktree))) {
			assertSafeOwner(meta);
			const original = sessions.find(session => session.id === meta.id && session.pid === meta.pid);
			if (!original || (original.ompPid !== undefined && meta.ompPid !== original.ompPid)) throw new Error(`A new session "${meta.title}" started in ${worktree}. Stop it and retry cleanup.`);
		}
		if (sessions.every(meta => sessionProcessGone(meta, "host") && sessionProcessGone(meta, "omp"))) return;
		if (Date.now() >= deadline) throw new Error(`Worktree cleanup refused: host/OMP processes are still alive. Stop ${sessions.filter(meta => !sessionProcessGone(meta, "host") || !sessionProcessGone(meta, "omp")).map(meta => `"${meta.title}"`).join(", ")} and retry; ${worktree} was preserved.`);
		await sleep(100);
	}
}
