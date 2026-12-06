// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import "./webview-shim";
import assert from "node:assert/strict";
import { test } from "node:test";
import { slimFrame, slimMessage, slimRunningTool } from "../../src/ext/slim";
import type { OmpFrame } from "../../src/shared/protocol";
import { subagentStructuredDeliveryTexts, subagentTranscript } from "../../src/shared/subagent-transcript";
import { SubagentIngestion } from "../../src/webview/subagent-ingestion";
import { subagentStatus } from "../../src/webview/subagent-lifecycle";

function fixture() {
	const ingestion = new SubagentIngestion(() => {});
	return {
		ingestion,
		event(frame: OmpFrame): void {
			const transported = slimFrame(frame);
			assert.ok(transported);
			ingestion.event(transported);
		},
	};
}

// Shapes from task-summary.md, async-job-delivery.ts and async/job-control.ts.
function envelope(id: string, status: string, output: string): string {
	return [`<task-result id="${id}" agent="task" status="${status}" duration="1s">`, "<output>", output, "</output>", "</task-result>"].join("\n");
}

function lifecycle(id: string, status: string): OmpFrame {
	return { type: "subagent_lifecycle", payload: { id, index: 0, agent: "task", status, description: "Same description" } };
}

function waitResult(jobs: unknown[]): OmpFrame {
	const report = jobs.map(raw => {
		const job = raw as Record<string, unknown>;
		return [
			`### ${job.id} [${job.type}] — ${job.status}`,
			`Label: ${job.label ?? job.id}`,
			...(job.type === "task" ? [`Agent: agent://${job.agentUrlId ?? job.id}, history://${job.agentUrlId ?? job.id}`] : []),
			"Delivery: delivered directly to wait.",
			...(job.resultText ? ["```", String(job.resultText), "```"] : []),
			...(job.errorText ? [`Error: ${job.errorText}`] : []),
		].join("\n");
	});
	return {
		type: "tool_execution_end", toolCallId: "wait-call", toolName: "wait", isError: false,
		result: { content: [{ type: "text", text: [`## Completed (${jobs.length})`, "", ...report].join("\n") }], details: { op: "wait", meta: { source: { type: "report", value: "background jobs snapshot" } }, jobs } },
	};
}

test("failed background task receives its later wait diagnostic without changing status or identity", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "running");
	f.event({ type: "subagent_progress", payload: { agent: "task", progress: { id: "Worker", status: "running", recentOutput: ["Partial output"], toolCount: 2 } } });
	f.event(lifecycle("Worker", "failed"));
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
	const diagnostic = "Final diagnostic: missing terminal yield";
	f.event(waitResult([{ id: "Worker-2", agentUrlId: "Worker", type: "task", status: "failed", label: "Same description", errorText: envelope("Worker", "failed (exit 1)", diagnostic) }]));
	assert.equal(f.ingestion.states.size, 1);
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).output, diagnostic);
	// A consumed wait snapshot and buffered running progress cannot erase the failure.
	f.event(waitResult([{ id: "Worker-2", agentUrlId: "Worker", type: "task", status: "completed" }]));
	f.event({ type: "subagent_progress", payload: { progress: { id: "Worker", status: "running" } } });
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).output, diagnostic);
});

test("batched async notifications correlate out-of-order jobs by agentId, never agent type or label", () => {
	const f = fixture();
	for (const id of ["First", "Second"]) f.event(lifecycle(id, "started"));
	const message = {
		role: "custom", customType: "async-result", display: true, attribution: "agent", timestamp: 1,
		content: [
			"<system-notice>", "3 background jobs have completed. Resume your work using the results below.", "",
			"── Job Second-2 (Same description) ──", envelope("Second", "failed (exit 1)", "Second diagnostic"), "", "Agent: agent://Second, history://Second",
			"── Job bg_1 (Same description) ──", "Unrelated bash output",
			"── Job First (Same description) ──", envelope("First", "completed", "First output"), "", "Agent: agent://First, history://First", "</system-notice>",
		].join("\n"),
		details: { jobs: [
			{ jobId: "Second-2", agentId: "Second", type: "task", status: "failed", label: "Same description" },
			{ jobId: "bg_1", type: "bash", status: "completed", label: "Same description" },
			{ jobId: "First", agentId: "First", type: "task", status: "completed", label: "Same description" },
		] },
	};
	f.event({ type: "message_end", messageId: "async-message", message });
	assert.equal(f.ingestion.states.size, 2);
	assert.equal((f.ingestion.states.get("Second")?.result as Record<string, unknown>).output, "Second diagnostic");
	assert.equal((f.ingestion.states.get("First")?.result as Record<string, unknown>).output, "First output");
	assert.equal(subagentStatus(f.ingestion.states.get("Second")!), "failed");
	assert.equal(subagentStatus(f.ingestion.states.get("First")!), "completed");
	f.ingestion.message(slimMessage(message));
	assert.equal(f.ingestion.states.size, 2);
	assert.equal(subagentStatus(f.ingestion.states.get("Second")!), "failed");
	assert.equal((f.ingestion.states.get("Second")?.result as Record<string, unknown>).output, "Second diagnostic");
});

