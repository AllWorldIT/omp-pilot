// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The accumulated message is authoritative; a nested start resets its live attempt. */
export function isAssistantStreamRestart(event: Record<string, unknown>): boolean {
	const message = record(event.message);
	return event.type === "message_update" && record(event.assistantMessageEvent)?.type === "start" &&
		message?.role === "assistant" && (Array.isArray(message.content) || typeof message.content === "string");
}

/** Host-owned attempt on projected assistant snapshots, not an OMP wire field. */
export function assistantStreamAttempt(message: unknown): number {
	const attempt = record(message)?.pilotStreamAttempt;
	return typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0;
}

/** Ownership of a provisional tool preview within an assistant attempt, including attempt zero. */
export function toolPreviewStream(event: unknown): { messageId: string; attempt: number } | undefined {
	const stream = record(record(event)?.pilotPreviewStream);
	return typeof stream?.messageId === "string" && typeof stream.attempt === "number" && Number.isSafeInteger(stream.attempt) && stream.attempt >= 0
		? stream as { messageId: string; attempt: number }
		: undefined;
}
