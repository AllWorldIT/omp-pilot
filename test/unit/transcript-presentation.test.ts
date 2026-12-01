// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { render } from "@oh-my-pi/pi-utils/prompt";
import { assistantPhase, canonicalJson, completeTaskEnvelopeOutput, equivalentEvalOutput, outputAvailability, projectEvalOutput, projectServerTool, projectWaitOutput, readableFields, record, waitPollIdentity } from "../../src/shared/transcript-presentation";

test("server evidence hides only known schema bookkeeping and never mutates diagnostics", () => {
	const value = { type: "anthropicServerTool", block: { type: "web_search_tool_result", content: [{ type: "web_search_result", title: "Exact  title\t", url: "https://example.test", encrypted_content: "OPAQUE", unknown: { encrypted_content: "meaningful unknown-schema field" } }, { type: "web_search_tool_result_error", error_code: "rate_limit" }], future: "retained" } };
	const before = JSON.stringify(value);
	const projected = projectServerTool(value)!;
	const text = JSON.stringify(projected.evidence);
	assert.match(projected.label, /Provider server-tool evidence/);
	assert.ok(text.includes("Exact  title\\t") && text.includes("rate_limit") && text.includes("retained"));
	assert.ok(text.includes("meaningful unknown-schema field"));
	assert.ok(!text.includes("OPAQUE"));
	assert.equal(JSON.stringify(value), before);
	assert.equal(projectServerTool({ type: "toolCall", name: "web_search" }), undefined);
});

describe("explicit phases and readable field classification", () => {
	test("uses explicit phases rather than prose or stop reasons", () => {
		assert.equal(assistantPhase({ phase: "commentary", channel: "final" }), "commentary");
		assert.equal(assistantPhase({ channel: "final_answer" }), "final");
		assert.equal(assistantPhase({ role: "assistant", stopReason: "stop", content: "Final answer" }), "assistant");
		assert.equal(assistantPhase({ role: "assistant", content: [{ type: "toolCall", name: "bash" }] }), "assistant");
		assert.equal(assistantPhase(null), "assistant");
	});

	test("reads native versioned text phases and leaves mixed or opaque metadata neutral", () => {
		const commentary = { type: "text", text: "Working", textSignature: JSON.stringify({ v: 1, id: "one", phase: "commentary" }) };
		const final = { type: "text", text: "Done", textSignature: JSON.stringify({ v: 1, id: "two", phase: "final_answer" }) };
		assert.equal(assistantPhase(commentary), "commentary");
		assert.equal(assistantPhase({ content: [final] }), "final");
		assert.equal(assistantPhase({ content: [commentary, final] }), "assistant");
		assert.equal(assistantPhase({ phase: "final", content: [commentary] }), "final");
		assert.equal(assistantPhase({ type: "text", textSignature: "opaque-final_answer" }), "assistant");
		assert.equal(assistantPhase({ type: "text", textSignature: JSON.stringify({ v: 2, id: "two", phase: "final_answer" }) }), "assistant");
		assert.equal(assistantPhase({ type: "thinking", thinkingSignature: final.textSignature }), "assistant");
	});

	test("retains unknown meaningful values by reference without exposing known replay payloads", () => {
		const future = { diagnostic: "new output", nested: ["complete"] };
		const value = { content: "shown elsewhere", future, falseValue: false, zero: 0, empty: "", providerPayload: { records: ["opaque"] }, thinkingSignature: "encrypted", usage: { tokens: 100 }, toString: "meaningful own key" };
		const fields = readableFields(value, ["content"]);
		assert.deepEqual(fields, { future, falseValue: false, zero: 0, empty: "", toString: "meaningful own key" });
		assert.equal(fields.future, future);
		assert.equal(record(value), value);
		assert.equal(record([]), undefined);
		assert.equal(record(null), undefined);
	});
});