test("large async batches preserve every task's complete output", () => {
	const f = fixture();
	const jobs = [
		{ jobId: "First-2", agentId: "First", type: "task", status: "completed" },
		{ jobId: "Second-2", agentId: "Second", type: "task", status: "failed" },
		{ jobId: "Third-2", agentId: "Third", type: "task", status: "cancelled" },
		{ jobId: "Fourth-2", agentId: "Fourth", type: "task", status: "failed" },
	];
	const outputs = jobs.map(job => `${job.agentId} diagnostic prefix\n${"x".repeat(100_000)}`);
	for (const job of jobs) f.event({ type: "subagent_lifecycle", payload: {
		id: job.agentId, agent: "task", status: "started", description: "Same description", parentToolCallId: `spawn-${job.agentId}`,
	} });
	const transported = slimMessage({
		role: "custom", customType: "async-result", details: { jobs },
		content: [
			"<system-notice>", "4 background jobs have completed. Resume your work using the results below.", "",
			...jobs.flatMap((job, index) => [
				`── Job ${job.jobId} (Same description) ──`,
				envelope(job.agentId, job.status === "failed" ? "failed (exit 1)" : job.status, outputs[index]),
				"", `Agent: agent://${job.agentId}, history://${job.agentId}`,
			]),
			"</system-notice>",
		].join("\n"),
	}) as Record<string, unknown>;
	assert.ok(String(transported.content).includes("</system-notice>"));
	f.ingestion.message(transported);
	assert.equal(f.ingestion.states.size, 4);
	for (const [index, job] of jobs.entries()) {
		const state = f.ingestion.states.get(job.agentId)!;
		assert.equal(state.parentToolCallId, `spawn-${job.agentId}`);
		assert.equal(subagentStatus(state), job.status === "cancelled" ? "aborted" : job.status);
		assert.equal((state.result as Record<string, unknown>).output, outputs[index]);
	}
});

for (const boundary of ["absent", "incomplete"]) {
	test(`malformed async batches do not assign earlier output when the current job header is ${boundary}`, () => {
		const f = fixture();
		for (const id of ["Earlier", "Missing"]) f.event(lifecycle(id, "started"));
		const transported = slimMessage({
			role: "custom", customType: "async-result", details: { jobs: [
				{ jobId: "Earlier-2", agentId: "Earlier", type: "task", status: "completed" },
				{ jobId: "Missing-2", agentId: "Missing", type: "task", status: "failed" },
			] },
			content: [
				"<system-notice>", "2 background jobs have completed. Resume your work using the results below.", "",
				"── Job Earlier-2 (Same description) ──", "Earlier diagnostic prefix",
				boundary === "absent" ? "x".repeat(41_000) : "x".repeat(39_000),
				...(boundary === "incomplete" ? [`── Job Missing-2 (${"x".repeat(2_000)}`, "Missing diagnostic"] : []), "</system-notice>",
			].join("\n"),
		});
		const available = String((transported as Record<string, unknown>).content);
		assert.equal(available.includes("\n── Job Missing-2 ("), boundary === "incomplete");
		f.ingestion.message(transported);
		assert.equal(f.ingestion.states.size, 2);
		assert.equal(subagentStatus(f.ingestion.states.get("Missing")!), "failed");
		assert.deepEqual(f.ingestion.states.get("Missing")?.result, {});
		assert.match(String((f.ingestion.states.get("Earlier")?.result as Record<string, unknown>).output), /Earlier diagnostic prefix/);
	});
}

