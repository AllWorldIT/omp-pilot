// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Client, Host, isRecord, launch, until } from "./harness";
import { HOST_PROTOCOL_VERSION } from "../../src/shared/protocol";

function releaseBurst(h: Host, frames: unknown[], pauseAfter?: number): void {
	const target = path.join(h.cwd, ".release-rpc-burst");
	const temporary = `${target}.tmp`;
	fs.writeFileSync(temporary, JSON.stringify({ frames, pauseAfter }));
	fs.renameSync(temporary, target);
}

const BURST_FRAME_COUNT = 3000;
const BURST_PAYLOAD_BYTES = 8192;

function mixedFrames(count: number, payloadBytes: number) {
	return Array.from({ length: count }, (_, index) => {
		const payload = `${String(index).padStart(6, "0")}${"x".repeat(payloadBytes)}`;
		return index % 2 === 0
			? { type: "tool_execution_update", toolCallId: "root-burst", toolName: "bash", partialResult: { content: [{ type: "text", text: payload }] } }
			: { type: "subagent_progress", payload: { id: "child-burst", progress: { id: "child-burst", status: "running", output: payload } } };
	});
}

async function admitBurst(h: Host, client: Client, count: number, remainingMs?: () => number): Promise<void> {
	const admitted = await client.rpc({ id: `burst-${count}`, type: "prompt", message: "rpc-burst" }, remainingMs?.());
	assert.equal(admitted.success, true);
	await until(() => h.fakeCommands("prompt").some(command => command.message === "rpc-burst"), "fake OMP admitted the gated workload", remainingMs?.());
}

test("oversized live events and checkpoint replies take priority over their Trace copies", async t => {
	const h = await launch(t);
	const name = "vscode:large-records";
	const { client } = await h.connect(name);
	const owner = `${name}/1`;
	client.send({ t: "trace", enabled: true, owner });
	const unit = "完整 output ";
	const repetitions = Math.floor(16 * 1024 * 1024 / Buffer.byteLength(unit)) + 1;
	const from = client.mark();
	const [event, emitted] = await Promise.all([
		client.event("message_end", frame => typeof frame.messageId === "string" && frame.messageId.endsWith(":large"), from, 25_000),
		client.rpc({ id: "live-large", type: "test_emit", largeContent: repetitions, persistLargeContent: true }, 25_000),
	]);
	assert.equal(emitted.success, true);
	assert.ok(isRecord(event.message) && typeof event.message.content === "string");
	assert.equal(event.message.content.length, repetitions * unit.length);
	const checkpoint = await client.rpc({ id: "large-checkpoint", type: "get_messages" }, 25_000);
	assert.equal(checkpoint.success, true);
	assert.ok(isRecord(checkpoint.data) && Array.isArray(checkpoint.data.messages));
	const row: unknown = checkpoint.data.messages.at(-1);
	assert.ok(isRecord(row) && row.content === event.message.content, "the checkpoint contains the complete live message");
	const gaps = client.msgs.slice(from).filter(message => message.t === "delivery_gap");
	assert.deepEqual(gaps.map(gap => gap.traceOwner), [owner, owner], "warn about each lost Trace copy, not a transport failure");
	assert.equal((await client.rpc({ id: "after-large", type: "get_state" })).success, true);
});

