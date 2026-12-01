// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { ToWebview } from "../shared/webview";

/** Coalesce adjacent root updates; child history can depend on an earlier delivered snapshot. */
export function canReplacePanelMessage(before: ToWebview | undefined, after: ToWebview): boolean {
	if (before?.type !== "event" || after.type !== "event" || before.ev.type !== after.ev.type) return false;
	switch (before.ev.type) {
		case "message_update": return before.ev.messageId === after.ev.messageId;
		case "tool_execution_update": return before.ev.toolCallId === after.ev.toolCallId;
		default: return false;
	}
}
