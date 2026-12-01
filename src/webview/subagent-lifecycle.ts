// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { rec, str } from "./dom";

export function terminalSubagent(status: string): boolean {
	return status === "completed" || status === "failed" || status === "aborted";
}

export function subagentStatus(agent: Record<string, unknown>): string {
	const status = str(rec(agent.progress)?.status) || str(agent.status) || "running";
	if (agent.registryInactive === true && !terminalSubagent(status)) return "inactive";
	return status === "started" ? "running" : status;
}

/** Preserve settled status when buffered progress arrives; only a lifecycle start can restart it. */
export function mergeSubagentFrame(previous: Record<string, unknown>, payload: Record<string, unknown>, lifecycle: boolean): Record<string, unknown> {
	const previousProgress = rec(previous.progress);
	const progress = rec(payload.progress);
	const started = lifecycle && payload.status === "started";
	const status = started ? "running" : lifecycle ? str(payload.status) : str(progress?.status);
	const staleProgress = terminalSubagent(str(previousProgress?.status)) && !!status && !terminalSubagent(status) && !started;
	const nextStatus = staleProgress ? previousProgress?.status : status || previousProgress?.status;
	const next: Record<string, unknown> = { ...previous, ...payload, parentToolCallId: payload.parentToolCallId ?? previous.parentToolCallId, progress: { ...previousProgress, ...progress, status: nextStatus, ...(staleProgress ? { durationMs: previousProgress?.durationMs } : {}) } };
	if (payload.registryInactive === true || (previous.registryInactive === true && payload.registryInactive !== false)) next.registryInactive = !started;
	return next;
}