test("a Trace warning waits behind backpressured page replies and precedes resumed Trace", async t => {
	const h = await launch(t);
	const reader = await Client.open(h.socket);
	t.after(() => { reader.resume(); return reader.close(); });
	const ready = reader.waitFor("snapshot", message => message.meta.status === "idle");
	reader.send({ t: "hello", client: "paged-reader", protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript: true, debug: true });
	const { transcriptPage } = await ready;
	assert.ok(transcriptPage);
	assert.equal((await reader.rpc({ type: "test_emit", id: "populate", largeContent: 400_000 }, 25_000)).success, true);

	// Two 5.6 MB pages fit the application budget together, but leave no room for Trace.
	const from = reader.mark();
	reader.pause();
	try {
		for (const requestId of ["first", "second"]) reader.send({ t: "transcript_page", generation: transcriptPage.generation, before: null, requestId });
		reader.send({ t: "trace", enabled: true });
		reader.send({ t: "rpc", cmd: { type: "get_state", id: "while-blocked" } });
		reader.send({ t: "scale_sample", id: 8 });
		reader.send({ t: "rpc", cmd: { type: "get_state", id: "page-barrier" } });
		await until(() => h.fakeCommands("get_state").some(cmd => String(cmd.id).endsWith(":page-barrier")), "host queued the sample while the reader was paused", 25_000);
	} finally {
		reader.resume();
	}
	const sample = await reader.waitFor("scale_sample", message => message.id === 8, from, 25_000);
	assert.ok((sample.stats.socketPendingBytes ?? 0) > 8 * 1024 * 1024);
	const gap = await reader.waitFor("delivery_gap", () => true, from, 25_000);
	assert.ok(reader.msgs.indexOf(sample) < reader.msgs.indexOf(gap), "the warning did not consume application headroom");
	assert.equal(gap.traceOwner, "paged-reader");
	assert.equal((await reader.rpc({ type: "get_state", id: "after-drain" })).success, true);
	const traffic = reader.msgs.slice(from);
	assert.deepEqual(traffic.filter(message => message.t === "transcript_page").map(message => message.requestId), ["first", "second"]);
	assert.deepEqual(traffic.filter(message => message.t === "delivery_gap"), [gap]);
	assert.ok(traffic.findIndex(message => message.t === "trace") > traffic.indexOf(gap));
});

test("healthy readers receive an oversized snapshot and the following RPC response", { timeout: 90_000 }, async t => {
	const waitMs = 25_000;
	const h = await launch(t);
	const { client: source } = await h.connect("oversized-snapshot-source");
	const budget = 16 * 1024 * 1024;
	const unit = "完整 output "; // The fake's test_emit pattern uses more UTF-8 bytes than code units.
	const repetitions = Math.floor(budget / Buffer.byteLength(unit)) + 1;
	const title = "Oversized transcript ready";
	source.send({ t: "rpc", cmd: { id: "seed-large-row", type: "test_emit", largeContent: repetitions } });
	// The fake emits this title after the large frame, so the detached host can signal that it
	// indexed the row without requiring the source to read the oversized live event.
	source.send({ t: "rpc", cmd: { id: "seed-title", type: "test_emit", frames: [
		{ type: "extension_ui_request", id: "seed-title", method: "setTitle", title },
	] } });
	await source.close();
	await until(() => h.meta().title === title, "oversized row reached the host", waitMs);

	for (const pagedTranscript of [true, undefined] as const) {
		const name = pagedTranscript ? "oversized-paged" : "oversized-legacy";
		const reader = await Client.open(h.socket);
		try {
			const snapshotReady = reader.waitFor("snapshot", () => true, 0, waitMs);
			const replyReady = reader.waitFor("response", message => message.res.id === "after-snapshot", 0, waitMs);
			const probe = { t: "rpc", cmd: { id: "after-snapshot", type: "get_state" } } as const;
			reader.send({ t: "hello", client: name, protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript });
			// Paged hello writes its snapshot synchronously, so the RPC can follow immediately.
			// Legacy hello refreshes usage first and does not guarantee that order.
			if (pagedTranscript) reader.send(probe);
			const [snapshot, reply] = await Promise.all([
				snapshotReady.then(snapshot => {
					if (!pagedTranscript) reader.send(probe);
					return snapshot;
				}),
				replyReady,
			]);

			const messages = pagedTranscript ? snapshot.transcriptPage?.messages : snapshot.messages;
			assert.ok(messages, `${name} snapshot includes its transcript`);
			const row = messages.find(message => isRecord(message) && message.role === "assistant" && typeof message.content === "string" && message.content.startsWith(unit));
			assert.ok(isRecord(row) && typeof row.content === "string", `${name} snapshot includes the retained row`);
			assert.equal(row.content.length, repetitions * unit.length);
			assert.ok(Buffer.byteLength(row.content) > budget);
			// Verify every repetition without allocating a second copy of the large string.
			for (let offset = 0; offset < row.content.length; offset += unit.length) {
				if (!row.content.startsWith(unit, offset)) assert.fail(`${name} transcript differs at offset ${offset}`);
			}
			assert.ok(reader.msgs.indexOf(snapshot) < reader.msgs.indexOf(reply), `${name} snapshot precedes the RPC reply`);
			assert.equal(reply.res.command, "get_state");
			assert.equal(reply.res.success, true);
			assert.ok(!reader.msgs.some(message => message.t === "delivery_gap"), `${name} saw no delivery gap`);
		} finally {
			await reader.close();
		}
	}
});