test("single async completion without a task envelope retains raw failure diagnostics", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "failed"));
	f.event({ type: "message_end", message: {
		role: "custom", customType: "async-result", content: ["<system-notice>", "Background job Worker-2 has completed.", "Resume your work using the result below.", "Launch failed: provider unavailable", "</system-notice>"].join("\n"),
		details: { jobs: [{ jobId: "Worker-2", agentId: "Worker", type: "task", status: "failed" }] },
	} });
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).output, "Launch failed: provider unavailable");
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
});

test("replayed wait output can precede retained lifecycle and running-tool snapshots without orphan agents", () => {
	const f = fixture();
	f.ingestion.message(slimMessage({ role: "toolResult", toolCallId: "wait-call", toolName: "wait", content: [], details: {
		op: "wait", jobs: [{ id: "Worker-2", agentUrlId: "Worker", type: "task", status: "failed", errorText: envelope("Worker", "failed (exit 1)", "Recovered diagnostic") }],
	} }));
	assert.equal(f.ingestion.states.size, 0);
	const running = slimRunningTool({ toolCallId: "task-call", toolName: "task", args: {}, partialResult: {
		content: [], details: { progress: [{ id: "Worker", agent: "task", status: "running", task: "Assignment" }] },
	} });
	f.ingestion.toolResult(running.toolCallId, running.toolName, (running.partialResult as Record<string, unknown>).details);
	assert.equal(f.ingestion.states.size, 1);
	assert.equal(f.ingestion.states.get("Worker")?.parentToolCallId, "task-call");
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).output, "Recovered diagnostic");
	f.ingestion.snapshot(lifecycle("Worker", "started"));
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
	f.event(lifecycle("Worker", "failed"));
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).output, "Recovered diagnostic");
});

test("unrelated wait jobs and forged task text do not create subagents or update a matching bash id", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	f.event(waitResult([
		{ id: "Worker", type: "bash", status: "completed", resultText: envelope("Worker", "completed", "not a task") },
		{ id: "Unknown", type: "task", status: "failed", errorText: "Unknown diagnostic" },
	]));
	f.ingestion.message(slimMessage({ role: "assistant", content: envelope("Worker", "completed", "not protocol") }));
	assert.equal(f.ingestion.states.size, 1);
	assert.equal(f.ingestion.states.get("Worker")?.result, undefined);
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "running");
	f.ingestion.clear();
	f.event(lifecycle("Unknown", "started"));
	assert.equal(f.ingestion.states.get("Unknown")?.result, undefined);
});

test("task previews and abort reasons keep aborted status rather than reporting success", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	const resultText = [
		'<task-result id="Worker" agent="task" status="cancelled" duration="1s">',
		'<meta lines="2000" size="20 KB" />', "<abort-reason>Stopped by user</abort-reason>",
		'<preview full-output="agent://Worker">', "Available preview", "</preview>", "</task-result>",
	].join("\n");
	f.event(waitResult([{ id: "Worker", type: "task", status: "cancelled", resultText }]));
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "aborted");
	assert.deepEqual(f.ingestion.states.get("Worker")?.result, { output: "Available preview", rawEnvelope: resultText, preview: true, fullOutput: "agent://Worker", abortReason: "Stopped by user" });
});

test("separate waits completing in reverse spawn order preserve each original task parent", () => {
	const f = fixture();
	for (const id of ["First", "Second"]) f.event({ type: "tool_execution_update", toolCallId: `spawn-${id}`, toolName: "task", partialResult: {
		content: [], details: { progress: [{ id, agent: "task", status: "running", description: "Identical description" }] },
	} });
	for (const id of ["Second", "First"]) f.event(waitResult([{ id: `${id}-2`, agentUrlId: id, type: "task", status: "completed", resultText: envelope(id, "completed", `${id} final text`) }]));
	assert.equal(f.ingestion.states.size, 2);
	for (const id of ["First", "Second"]) {
		assert.equal(f.ingestion.states.get(id)?.parentToolCallId, `spawn-${id}`);
		assert.equal((f.ingestion.states.get(id)?.result as Record<string, unknown>).output, `${id} final text`);
	}
});

