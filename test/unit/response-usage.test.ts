// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { TranscriptResponses } from "../../src/shared/response-transcripts";
import { responseUsage, summarizeResponseUsage } from "../../src/shared/response-usage";

function message(input = 100, cacheRead = 0, cacheWrite = 0, rate = 0.01) {
	return { role: "assistant", provider: "provider", model: "model", timestamp: 42, content: [{ type: "text", text: "same answer" }], usage: { input, output: 10, cacheRead, cacheWrite, totalTokens: 999999, cost: { input: input * rate, output: 900, cacheRead: cacheRead * rate * 0.1, cacheWrite: cacheWrite * rate * 1.25, total: 9999 } } };
}

function entry(id: string, value: unknown = message()) {
	return JSON.stringify({ type: "message", id, timestamp: "2026-01-01T00:00:00Z", message: value });
}

test("response percentages use disjoint input buckets and weighted costs, excluding output", () => {
	const first = responseUsage(message(100, 800, 100));
	const second = responseUsage({ ...message(100, 0, 0, 0.1), provider: "other", model: "expensive" });
	const summary = summarizeResponseUsage([first, second]);
	assert.equal(summary.responseCount, 2);
	assert.equal(summary.missingUsageResponses, 0);
	assert.deepEqual(summary.latest, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cacheReadPercent: 0, cacheWritePercent: 0, cacheSavingsPercent: 0 });
	assert.equal(summary.totals.cacheReadPercent, 800 / 1100 * 100);
	assert.equal(summary.totals.cacheWritePercent, 100 / 1100 * 100);
	assert.equal(summary.totals.cacheSavingsPercent, (20 - 13.05) / 20 * 100);
	assert.equal(summarizeResponseUsage([responseUsage(message(100, 0, 100))]).totals.cacheSavingsPercent, -12.5);
});

test("unknown buckets propagate per field while known zero and missing-response counts survive", () => {
	const partial = responseUsage({ usage: { input: 0, output: 0, cacheRead: null } });
	const summary = summarizeResponseUsage([responseUsage(message()), partial, responseUsage({})]);
	assert.equal(summary.missingUsageResponses, 2);
	assert.equal(summary.totals.input, null);
	assert.equal(summary.totals.output, null);
	assert.equal(summary.totals.cacheRead, null);
	assert.equal(summary.totals.cacheWritePercent, null);
	assert.equal(summary.totals.cacheSavingsPercent, null);
	assert.equal(partial.input, 0);
	assert.equal(partial.cacheWrite, null);
	const zeros = summarizeResponseUsage([responseUsage(message(0, 0, 0))]);
	assert.equal(zeros.missingUsageResponses, 0);
	assert.equal(zeros.totals.input, 0);
	assert.equal(zeros.totals.cacheReadPercent, null);
	assert.equal(zeros.totals.cacheWritePercent, null);
	assert.equal(zeros.totals.cacheSavingsPercent, null);
	assert.equal(summarizeResponseUsage([]).latest, undefined);
	assert.equal(summarizeResponseUsage([responseUsage({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })]).totals.cacheSavingsPercent, null);
});

test("missing one bucket does not erase other known totals or infer tokens from totalTokens", () => {
	const summary = summarizeResponseUsage([responseUsage(message()), responseUsage({ usage: { input: 0, output: 0, cacheRead: 0, totalTokens: 500 } })]);
	assert.equal(summary.totals.input, 100);
	assert.equal(summary.totals.output, 10);
	assert.equal(summary.totals.cacheRead, 0);
	assert.equal(summary.totals.cacheWrite, null);
	assert.equal(summary.missingUsageResponses, 1);
});

