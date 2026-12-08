// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import { isRecord, launch, until } from "./harness";

test("host admits a single compact across clients before OMP reports progress and forwards the real outcome", async t => {
	const host = await launch(t, { env: { FAKE_OMP_HOLD_COMPACT: "1" } });
	const { client } = await host.connect();
	await client.prompt("Include this history in the summary.");
	const from = client.mark();
	const original = client.rpc({ id: "compact", type: "compact" });
	await client.waitFor("state", ({ state }) => isRecord(state) && state.manualCompactionPending === true && state.isCompacting === false, from);

	const { client: other, snapshot } = await host.connect("other-window");
	assert.equal(snapshot.contextActionGuards, true);
	assert.ok(isRecord(snapshot.state) && snapshot.state.manualCompactionPending === true);
	assert.match(String((await other.rpc({ id: "duplicate", type: "compact" })).error), /already in progress/);
	for (const message of ["/compact snapcompact", "/compact:snapcompact"]) {
		assert.match(String((await other.rpc({ id: `slash-${message}`, type: "prompt", message })).error), /already in progress/);
	}
	assert.match(String((await other.rpc({ id: "switch", type: "new_session" })).error), /before changing conversations/);
	assert.equal(host.fakeCommands("compact").length, 1);
	assert.deepEqual(host.fakeCommands("prompt").map(command => command.message), ["Include this history in the summary."]);
	assert.equal(host.fakeCommands("new_session").length, 0);
	assert.equal((await other.rpc({ id: "abort", type: "abort" })).success, true);

	const refusedFrom = other.mark();
	await other.rpc({ id: "refuse", type: "get_test_release_compact", error: "Not enough history" });
	assert.equal((await original).error, "Not enough history");
	await other.waitFor("state", ({ state }) => isRecord(state) && state.manualCompactionPending === undefined, refusedFrom);

	await other.rpc({ id: "auto-start", type: "get_test_emit", state: { isCompacting: true }, frames: [{ type: "auto_compaction_start", reason: "threshold", action: "context-full" }] });
	assert.match(String((await other.rpc({ id: "blocked-by-auto", type: "compact" })).error), /already in progress/);
	assert.equal(host.fakeCommands("compact").length, 1);
	await other.rpc({ id: "auto-end", type: "get_test_emit", state: { isCompacting: false }, frames: [{ type: "auto_compaction_end", aborted: false, willRetry: false, action: "context-full" }] });

	const handoffFrom = other.mark();
	await other.rpc({ id: "handoff-start", type: "get_test_emit", frames: [{ type: "manual_compaction_start", mode: "handoff" }] });
	await other.waitFor("state", ({ state }) => isRecord(state) && state.contextCompacting === true && state.isCompacting === false, handoffFrom);
	assert.match(String((await other.rpc({ id: "blocked-by-handoff", type: "compact" })).error), /already in progress/);
	assert.equal(host.fakeCommands("compact").length, 1);
	await other.rpc({ id: "handoff-end", type: "get_test_emit", frames: [{ type: "manual_compaction_end", mode: "handoff", aborted: true }] });
	// The emitting client's RPC reply does not guarantee delivery on the retrying client's socket.
	await client.event("manual_compaction_end", ev => ev.mode === "handoff" && ev.aborted === true, from);

	const retryFrom = client.mark();
	const retry = client.rpc({ id: "retry", type: "compact" });
	await client.waitFor("state", ({ state }) => isRecord(state) && state.manualCompactionPending === true, retryFrom);
	await other.rpc({ id: "complete", type: "get_test_release_compact" });
	await client.event("manual_compaction_start", undefined, retryFrom);
	const completed = await client.event("manual_compaction_end", undefined, retryFrom);
	const result = await retry;
	assert.equal(result.success, true);
	assert.ok(isRecord(result.data) && isRecord(completed.result));
	const summary = completed.result.summary;
	assert.equal(summary, result.data.summary);
	const messages = await client.rpc({ id: "messages", type: "get_messages" });
	assert.ok(isRecord(messages.data) && Array.isArray(messages.data.messages));
	assert.ok(messages.data.messages.some((message: unknown) => isRecord(message) && message.summary === summary));
});

test("host keeps native option-bearing slash compaction guarded after admission and before progress", async t => {
	const host = await launch(t, { env: { FAKE_OMP_HOLD_COMPACT: "1" } });
	const { client } = await host.connect();
	const from = client.mark();
	const admitted = await client.rpc({ id: "slash", type: "prompt", message: "/compact snapcompact" });
	assert.equal(admitted.success, true);
	assert.ok(!client.msgs.slice(from).some(message => message.t === "event" && message.ev.type === "manual_compaction_start"));
	assert.match(String((await client.rpc({ id: "duplicate", type: "compact" })).error), /already in progress/);
	assert.equal(host.fakeCommands("compact").length, 0);
	await client.rpc({ id: "complete", type: "get_test_release_compact" });
	const completed = await client.event("manual_compaction_end", undefined, from);
	assert.equal(completed.aborted, false);
	assert.ok(isRecord(completed.result) && typeof completed.result.summary === "string");
});