describe("native output availability", () => {
	test("distinguishes explicit partial captures without inventing completeness from absent flags", () => {
		const source = { type: "path", value: "/project/output.log" };
		const truncation = { direction: "tail", truncatedBy: "bytes", totalLines: 50, totalBytes: 5000, outputLines: 2, outputBytes: 200, artifactId: "full", artifactElidedBytes: 100 };
		const meta = { source, truncation };
		const withoutTruncation = outputAvailability({ meta: { source } });
		assert.equal(withoutTruncation.status, "unknown");
		assert.deepEqual(withoutTruncation.facts, []);
		const availability = outputAvailability({ meta });
		assert.equal(availability.status, "partial");
		assert.equal(availability.meta, meta);
		assert.equal(availability.source, source);
		assert.equal(availability.facts[0].kind, "truncation");
		assert.equal(availability.facts[0].value, truncation);
		assert.equal(outputAvailability(undefined).status, "unknown");
	});

	test("references dispatched minimization, limits, source pages, and capture failures independently", () => {
		const minimized = { filter: "chain", inputBytes: 5000, outputBytes: 200, artifactId: "raw" };
		const source = { type: "report", value: "reports://capture" };
		const limits = { columnTruncated: { maxColumn: 80, artifactId: "raw" } };
		const meta = { minimized, source, limits, pagedSource: true, artifactError: "write" };
		assert.equal(outputAvailability({ meta: { minimized } }).status, "transformed");
		const availability = outputAvailability({ xdev: { inner: { meta } } });
		assert.equal(availability.status, "partial");
		assert.equal(availability.meta, meta);
		assert.equal(availability.source, source);
		assert.deepEqual(availability.facts.map(fact => fact.kind), ["minimized", "artifactError", "limits", "pagedSource"]);
		assert.equal(availability.facts[0].value, minimized);
		assert.equal(availability.facts[2].value, limits);
	});
});

describe("documented native eval duplicate projections", () => {
	test("replaces only ordered schema view spans and keeps whitespace and evidence references", () => {
		const entry = { text: "same", view: { kind: "json", value: { count: 1 } } };
		const unmatched = { text: "missing", view: { kind: "markdown", text: "not printed" } };
		const cell = { index: 0, code: "print(data)", output: "  same\nsame\n", status: "complete", views: [entry, unmatched] };
		const projection = projectEvalOutput({ cells: [cell] })![0];
		assert.equal(projection.cell, cell);
		assert.deepEqual(projection.parts.map(part => [part.kind, part.start, part.end]), [["text", 0, 2], ["view", 2, 6], ["text", 6, 12]]);
		const view = projection.parts[1];
		assert.equal(view.kind === "view" && view.entry, entry);
		assert.equal(projection.parts[2].source.output, cell.output);
		assert.equal(projectEvalOutput({ cells: [{ output: "unknown schema" }] }), undefined);
	});

	test("does not replace malformed or unknown future view schemas", () => {
		const cell = { index: 0, code: "print(data)", output: "same", status: "complete", views: [{ text: "same", view: { kind: "json", value: 1, futureDiagnostic: "keep" } }] };
		assert.deepEqual(projectEvalOutput({ cells: [cell] })![0].parts, [{ kind: "text", source: cell, start: 0, end: 4 }]);
	});

	test("rejects malformed eval status values instead of coercing them into native statuses", () => {
		for (const status of [["complete"], { toString: () => "complete" }, null, 1]) {
			const details = { cells: [{ index: 0, code: "print(1)", output: "1", status }] };
			assert.equal(projectEvalOutput(details), undefined);
			assert.equal(equivalentEvalOutput([{ type: "text", text: "1" }], details), false);
		}
	});

	test("recognizes exact native aggregates but not distinct corrections or extra evidence", () => {
		const cells = [{ index: 0, code: "first()", output: "same", status: "complete" }, { index: 1, code: "second()", output: "same", status: "error", exitCode: 7 }];
		const details = { cells, notice: "Runtime notice" };
		const content = [{ type: "text", text: "Runtime notice\n\nsame\n\nsame\n\nCommand exited with code 7" }];
		assert.equal(equivalentEvalOutput(content, details), true);
		assert.equal(equivalentEvalOutput([{ ...content[0], text: `${content[0].text}\nlate failure` }], details), false);
		assert.equal(equivalentEvalOutput([{ ...content[0], futureDiagnostic: "retained" }], details), false);
		assert.equal(equivalentEvalOutput([...content, { type: "image", data: "complete" }], details), false);
		assert.equal(equivalentEvalOutput(content, { cells: [{ ...cells[0], status: "running" }] }), false);
	});

	test("canonicalizes only bounded JSON without executing getters or toJSON", () => {
		assert.equal(canonicalJson({ z: [1, false], a: { y: "x", b: null } }), canonicalJson({ a: { b: null, y: "x" }, z: [1, false] }));
		assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		assert.equal(canonicalJson(cyclic), undefined);
		assert.equal(canonicalJson({ get secret() { throw new Error("must not execute"); } }), undefined);
		assert.equal(canonicalJson({ toJSON() { throw new Error("must not execute"); } }), undefined);
		assert.equal(canonicalJson({ value: BigInt(1) }), undefined);
		assert.equal(canonicalJson("x".repeat(33000)), undefined);
	});
});