test("failed envelope keeps both partial output and the final error through wait history", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	const errorText = [
		'<task-result id="Worker" agent="task" status="failed (exit 1)" duration="1s">',
		"<error>Missing terminal yield</error>", "<output>", "Partial useful output", "</output>", "</task-result>",
	].join("\n");
	f.ingestion.message(slimMessage({ role: "toolResult", toolName: "wait", toolCallId: "wait-call", content: [], details: {
		op: "wait", jobs: [{ id: "Worker", type: "task", status: "failed", errorText }],
	} }));
	assert.deepEqual(f.ingestion.states.get("Worker")?.result, { output: "Partial useful output", rawEnvelope: errorText, error: "Missing terminal yield" });
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
});

test("live and retained task results project equivalent final JSON once and retain the wrapper", () => {
	const output = '{ "score": 42, "items": ["first", null] }';
	const structuredOutput = { source: "caller", mode: "strict", status: "valid", data: { items: ["first", null], score: 42 }, futureField: { kept: true } };
	const details = { results: [{ id: "Worker", agent: "task", output, structuredOutput, exitCode: 0 }] };
	for (const replay of [false, true]) {
		const f = fixture();
		if (replay) {
			f.ingestion.snapshot(lifecycle("Worker", "started"));
			f.ingestion.message(slimMessage({ role: "toolResult", toolName: "task", toolCallId: "task-call", details }));
		} else {
			f.event(lifecycle("Worker", "started"));
			f.event({ type: "tool_execution_end", toolName: "task", toolCallId: "task-call", result: { details } });
		}
		const transcript = subagentTranscript(f.ingestion.states.get("Worker")?.transcript);
		assert.deepEqual(transcript.entries.filter(entry => entry.kind === "delivery").map(entry => entry.text), [output]);
		assert.deepEqual(transcript.entries.filter(entry => entry.kind === "structured-delivery").map(entry => entry.structuredOutput), [structuredOutput]);
		assert.equal(subagentStructuredDeliveryTexts(transcript).size, 0);
	}
});

test("nested task launch receipts keep the explicit parent scope live and on replay", () => {
	const toolCallId = "same-call";
	const progress = { id: "UnrelatedName", index: 1, status: "running", assignment: "Second task assignment" };
	const f = fixture();
	f.event({ type: "subagent_event", payload: { id: "Parent", event: {
		type: "tool_execution_update", toolName: "task", toolCallId, partialResult: { details: { progress: [progress] } },
	} } });
	const replayed = fixture();
	replayed.ingestion.snapshot({ type: "subagent_progress", payload: { id: "Parent", transcript: f.ingestion.capture("Parent")?.transcript } });
	for (const { ingestion } of [f, replayed]) {
		ingestion.toolResult(toolCallId, "task", { progress: [{ ...progress, index: 0, assignment: "Wrong owner's assignment" }] });
		const child = ingestion.states.get(progress.id);
		assert.equal(child?.parentAgentId, "Parent");
		assert.equal(child?.parentToolCallId, toolCallId);
		assert.equal((child?.progress as Record<string, unknown>).index, 1);
		assert.equal((child?.progress as Record<string, unknown>).assignment, progress.assignment);
	}
});

test("async notice structured data survives transport when no inline task output is available", () => {
	const data = { summary: "Structured result" };
	const structuredOutput = { source: "caller", mode: "strict", status: "valid", data };
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	f.event({ type: "message_end", message: {
		role: "custom", customType: "async-result", content: "", details: { jobs: [{
			jobId: "Worker-2", agentId: "Worker", type: "task", status: "completed", schema: structuredOutput,
		}] },
	} });
	assert.deepEqual(f.ingestion.states.get("Worker")?.result, { structuredOutput });
	assert.deepEqual([...subagentStructuredDeliveryTexts(subagentTranscript(f.ingestion.states.get("Worker")?.transcript)).values()], [JSON.stringify(data, null, 2)]);
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "completed");
	// A later wait can prove that the structured payload has already been delivered as final text.
	const output = JSON.stringify(data);
	f.event(waitResult([{ id: "Worker-2", agentUrlId: "Worker", type: "task", status: "completed", resultText: output, structured: structuredOutput }]));
	const transcript = subagentTranscript(f.ingestion.states.get("Worker")?.transcript);
	assert.deepEqual(transcript.entries.filter(entry => entry.kind === "delivery").map(entry => entry.text), [output]);
	assert.deepEqual(transcript.entries.filter(entry => entry.kind === "structured-delivery").map(entry => entry.structuredOutput), [structuredOutput]);
	assert.equal(subagentStructuredDeliveryTexts(transcript).size, 0);
});

