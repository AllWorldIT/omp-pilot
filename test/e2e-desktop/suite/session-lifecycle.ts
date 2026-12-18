// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { SessionMeta } from "../../../src/shared/protocol";

export interface SessionLifecycle {
	id: string;
	hostPid?: number;
	hostStatus?: string;
	windowStatus?: string;
	completedTurns: number;
	settlements: number;
}

/** The extension's host socket and its Sessions index, not the seeding client's socket or the webview. */
export function readSessionLifecycle(id: string, log: string): SessionLifecycle {
	let hostPid: number | undefined;
	let hostStatus: string | undefined;
	let windowStatus: string | undefined;
	let completedTurns = 0;
	let settlements = 0;
	const events = log.split(`[lifecycle] [${id}] `);
	for (let i = 1; i < events.length; ++i) {
		const event = events[i];
		const host = /^host status=(\w+) .*?hostPid=(\d+)/.exec(event);
		if (host) {
			const pid = Number(host[2]);
			if (pid !== hostPid) {
				hostPid = pid;
				windowStatus = undefined;
				completedTurns = settlements = 0;
			}
			hostStatus = host[1];
		} else if (event.startsWith("host disconnected")) {
			hostStatus = undefined;
		} else if (event.startsWith("host session_settled")) {
			++settlements;
		} else {
			const transition = /^window status=(\w+)->(\w+)/.exec(event);
			if (!transition) continue;
			if (windowStatus === "working" && transition[1] === "working" && transition[2] === "idle") ++completedTurns;
			windowStatus = transition[2];
		}
	}
	return { id, hostPid, hostStatus, windowStatus, completedTurns, settlements };
}

/** An idle record or another viewer's handshake does not connect the editor's prompt transport. */
export function windowHostIdle(meta: SessionMeta, observed: SessionLifecycle): boolean {
	return meta.id === observed.id && meta.pid === observed.hostPid && observed.hostStatus === "idle";
}

/** A fresh survival fixture has exactly two file-changing turns. Startup already has an idle transcript. */
export function seededSessionReady(meta: SessionMeta | undefined, observed: SessionLifecycle): boolean {
	return meta?.status === "idle" && windowHostIdle(meta, observed) && !!meta.ompSessionFile
		&& meta.changedFiles === 2 && observed.windowStatus === "idle"
		&& observed.completedTurns === 2 && observed.settlements === 2;
}

/** Ordinary Resume consults the window's index, which can still refer to the dead host. */
export async function resumeStoppedSession(id: string, execute: (name: string, ...args: string[]) => PromiseLike<unknown>): Promise<void> {
	await execute("ompPilot.refresh");
	await execute("ompPilot.resumeSession", id);
}