test("host measures mixed root and child RPC output with no live client and restores its retained state", { timeout: 110_000 }, async t => {
	const h = await launch(t, { env: { OMP_PILOT_SCALE_MEASURE: "1" } });
	const { client } = await h.connect("burst-controller");
	const frames = mixedFrames(BURST_FRAME_COUNT, BURST_PAYLOAD_BYTES);
	await admitBurst(h, client, frames.length);
	await client.close();
	const baselineStartedAt = performance.now();
	releaseBurst(h, frames);
	await until(() => h.meta().status === "idle", "no-client burst settled", 90000);
	const baselineMs = performance.now() - baselineStartedAt;

	const observer = await Client.open(h.socket);
	t.after(() => observer.close());
	observer.send({ t: "hello", client: "scale-observer", protocolVersion: HOST_PROTOCOL_VERSION, debug: true });
	const snapshot = await observer.waitFor("snapshot", value => value.meta.status === "idle");
	observer.send({ t: "scale_sample", id: 1 });
	const sample = await observer.waitFor("scale_sample", value => value.id === 1);
	assert.equal(sample.stats.ompToolFrames, BURST_FRAME_COUNT / 2);
	assert.equal(sample.stats.ompSubagentFrames, BURST_FRAME_COUNT / 2);
	assert.ok((sample.stats.ompInputBytes ?? 0) > BURST_FRAME_COUNT * BURST_PAYLOAD_BYTES);
	assert.ok((sample.stats.ompLargestFrameBytes ?? 0) > BURST_PAYLOAD_BYTES);
	t.diagnostic(`No-client baseline: frames=${sample.stats.ompInputFrames}, bytes=${sample.stats.ompInputBytes}, largest=${sample.stats.ompLargestFrameBytes}, stdout=${sample.stats.hostStdoutIngestMs?.toFixed(1)}ms, handling=${sample.stats.hostFrameHandleMs?.toFixed(1)}ms, broadcast=${sample.stats.hostEventBroadcastMs?.toFixed(1)}ms, workload=${baselineMs.toFixed(1)}ms`);
	assert.equal(snapshot.runtimeEvents?.filter(frame => frame.type === "tool_execution_update").length, 1);
	assert.equal(snapshot.subagents.filter(frame => frame.type === "subagent_progress").length, 1);
	assert.equal(snapshot.meta.permissionState?.status, "ready");
});