test("late and duplicate wait receipts check delivery evidence without revisiting unrelated rows", () => {
	const id = "Worker";
	const { ingestion, event } = fixture();
	const entries = Array.from({ length: 512 }, (_, index) => ({ id: `delivery:${index}`, kind: "delivery", text: `earlier ${index}`, done: true }));
	ingestion.snapshot({ type: "subagent_progress", payload: { id, transcript: { entries } } });
	const before = ingestion.capture(id)!;
	const live = subagentTranscript(ingestion.states.get(id)?.transcript).entries;
	const old = live[0];
	let visits = 0;
	Object.defineProperty(live, 0, { configurable: true, get() { visits++; return old; } });
	const received = envelope(id, "completed", "Final evidence").replace("\n<output>", "\n\n<output>");
	const wait = waitResult([{ id, type: "task", status: "completed", resultText: received, errorText: "Late diagnostic" }]);
	event(wait);
	event(wait);
	assert.equal(ingestion.retainsDelivery(id, received), true);
	assert.equal(ingestion.delivery(id, "Late diagnostic", "diagnostic")?.text, "Late diagnostic");
	assert.equal(visits, 0);
	assert.equal(subagentTranscript(before.transcript).entries.length, 512);
	assert.equal(live.length, 515);
});

test("distinct task output and schema diagnostics do not suppress structured data", () => {
	const data = { value: 2 };
	const structured = { source: "caller", mode: "strict", status: "invalid", data, error: "Invalid result" };
	const output = 'Explanation followed by JSON: {"value":2}';
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	f.event(waitResult([{ id: "Worker", type: "task", status: "failed", resultText: output, errorText: JSON.stringify(data), structured }]));
	const transcript = subagentTranscript(f.ingestion.states.get("Worker")?.transcript);
	assert.deepEqual(transcript.entries.filter(entry => entry.kind === "delivery").map(entry => entry.text), [output, JSON.stringify(data), structured.error]);
	assert.deepEqual([...subagentStructuredDeliveryTexts(transcript).values()], [JSON.stringify(data, null, 2)]);
});

test("a task preview is not proof of complete structured output", () => {
	const data = { value: 2 };
	const structured = { source: "caller", mode: "strict", status: "valid", data };
	const resultText = [
		'<task-result id="Worker" agent="task" status="completed" duration="1s">',
		'<preview full-output="agent://Worker">', JSON.stringify(data), "</preview>", "</task-result>",
	].join("\n");
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	f.event(waitResult([{ id: "Worker", type: "task", status: "completed", resultText, structured }]));
	assert.equal(f.ingestion.retainsDelivery("Worker", resultText), false);
	const transcript = subagentTranscript(f.ingestion.states.get("Worker")?.transcript);
	assert.deepEqual([...subagentStructuredDeliveryTexts(transcript).values()], [JSON.stringify(data, null, 2)]);
});

test("native task previews preserve roles and confirm matching delivery in place", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	const preview = [
		'<task-result id="Worker" agent="task" status="completed" model="pi/test" fallback="true" duration="1s">',
		"<error>same text</error>", '<preview full-output="agent://Worker">', "same text", "</preview>", "</task-result>",
	].join("\n");
	f.event(waitResult([{ id: "Worker", type: "task", status: "completed", resultText: preview }]));
	let entries = subagentTranscript(f.ingestion.states.get("Worker")?.transcript).entries.filter(entry => entry.kind === "delivery");
	assert.deepEqual(entries.map(entry => [entry.text, entry.deliveryRole, entry.completeOutput, entry.fullOutput]), [
		["same text", "preview", undefined, "agent://Worker"], ["same text", "diagnostic", undefined, undefined], [preview, "raw", undefined, undefined],
	]);
	const final = ['<task-result id="Worker" agent="task" status="completed" model="pi/test" fallback="true" duration="2s">', "<error>same text</error>", "<output>", "same text", "</output>", "</task-result>"].join("\n");
	f.event(waitResult([{ id: "Worker", type: "task", status: "completed", resultText: final }]));
	entries = subagentTranscript(f.ingestion.states.get("Worker")?.transcript).entries.filter(entry => entry.kind === "delivery");
	assert.deepEqual(entries.map(entry => [entry.text, entry.deliveryRole, entry.completeOutput]), [
		["same text", undefined, true], ["same text", "diagnostic", undefined], [preview, "raw", undefined], [final, "raw", undefined],
	]);
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).preview, undefined);
	assert.equal(f.ingestion.delivery("Worker", "same text")?.completeOutput, true);
	assert.equal(f.ingestion.delivery("Worker", "same text", "diagnostic")?.deliveryRole, "diagnostic");
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).fullOutput, undefined);
	assert.equal(f.ingestion.retainsDelivery("Worker", preview), false);
});