test("fully cached pricing needs matching model evidence and ignores contaminated input prices", () => {
	const cached = message(0, 1000, 0);
	const model = { provider: "provider", id: "model", cost: { input: 10000 } };
	assert.equal(summarizeResponseUsage([responseUsage(cached)]).totals.cacheSavingsPercent, null);
	assert.equal(summarizeResponseUsage([responseUsage(cached, model)]).totals.cacheSavingsPercent, 90);
	assert.equal(summarizeResponseUsage([responseUsage(cached, { ...model, provider: "different" })]).totals.cacheSavingsPercent, null);
	assert.equal(summarizeResponseUsage([responseUsage(cached, { ...model, id: "different" })]).totals.cacheSavingsPercent, null);
	assert.equal(summarizeResponseUsage([responseUsage({ ...message(), usage: { ...message().usage, orchestration: { input: 20 } } })]).totals.cacheSavingsPercent, null);
	assert.equal(summarizeResponseUsage([responseUsage({ ...message(), usage: { ...message().usage, cost: { ...message().usage.cost, cacheRead: undefined } } })]).totals.cacheSavingsPercent, null);
});

test("canonical root responses survive append, reload, copied forks and archives without amount-based dedupe", async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-response-usage-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "root.jsonl");
	const fork = path.join(dir, "fork.jsonl");
	const header = JSON.stringify({ type: "session", id: "root", cwd: "/work" });
	const first = entry("first");
	fs.writeFileSync(root, [header, first, JSON.stringify({ type: "model_usage", usage: message().usage }), ""].join("\n"));
	fs.mkdirSync(root.slice(0, -".jsonl".length));
	fs.writeFileSync(path.join(root.slice(0, -".jsonl".length), "Worker.jsonl"), [header, entry("worker"), ""].join("\n"));
	const reader = new TranscriptResponses();
	assert.equal((await reader.summary([root])).responseCount, 1);
	// Same timestamp, model, amount and full message, but a different durable response ID.
	fs.appendFileSync(root, [entry("second"), first, entry("missing", { role: "assistant" }), ""].join("\n"));
	const appended = await reader.summary([root]);
	assert.equal(appended.responseCount, 3);
	assert.equal(appended.missingUsageResponses, 1);
	assert.equal(appended.totals.input, null);
	assert.deepEqual(await new TranscriptResponses().summary([root]), appended);
	fs.writeFileSync(fork, [header, first, entry("second"), entry("third", message(5, 10, 0)), ""].join("\n"));
	const branched = await reader.summary([root, fork, root]);
	assert.equal(branched.responseCount, 4);
	assert.equal(branched.latest?.input, 5);
	assert.deepEqual(await reader.summary([root, fork]), branched);
	fs.writeFileSync(`${root}.gz`, gzipSync(fs.readFileSync(root)));
	fs.unlinkSync(root);
	assert.deepEqual(await new TranscriptResponses().summary([`${root}.gz`, fork]), branched);
});

test("missing root files make observed counts partial and recovery restores complete totals", async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-response-coverage-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "root.jsonl");
	const missing = path.join(dir, "missing.jsonl");
	fs.writeFileSync(root, [entry("known"), entry("unknown", { role: "assistant" }), ""].join("\n"));
	const reader = new TranscriptResponses();
	const partial = await reader.summary([root, missing, missing]);
	assert.equal(partial.coverage, "partial");
	assert.equal(partial.unavailableFiles, 1);
	assert.equal(partial.responseCount, 2);
	assert.equal(partial.missingUsageResponses, 1);
	assert.ok(Object.values(partial.totals).every(value => value === null));
	assert.equal(partial.latest, undefined);
	const unavailable = await reader.summary([missing]);
	assert.equal(unavailable.coverage, "unavailable");
	assert.equal(unavailable.unavailableFiles, 1);
	assert.equal(unavailable.responseCount, 0);
	assert.ok(Object.values(unavailable.totals).every(value => value === null));
	assert.equal(unavailable.latest, undefined);
	fs.writeFileSync(missing, [entry("restored", message(7)), ""].join("\n"));
	const restored = await reader.summary([root, missing]);
	assert.equal(restored.coverage, "complete");
	assert.equal(restored.unavailableFiles, 0);
	assert.equal(restored.responseCount, 3);
	assert.equal(restored.latest?.input, 7);
	assert.equal((await reader.summary([missing])).totals.input, 7);
});