describe("native wait delivery projection", () => {
	test("identifies exact job delivery spans and preserves repeated calls and appended diagnostics", () => {
		const first = { id: "job-one", type: "task", status: "completed", label: "First", agentUrlId: "owner-one", resultText: "same output", futureDiagnostic: { retained: true } };
		const second = { id: "job-two", type: "task", status: "failed", label: "Second", agentUrlId: "owner-two", resultText: "same output", errorText: "failed command" };
		const source = { type: "text", text: ["## Completed (2)", "", "### job-one [task] — completed", "Label: First", "Agent: agent://owner-one, history://owner-one", "Delivery: delivered directly to wait.", "```", "same output", "```", "", "### job-two [task] — failed", "Label: Second", "Agent: history://owner-two", "Delivery: already delivered or recovered.", "```", "same output", "```", "Error: failed command", "", "Late diagnostic: preserve me"].join("\n") };
		const parts = projectWaitOutput([source], { op: "wait", jobs: [first, second] })!;
		const deliveries = parts.filter(part => part.kind === "job");
		assert.equal(deliveries.length, 2);
		assert.equal(deliveries[0].job, first);
		assert.equal(deliveries[1].job, second);
		assert.equal(deliveries[0].source, source);
		assert.equal(source.text.slice(deliveries[0].start, deliveries[0].end), ["```", "same output", "```"].join("\n"));
		const retained = parts.filter(part => part.kind === "text").map(part => source.text.slice(part.start, part.end)).join("");
		assert.match(retained, /Error: failed command/);
		assert.match(retained, /Late diagnostic: preserve me/);
		assert.equal(deliveries[0].job.futureDiagnostic, first.futureDiagnostic);
		assert.equal(parts.map(part => source.text.slice(part.start, part.end)).join(""), source.text);
	});

	test("retains non-equivalent reports and arbitrary matching prose verbatim", () => {
		const job = { id: "one", type: "task", status: "completed", label: "Work", resultText: "same output" };
		for (const text of ["same output", ["### one [task] — completed", "Label: Work", "Delivery: delivered directly to wait.", "```", "same output", "```"].join("\n"), ["## Completed (1)", "", "### one [task] — completed", "Label: Work", "Delivery: delivered directly to wait.", "```", "corrected output", "```"].join("\n")]) {
			const source = { type: "text", text };
			assert.deepEqual(projectWaitOutput([source], { op: "wait", jobs: [job] }), [{ kind: "text", source, start: 0, end: text.length }]);
		}
		assert.equal(projectWaitOutput([{ type: "image", data: "complete" }], { op: "wait", jobs: [job] }), undefined);
		assert.equal(projectWaitOutput([{ type: "text", text: "same output", diagnostic: "unknown" }], { op: "wait", jobs: [job] }), undefined);
	});
});