test("complete task envelopes retain delivery ownership when diagnostics differ from output", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	const resultText = [
		'<task-result id="Worker" agent="task" status="completed" duration="1s">',
		"<abort-reason>Stopped after partial work</abort-reason>", "<output>", "Useful result", "</output>", "</task-result>",
	].join("\n");
	f.event(waitResult([{ id: "Worker", type: "task", status: "completed", resultText }]));
	assert.equal(f.ingestion.delivery("Worker", "Useful result")?.completeOutput, true);
	assert.equal(f.ingestion.delivery("Worker", "Stopped after partial work", "diagnostic")?.deliveryRole, "diagnostic");
	assert.equal(f.ingestion.retainsDelivery("Worker", resultText), true);
	const newer = ['<task-result id="Worker" agent="task" status="completed" duration="2s">', "<output>", "New result", "</output>", "</task-result>"].join("\n");
	f.event(waitResult([{ id: "Worker", type: "task", status: "completed", resultText: newer }]));
	assert.equal(f.ingestion.retainsDelivery("Worker", resultText), true);
});

test("wait progress updates use the same ingestion route as terminal results", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "started"));
	const ended = waitResult([{ id: "Worker", type: "task", status: "failed", errorText: "Early diagnostic" }]);
	f.event({ type: "tool_execution_update", toolCallId: "wait-call", toolName: "wait", partialResult: ended.result });
	assert.equal((f.ingestion.states.get("Worker")?.result as Record<string, unknown>).output, "Early diagnostic");
	assert.equal(subagentStatus(f.ingestion.states.get("Worker")!), "failed");
});

test("deferred deliveries beyond the old queue limit retain every ID and distinct output", () => {
	const f = fixture();
	const jobs = Array.from({ length: 300 }, (_, index) => ({ id: `job-${index}`, agentUrlId: `Worker-${index}`, type: "task", status: "failed", resultText: `output ${index}`, errorText: `diagnostic ${index}` }));
	f.event(waitResult(jobs));
	f.event(waitResult([{ ...jobs[0], resultText: "later partial output", errorText: "later diagnostic" }]));
	assert.equal(f.ingestion.states.size, 0);
	for (const job of jobs) f.event(lifecycle(job.agentUrlId, "started"));
	assert.equal(f.ingestion.states.size, 300);
	assert.equal((f.ingestion.states.get("Worker-299")?.result as Record<string, unknown>).output, "output 299");
	const transcript = f.ingestion.states.get("Worker-0")?.transcript as { entries: { text?: string }[] };
	assert.deepEqual(transcript.entries.map(entry => entry.text), ["output 0", "diagnostic 0", "later partial output", "later diagnostic"]);
});

test("device-dispatched task and wait results retain original ID ownership and failure output", () => {
	const f = fixture();
	f.event({ type: "tool_execution_update", toolCallId: "device-spawn", toolName: "write", partialResult: { details: { xdev: { tool: "task", mode: "execute", inner: { progress: [{ id: "Nested.Worker", agent: "task", status: "running" }] } } } } });
	f.event(lifecycle("Nested.Worker", "aborted"));
	const data = { complete: "value", diagnostics: ["full structured failure"] };
	f.event({ type: "tool_execution_end", toolCallId: "device-wait", toolName: "write", result: { details: { xdev: { tool: "wait", mode: "execute", inner: { op: "wait", jobs: [{ type: "task", id: "job-1", agentUrlId: "Nested.Worker", status: "completed", resultText: "useful output", errorText: "late stderr", structured: { status: "valid", data } }] } } } } });
	const state = f.ingestion.states.get("Nested.Worker")!;
	assert.equal(state.parentToolCallId, "device-spawn");
	assert.equal(subagentStatus(state), "aborted");
	assert.deepEqual(state.result, { output: "useful output", stderr: "late stderr", structuredOutput: { status: "valid", data } });
});

