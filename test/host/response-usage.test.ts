// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { alive, isRecord, launch, until } from "./harness";

function usageOf(state: unknown): Record<string, unknown> {
	assert.ok(isRecord(state) && isRecord(state.responseUsage));
	return state.responseUsage;
}

test("root usage publishes from final events and reconstructs across reconnect, paging, restart and fork", async t => {
	const h = await launch(t);
	const { client, snapshot } = await h.connect();
	assert.equal(usageOf(snapshot.state).responseCount, 0);
	assert.equal(usageOf(snapshot.state).coverage, "complete");
	assert.equal(usageOf(snapshot.state).unavailableFiles, 0);
	const file = snapshot.meta.ompSessionFile;
	assert.ok(file);
	const message = { role: "assistant", provider: "fake", model: "fake-model", timestamp: 42, content: [{ type: "text", text: "accounted answer" }], usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 25, cost: { input: 1, output: 0.5, cacheRead: 0.05, cacheWrite: 0.3125, total: 1.8625 } } };
	await client.rpc({ id: "stream", type: "test_emit", frames: [{ type: "message_start", messageId: "response-one", message }, { type: "message_update", messageId: "response-one", message }] });
	assert.equal(usageOf((await h.connect("stream-snapshot")).snapshot.state).responseCount, 0, "streaming usage snapshots are not completed responses");
	const first = JSON.stringify({ type: "message", id: "durable-one", timestamp: "2026-01-01T00:00:00Z", message });
	fs.appendFileSync(file, [first, ""].join("\n"));
	const from = client.mark();
	await client.rpc({ id: "final", type: "test_emit", frames: [{ type: "message_end", messageId: "response-one", message }] });
	const published = await client.waitFor("state", value => usageOf(value.state).responseCount === 1, from);
	const expectedOne = usageOf(published.state);
	assert.equal(expectedOne.missingUsageResponses, 0);
	assert.ok(isRecord(expectedOne.latest));
	assert.equal(expectedOne.latest.cacheRead, 50);
	assert.equal(expectedOne.latest.cacheWritePercent, 25 / 175 * 100);
	await client.rpc({ id: "duplicate", type: "test_emit", frames: [{ type: "message_end", messageId: "response-one", message }] });
	assert.deepEqual(usageOf((await h.connect("duplicate-snapshot")).snapshot.state), expectedOne);
	await until(() => h.meta().cost === 1.8625, "canonical broad cost");

	const free = { ...message, timestamp: 43, usage: { input: 7, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
	fs.appendFileSync(file, [JSON.stringify({ type: "message", id: "durable-free", timestamp: "2026-01-01T00:00:01Z", message: free }), ""].join("\n"));
	const freeFrom = client.mark();
	await client.rpc({ id: "free", type: "test_emit", frames: [{ type: "message_end", messageId: "response-free", message: free }] });
	const two = usageOf((await client.waitFor("state", value => usageOf(value.state).responseCount === 2, freeFrom)).state);
	assert.ok(isRecord(two.latest));
	assert.equal(two.latest.output, 0);
	assert.equal(two.latest.cacheSavingsPercent, null);
	assert.equal(h.meta().cost, 1.8625, "a free response publishes usage without changing broad cost");
	await client.close();
	const reconnected = await h.connect("reconnect");
	assert.deepEqual(usageOf(reconnected.snapshot.state), two);
	reconnected.client.send({ t: "stop" });
	await until(() => !alive(h.meta().pid), "host exit");
	fs.appendFileSync(file, [...Array.from({ length: 205 }, (_, index) => JSON.stringify({ type: "message", id: `user-${index}`, message: { role: "user", content: `history ${index}` } })), ""].join("\n"));
	await h.start();
	const restarted = await h.connect("reconstructed");
	assert.deepEqual(usageOf(restarted.snapshot.state), two);
	assert.ok(h.fakeCommands("get_messages_page").length >= 4, "restart paginates history without recounting responses");

	const fork = path.join(h.sessions, "fork.jsonl");
	const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
	fs.writeFileSync(fork, [JSON.stringify({ type: "session", version: 3, id: "fork-root", cwd: h.cwd, parentSession: file }), ...lines.filter(line => JSON.parse(line).type !== "session"), JSON.stringify({ type: "message", id: "durable-fork-answer", timestamp: "2026-01-01T00:00:02Z", message }), ""].join("\n"));
	const switchFrom = restarted.client.mark();
	await restarted.client.rpc({ id: "switch-fork", type: "switch_session", sessionPath: fork });
	const forked = usageOf((await restarted.client.waitFor("state", value => usageOf(value.state).responseCount === 3, switchFrom)).state);
	assert.equal(forked.missingUsageResponses, 0);
	assert.ok(isRecord(forked.totals));
	assert.equal(forked.totals.input, 207, "copied fork records count once, distinct IDs with identical usage count separately");
	assert.deepEqual(usageOf((await h.connect("fork-snapshot")).snapshot.state), forked);
	await until(() => h.meta().cost === 3.725, "broad fork cost counts both paid calls and no copied calls twice");

	// Mapped ancestry may disappear after a successful cached read; snapshots must not claim totals.
	const rootText = fs.readFileSync(file);
	const forkText = fs.readFileSync(fork);
	fs.unlinkSync(file);
	const partialFrom = restarted.client.mark();
	await restarted.client.rpc({ id: "missing-ancestor", type: "test_emit", frames: [{ type: "message_end", messageId: "coverage", message }] });
	const partial = usageOf((await restarted.client.waitFor("state", value => usageOf(value.state).coverage === "partial", partialFrom)).state);
	assert.equal(partial.unavailableFiles, 1);
	assert.equal(partial.responseCount, 3, "counts describe only readable observed responses");
	assert.ok(isRecord(partial.totals) && Object.values(partial.totals).every(value => value === null));
	assert.equal(partial.latest, undefined);
	assert.deepEqual(usageOf((await h.connect("partial-coverage-snapshot")).snapshot.state), partial);
	fs.unlinkSync(fork);
	const unavailableFrom = restarted.client.mark();
	await restarted.client.rpc({ id: "missing-all", type: "test_emit", frames: [{ type: "message_end", messageId: "coverage", message }] });
	const unavailable = usageOf((await restarted.client.waitFor("state", value => usageOf(value.state).coverage === "unavailable", unavailableFrom)).state);
	assert.equal(unavailable.unavailableFiles, 2);
	assert.equal(unavailable.responseCount, 0);
	assert.ok(isRecord(unavailable.totals) && Object.values(unavailable.totals).every(value => value === null));
	assert.equal(unavailable.latest, undefined);
	fs.writeFileSync(file, rootText);
	fs.writeFileSync(fork, forkText);
	const restoredFrom = restarted.client.mark();
	await restarted.client.rpc({ id: "restored-coverage", type: "test_emit", frames: [{ type: "message_end", messageId: "coverage", message }] });
	const restored = usageOf((await restarted.client.waitFor("state", value => usageOf(value.state).coverage === "complete", restoredFrom)).state);
	assert.deepEqual(restored, forked);
});
