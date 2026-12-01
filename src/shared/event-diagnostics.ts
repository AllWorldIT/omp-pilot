// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import type { OmpFrame } from "./protocol";

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Session-scoped correlation label, not a security boundary or a protocol ID. */
function alias(session: string, kind: "task" | "msg" | "call", id: string | number, owner = "root"): string {
	const digest = createHash("sha256").update(JSON.stringify([session, kind, owner, String(id)])).digest("hex");
	return `${kind}:${digest.slice(0, 12)}`;
}

const eventTypes: Record<string, true> = {
	agent_start: true, agent_end: true, agent_pause: true, prompt_result: true, session_settled: true,
	message_start: true, message_update: true, message_end: true, tool_execution_start: true, tool_execution_update: true, tool_execution_end: true, tool_stream_update: true,
	subagent_event: true, subagent_progress: true, subagent_lifecycle: true,
};

function eventType(type: unknown): string {
	return typeof type === "string" && Object.hasOwn(eventTypes, type) ? type : "other";
}

function identifier(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

export function diagnosticTaskId(frame: OmpFrame): string | undefined {
	const payload = record(frame.payload);
	return identifier(record(payload?.progress)?.id) ?? identifier(payload?.id);
}

export function diagnosticEvent(session: string, frame: OmpFrame): string {
	const child = frame.type === "subagent_event" || frame.type === "subagent_progress" || frame.type === "subagent_lifecycle";
	const event = frame.type === "subagent_event" ? record(record(frame.payload)?.event) : frame;
	const id = child ? diagnosticTaskId(frame) : undefined;
	const owner = id ? alias(session, "task", id) : child ? "unknown" : "root";
	const type = eventType(event?.type);
	let summary = `${frame.type === "subagent_event" ? "subagent_event/" : ""}${type} owner=${owner}`;
	if (type === "message_start" || type === "message_update" || type === "message_end") {
		const message = record(event?.message);
		const timestamp = message?.timestamp;
		const messageId = identifier(event?.messageId) ?? identifier(message?.id) ?? (child && typeof timestamp === "number" && Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : undefined);
		if (messageId !== undefined) summary += ` message=${alias(session, "msg", messageId, owner)}`;
	} else if (type.startsWith("tool_")) {
		const callId = identifier(event?.toolCallId);
		if (callId) summary += ` call=${alias(session, "call", callId, owner)}`;
	}
	return summary;
}

const taskStatuses: Record<string, true> = { started: true, pending: true, running: true, completed: true, failed: true, aborted: true };
const label = (value: unknown): string | undefined => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u.test(value) ? value : undefined;

export function diagnosticTask(session: string, frame: OmpFrame): string {
	const payload = record(frame.payload);
	const progress = record(payload?.progress);
	const status = (frame.type === "subagent_lifecycle" ? payload?.status : progress?.status) ?? payload?.status;
	const terminal = status === "completed" || status === "failed" || status === "aborted";
	const agent = label(payload?.agent) ?? label(progress?.agent);
	const streaming = record(progress?.streaming);
	const tool = terminal || payload?.registryInactive === true ? undefined : label(progress?.currentTool) ?? (streaming?.kind === "call" ? label(streaming.tool) : undefined);
	const duration = (terminal ? record(payload?.result)?.durationMs : undefined) ?? progress?.durationMs;
	const parentId = identifier(payload?.parentToolCallId);
	const parentAgentId = identifier(payload?.parentAgentId);
	const id = diagnosticTaskId(frame);
	let summary = `owner=${id ? alias(session, "task", id) : "unknown"}`;
	if (agent) summary += ` agent=${agent}`;
	summary += ` status=${payload?.registryInactive === true && !terminal ? "registry-absent" : typeof status === "string" && Object.hasOwn(taskStatuses, status) ? status : "unknown"}`;
	if (tool) summary += ` tool=${tool}`;
	if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) summary += ` elapsedMs=${duration}`;
	summary += ` parent=${parentId ? alias(session, "call", parentId, parentAgentId ? alias(session, "task", parentAgentId) : "root") : "?"}`;
	return summary;
}

export function diagnosticBatch(session: string, events: readonly OmpFrame[], includeMembers: boolean): { summary: string; members?: string } {
	const counts = new Map<string, number>();
	const members: string[] | undefined = includeMembers ? [] : undefined;
	let omitted = 0;
	for (const event of events) {
		const type = eventType(event.type);
		counts.set(type, (counts.get(type) ?? 0) + 1);
		if (!members || type === "other") continue;
		if (members.length < 8) members.push(`(${diagnosticEvent(session, event)})`);
		else omitted++;
	}
	let summary = `events=${events.length}`;
	for (const [type, count] of counts) summary += ` ${type}=${count}`;
	return { summary, members: members?.length ? `members=${members.join(",")}${omitted ? ` +${omitted} more` : ""}` : undefined };
}
