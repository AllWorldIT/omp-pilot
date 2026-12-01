// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import { HOST_PROTOCOL_VERSION } from "../../src/shared/protocol";
import { validScaleStats } from "../../src/shared/scale-stats";
import { Client, launch } from "./harness";

test("Debug scale probes report retained counts and do not themselves visit runtime history", async t => {
	const h = await launch(t);
	const { client: info } = await h.connect();
	const debug = await Client.open(h.socket);
	t.after(() => debug.close());
	debug.send({ t: "hello", client: "scale-debug", protocolVersion: HOST_PROTOCOL_VERSION, debug: true, pagedTranscript: true });
	await debug.waitFor("snapshot", m => m.meta.status !== "starting");
	const frames = [
		{ type: "tool_execution_start", toolCallId: "private-unrelated", toolName: "bash", args: { command: "private command" } },
		{ type: "tool_execution_start", toolCallId: "private-active", toolName: "bash", args: { command: "private command" } },
		{ type: "tool_execution_update", toolCallId: "private-active", toolName: "bash", partialResult: { content: [{ type: "text", text: "private result" }] } },
	];
	assert.equal((await debug.rpc({ id: "emit-scale", type: "get_test_emit", frames })).success, true);
	debug.send({ t: "scale_sample", id: 1 });
	debug.send({ t: "scale_sample", id: 2 });
	const first = await debug.waitFor("scale_sample", m => m.id === 1);
	const second = await debug.waitFor("scale_sample", m => m.id === 2);
	assert.ok(validScaleStats(first.stats), "host must only emit gauges and timings accepted by the extension");
	assert.equal(first.stats.runtimeSlots, 3);
	assert.ok((first.stats.hostEventRetentionCount ?? 0) >= frames.length);
	assert.ok(Number.isFinite(first.stats.hostEventRetentionMs));
	assert.ok((first.stats.runtimeVisited ?? Infinity) <= 1, "the first update may visit its own start, not the unrelated call");
	assert.equal(first.stats.runtimeVisited, second.stats.runtimeVisited);
	assert.equal(first.stats.hostEventRetentionCount, second.stats.hostEventRetentionCount);
	assert.equal(first.generation, second.generation);
	assert.doesNotMatch(JSON.stringify(first.stats), /private/);

	const from = info.mark();
	info.send({ t: "scale_sample", id: 3 });
	await info.rpc({ id: "scale-info-barrier", type: "get_state" });
	assert.ok(!info.msgs.slice(from).some(m => m.t === "scale_sample"));
});
