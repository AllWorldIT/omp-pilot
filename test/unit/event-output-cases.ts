// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";

// Explicitly agreed contracts, not a record of passing behavioral tests.
export const agentEventNames = [
	"agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end",
	"tool_execution_start", "tool_execution_update", "tool_stream_update", "tool_execution_end",
] as const;

export const rpcSessionEventNames = [
	...agentEventNames,
	"auto_compaction_start", "auto_compaction_end", "manual_compaction_start", "manual_compaction_end",
	"auto_retry_start", "auto_retry_end", "cache_warming_start", "cache_warming_end",
	"retry_fallback_applied", "retry_fallback_succeeded", "model_changed", "config_warnings_changed",
	"advisor_cost_changed", "advisor_yielded", "ttsr_triggered", "todo_reminder", "todo_auto_clear",
	"irc_message", "notice", "thinking_level_changed", "goal_updated", "queue_update",
] as const;

// Raw child events are forwarded before the root RPC loop-end conversion.
export const nestedOnlySessionEventNames = ["agent_pause"] as const;
export const nativeSessionEventNames = [...rpcSessionEventNames, ...nestedOnlySessionEventNames] as const;

export const rpcFrameNames = [
	"ready", "response", "prompt_result", "session_settled", "extension_error", "available_commands_update",
	"command_output", "session_info_update", "config_update", "rpc_frame_error",
	"live_phase", "live_levels", "live_transcript", "live_end",
	"dictation_state", "dictation_transcript", "dictation_end",
	"subagent_lifecycle", "subagent_progress", "subagent_event", "btw_delta", "btw_record",
	"extension_ui_request", "host_tool_call", "host_tool_cancel", "host_uri_request", "host_uri_cancel",
] as const;

export const hostReplyFrameNames = [
	"extension_ui_response", "host_tool_update", "host_tool_result", "host_uri_result",
] as const;

export const assistantStreamingNames = [
	"start", "text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end",
	"toolcall_start", "toolcall_delta", "toolcall_end", "image_end", "done", "error",
] as const;

export const extensionUiMethodNames = [
	"select", "confirm", "input", "editor", "ask", "form", "cancel", "notify", "setStatus", "setWidget",
	"setTitle", "set_editor_text", "open_url",
] as const;

export type EventOutputPolicy = "surface" | "control" | "internal" | "unsupported";
type RootEventName = typeof rpcSessionEventNames[number] | typeof rpcFrameNames[number];
type NestedEventName = typeof nativeSessionEventNames[number] | typeof rpcFrameNames[number];

// "unsupported" requires an explicit capability error/isolation, never silent acceptance.
// "internal" requires a control-effect/no-duplicate-row behavioral assertion.
export const rootEventPolicies = {
	agent_start: "control", agent_end: "control", turn_start: "internal", turn_end: "internal",
	message_start: "surface", message_update: "surface", message_end: "surface",
	tool_execution_start: "surface", tool_execution_update: "surface", tool_stream_update: "surface", tool_execution_end: "surface",
	auto_compaction_start: "surface", auto_compaction_end: "surface", manual_compaction_start: "surface", manual_compaction_end: "surface",
	auto_retry_start: "surface", auto_retry_end: "surface", cache_warming_start: "control", cache_warming_end: "control",
	retry_fallback_applied: "surface", retry_fallback_succeeded: "control", model_changed: "control", config_warnings_changed: "surface",
	advisor_cost_changed: "control", advisor_yielded: "internal", ttsr_triggered: "surface", todo_reminder: "surface", todo_auto_clear: "control",
	irc_message: "surface", notice: "surface", thinking_level_changed: "control", goal_updated: "surface", queue_update: "surface",
	ready: "control", response: "control", prompt_result: "control", session_settled: "control", extension_error: "surface",
	available_commands_update: "control", command_output: "surface", session_info_update: "control", config_update: "control", rpc_frame_error: "control",
	live_phase: "surface", live_levels: "surface", live_transcript: "surface", live_end: "surface",
	dictation_state: "surface", dictation_transcript: "surface", dictation_end: "surface",
	subagent_lifecycle: "surface", subagent_progress: "surface", subagent_event: "control", btw_delta: "surface", btw_record: "surface",
	extension_ui_request: "surface", host_tool_call: "unsupported", host_tool_cancel: "unsupported", host_uri_request: "unsupported", host_uri_cancel: "unsupported",
} as const satisfies Record<RootEventName, EventOutputPolicy>;

// The actual task producer forwards AgentSessionEvent, even though the wire DSL refers to RpcAgentEvent.
// Nested state-only events must not mutate root controls; unsupported envelopes are isolated.
export const nestedEventPolicies = {
	agent_start: "control", agent_pause: "control", agent_end: "control", turn_start: "internal", turn_end: "internal",
	message_start: "surface", message_update: "surface", message_end: "surface",
	tool_execution_start: "surface", tool_execution_update: "surface", tool_stream_update: "surface", tool_execution_end: "surface",
	auto_compaction_start: "surface", auto_compaction_end: "surface", manual_compaction_start: "surface", manual_compaction_end: "surface",
	auto_retry_start: "surface", auto_retry_end: "surface", cache_warming_start: "control", cache_warming_end: "control",
	retry_fallback_applied: "surface", retry_fallback_succeeded: "control", model_changed: "internal", config_warnings_changed: "surface",
	advisor_cost_changed: "control", advisor_yielded: "internal", ttsr_triggered: "surface", todo_reminder: "surface", todo_auto_clear: "control",
	irc_message: "surface", notice: "surface", thinking_level_changed: "internal", goal_updated: "surface", queue_update: "surface",
	ready: "unsupported", response: "unsupported", prompt_result: "unsupported", session_settled: "unsupported", extension_error: "unsupported",
	available_commands_update: "unsupported", command_output: "unsupported", session_info_update: "unsupported", config_update: "unsupported", rpc_frame_error: "unsupported",
	live_phase: "unsupported", live_levels: "unsupported", live_transcript: "unsupported", live_end: "unsupported",
	dictation_state: "unsupported", dictation_transcript: "unsupported", dictation_end: "unsupported",
	subagent_lifecycle: "unsupported", subagent_progress: "unsupported", subagent_event: "unsupported", btw_delta: "unsupported", btw_record: "unsupported",
	extension_ui_request: "unsupported", host_tool_call: "unsupported", host_tool_cancel: "unsupported", host_uri_request: "unsupported", host_uri_cancel: "unsupported",
} as const satisfies Record<NestedEventName, EventOutputPolicy>;

const inventories = {
	"agent-event": agentEventNames,
	"native-session-event": nativeSessionEventNames,
	"rpc-session-event": rpcSessionEventNames,
	"nested-only-session-event": nestedOnlySessionEventNames,
	"rpc-frame": rpcFrameNames,
	"host-reply": hostReplyFrameNames,
	"assistant-streaming": assistantStreamingNames,
	"extension-ui": extensionUiMethodNames,
};

export type EventOutputFamily = keyof typeof inventories;

/** Compare actual case-data names, not a policy map, against the agreed contract. */
export function assertEventOutputCoverage(family: EventOutputFamily, actualNames: Iterable<string>): void {
	const actual = new Set(actualNames);
	const expected = new Set<string>(inventories[family]);
	const missing = [...expected].filter(name => !actual.has(name)).sort();
	const unclassified = [...actual].filter(name => !expected.has(name)).sort();
	assert.deepEqual({ missing, unclassified }, { missing: [], unclassified: [] }, `${family}: classify additions and provide every named behavioral case`);
}