test("host publishes the OMP-confirmed auto-compaction value and rejects overlapping writes during confirmation", async t => {
	const host = await launch(t);
	const { client, snapshot } = await host.connect();
	const { client: other } = await host.connect("other-window");
	const guard = { sessionId: snapshot.meta.ompSessionId, sessionFile: snapshot.meta.ompSessionFile, expectedAutoCompactionEnabled: true };
	assert.ok(isRecord(snapshot.state) && snapshot.state.autoCompactionEnabled === true);
	await client.rpc({ id: "hold", type: "get_test_hold_state" });
	const reads = () => host.fakeCommands("get_state").filter(command => typeof command.id === "string" && command.id.startsWith("h:")).length;
	const before = reads();
	const from = other.mark();
	const response = client.waitFor("response", ({ res }) => res.id === "disable", client.mark());
	client.send({ t: "rpc", cmd: { id: "disable", type: "set_auto_compaction", enabled: false }, guard });
	const pending = await other.waitFor("state", ({ state }) => isRecord(state) && state.autoCompactionPending === true, from);
	assert.ok(isRecord(pending.state) && pending.state.autoCompactionEnabled === true);
	await until(() => reads() > before, "OMP holds the confirmation read");
	assert.match(String((await other.rpc({ id: "overlap", type: "set_auto_compaction", enabled: true })).error), /already pending/);
	assert.deepEqual(host.fakeCommands("set_auto_compaction").map(command => command.enabled), [false]);

	const native = await other.rpc({ id: "read", type: "get_state" });
	assert.ok(isRecord(native.data) && native.data.autoCompactionEnabled === false);
	await other.rpc({ id: "release", type: "get_test_release_state" });
	assert.deepEqual((await response).res.data, { enabled: false });
	await other.waitFor("state", ({ state }) => isRecord(state) && state.autoCompactionEnabled === false && state.autoCompactionPending === undefined, from);
	const stale = other.waitFor("response", ({ res }) => res.id === "stale-toggle", other.mark());
	other.send({ t: "rpc", cmd: { id: "stale-toggle", type: "set_auto_compaction", enabled: false }, guard });
	assert.match(String((await stale).res.error), /setting changed/);
	assert.deepEqual(host.fakeCommands("set_auto_compaction").map(command => command.enabled), [false]);
	assert.deepEqual((await other.rpc({ id: "enable", type: "set_auto_compaction", enabled: true })).data, { enabled: true });
	const after = await host.connect("reopened-window");
	assert.ok(isRecord(after.snapshot.state) && after.snapshot.state.autoCompactionEnabled === true);
});

test("host preserves the native setting when OMP refuses a toggle and rejects old or unknown targets", async t => {
	const host = await launch(t, { env: { FAKE_OMP_REFUSE_AUTO_COMPACTION: "1" } });
	const { client, snapshot } = await host.connect();
	const mark = client.mark();
	const refused = await client.rpc({ id: "refused", type: "set_auto_compaction", enabled: false });
	assert.equal(refused.success, false);
	assert.equal(refused.error, "Auto-compaction override refused");
	const states = client.msgs.slice(mark).filter(message => message.t === "state");
	const latest = states.at(-1)?.state;
	assert.ok(isRecord(latest) && latest.autoCompactionEnabled === true && latest.autoCompactionPending === undefined);

	await client.rpc({ id: "new", type: "new_session" });
	await client.waitFor("meta", ({ meta }) => meta.ompSessionId !== snapshot.meta.ompSessionId && meta.permissionState?.status === "ready", mark);
	const stale = client.waitFor("response", ({ res }) => res.id === "stale", client.mark());
	client.send({ t: "rpc", cmd: { id: "stale", type: "compact" }, guard: { sessionId: snapshot.meta.ompSessionId } });
	assert.match(String((await stale).res.error), /active conversation changed/);
	assert.equal(host.fakeCommands("compact").length, 0);

	const unknown = client.mark();
	await client.rpc({ id: "unset", type: "get_test_emit", state: { autoCompactionEnabled: null }, frames: [{ type: "config_update" }] });
	await client.waitFor("state", ({ state }) => isRecord(state) && typeof state.autoCompactionEnabled !== "boolean", unknown);
	assert.match(String((await client.rpc({ id: "unknown", type: "set_auto_compaction", enabled: false })).error), /has not reported/);
	assert.equal(host.fakeCommands("set_auto_compaction").length, 1);
});

test("the stopped host preserves the last reported Context usage for reopening", async t => {
	const host = await launch(t);
	const { client } = await host.connect();
	const from = client.mark();
	await client.prompt("Include this history in the usage totals.");
	const { state } = await client.waitFor("state", ({ state }) => isRecord(state) && isRecord(state.contextUsage) &&
		typeof state.contextUsage.tokens === "number" && state.contextUsage.tokens > 0 && isRecord(state.responseUsage) && state.responseUsage.responseCount === 1, from);
	assert.ok(isRecord(state));
	client.send({ t: "stop" });
	const { meta } = await client.waitFor("meta", ({ meta }) => meta.status === "stopped", from);
	const expected = { contextUsage: state.contextUsage, responseUsage: state.responseUsage };
	assert.deepEqual(meta.stoppedUsage, expected);
	assert.deepEqual(host.meta().stoppedUsage, expected);
});