test("cached corrupt archives and read errors invalidate coverage and recover without stale responses", async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-response-read-error-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	for (const archived of [false, true]) {
		const file = path.join(dir, archived ? "root.jsonl.gz" : "root.jsonl");
		const original = [entry("original"), ""].join("\n");
		fs.writeFileSync(file, archived ? gzipSync(original) : original);
		const reader = new TranscriptResponses();
		assert.equal((await reader.summary([file])).totals.input, 100);
		if (archived) fs.writeFileSync(file, ["corrupt gzip", ""].join("\n"));
		else {
			fs.unlinkSync(file);
			fs.mkdirSync(file); // stat succeeds; reading a directory deterministically fails.
		}
		for (let attempt = 0; attempt < 2; attempt++) {
			const failed = await reader.summary([file]);
			assert.equal(failed.coverage, "unavailable");
			assert.equal(failed.unavailableFiles, 1);
			assert.equal(failed.responseCount, 0);
			assert.ok(Object.values(failed.totals).every(value => value === null));
			assert.equal(failed.latest, undefined);
		}
		if (!archived) fs.rmdirSync(file);
		const replacement = [entry("restored-one", message(7)), entry("restored-two", message(11)), ""].join("\n");
		fs.writeFileSync(file, archived ? gzipSync(replacement) : replacement);
		const restored = await reader.summary([file]);
		assert.equal(restored.coverage, "complete");
		assert.equal(restored.unavailableFiles, 0);
		assert.equal(restored.responseCount, 2);
		assert.equal(restored.totals.input, 18);
		assert.equal(restored.latest?.input, 11);
		assert.deepEqual(await reader.summary([file]), restored);
	}
});

test("cached root permission loss suppresses usage and restoration recovers each response once", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-response-permissions-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "root.jsonl");
	fs.writeFileSync(root, [
		JSON.stringify({ type: "session", id: "root", cwd: "/work" }),
		entry("known", message(7)),
		JSON.stringify({ type: "message", message: message(11) }), // No durable ID: duplicate parsing cannot hide behind dedupe.
		"",
	].join("\n"));
	const originalMode = fs.statSync(root).mode;
	try {
		const reader = new TranscriptResponses();
		const original = await reader.summary([root]);
		assert.equal(original.coverage, "complete");
		assert.equal(original.responseCount, 2);
		assert.equal(original.totals.input, 18);
		assert.equal(original.latest?.input, 11);
		const before = fs.statSync(root);
		fs.chmodSync(root, 0o000);
		const unreadable = fs.statSync(root);
		assert.equal(unreadable.size, before.size);
		assert.equal(unreadable.mtimeMs, before.mtimeMs);
		assert.notEqual(unreadable.ctimeMs, before.ctimeMs);
		assert.throws(() => fs.readFileSync(root), { code: "EACCES" });
		const failed = await reader.summary([root]);
		assert.equal(failed.coverage, "unavailable");
		assert.equal(failed.unavailableFiles, 1);
		assert.equal(failed.responseCount, 0);
		assert.ok(Object.values(failed.totals).every(value => value === null));
		assert.equal(failed.latest, undefined);
		fs.chmodSync(root, originalMode);
		const restored = await reader.summary([root]);
		assert.deepEqual(restored, original);
		assert.deepEqual(await reader.summary([root]), original);
	} finally {
		fs.chmodSync(root, originalMode);
	}
});

test("complete empty root transcripts retain known zero rather than unavailable totals", async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-response-empty-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "empty.jsonl");
	fs.writeFileSync(file, [JSON.stringify({ type: "session", id: "empty" }), ""].join("\n"));
	for (const files of [[], [file]]) {
		const summary = await new TranscriptResponses().summary(files);
		assert.equal(summary.coverage, "complete");
		assert.equal(summary.unavailableFiles, 0);
		assert.equal(summary.responseCount, 0);
		assert.equal(summary.missingUsageResponses, 0);
		assert.deepEqual(summary.totals, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadPercent: null, cacheWritePercent: null, cacheSavingsPercent: null });
		assert.equal(summary.latest, undefined);
	}
});