test("a stalled client is bounded and recovers from an authoritative snapshot without stalling a healthy peer", { timeout: 110_000 }, async t => {
	const testDeadline = performance.now() + 90_000;
	const remainingMs = () => Math.max(1, testDeadline - performance.now());
	const h = await launch(t, { env: { OMP_PILOT_SCALE_MEASURE: "1" } });
	const { client: healthy } = await h.connect("healthy");
	const stalled = await Client.open(h.socket);
	stalled.send({ t: "hello", client: "vscode:stalled", protocolVersion: HOST_PROTOCOL_VERSION });
	await stalled.waitFor("snapshot", () => true, 0, remainingMs());
	stalled.pause();

	const frames = mixedFrames(BURST_FRAME_COUNT, BURST_PAYLOAD_BYTES);
	await admitBurst(h, healthy, frames.length, remainingMs);
	// Either half fits the socket budget. Only the healthy reader drains between them, even on a busy runner.
	const burstFrom = healthy.mark();
	const pauseAfter = frames.length / 2;
	const checkpoint = frames[pauseAfter - 1].payload?.progress.output;
	assert.ok(checkpoint);
	const drained = healthy.event("subagent_progress", ({ payload }) =>
		isRecord(payload) && isRecord(payload.progress) && payload.progress.output === checkpoint, burstFrom, remainingMs());
	const connectedStartedAt = performance.now();
	releaseBurst(h, frames, pauseAfter);
	await drained;
	// Registry reconciliation can add a child update before a poll ever sees exactly frames.length.
	const completion = healthy.waitFor("event", message => message.ev.type === "prompt_result", healthy.mark(), remainingMs());
	fs.writeFileSync(path.join(h.cwd, ".continue-rpc-burst"), "release");
	const completed = await completion;
	assert.equal(completed.ev.status, "completed");
	await until(() => h.meta().status === "idle", "burst settled", remainingMs());
	const connectedMs = performance.now() - connectedStartedAt;
	const observer = await Client.open(h.socket);
	t.after(() => observer.close());
	observer.send({ t: "hello", client: "scale-observer", protocolVersion: HOST_PROTOCOL_VERSION, debug: true });
	await observer.waitFor("snapshot", value => value.meta.status === "idle", 0, remainingMs());
	observer.send({ t: "scale_sample", id: 2 });
	const sample = await observer.waitFor("scale_sample", value => value.id === 2, 0, remainingMs());
	t.diagnostic(`Healthy + stalled: frames=${sample.stats.ompInputFrames}, bytes=${sample.stats.ompInputBytes}, largest=${sample.stats.ompLargestFrameBytes}, stdout=${sample.stats.hostStdoutIngestMs?.toFixed(1)}ms, handling=${sample.stats.hostFrameHandleMs?.toFixed(1)}ms, broadcast=${sample.stats.hostEventBroadcastMs?.toFixed(1)}ms, socket-high-water=${sample.stats.socketPendingHighWaterBytes}, delivery-gaps=${sample.stats.deliveryGaps}, workload=${connectedMs.toFixed(1)}ms`);
	assert.equal(sample.stats.deliveryGaps, 1, "only the stalled reader exceeded the socket budget");
	stalled.resume();
	await until(() => stalled.isClosed, "stalled client observes closure after draining its bounded backlog", remainingMs());
	const burstEnd = healthy.msgs.indexOf(completed, burstFrom);
	let received = 0;
	for (let i = burstFrom; i < healthy.msgs.length; i++) {
		const message = healthy.msgs[i];
		if (message.t !== "event") continue;
		const { ev } = message;
		if (ev.type !== "tool_execution_update" && ev.type !== "subagent_progress") continue;
		if (i > burstEnd) {
			assert.equal(ev.type, "subagent_progress");
			assert.ok(isRecord(ev.payload) && ev.payload.registryInactive === true, "only child registry settlement may follow the gated workload");
			continue;
		}
		const expected = frames[received++];
		assert.equal(ev.type, expected?.type);
		if (ev.type === "tool_execution_update") assert.deepEqual(ev.partialResult, expected.partialResult);
		else {
			assert.ok(isRecord(ev.payload));
			assert.deepEqual(ev.payload.progress, expected.payload?.progress);
		}
	}
	assert.equal(received, frames.length, "all ordered updates must arrive before prompt completion");
	assert.equal(h.meta().status, "idle");

	const recoveredClient = await Client.open(h.socket);
	t.after(() => recoveredClient.close());
	// Trace was enabled while disconnected. Transport loss belongs to the window, not a Trace period.
	recoveredClient.send({ t: "hello", client: "vscode:stalled/1", trace: true, protocolVersion: HOST_PROTOCOL_VERSION });
	const recovered = await recoveredClient.waitFor("snapshot", value => true, 0, remainingMs());
	assert.equal(recovered.meta.permissionState?.status, "ready");
	assert.equal(recovered.runtimeEvents?.filter(frame => frame.type === "tool_execution_update").length, 1);
	assert.equal(recovered.subagents.filter(frame => frame.type === "subagent_progress").length, 1);
	const gap = await recoveredClient.waitFor("delivery_gap", () => true, 0, remainingMs());
	assert.match(gap.message, /authoritative snapshot/);
	assert.equal(gap.traceOwner, undefined);
	assert.ok((sample.stats.socketPendingHighWaterBytes ?? 0) <= 16 * 1024 * 1024);
	const echoFrom = healthy.mark();
	const echo = await healthy.rpc({ id: "echo-after-gap", type: "prompt", message: "echo healthy client remains interactive" }, remainingMs());
	assert.equal(echo.success, true);
	const result = await healthy.event("prompt_result", () => true, echoFrom, remainingMs());
	assert.equal(result.status, "completed");

	const priorConversation = recovered.conversationId;
	const from = recoveredClient.mark();
	assert.equal((await recoveredClient.rpc({ id: "switch-after-gap", type: "new_session" }, remainingMs())).success, true);
	const reset = await recoveredClient.waitFor("reset", value => value.conversationId !== priorConversation, from, remainingMs());
	assert.deepEqual(reset.runtimeEvents, []);
	assert.deepEqual(reset.subagents, []);
});
