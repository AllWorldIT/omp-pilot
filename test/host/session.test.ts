// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Session host ↔ client protocol against the scripted fake omp: snapshots, streaming, file
// change tracking, reconnects, dialogs, client-side bash, notes, renames, aborts.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { EMPTY_BLOB, HOST_PROTOCOL_VERSION, type OmpFrame, type QueueMove, type QueueMoveResult } from "../../src/shared/protocol";
import { readQueueFile } from "../../src/shared/queue";
import { subagentTranscript, type SubagentEntry } from "../../src/shared/subagent-transcript";
import { TRANSCRIPT_PAGE_SIZE } from "../../src/shared/transcript-page";
import { Client, alive, isRecord, launch, tempDir, textOf, until } from "./harness";

test("launch-time Trace captures ready and initial sync calls and replies only for the launching client", async t => {
	const h = await launch(t, { args: ["--trace-client", "launch-window"] });
	await until(() => h.meta().status === "idle", "startup completes without a viewer");
	for (const file of ["host.log", "startup-trace.jsonl"]) assert.equal(fs.existsSync(path.join(h.dir, file)), false);
	const other = await Client.open(h.socket);
	t.after(() => other.close());
	other.send({ t: "hello", client: "other-window", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await other.waitFor("snapshot");
	await other.rpc({ id: "other-barrier", type: "get_state" });
	assert.equal(other.msgs.some(message => message.t === "trace" && message.frame.type === "ready"), false);
	const owner = await Client.open(h.socket);
	t.after(() => owner.close());
	owner.send({ t: "hello", client: "launch-window", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await owner.waitFor("snapshot");
	await owner.rpc({ id: "owner-barrier", type: "get_state" });
	const traces = owner.msgs.filter(message => message.t === "trace");
	assert.ok(owner.msgs.findIndex(message => message.t === "snapshot") < owner.msgs.indexOf(traces[0]), "the compatible snapshot precedes startup frames");
	assert.equal(traces[0].frame.type, "ready");
	for (const command of ["get_state", "get_messages_page"]) {
		const sent = traces.find(message => message.direction === "send" && message.frame.type === command && String(message.frame.id).startsWith("h:"));
		assert.ok(sent, `initial ${command} sent`);
		assert.ok(traces.slice(traces.indexOf(sent) + 1).some(message => message.direction === undefined && message.frame.type === "response" && message.frame.command === command && message.frame.id === sent.frame.id), `initial ${command} response follows its call`);
	}
	assert.equal(traces.filter(message => message.frame.type === "ready").length, 1);
	assert.equal(fs.existsSync(path.join(h.dir, "startup-trace.jsonl")), false);
	owner.send({ t: "trace", enabled: false });
	const off = owner.mark();
	await owner.rpc({ id: "owner-off", type: "test_emit", frames: [{ type: "off_after_startup" }] });
	assert.equal(owner.msgs.slice(off).some(message => message.t === "trace"), false);
	owner.send({ t: "trace", enabled: true });
	const cmd = { id: "owner-on", type: "test_emit", frames: [{ type: "on_after_startup", unknown: [1, 2] }, { type: "on_after_startup", unknown: [1, 2] }] };
	await owner.rpc(cmd);
	const live = owner.msgs.slice(off).filter(message => message.t === "trace");
	assert.deepEqual(live.map(message => [message.direction ?? "recv", message.frame.type]), [["send", "test_emit"], ["recv", "on_after_startup"], ["recv", "on_after_startup"], ["recv", "response"]]);
	const id = live[0].frame.id;
	assert.match(String(id), /:owner-on$/);
	assert.deepEqual(live[0].frame, { ...cmd, id });
	assert.deepEqual(live.slice(1, 3).map(message => message.frame), cmd.frames);
	assert.equal(live[3].frame.id, id);
	await owner.close();
	const reconnected = await Client.open(h.socket);
	t.after(() => reconnected.close());
	reconnected.send({ t: "hello", client: "launch-window", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await reconnected.waitFor("snapshot");
	await reconnected.rpc({ id: "reconnect-barrier", type: "get_state" });
	assert.equal(reconnected.msgs.some(message => message.t === "trace" && message.frame.type === "ready"), false, "no replay on reconnect");
});

test("startup trace is discarded when its launching client attaches without Trace", async t => {
	const h = await launch(t, { args: ["--trace-client", "launch-window"] });
	await until(() => h.meta().status === "idle", "startup before hello");
	const { client } = await h.connect("launch-window");
	client.send({ t: "trace", enabled: true });
	await client.rpc({ id: "later-trace", type: "get_state" });
	assert.equal(fs.existsSync(path.join(h.dir, "startup-trace.jsonl")), false);
	assert.equal(client.msgs.some(message => message.t === "trace" && message.frame.type === "ready"), false);
});

test("a new Trace period does not inherit startup frames from an earlier period", async t => {
	const h = await launch(t, { args: ["--trace-client", "vscode:launch-window/1"] });
	await until(() => h.meta().status === "idle", "startup before hello");
	const renewed = await Client.open(h.socket);
	t.after(() => renewed.close());
	renewed.send({ t: "hello", client: "vscode:launch-window/2", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await renewed.waitFor("snapshot");
	await renewed.rpc({ id: "renewed-trace", type: "test_emit", frames: [{ type: "received_after_renewal" }] });
	const frames = renewed.msgs.filter(message => message.t === "trace");
	assert.ok(frames.some(message => message.frame.type === "received_after_renewal"));
	assert.ok(!frames.some(message => message.frame.type === "ready"), "a new Trace period must not backfill startup");
	const previous = await Client.open(h.socket);
	t.after(() => previous.close());
	previous.send({ t: "hello", client: "vscode:launch-window/1", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await previous.waitFor("snapshot");
	await previous.rpc({ id: "previous-barrier", type: "get_state" });
	assert.ok(!previous.msgs.some(message => message.t === "trace" && message.frame.type === "ready"), "renewal discards the abandoned buffer");
});

test("startup replay preserves large frames and does not mix domain messages into trace JSON", async t => {
	const h = await launch(t, { args: ["--trace-client", "launch-window"] });
	const { client: other } = await h.connect("other-window");
	await other.rpc({ id: "large-before-owner", type: "test_emit", largeContent: 100000 });
	const owner = await Client.open(h.socket);
	t.after(() => owner.close());
	owner.send({ t: "hello", client: "launch-window", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await owner.waitFor("snapshot");
	const pending = owner.rpc({ id: "during-replay", type: "get_state" });
	const large = await owner.waitFor("trace", message => message.frame.type === "message_end" && message.frame.messageId === "large");
	assert.deepEqual(large.frame, { type: "message_end", messageId: "large", message: { role: "assistant", content: "完整 output ".repeat(100000) } });
	assert.equal((await pending).success, true);
	await owner.waitFor("trace", message => message.frame.type === "response" && String(message.frame.id).endsWith(":during-replay"));
	assert.equal(fs.existsSync(path.join(h.dir, "startup-trace.jsonl")), false);
	assert.equal(owner.msgs.filter(message => message.t === "trace" && message.frame.type === "ready").length, 1);
});

async function emitTracePayload(client: Client, id: string, payload: string): Promise<void> {
	// The fake echoes the payload in an internal response, so only Trace sees it in either direction.
	const frames = [{ type: "response", id: "h:trace-payload", command: "test_emit", success: true, data: payload }];
	assert.equal((await client.rpc({ id, type: "test_emit", frames })).success, true);
}

test("startup trace truncation reports one delivery gap after the owner's snapshot", async t => {
	const window = "vscode:startup-trace-gap";
	const name = `${window}/1`;
	const payload = "x".repeat(960 * 1024);
	for (const trace of [true, false]) {
		const h = await launch(t, { args: ["--trace-client", name] });
		const { client: other } = await h.connect("trace-payload-source");
		// Nine traced calls plus their echoed responses exceed 16 MiB before the owner says hello.
		for (let i = 0; i < 9; i++) await emitTracePayload(other, `startup-fill-${i}`, payload);

		const owner = await Client.open(h.socket);
		t.after(() => owner.close());
		const snapshot = owner.waitFor("snapshot");
		const warning = trace ? owner.waitFor("delivery_gap") : Promise.resolve(undefined);
		owner.send({ t: "hello", client: trace ? name : window, protocolVersion: HOST_PROTOCOL_VERSION, trace });
		const [first, gap] = await Promise.all([snapshot, warning]);
		assert.equal((await owner.rpc({ id: "startup-gap-barrier", type: "get_state" })).success, true);
		assert.deepEqual(owner.msgs.filter(message => message.t === "delivery_gap"), gap ? [gap] : [],
			trace ? "report the startup gap once" : "Trace-off hello does not report a trace gap");
		if (gap) {
			assert.equal(gap.traceOwner, name);
			assert.match(gap.message, /trace/i);
			assert.ok(owner.msgs.indexOf(first) < owner.msgs.indexOf(gap), "snapshot precedes the trace warning");
		}
		await owner.close();

		const reconnected = await Client.open(h.socket);
		t.after(() => reconnected.close());
		const reconnectSnapshot = reconnected.waitFor("snapshot");
		reconnected.send({ t: "hello", client: name, protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
		await reconnectSnapshot;
		assert.equal((await reconnected.rpc({ id: "reconnect-gap-barrier", type: "get_state" })).success, true);
		assert.ok(!reconnected.msgs.some(message => message.t === "delivery_gap"), "the same owner does not receive a second startup warning");
	}
});

test("trace overflow during backpressured startup replay warns once without disconnecting the owner", async t => {
	const name = "vscode:replay-trace-gap/1";
	const h = await launch(t, { args: ["--trace-client", name] });
	const other = await Client.open(h.socket);
	t.after(() => other.close());
	const ready = other.waitFor("snapshot", message => message.meta.status === "idle");
	other.send({ t: "hello", client: "trace-replay-observer", protocolVersion: HOST_PROTOCOL_VERSION, debug: true });
	await ready;
	let sampleId = 0;
	const sample = async () => {
		const id = ++sampleId;
		const pending = other.waitFor("scale_sample", message => message.id === id);
		other.send({ t: "scale_sample", id });
		return (await pending).stats;
	};

	const payload = "x".repeat(960 * 1024);
	// Retain several MiB for replay, comfortably below the 16 MiB startup capture limit.
	for (let i = 0; i < 4; i++) await emitTracePayload(other, `replay-fill-${i}`, payload);
	const owner = await Client.open(h.socket);
	t.after(() => {
		owner.resume();
		return owner.close();
	});
	const snapshot = owner.waitFor("snapshot", () => {
		owner.pause();
		return true;
	});
	owner.send({ t: "hello", client: name, protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	const first = await snapshot;
	const [gap, live] = await Promise.all([
		owner.waitFor("delivery_gap"),
		owner.waitFor("trace", message => message.frame.type === "after_replay_gap"),
		(async () => {
			try {
				const blocked = await sample();
				assert.ok((blocked.clientTraceQueuedFrames ?? 0) > 0, "startup replay still has queued frames");
				assert.ok((blocked.clientSocketPendingBytes ?? 0) > 0, "the paused owner has backpressured its socket");
				// The call and its echo together exceed the 1 MiB live Trace queue while replay is blocked.
				await emitTracePayload(other, "replay-overflow", payload);
				assert.equal((await sample()).clientTraceQueuedFrames, 0, "overflow discarded the pending trace queue before resume");
				// Write more live Trace while the owner is still paused: it must follow the warning.
				const frames = [{ type: "after_replay_gap" }];
				assert.equal((await other.rpc({ id: "live-after-overflow", type: "test_emit", frames })).success, true);
			} finally {
				owner.resume();
			}
		})(),
	]);
	assert.equal(gap.traceOwner, name);
	assert.match(gap.message, /trace/i);
	assert.ok(owner.msgs.indexOf(first) < owner.msgs.indexOf(gap), "the warning follows the first snapshot");
	assert.ok(owner.msgs.indexOf(gap) < owner.msgs.indexOf(live), "the warning precedes live Trace emitted before replay could drain");
	assert.equal((await owner.rpc({ id: "after-replay-gap", type: "get_state" })).success, true);
	assert.deepEqual(owner.msgs.filter(message => message.t === "delivery_gap"), [gap], "the live connection reports the replay gap once");
});

test("a restarted host never replays a predecessor's startup trace", async t => {
	const h = await launch(t, { args: ["--trace-client", "old-window"] });
	const { client } = await h.connect("other-window");
	await client.rpc({ id: "old-frame", type: "test_emit", frames: [{ type: "predecessor_frame" }] });
	client.send({ t: "stop" });
	await until(() => !alive(h.meta().pid), "old host exit");
	await h.start(["--trace-client", "launch-window"]);
	await until(() => h.meta().status === "idle", "restarted host ready");
	const owner = await Client.open(h.socket);
	t.after(() => owner.close());
	owner.send({ t: "hello", client: "launch-window", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await owner.waitFor("snapshot");
	await owner.rpc({ id: "restart-barrier", type: "get_state" });
	assert.equal(owner.msgs.some(message => message.t === "trace" && message.frame.type === "predecessor_frame"), false);
	assert.equal(owner.msgs.filter(message => message.t === "trace" && message.frame.type === "ready").length, 1);
});

test("host diagnostics replay and stream over IPC without creating diagnostic files", async t => {
	const h = await launch(t);
	const { client } = await h.connect("diagnostic-window");
	await client.rpc({ id: "diagnostic-barrier", type: "get_state" });
	const logs = client.msgs.filter(message => message.t === "log");
	const firstSnapshot = client.msgs.findIndex(message => message.t === "snapshot");
	assert.ok(firstSnapshot >= 0 && firstSnapshot < client.msgs.findIndex(message => message.t === "log"), "snapshot precedes replayed diagnostics");
	assert.ok(logs.some(message => message.message.includes("spawn")), "initial diagnostics retained until attach");
	assert.equal(logs.filter(message => message.message.includes("client hello")).length, 1, "live diagnostics delivered once");
	assert.ok(logs.every(message => message.sessionId === h.id));
	assert.equal(client.msgs.some(message => message.t === "trace"), false, "diagnostics do not opt into OMP Trace");
	for (const file of ["host.log", "server.log", "startup-trace.jsonl"]) assert.equal(fs.existsSync(path.join(h.dir, file)), false);
});

test("live trace preserves complete decoded frames before response consumption and rewriting", async t => {
	const h = await launch(t);
	assert.equal(fs.existsSync(path.join(h.dir, "startup-trace.jsonl")), false, "no capture unless launch opted in");
	const { client: quiet } = await h.connect("trace-off");
	await quiet.rpc({ id: "startup-barrier", type: "get_state" });
	const unhelloed = await Client.open(h.socket);
	t.after(() => unhelloed.close());
	const traced = await Client.open(h.socket);
	t.after(() => traced.close());
	traced.send({ t: "hello", client: "trace-on", protocolVersion: HOST_PROTOCOL_VERSION, trace: true });
	await traced.waitFor("snapshot");
	// Host polling can interleave with either client; keep all other frames in the assertions.
	const tracesSince = (client: Client, mark: number) => client.msgs.slice(mark).filter((m): m is Extract<typeof m, { t: "trace" }> => m.t === "trace" && !(
		typeof m.frame.id === "string" && m.frame.id.startsWith("h:") &&
		(m.frame.type === "get_state" || (m.frame.type === "response" && m.frame.command === "get_state"))));
	const from = traced.mark();
	const unknown = { type: "future_omp_event", nested: { text: "完整 payload\n".repeat(20000), extension: [null, false, { unchanged: true }] } };
	const internal = { type: "response", id: "h:trace-probe", command: "get_internal", success: true, data: { original: [1, 2, 3], private: "not truncated" } };
	const cmd = { id: "emit-trace", type: "test_emit", frames: [internal, unknown] };
	assert.equal((await traced.rpc(cmd)).success, true);
	const traces = tracesSince(traced, from);
	assert.deepEqual(traces.map(m => [m.sessionId, m.direction ?? "recv"]), [[h.id, "send"], [h.id, "recv"], [h.id, "recv"], [h.id, "recv"]]);
	const id = traces[0].frame.id;
	assert.match(String(id), /^c\d+:emit-trace$/);
	assert.deepEqual(traces[0].frame, { ...cmd, id });
	assert.deepEqual(traces[1].frame, internal);
	assert.deepEqual(traces[2].frame, unknown);
	assert.deepEqual(traces[3].frame, { id, type: "response", command: "test_emit", success: true, data: { emitted: 2 } });
	assert.equal(traced.msgs.slice(from).some(m => m.t === "response" && m.res.id === internal.id), false);
	await quiet.rpc({ id: "quiet-barrier", type: "get_state" });
	assert.equal(quiet.msgs.some(m => m.t === "trace"), false);
	assert.deepEqual(unhelloed.msgs, [], "unhelloed clients receive no trace or domain frames");
	// The other client's response can arrive before its trace reaches this socket.
	await traced.rpc({ id: "trace-drain", type: "get_state" });

	traced.send({ t: "trace", enabled: false });
	const off = traced.mark();
	await traced.rpc({ id: "trace-off", type: "test_emit", frames: [{ type: "off_only" }] });
	assert.equal(traced.msgs.slice(off).some(m => m.t === "trace"), false);

	quiet.send({ t: "trace", enabled: true });
	const enabled = quiet.mark();
	await quiet.rpc({ id: "quiet-on", type: "test_emit", frames: [{ type: "new_live_frame" }] });
	assert.deepEqual(tracesSince(quiet, enabled).map(m => m.frame.type), ["test_emit", "new_live_frame", "response"]);
	await traced.rpc({ id: "off-barrier", type: "get_state" });
	assert.equal(traced.msgs.slice(off).some(m => m.t === "trace"), false);

	traced.send({ t: "trace", enabled: true });
	const resumed = traced.mark();
	await traced.rpc({ id: "trace-resumed", type: "test_emit", frames: [{ type: "resumed_live_frame" }] });
	assert.deepEqual(tracesSince(traced, resumed).map(m => m.frame.type), ["test_emit", "resumed_live_frame", "response"]);
	const resumedResponse = tracesSince(traced, resumed).find(m => m.frame.type === "response");
	assert.ok(resumedResponse);
	await quiet.waitFor("trace", m => m.frame.type === "response" && m.frame.id === resumedResponse.frame.id);
	const quietLargeFrom = quiet.mark();
	const largeFrom = traced.mark();
	await traced.rpc({ id: "trace-chunked", type: "test_emit", largeContent: 100000 });
	const largeTraces = tracesSince(traced, largeFrom);
	assert.deepEqual(largeTraces.map(m => m.frame.type), ["test_emit", "message_end", "response"]);
	assert.deepEqual(largeTraces[1].frame, { type: "message_end", messageId: "large", message: { role: "assistant", content: "完整 output ".repeat(100000) } });
	// The issuing client's RPC does not drain the observer's socket. Its matching trace
	// response follows the large trace and domain event on that socket.
	await quiet.waitFor("trace", m => m.frame.type === "response" && m.frame.id === largeTraces[0].frame.id, quietLargeFrom);
	assert.deepEqual(tracesSince(quiet, quietLargeFrom), largeTraces);
});

test("trace captures internal transition responses and buffered frames once without replay", async t => {
	const h = await launch(t, { env: { FAKE_OMP_POSTSWITCH_UI: "1" } });
	const { client } = await h.connect();
	client.send({ t: "trace", enabled: true });
	const from = client.mark();
	await client.rpc({ id: "trace-transition", type: "new_session" });
	await client.waitFor("reset", () => true, from);
	await client.rpc({ id: "trace-transition-barrier", type: "get_state" });
	const traces = client.msgs.slice(from).filter(m => m.t === "trace");
	for (const id of ["incoming-status", "incoming-widget", "incoming-composer"]) {
		assert.equal(traces.filter(m => m.frame.id === id).length, 1, `${id} is captured at ingress, not replay`);
	}
	assert.ok(traces.some(m => m.frame.type === "response" && String(m.frame.id).startsWith("h:") && m.frame.command === "get_state"));
	assert.ok(traces.some(m => m.frame.type === "response" && String(m.frame.id).startsWith("h:") && m.frame.command === "get_messages_page"));
});

test("correlated task admission acknowledges durable storage and rejects stale or idle dispatch guards", async t => {
	const h = await launch(t);
	const { client, snapshot } = await h.connect();
	const guard = { sessionId: snapshot.meta.ompSessionId, sessionFile: snapshot.meta.ompSessionFile };
	client.send({ t: "queue", requestId: "add-task", guard, ops: [{ op: "add", title: "durable task" }] });
	assert.equal((await client.waitFor("response", message => message.res.id === "add-task")).res.success, true);
	const file = path.join(h.dir, "queue.json");
	assert.match(fs.readFileSync(file, "utf8"), /durable task/);
	for (const [requestId, changed] of [["stale-task", { ...guard, sessionId: "not-current" }], ["idle-task", { ...guard, busy: true }]] as const) {
		client.send({ t: "queue", requestId, guard: changed, ops: [{ op: "add", title: requestId }] });
		assert.equal((await client.waitFor("response", message => message.res.id === requestId)).res.success, false);
		assert.equal(fs.readFileSync(file, "utf8").includes(requestId), false);
	}
	fs.renameSync(file, `${file}.saved`);
	fs.mkdirSync(file);
	client.send({ t: "queue", requestId: "storage-failure", guard, ops: [{ op: "add", title: "must not be admitted" }] });
	const rejected = await client.waitFor("response", message => message.res.id === "storage-failure");
	assert.equal(rejected.res.success, false);
	assert.match(String(rejected.res.error), /durably save/);
	assert.equal(fs.readFileSync(`${file}.saved`, "utf8").includes("must not be admitted"), false);
});


test("hello → snapshot with meta, state and empty mirror once omp is ready", async t => {
	const h = await launch(t);
	const { snapshot: s } = await h.connect();
	assert.equal(s.meta.id, h.id);
	assert.equal(s.meta.status, "idle");
	assert.equal(s.meta.cwd, h.cwd);
	assert.equal(s.meta.title, "New session");
	assert.equal(s.meta.model, "fake/fake-model");
	assert.equal(s.meta.socket, h.socket);
	assert.equal(s.meta.changedFiles, 0);
	assert.ok(alive(s.meta.pid), "host alive");
	assert.ok(alive(s.meta.ompPid), "omp alive");
	assert.ok(s.meta.ompSessionFile?.startsWith(h.sessions), "session file under FAKE_OMP_SESSIONS");
	assert.ok(fs.existsSync(s.meta.ompSessionFile ?? ""));
	assert.deepEqual(s.messages, []);
	assert.equal(s.inflight, null);
	assert.deepEqual(s.runningTools, []);
	assert.deepEqual(s.pendingUi, []);
	assert.deepEqual(s.commands, []);
	assert.deepEqual(s.changes, []);
	assert.ok(isRecord(s.state));
	assert.equal(s.state.isStreaming, false);
	assert.ok(isRecord(s.state.contextUsage));
	assert.equal(s.state.contextUsage.contextWindow, 200000);

	const argv = h.fakeEntries().find(e => e.kind === "argv")?.argv ?? [];
	assert.equal(argv[argv.indexOf("--mode") + 1], "rpc-ui");
	assert.equal(argv[argv.indexOf("--cwd") + 1], h.cwd);
	assert.equal(argv[argv.indexOf("--config") + 1], path.join(h.dir, "omp-overlay.yml"));
	assert.ok(!argv.includes("--resume"));
	assert.deepEqual(h.fakeCommands("negotiate_protocol").map(c => c.protocolVersion), [2]);
	assert.deepEqual(h.fakeCommands("set_ask_dialog").map(c => c.enabled), [true]);
	assert.equal(h.fakeCommands("set_subagent_subscription").length, 1);
});

test("prompt `echo` streams events; status goes working → idle; title, lastText, cost follow", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const from = c.mark();
	const result = await c.prompt("echo hello world");
	assert.equal(result.status, "completed");
	assert.equal(result.sessionSettled, true);

	const updates = c.msgs.slice(from).flatMap(m => (m.t === "event" && m.ev.type === "message_update" ? [m.ev] : []));
	assert.ok(updates.length >= 2, "streamed in chunks");
	assert.ok(updates.every(u => typeof u.messageId === "string"));
	const end = await c.event("message_end", ev => isRecord(ev.message) && ev.message.role === "assistant", from);
	assert.equal(textOf(end.message), "hello world");
	assert.equal(end.messageId, updates[0].messageId);

	const statuses = c.msgs.slice(from).flatMap(m => (m.t === "meta" ? [m.meta.status] : []));
	assert.ok(statuses.includes("working"), `statuses: ${statuses}`);
	const idle = await c.waitFor("meta", m => m.meta.status === "idle" && m.meta.lastText === "hello world", from);
	assert.equal(idle.meta.title, "echo hello world");
	// meta.cost is read from the transcript shortly after the turn (src/shared/cost.ts).
	await c.waitFor("meta", m => (m.meta.cost ?? 0) > 0, from);
	// The prompt prefix is only a local placeholder: sent to omp, it would block omp's own titles.
	assert.deepEqual(h.fakeCommands("set_session_name"), []);
});

test("omp's generated title replaces the placeholder; an explicit --title is given to omp instead", async t => {
	const auto = await launch(t, { env: { FAKE_OMP_AUTO_TITLE: "1" } });
	const { client: c } = await auto.connect();
	await c.prompt("echo name me");
	await c.waitFor("meta", m => m.meta.title === "Auto: echo name me");
	assert.deepEqual(auto.fakeCommands("set_session_name"), []);

	const titled = await launch(t, { env: { FAKE_OMP_AUTO_TITLE: "1" }, args: ["--title", "Chosen"] });
	const { client: c2 } = await titled.connect();
	await c2.prompt("echo hi");
	await c2.rpc({ id: "sync", type: "get_state" });
	assert.deepEqual(
		titled.fakeCommands("set_session_name").map(x => x.name),
		["Chosen"],
	);
	assert.equal(titled.meta().title, "Chosen");
});

test("`write` then `edit` produce change frames with stored before/after blobs", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const file = path.join(h.cwd, "src", "a.txt");
	const blob = (hash: string | null) => (hash === null || hash === EMPTY_BLOB ? hash : fs.readFileSync(path.join(h.dir, "blobs", hash), "utf8"));

	let from = c.mark();
	await c.prompt("write src/a.txt hello world");
	const created = (await c.waitFor("change", () => true, from)).change;
	assert.equal(created.toolName, "write");
	assert.deepEqual(
		created.files.map(f => [f.path, f.op, f.before]),
		[[file, "create", null]],
	);
	assert.equal(blob(created.files[0].after), "hello world\n");

	from = c.mark();
	await c.prompt("edit src/a.txt world => there");
	const updated = (await c.waitFor("change", () => true, from)).change;
	assert.equal(updated.toolName, "edit");
	assert.equal(updated.files.length, 1);
	assert.equal(updated.files[0].op, "update");
	assert.equal(updated.files[0].before, created.files[0].after);
	assert.equal(blob(updated.files[0].after), "hello there\n");
	assert.equal(fs.readFileSync(file, "utf8"), "hello there\n");

	const toolEnd = await c.event("tool_execution_end", ev => ev.toolName === "edit", from);
	assert.ok(isRecord(toolEnd.result) && isRecord(toolEnd.result.details));
	assert.equal(toolEnd.result.details.diff, "-1|hello world\n+1|hello there");

	const persisted = fs
		.readFileSync(path.join(h.dir, "changes.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l));
	assert.deepEqual(persisted, [created, updated]);
	await c.waitFor("meta", m => m.meta.changedFiles === 1);

	const { snapshot } = await h.connect("second");
	assert.deepEqual(snapshot.changes, [created, updated]);
});

test("reconnect mid-turn: snapshot carries running tool and inflight message, turn completes", async t => {
	const h = await launch(t, { env: { FAKE_OMP_DELAY: "150" } });
	const { client: c1 } = await h.connect("first");
	const from = c1.mark();
	c1.send({ t: "rpc", cmd: { id: "slow", type: "prompt", message: "slow 1500" } });
	await c1.event("tool_execution_update", () => true, from);
	await c1.close();

	const { client: c2, snapshot: s2 } = await h.connect("second");
	assert.equal(s2.meta.status, "working");
	assert.equal(s2.runningTools.length, 1);
	const tool = s2.runningTools[0];
	assert.equal(tool.toolName, "bash");
	assert.deepEqual(tool.args, { command: "sleep 1.5" });
	assert.ok(isRecord(tool.partialResult), "partial result mirrored");
	await c2.event("prompt_result");
	const end = await c2.event("message_end", ev => textOf(ev.message) === "slept 1500ms");
	assert.ok(end);
	await c2.waitFor("meta", m => m.meta.status === "idle");

	// Mid-stream: the partially streamed assistant message is the snapshot's inflight.
	const mark = c2.mark();
	c2.send({ t: "rpc", cmd: { id: "e", type: "prompt", message: "echo one two three four five six" } });
	const update = await c2.event("message_update", ev => isRecord(ev.message) && ev.message.role === "assistant", mark);
	const { client: c3, snapshot: s3 } = await h.connect("third");
	assert.ok(s3.inflight, "inflight present");
	assert.equal(s3.inflight.messageId, update.messageId);
	assert.ok(isRecord(s3.inflight.message) && s3.inflight.message.role === "assistant");
	const done = await c3.event("message_end", ev => ev.messageId === update.messageId);
	assert.equal(textOf(done.message), "one two three four five six");
	await c3.event("prompt_result");

	const { snapshot: s4 } = await h.connect("fourth");
	assert.equal(s4.inflight, null);
	assert.deepEqual(s4.runningTools, []);
	assert.deepEqual(
		s4.messages.map(m => (isRecord(m) ? m.role : undefined)),
		["user", "assistant", "toolResult", "assistant", "user", "assistant"],
	);
});

test("ask dialog: status waiting, pendingUi for late clients, ui_response resolves everywhere", async t => {
	const h = await launch(t);
	const { client: c1 } = await h.connect("first");
	c1.send({ t: "trace", enabled: true });
	const from = c1.mark();
	c1.send({ t: "rpc", cmd: { id: "ask", type: "prompt", message: "ask" } });
	await c1.waitFor("meta", m => m.meta.status === "waiting", from);

	const { client: c2, snapshot } = await h.connect("second");
	assert.equal(snapshot.meta.status, "waiting");
	assert.equal(snapshot.pendingUi.length, 1);
	const req = snapshot.pendingUi[0];
	assert.equal(req.method, "ask");
	assert.deepEqual(req.questions, [{ id: "q1", question: "Pick one", options: [{ label: "alpha" }, { label: "beta" }] }]);
	assert.deepEqual(
		snapshot.runningTools.map(r => r.toolName),
		["ask"],
	);

	c2.send({ t: "ui_response", res: { id: req.id, answers: [{ id: "q1", selectedOptions: ["beta"] }] } });
	const reply = await c1.waitFor("trace", message => message.direction === "send" && message.frame.type === "extension_ui_response", from);
	assert.deepEqual(reply.frame, { type: "extension_ui_response", id: req.id });
	await c1.waitFor("ui_resolved", m => m.id === req.id);
	await c2.waitFor("ui_resolved", m => m.id === req.id);
	const end = await c1.event("message_end", ev => textOf(ev.message) === "chose beta", from);
	assert.ok(end);
	await c1.event("prompt_result", () => true, from);
	await c1.waitFor("meta", m => m.meta.status === "idle", from);
	assert.deepEqual(
		h.fakeCommands("extension_ui_response").map(r => [r.id, r.answers]),
		[[req.id, [{ id: "q1", selectedOptions: ["beta"] }]]],
	);
	const { snapshot: after } = await h.connect("third");
	assert.deepEqual(after.pendingUi, []);
});

test("client `bash` rpc: response routed back by id and a bashExecution lands in the mirror", { skip: process.platform === "win32" && "the fake omp's bash is /bin/sh" }, async t => {
	const h = await launch(t);
	const { client: c1 } = await h.connect();
	const res = await c1.rpc({ id: "b1", type: "bash", command: "printf 'out-%s\\n' $((1+1)); pwd; exit 3" });
	assert.equal(res.success, true);
	// `pwd` prints the physical path (macOS: /var → /private/var).
	assert.deepEqual(res.data, { output: `out-2\n${fs.realpathSync(h.cwd)}\n`, exitCode: 3, cancelled: false });
	await c1.close();

	const { snapshot } = await h.connect("second");
	const bash = snapshot.messages.find(m => isRecord(m) && m.role === "bashExecution");
	assert.ok(isRecord(bash));
	assert.equal(bash.command, "printf 'out-%s\\n' $((1+1)); pwd; exit 3");
	assert.equal(bash.output, `out-2\n${fs.realpathSync(h.cwd)}\n`);
	assert.equal(bash.exitCode, 3);
});

test("note is mirrored as a notice; rename updates meta title and omp session name", async t => {
	const h = await launch(t);
	const { client: c1 } = await h.connect();
	c1.send({ t: "note", level: "warning", message: "heads up", markdown: true });
	const from = c1.mark();
	c1.send({ t: "rename", title: "My title" });
	const meta = await c1.waitFor("meta", m => m.meta.title === "My title", from);
	assert.equal(meta.meta.title, "My title");
	// get_state round trip: everything sent before it has been handled by the host.
	await c1.rpc({ id: "sync", type: "get_state" });
	assert.deepEqual(
		h.fakeCommands("set_session_name").map(c => c.name),
		["My title"],
	);

	const { snapshot } = await h.connect("second");
	assert.equal(snapshot.meta.title, "My title");
	const notice = snapshot.messages.find(m => isRecord(m) && m.role === "notice");
	assert.ok(isRecord(notice));
	assert.equal(notice.level, "warning");
	assert.equal(notice.message, "heads up");
	assert.equal(notice.markdown, true);
});

test("abort stops a running tool: aborted prompt_result, idle, no running tools", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const from = c.mark();
	c.send({ t: "rpc", cmd: { id: "slow", type: "prompt", message: "slow 10000" } });
	await c.event("tool_execution_update", () => true, from);
	const res = await c.rpc({ id: "stop-it", type: "abort" });
	assert.equal(res.success, true);
	const result = await c.event("prompt_result", () => true, from, 3000);
	assert.equal(result.status, "aborted");
	const last = await c.event("message_end", ev => isRecord(ev.message) && ev.message.stopReason === "aborted", from);
	assert.ok(last);
	await c.waitFor("meta", m => m.meta.status === "idle", from);
	const { snapshot } = await h.connect("second");
	assert.deepEqual(snapshot.runningTools, []);
	assert.equal(snapshot.inflight, null);
});

test("unknown rpc command → error response with the client's id restored", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const res = await c.rpc({ id: "u1", type: "definitely_not_a_command" });
	assert.equal(res.success, false);
	assert.equal(res.id, "u1");
	assert.match(String(res.error), /Unknown command/);
});

test("slash command: command_output mirrored, agent not invoked", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const from = c.mark();
	const res = await c.rpc({ id: "s1", type: "prompt", message: "/session" });
	assert.deepEqual(res.data, { agentInvoked: false });
	const out = await c.event("command_output", () => true, from);
	assert.match(String(out.text), /fake \/session/);
	await c.rpc({ id: "sync", type: "get_state" });
	const { snapshot } = await h.connect("second");
	assert.equal(snapshot.meta.title, "New session", "slash commands don't title the session");
	assert.ok(snapshot.messages.some(m => isRecord(m) && m.role === "commandOutput"));
});

test("new_session resets the mirror and points meta at the new transcript", async t => {
	const h = await launch(t);
	const { client: c, snapshot } = await h.connect();
	await c.prompt("echo before");
	const oldFile = snapshot.meta.ompSessionFile;
	assert.ok(oldFile);
	const from = c.mark();
	const res = await c.rpc({ id: "n1", type: "new_session" });
	assert.equal(res.success, true);
	const reset = await c.waitFor("reset", () => true, from);
	assert.deepEqual(reset.messages, []);
	const meta = await c.waitFor("meta", m => m.meta.ompSessionFile !== oldFile, from);
	assert.ok(meta.meta.ompSessionFile?.startsWith(h.sessions));
});

test("protocol v2 reassembles a large history message without losing multi-byte text", async t => {
	const h = await launch(t, { env: { FAKE_OMP_CHUNK_BYTES: String(256 * 1024 - 1) } });
	const { client } = await h.connect();
	client.send({ t: "stop" });
	await until(() => !alive(h.meta().pid), "host exit");
	const file = h.meta().ompSessionFile;
	assert.ok(file);
	const text = "héllo wörld ✓ ".repeat(100000);
	fs.appendFileSync(file, [JSON.stringify({ type: "message", id: "large", message: { role: "user", content: text } }), ""].join("\n"));
	await h.start();
	const { client: resumed, snapshot } = await h.connect("large-history");
	assert.deepEqual(snapshot.messages.map(textOf), [text]);
	assert.equal((await resumed.prompt("echo still streaming")).status, "completed");
});

test("an oversized client command fails explicitly without losing the next command", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const response = await client.rpc({ id: "too-large", type: "prompt", message: "x".repeat(1024 * 1024) });
	assert.equal(response.success, false);
	assert.match(String(response.error), /physical frame limit/);
	assert.deepEqual(h.fakeCommands("prompt"), []);
	assert.equal((await client.prompt("echo still connected")).status, "completed");
});

test("host rejects incompatible clients and commands sent before hello", async t => {
	const h = await launch(t);
	for (const message of [
		{ t: "hello" as const, client: "old-client", protocolVersion: -1 },
		{ t: "rpc" as const, cmd: { id: "not-helloed", type: "prompt", message: "must not execute" } },
	]) {
		const client = await Client.open(h.socket);
		t.after(() => client.close());
		client.send(message);
		const failure = await client.waitFor("protocol_error");
		assert.match(failure.message, /Upgrade.*restart/);
	}
	assert.deepEqual(h.fakeCommands("prompt"), []);
});

test("startup extension questions remain answerable without declaring the host ready", async t => {
	const h = await launch(t, { env: { FAKE_OMP_STARTUP_ASK: "1", OMP_PILOT_RPC_TIMEOUT_MS: "1000", OMP_PILOT_STARTUP_TIMEOUT_MS: "1000" } });
	await until(() => h.fakeCommands("negotiate_protocol").length === 1, "startup negotiation waiting on dialog");
	// No client is attached: human response time must not consume either execution budget.
	await sleep(1200);
	assert.equal(h.meta().status, "starting");
	const client = await Client.open(h.socket);
	t.after(() => client.close());
	client.send({ t: "hello", client: "startup-dialog", protocolVersion: HOST_PROTOCOL_VERSION });
	const pending = await client.waitFor("snapshot", snapshot => snapshot.pendingUi.some(ui => ui.id === "startup-ask"));
	assert.equal(pending.meta.status, "starting");
	assert.deepEqual(h.fakeCommands("prompt"), []);
	client.send({ t: "ui_response", res: { id: "startup-ask", value: "answered" } });
	const ready = await client.waitFor("snapshot", snapshot => snapshot.meta.status === "idle");
	assert.deepEqual(ready.pendingUi, []);
	assert.equal(h.fakeCommands("set_ask_dialog").length, 1);
});

test("startup reports validated history pages and clears the count on stale-cursor fallback", async t => {
	const transcript = path.join(tempDir(t, "omp-history-progress-"), "history.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "history-progress", version: 3 })];
	for (let i = 0; i < 101; i++) lines.push(JSON.stringify({ type: "message", id: `history-${i}`, message: { role: "user", content: `entry ${i}`, timestamp: i } }));
	fs.writeFileSync(transcript, `${lines.join("\n")}\n`);
	const h = await launch(t, { args: ["--resume", transcript], env: { FAKE_OMP_STARTUP_ASK: "1", FAKE_OMP_STALE_CURSOR: "1" } });
	const client = await Client.open(h.socket);
	t.after(() => client.close());
	client.send({ t: "hello", client: "history-progress", protocolVersion: HOST_PROTOCOL_VERSION });
	await client.waitFor("snapshot", snapshot => snapshot.pendingUi.some(ui => ui.id === "startup-ask"));
	client.send({ t: "ui_response", res: { id: "startup-ask", value: "answered" } });
	const ready = await client.waitFor("snapshot", snapshot => snapshot.meta.status === "idle");
	// Other metadata updates can carry the same retained progress; only transitions matter.
	const progress = client.msgs.flatMap(msg => msg.t === "meta" && msg.meta.historyLoad ? [msg.meta.historyLoad] : [])
		.filter((step, i, all) => JSON.stringify(step) !== JSON.stringify(all[i - 1]));
	assert.deepEqual(progress, [{ phase: "reading" }, { phase: "reading", received: 100, total: 101 }, { phase: "reading" }, { phase: "restoring" }]);
	assert.ok(ready.messages.some(message => textOf(message) === "entry 100"), "fallback loaded the last recorded message");
	assert.equal(ready.meta.historyLoad, undefined);
});

test("startup pending async work prevents automatic queue dispatch", async t => {
	const h = await launch(t, { env: { FAKE_OMP_UNSETTLED_STARTUP: "1" } });
	const { client, snapshot } = await h.connect();
	assert.equal(snapshot.meta.status, "working");
	assert.equal(snapshot.meta.awaitingAsyncWork, undefined, "startup state does not establish a root pause");
	client.send({ t: "queue", ops: [{ op: "add", title: "echo must wait" }, { op: "run" }] });
	await client.waitFor("queue", message => message.queue?.autoRun === true && message.queue.tasks.length === 1);
	// Querying is still available while OMP's background work owns the session.
	assert.equal((await client.rpc({ id: "sync", type: "get_state" })).success, true);
	assert.deepEqual(h.fakeCommands("prompt"), []);
});

for (const prompt of ["slow 5000", "echo streaming during resync"]) {
	test(`busy history fallback preserves live transients: ${prompt}`, async t => {
		const h = await launch(t, { env: { FAKE_OMP_BUSY_RESYNC_PROMPT: prompt, FAKE_OMP_DELAY: "200" } });
		const { client } = await h.connect();
		const from = client.mark();
		await client.rpc({ id: "new-and-stream", type: "new_session" });
		const reset = await client.waitFor("reset", () => true, from);
		if (prompt.startsWith("slow")) {
			assert.equal(reset.runningTools.length, 1);
			assert.equal(reset.runningTools[0].toolName, "bash");
		} else {
			assert.ok(reset.inflight);
			assert.ok(isRecord(reset.inflight.message) && reset.inflight.message.role === "assistant");
		}
		assert.ok(h.fakeCommands("get_messages").length > 0, "busy paging uses the supported snapshot fallback");
		await client.rpc({ id: "abort-after-reset", type: "abort" });
		await client.waitFor("meta", message => message.meta.status === "idle", from);
	});
}

test("paged chat reconnect bounds mixed history while retaining live control state", async t => {
	const h = await launch(t);
	const { client: source } = await h.connect();
	const owner = "paged-worker";
	const frames: OmpFrame[] = [
		{ type: "subagent_lifecycle", payload: { id: owner, status: "started" } },
		{ type: "subagent_event", payload: { id: owner, event: { type: "tool_execution_start", toolCallId: "child-running", toolName: "read" } } },
		{ type: "tool_execution_start", toolCallId: "root-running", toolName: "read", args: {} },
	];
	const total = TRANSCRIPT_PAGE_SIZE + 12;
	for (let i = 0; i < total; i++) {
		frames.push({ type: "message_end", messageId: `root-${i}`, message: { role: "user", content: `root ${i}` } });
		frames.push({ type: "subagent_event", payload: { id: owner, event: { type: "message_end", messageId: `child-${i}`, message: { role: "assistant", content: `child ${i}` } } } });
		frames.push({ type: "extension_error", error: `runtime ${i}` });
	}
	frames.push({ type: "message_update", messageId: "active-assistant", message: { role: "assistant", content: "Current root assistant" } });
	frames.push({ type: "extension_ui_request", id: "paged-confirm", method: "confirm", title: "Continue?" });
	assert.equal((await source.rpc({ id: "populate", type: "get_test_emit", frames })).success, true);

	const client = await Client.open(h.socket);
	t.after(() => client.close());
	client.send({ t: "hello", client: "paged-window", protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript: true });
	const snapshot = await client.waitFor("snapshot");
	const tail = snapshot.transcriptPage;
	assert.ok(tail?.before);
	assert.equal(tail.supportsOldest, true);
	assert.equal(tail.after, null);
	assert.deepEqual(snapshot.messages, []);
	assert.deepEqual(snapshot.subagents, []);
	assert.equal(snapshot.runtimeEvents, undefined);
	assert.equal(textOf(snapshot.inflight?.message), "Current root assistant");
	assert.deepEqual(snapshot.runningTools.map(tool => tool.toolCallId), ["root-running"]);
	assert.deepEqual(snapshot.pendingUi.map(ui => ui.id), ["paged-confirm"]);
	const active = tail.activeSubagents?.[0]?.payload;
	assert.ok(isRecord(active) && active.id === owner);
	assert.deepEqual(subagentTranscript(active.transcript).entries.map(entry => entry.id), ["tool:child-running"]);

	const from = client.mark();
	await source.rpc({ id: "while-paging", type: "get_test_emit", frames: [{ type: "notice", level: "info", message: "New live note" }] });
	const live = await client.waitFor("event", event => event.ev.type === "notice" && event.ev.message === "New live note", from);
	assert.ok(live.transcriptReceipt);
	assert.equal(live.transcriptReceipt.generation, tail.generation);
	assert.ok(live.transcriptReceipt.watermark > tail.watermark);

	const pagedRoots = new Set<string>();
	const pagedChildren = new Set<string>();
	const pagedRuntime = new Set<unknown>();
	let oldestAnchor: string | null = null;
	let page: typeof tail | null = tail;
	for (let i = 0; page; i++) {
		const children: SubagentEntry[] = page.subagents.flatMap(frame => isRecord(frame.payload) ? subagentTranscript(frame.payload.transcript).entries : []);
		assert.ok(page.messages.length + children.length + page.runtimeEvents.length <= TRANSCRIPT_PAGE_SIZE);
		for (const message of page.messages) if (textOf(message).startsWith("root ")) pagedRoots.add(textOf(message));
		for (const entry of children) if (textOf(entry.message).startsWith("child ")) pagedChildren.add(textOf(entry.message));
		for (const event of page.runtimeEvents) if (event.type === "extension_error") pagedRuntime.add(event.error);
		assert.ok(!page.messages.some(message => isRecord(message) && message.message === "New live note"));
		if (!page.before) {
			oldestAnchor = page.anchor;
			break;
		}
		const requestId = `earlier-${i}`;
		client.send({ t: "transcript_page", generation: tail.generation, requestId, before: page.before });
		const reply = await client.waitFor("transcript_page", msg => msg.requestId === requestId);
		assert.ok(reply.page);
		assert.equal(reply.inflight, undefined, "older pages do not replace current control state");
		assert.ok(reply.page.watermark >= live.transcriptReceipt.watermark);
		assert.notEqual(reply.page.before, page.before, "the continuation advances strictly backward");
		page = reply.page;
	}
	assert.deepEqual([pagedRoots.size, pagedChildren.size, pagedRuntime.size], [total, total, total]);

	assert.ok(oldestAnchor);
	client.send({ t: "transcript_page", generation: tail.generation, requestId: "around-anchor", before: null, anchor: oldestAnchor });
	const around = await client.waitFor("transcript_page", msg => msg.requestId === "around-anchor");
	assert.equal(around.page?.anchor, oldestAnchor);
	assert.deepEqual(around.inflight, snapshot.inflight);
	assert.deepEqual(around.runningTools, snapshot.runningTools);

	client.send({ t: "transcript_page", generation: tail.generation, requestId: "oldest", before: null, direction: "oldest" });
	const oldest = await client.waitFor("transcript_page", msg => msg.requestId === "oldest");
	assert.ok(oldest.page?.after);
	assert.equal(oldest.page.before, null);
	assert.equal(oldest.page.anchor, oldestAnchor);
	assert.equal(oldest.page.after, around.page?.after);
	assert.equal(textOf(oldest.page.messages[0]), "root 0");
	assert.equal(oldest.page.activeSubagents, undefined);
	assert.equal(oldest.inflight, undefined);
	assert.equal(oldest.runningTools, undefined);

	for (const [requestId, bounds] of [["oldest-with-cursor", { before: tail.before }], ["oldest-with-anchor", { before: null, anchor: oldestAnchor }]] as const) {
		client.send({ t: "transcript_page", generation: tail.generation, requestId, direction: "oldest", ...bounds });
		assert.equal((await client.waitFor("transcript_page", msg => msg.requestId === requestId)).page, null);
	}

	const paused = await Client.open(h.socket);
	t.after(() => paused.close());
	paused.send({ t: "hello", client: "paged-anchor", protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript: true, transcriptAnchor: oldestAnchor });
	const anchored = (await paused.waitFor("snapshot")).transcriptPage;
	assert.ok(anchored?.after);
	assert.equal(anchored.anchor, oldestAnchor);
	assert.equal(anchored.before, null);
	assert.equal(anchored.offset, 0);
	paused.send({ t: "transcript_page", generation: anchored.generation, requestId: "toward-tail", before: anchored.after, direction: "newer" });
	const newer = (await paused.waitFor("transcript_page")).page;
	assert.ok(newer && newer.offset > anchored.offset);
});

test("paged reset invalidates cursors, and paged live completions do not resend root history", async t => {
	const h = await launch(t);
	const { client: source } = await h.connect();
	const client = await Client.open(h.socket);
	t.after(() => client.close());
	client.send({ t: "hello", client: "paged-window", protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript: true });
	const page = (await client.waitFor("snapshot")).transcriptPage;
	assert.ok(page);
	const from = client.mark();
	await source.prompt("echo paged completion");
	const completion = await client.waitFor("event", msg => msg.ev.type === "agent_end", from);
	assert.equal(Object.hasOwn(completion.ev, "messages"), false);
	assert.equal(completion.transcriptReceipt?.generation, page.generation);
	const resetFrom = client.mark();
	await source.rpc({ id: "switch", type: "new_session" });
	const reset = await client.waitFor("reset", msg => msg.transcriptPage?.generation !== page.generation, resetFrom);
	assert.ok(reset.transcriptPage);
	assert.equal(reset.transcriptPage.rootCount, 0);
	client.send({ t: "transcript_page", generation: page.generation, requestId: "stale-page", before: page.anchor });
	assert.equal((await client.waitFor("transcript_page", msg => msg.requestId === "stale-page")).page, null);
	client.send({ t: "transcript_page", generation: page.generation, requestId: "stale-oldest", before: null, direction: "oldest" });
	assert.equal((await client.waitFor("transcript_page", msg => msg.requestId === "stale-oldest")).page, null);
});

test("aborting while an ask dialog is open cancels it: ui_resolved, idle, no pendingUi", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const from = c.mark();
	c.send({ t: "rpc", cmd: { id: "ask", type: "prompt", message: "ask" } });
	await c.waitFor("meta", m => m.meta.status === "waiting", from);
	await c.rpc({ id: "a1", type: "abort" });
	await c.waitFor("ui_resolved", () => true, from);
	const result = await c.event("prompt_result", () => true, from);
	assert.equal(result.status, "aborted");
	await c.waitFor("meta", m => m.meta.status === "idle", from);
	const { snapshot } = await h.connect("second");
	assert.deepEqual(snapshot.pendingUi, []);
});

test(
	"fast edit: file changed before the host sees tool_execution_start still records the change from details.oldText",
	async t => {
		const h = await launch(t, { env: { FAKE_OMP_TOOL_DELAY: "0" } });
		const { client: c } = await h.connect();
		fs.writeFileSync(path.join(h.cwd, "b.txt"), "one\ntwo\n");
		const from = c.mark();
		await c.prompt("edit b.txt two => TWO");
		await c.rpc({ id: "sync", type: "get_state" });
		const change = c.msgs.slice(from).find(m => m.t === "change");
		assert.ok(change, "change frame emitted");
		assert.equal(change.change.files[0].op, "update");
		assert.equal(fs.readFileSync(path.join(h.dir, "blobs", change.change.files[0].before ?? ""), "utf8"), "one\ntwo\n");
	},
);

async function queueMove(client: Client, requestId: string, move: QueueMove): Promise<QueueMoveResult> {
	client.send({ t: "queue", requestId, move });
	const { res } = await client.waitFor("response", message => message.res.id === requestId);
	const receipt = res.move as QueueMoveResult;
	assert.equal(res.success, receipt.kind !== "rejected" && receipt.kind !== "unknown");
	return receipt;
}

test("an armed destination dispatches a moved task only after confirmed source removal and release", async t => {
	const source = await launch(t);
	const destination = await launch(t);
	const { client: from } = await source.connect();
	const { client: to, snapshot } = await destination.connect();
	assert.equal(snapshot.queueMoves, true);
	const details = { title: "echo moved task", notes: "acceptance", subtasks: [{ title: "verify", done: true }], options: { model: "fake/fake-model", thinking: "high" } };
	from.send({ t: "queue", ops: [{ op: "add", ...details }] });
	to.send({ t: "queue", ops: [{ op: "autoRun", value: true }] });
	const original = (await from.waitFor("queue", m => m.queue?.tasks.length === 1)).queue!.tasks[0];
	await to.waitFor("queue", m => m.queue?.autoRun === true);
	const inspected = await queueMove(from, "move-inspect", { op: "inspect", ids: [original.id] });
	assert.ok(inspected.kind === "inspected");
	const malformed = await queueMove(to, "invalid-admit", { op: "admitHeld", tasks: [{ ...original, subtasks: null }] } as unknown as QueueMove);
	assert.equal(malformed.kind, "rejected", "the queue owner acknowledges planning failures without reporting a save");
	assert.deepEqual(readQueueFile(path.join(destination.dir, "queue.json")).tasks, []);
	const admitted = await queueMove(to, "move-admit", { op: "admitHeld", tasks: inspected.tasks });
	assert.ok(admitted.kind === "admitted");
	const destinationFile = path.join(destination.dir, "queue.json");
	const [held] = readQueueFile(destinationFile).tasks;
	assert.deepEqual(admitted.ids, [held.id]);
	assert.notEqual(held.id, original.id);
	assert.equal(held.status, "pending");
	assert.equal(held.notes, details.notes);
	assert.deepEqual(held.subtasks.map(({ title, done }) => ({ title, done })), details.subtasks);
	assert.deepEqual(held.options, details.options);
	assert.match(held.summary ?? "", /move pending/i);
	await sleep(600);
	assert.deepEqual(destination.fakeCommands("prompt"), [], "admission cannot send a prompt even with auto-run enabled");
	assert.deepEqual(await queueMove(from, "move-remove", { op: "remove", tasks: inspected.tasks }), { kind: "removed", count: 1 });
	assert.deepEqual(readQueueFile(path.join(source.dir, "queue.json")).tasks, []);
	assert.deepEqual(await queueMove(to, "move-release", { op: "release", ids: admitted.ids }), { kind: "released" });
	assert.equal(readQueueFile(destinationFile).tasks[0].interrupted, undefined);
	await to.waitFor("queue", m => m.queue?.tasks[0]?.id === held.id && m.queue.tasks[0].status === "done");
	assert.equal(destination.fakeCommands("prompt").length, 1);
});

test("an intervening source interruption leaves the stale destination copy held", async t => {
	const source = await launch(t);
	const destination = await launch(t);
	const { client: from } = await source.connect();
	const { client: to } = await destination.connect();
	from.send({ t: "queue", ops: [{ op: "add", title: "ask" }] });
	to.send({ t: "queue", ops: [{ op: "autoRun", value: true }] });
	const original = (await from.waitFor("queue", m => m.queue?.tasks.length === 1)).queue!.tasks[0];
	await to.waitFor("queue", m => m.queue?.autoRun === true);
	const inspected = await queueMove(from, "race-inspect", { op: "inspect", ids: [original.id] });
	assert.ok(inspected.kind === "inspected");
	from.send({ t: "queue", ops: [{ op: "autoRun", value: true }] });
	await from.waitFor("meta", m => m.meta.status === "waiting");
	await from.rpc({ id: "race-abort", type: "abort" });
	await from.waitFor("queue", m => m.queue?.tasks[0]?.summary === "Interrupted.");
	const admitted = await queueMove(to, "race-admit", { op: "admitHeld", tasks: inspected.tasks });
	assert.ok(admitted.kind === "admitted");
	assert.deepEqual(await queueMove(from, "race-remove", { op: "remove", tasks: inspected.tasks }), { kind: "removed", count: 0 });
	assert.equal(readQueueFile(path.join(source.dir, "queue.json")).tasks[0].id, original.id);
	await sleep(600);
	assert.deepEqual(destination.fakeCommands("prompt"), [], "the interrupted source turn was not replayed");
	const stored = readQueueFile(path.join(destination.dir, "queue.json"));
	assert.equal(stored.autoRun, true);
	assert.equal(stored.tasks[0].id, admitted.ids[0]);
	assert.ok(stored.tasks[0].interrupted);
});