test("native wait projection consumes bash and eval payloads before recognizing task sections", () => {
	const task = { id: "worker", type: "task", status: "completed", label: "Real task", agentUrlId: "owner", resultText: "owned delivery" };
	const taskSection = ["### worker [task] — completed", "Label: Real task", "Agent: agent://owner, history://owner", "Delivery: delivered directly to wait.", "```", "owned delivery", "```"].join("\n");
	for (const type of ["bash", "eval"]) {
		const nested = ["nested output", taskSection, "nested footer"].join("\n");
		const process = { id: "process", type, status: "completed", label: "Process output", resultText: nested };
		const source = { type: "text", text: ["## Completed (2)", "", `### process [${type}] — completed`, "Label: Process output", "Delivery: delivered directly to wait.", "```", nested, "```", "", taskSection].join("\n") };
		const parts = projectWaitOutput([source], { op: "wait", jobs: [process, task] })!;
		const deliveries = parts.filter(part => part.kind === "job");
		assert.equal(deliveries.length, 1);
		assert.equal(deliveries[0].job, task);
		assert.ok(deliveries[0].start > source.text.indexOf("nested footer"));
		assert.equal(parts.map(part => source.text.slice(part.start, part.end)).join(""), source.text);
		const uncertain = { ...process, resultText: "different capture" };
		assert.deepEqual(projectWaitOutput([source], { op: "wait", jobs: [uncertain, task] }), [{ kind: "text", source, start: 0, end: source.text.length }]);
	}
});

test("native wait delivery projection preserves validated cancellation prefixes before completions", () => {
	const task = { id: "worker", type: "task", status: "completed", label: "Real task", resultText: "owned delivery" };
	const report = ["## Cancelled (2)", "", "- Cancelled background job stopped.", "- Background job gone is already completed.", "", "## Completed (1)", "", "### worker [task] — completed", "Label: Real task", "Delivery: delivered directly to wait.", "```", "owned delivery", "```", "", "Late cancellation diagnostic"].join("\n");
	const source = { type: "text", text: report };
	const details = { op: "wait", cancelled: [{ id: "stopped", status: "cancelled" }, { id: "gone", status: "already_completed" }], jobs: [task] };
	const parts = projectWaitOutput([source], details)!;
	const deliveries = parts.filter(part => part.kind === "job");
	assert.equal(deliveries.length, 1);
	assert.equal(deliveries[0].job, task);
	assert.equal(parts.map(part => report.slice(part.start, part.end)).join(""), report);
	const readable = parts.filter(part => part.kind === "text").map(part => report.slice(part.start, part.end)).join("");
	assert.match(readable, /Cancelled background job stopped/);
	assert.match(readable, /Late cancellation diagnostic/);
	const unvalidated = { ...source, text: report.replace("Cancelled background job stopped.", "Unknown cancellation outcome.") };
	assert.deepEqual(projectWaitOutput([unvalidated], details), [{ kind: "text", source: unvalidated, start: 0, end: unvalidated.text.length }]);
});

test("native wait poll identities ignore elapsed time only and retain changed progress and diagnostics", () => {
	const first = { id: "worker", type: "task", status: "running", label: "worker task", durationMs: 1000, requests: 1 };
	const second = { ...first, durationMs: 2000 };
	const content = (seconds: string, requests = 1) => [{ type: "text", text: ["## Still Running (1)", "", `- \`worker\` [task] — worker task — ${seconds}s · ${requests} req`].join("\n") }];
	const identity = waitPollIdentity(content("1.0"), { op: "wait", jobs: [first] });
	assert.notEqual(identity, undefined);
	assert.equal(waitPollIdentity(content("2.0"), { op: "wait", jobs: [second] }), identity);
	assert.notEqual(waitPollIdentity(content("2.0", 2), { op: "wait", jobs: [{ ...second, requests: 2 }] }), identity);
	assert.notEqual(waitPollIdentity(content("2.0"), { op: "wait", jobs: [{ ...second, futureDiagnostic: "new" }] }), identity);
	assert.notEqual(waitPollIdentity(content("2.0"), { op: "wait", jobs: [second], newDiagnostic: "new" }), identity);
	assert.equal(waitPollIdentity([{ ...content("2.0")[0], text: `${content("2.0")[0].text}\nNew failure diagnostic` }], { op: "wait", jobs: [second] }), undefined);
	assert.equal(waitPollIdentity(content("1"), { op: "wait", jobs: [first] }), undefined);
	assert.equal(waitPollIdentity(content("2.0"), { op: "wait", jobs: [{ ...second, status: "failed" }] }), undefined);
});