test("async batch bodies correlate by job markers even when metadata order differs", () => {
	const f = fixture();
	for (const id of ["A", "B"]) f.event(lifecycle(id, "started"));
	f.ingestion.message({ role: "custom", customType: "async-result", content: ["<system-notice>", "completed jobs", "── Job job-B (same label) ──", envelope("B", "completed", "B output"), "── Job job-A (same label) ──", envelope("A", "completed", "A output"), "</system-notice>"].join("\n"), details: { jobs: [{ type: "task", jobId: "job-A", agentId: "A", status: "completed" }, { type: "task", jobId: "job-B", agentId: "B", status: "completed" }] } });
	assert.equal((f.ingestion.states.get("A")?.result as Record<string, unknown>).output, "A output");
	assert.equal((f.ingestion.states.get("B")?.result as Record<string, unknown>).output, "B output");
});

test("task envelopes preserve merge summaries and unknown fields on the original owner", () => {
	const f = fixture();
	f.event(lifecycle("Worker", "failed"));
	const rawEnvelope = ['<task-result id="Worker" agent="task" status="merge failed" duration="1s">', '<merge-summary>Conflicting file diagnostics</merge-summary>', '<future-field>complete future detail</future-field>', '<output>', 'partial useful output', '</output>', '</task-result>'].join("\n");
	f.event(waitResult([{ type: "task", id: "job", agentUrlId: "Worker", status: "failed", resultText: rawEnvelope }]));
	const state = f.ingestion.states.get("Worker")!;
	assert.equal(subagentStatus(state), "failed");
	assert.deepEqual(state.result, { output: "partial useful output", mergeSummary: "Conflicting file diagnostics", rawEnvelope });
	const entries = subagentTranscript(state.transcript).entries;
	assert.ok(entries.some(entry => entry.text === "Conflicting file diagnostics"));
	assert.ok(entries.some(entry => entry.text === rawEnvelope));
});

test("older child pages retain evidence without replacing current assignment, timing, or running tools", () => {
	const { ingestion } = fixture();
	const id = "Worker";
	const tool = { id: "tool:run", kind: "tool", toolName: "bash" };
	ingestion.snapshot({ type: "subagent_progress", payload: {
		id, progress: { status: "running", durationMs: 10_000, assignment: "Current assignment" },
		transcript: { entries: [{ ...tool, done: false, args: { command: "current" }, result: { content: "current output" } }] },
	} });
	const earlier = { type: "subagent_progress", payload: {
		id, progress: { status: "failed", durationMs: 2_000, assignment: "Earlier assignment" },
		result: { error: "Earlier failure" }, transcript: { entries: [
			{ id: "message:user:earlier", kind: "message", done: true, message: { role: "user", content: "Earlier prompt" } },
			{ ...tool, done: true, isError: true, args: { command: "earlier" }, result: { content: "Earlier tool output" } },
		] },
	} };
	ingestion.snapshot(earlier, true);
	ingestion.snapshot(earlier, true);
	const state = ingestion.states.get(id)!;
	assert.equal(subagentStatus(state), "running");
	assert.deepEqual(state.progress, { status: "running", durationMs: 10_000, assignment: "Current assignment" });
	const entries = subagentTranscript(state.transcript).entries;
	assert.equal(entries.filter(entry => entry.message?.content === "Earlier prompt").length, 1);
	assert.equal(entries.filter(entry => entry.text === "Earlier failure").length, 1);
	const running = entries.find(entry => entry.id === tool.id)!;
	assert.equal(running.done, false);
	assert.deepEqual(running.args, { command: "current" });
	assert.equal(running.result?.content, "current output");
	assert.deepEqual(running.priorOutputs, ["Earlier tool output"]);
});
