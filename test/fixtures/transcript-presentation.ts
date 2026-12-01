// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export interface TranscriptPresentationFixture {
	messages: unknown[];
	subagents: Record<string, unknown>[];
}

/** Public synthetic regression sequence; no private session/provider payloads. */
export function representativeTranscriptFixture(): TranscriptPresentationFixture {
	const rejection = "`sourceSession` is only accepted for the `seance` agent.";
	const launchOutput = JSON.stringify({ launched: ["demo-depth", "demo-failure"] });
	return {
		messages: [
			{ role: "user", content: "Demonstrate four levels and an intentional command failure." },
			{ role: "assistant", channel: "commentary", content: [{ type: "thinking", thinking: "Use two independent workers.", signature: "synthetic-encrypted-signature" }, { type: "text", text: "I will launch the demonstrations." }], providerPayload: { history: "synthetic-provider-history" } },
			{ role: "assistant", content: [{ type: "toolCall", id: "reject-one", name: "task", arguments: { tasks: [{ name: "depth", agent: "task", task: "Demonstrate depth", sourceSession: "invalid-for-task" }] } }] },
			{ role: "toolResult", toolCallId: "reject-one", isError: true, content: [{ type: "text", text: rejection }], details: { projectAgentsDir: null, results: [], totalDurationMs: 0 } },
			{ role: "assistant", content: [{ type: "toolCall", id: "reject-two", name: "task", arguments: { tasks: [{ name: "failure", agent: "task", task: "Demonstrate failure", sourceSession: "invalid-for-task" }] } }] },
			{ role: "toolResult", toolCallId: "reject-two", isError: true, content: [{ type: "text", text: rejection }], details: { projectAgentsDir: null, results: [], totalDurationMs: 0 } },
			{ role: "extension_notification", display: false, content: "synthetic-hidden-wire-message" },
			{ role: "assistant", content: [{ type: "toolCall", id: "launch", name: "eval", arguments: { language: "js", code: ['const agents = await launchDemonstrations();', 'print({ launched: agents });'].join("\n") } }] },
			{ role: "toolResult", toolCallId: "launch", content: [{ type: "text", text: launchOutput }], details: { cells: [{ index: 0, code: "launchDemonstrations()", language: "js", output: launchOutput, status: "complete", views: [{ text: launchOutput, view: { kind: "json", value: { launched: ["demo-depth", "demo-failure"] } } }] }] } },
			{ role: "assistant", content: [{ type: "toolCall", id: "delivery", name: "wait", arguments: {} }] },
			{ role: "toolResult", toolCallId: "delivery", content: "Both worker outputs delivered.", details: { op: "wait", jobs: [{ id: "demo-depth", type: "task", label: "Depth demonstration", status: "completed", durationMs: 100, resultText: "Reached level three; level four blocked because task was unavailable." }, { id: "demo-failure", type: "task", label: "Failure demonstration", status: "completed", durationMs: 100, resultText: "Intentional failure returned exit code 1." }] } },
			{ role: "assistant", channel: "final", content: "The four-level demonstration did not execute level four; the failure demonstration returned exit code 1." },
			{ role: "toolResult", toolCallId: "launch", content: "Late diagnostic correction remains after the final answer.", details: { futureMeaningfulField: { evidence: "correction retained" } } },
		],
		subagents: [
			{ type: "subagent_progress", payload: { id: "demo-depth", parentToolCallId: "launch", transcriptIndex: 9, historyAvailability: "partial", progress: { id: "demo-depth", status: "completed" }, transcript: { raw: true, entries: [{ id: "depth-final", kind: "message", done: true, message: { role: "assistant", channel: "final", content: "Parent-reported child summary: reached level three; level four blocked because task was unavailable. Child transcript availability: unavailable." } }] }, result: { output: "Reached level three; level four blocked because task was unavailable." } } },
			{ type: "subagent_progress", payload: { id: "demo-failure", parentToolCallId: "launch", transcriptIndex: 9, historyAvailability: "partial", progress: { id: "demo-failure", status: "completed" }, transcript: { raw: true, entries: [{ id: "failure-command", kind: "tool", toolName: "bash", args: { command: "printf 'intentional failure\\n'; exit 1" }, result: { content: "intentional failure\n", details: { exitCode: 1 } }, isError: true, done: true }] }, result: { output: "Intentional failure returned exit code 1." } } },
		],
	};
}