test("complete task envelopes prove full native output only", () => {
	const output = ["", "\t  complete output  ", "", "last line  ", "", ""].join("\n");
	// Older OMP versions leave a blank line after the header.
	const envelope = ['<task-result id="worker" agent="task" status="completed" duration="1.0s">', "", "<output>", output, "</output>", "</task-result>"].join("\n");
	assert.equal(completeTaskEnvelopeOutput(envelope, "worker"), output);
	assert.equal(completeTaskEnvelopeOutput(envelope, "other"), undefined);
	assert.equal(completeTaskEnvelopeOutput(`prefix\n${envelope}`, "worker"), undefined);
	assert.equal(completeTaskEnvelopeOutput(`${envelope}\nnew diagnostics`, "worker"), undefined);
	assert.equal(completeTaskEnvelopeOutput(envelope.replace("<output>", '<preview full-output="agent://worker">').replace("</output>", "</preview>"), "worker"), undefined);
	assert.equal(completeTaskEnvelopeOutput(envelope.replace("<output>", "<unknown>new diagnostics</unknown>\n<output>"), "worker"), undefined);
	assert.equal(completeTaskEnvelopeOutput(envelope.replace("</output>", "</output>\n<output>\nambiguous\n</output>"), "worker"), undefined);
	assert.equal(completeTaskEnvelopeOutput(envelope.replace("\n\n<output>", "\n<output>"), "worker"), output);
	assert.equal(completeTaskEnvelopeOutput(envelope.replace("\n\n<output>", "\n\n\n<output>"), "worker"), undefined);
	assert.equal(completeTaskEnvelopeOutput(envelope.replace("\n\n<output>", "\n \n<output>"), "worker"), undefined);
	const diagnostics = ['<task-result id="worker" agent="task" status="cancelled" duration="1.0s">', "", "<abort-reason>Stopped by user</abort-reason>", "<error>Command failed</error>", "<output>", output, "</output>", "<merge-summary>", "Retained edits", "</merge-summary>", "</task-result>"].join("\n");
	assert.equal(completeTaskEnvelopeOutput(diagnostics, "worker"), output);
});

test("native prompt renderer produces accepted complete task-summary envelopes", () => {
	const template = readFileSync(new URL("./prompts/tools/task-summary.md", import.meta.resolve("@oh-my-pi/pi-coding-agent")), "utf8");
	// result-summary.ts:33-35 trims upstream output; preservation of whitespace in
	// the RECEIVED body is tested separately above, not claimed for native input.
	const output = ["complete rendered output", "last line"].join("\n");
	for (const diagnostic of [
		{ status: "completed", sections: [] },
		{ status: "cancelled", abortReason: "Stopped by user", sections: ["<abort-reason>Stopped by user</abort-reason>"] },
		{ status: "failed (exit 1)", error: "Command failed", sections: ["<error>Command failed</error>"] },
		{ status: "merge failed", mergeSummary: "Retained edits", sections: ["<merge-summary>", "Retained edits", "</merge-summary>"] },
	]) {
		const envelope = render(template, { id: "worker", agentName: "task", duration: "1.0s", preview: output, truncated: false, ...diagnostic });
		const beforeOutput = diagnostic.mergeSummary ? [] : diagnostic.sections;
		const afterOutput = diagnostic.mergeSummary ? diagnostic.sections : [];
		assert.equal(envelope, [`<task-result id="worker" agent="task" status="${diagnostic.status}" duration="1.0s">`, ...beforeOutput, "<output>", output, "</output>", ...afterOutput, "</task-result>"].join("\n"));
		assert.equal(completeTaskEnvelopeOutput(envelope, "worker"), output);
	}
	const withModelEvidence = render(template, {
		id: "worker", agentName: "task", duration: "1.0s", status: "completed", model: "fallback-model", fallback: true, preview: output, truncated: false,
	});
	assert.match(withModelEvidence, / model="fallback-model" fallback="true"/);
	assert.equal(completeTaskEnvelopeOutput(withModelEvidence, "worker"), undefined);
});
