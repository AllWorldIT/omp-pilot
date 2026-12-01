// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Project frames without discarding received output; presentation controls DOM cost.
import type { OmpFrame } from "../shared/protocol";

function rec(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Full-message snapshots already contain every streaming delta's current state. */
export function slimMessage(message: unknown, _live = false): unknown {
	return message;
}

/** Drop only redundant streaming deltas, never content, details, media or previews. */
export function slimFrame(ev: OmpFrame): OmpFrame | null {
	if (ev.type === "message_start" || ev.type === "message_update" || ev.type === "message_end") {
		if (!Object.hasOwn(ev, "assistantMessageEvent")) return ev;
		const { assistantMessageEvent: _delta, ...snapshot } = ev;
		return snapshot;
	}
	if (ev.type === "subagent_event") {
		const payload = rec(ev.payload);
		const event = rec(payload?.event);
		if (payload && event) {
			const snapshot = slimFrame(event as OmpFrame);
			if (snapshot !== event) return { ...ev, payload: { ...payload, event: snapshot } };
		}
	}
	return ev;
}

/** Reconnect snapshots use exactly the same lossless tool payload as live frames. */
export function slimRunningTool<T extends { toolCallId: string; toolName: string; args: unknown; intent?: string; partialResult?: unknown }>(tool: T): T {
	return tool;
}
