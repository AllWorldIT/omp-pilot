// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import { SUBAGENT_STEERING_TYPE } from "../../src/shared/transcript-output";
import { alive, isRecord, launch, until } from "./harness";

const receipts = (messages: readonly unknown[]) => messages.filter(isRecord).filter(message => message.customType === SUBAGENT_STEERING_TYPE);

test("host retains acknowledged native steering once in its originating conversation without resending it", async t => {
	const h = await launch(t, { env: { FAKE_OMP_ACTIVE_SUBAGENT: "1", FAKE_OMP_IGNORE_COMMAND: "steer_subagent" } });
	const { client, snapshot: initial } = await h.connect();
	const origin = initial.conversationId;
	assert.ok(origin);
	const originFile = await until(() => h.meta().ompSessionFile, "origin transcript path");
	const text = ["  \t**literal** <img src=x> https://example.test/ 🌱", "", "[keep](./notes.md)  ", ""].join("\n");
	const failedText = "refused steering is not a receipt";
	const from = client.mark();
	client.send({ t: "rpc", cmd: { id: "refused", type: "steer_subagent", subagentId: "missing", message: failedText } });
	client.send({ t: "rpc", cmd: { id: "accepted", type: "steer_subagent", subagentId: "writer", message: text } });
	const commands = await until(() => {
		const pending = h.fakeCommands("steer_subagent");
		return pending.length === 2 ? pending : undefined;
	}, "native steering dispatches");
	assert.deepEqual(commands.map(command => [command.subagentId, command.message]), [["missing", failedText], ["writer", text]]);
	assert.deepEqual(receipts((await h.connect()).snapshot.messages), [], "pending sends are not accepted receipts");

	const accepted = { type: "response", command: "steer_subagent", id: commands[1].id, success: true };
	const refused = { type: "response", command: "steer_subagent", id: commands[0].id, success: false, error: "subagent not running" };
	await client.rpc({ id: "outcomes", type: "get_test_emit", frames: [accepted, refused, accepted] });
	assert.equal((await client.waitFor("response", value => value.res.id === "accepted", from)).res.success, true);
	assert.equal((await client.waitFor("response", value => value.res.id === "refused", from)).res.success, false);
	const live = await client.event("message_end", value => isRecord(value.message) && value.message.customType === SUBAGENT_STEERING_TYPE, from);
	assert.ok(isRecord(live.message));
	assert.equal(live.message.content, text);
	assert.deepEqual(live.message.record, { status: "accepted", subagentId: "writer", agent: "writer" });
	assert.deepEqual(receipts((await h.connect()).snapshot.messages), [live.message]);

	client.send({ t: "rpc", cmd: { id: "late", type: "steer_subagent", subagentId: "second-recipient", message: text } });
	const late = await until(() => h.fakeCommands("steer_subagent")[2], "delayed native steering dispatch");
	const switchAt = client.mark();
	assert.equal((await client.rpc({ id: "switch-away", type: "new_session" })).success, true);
	const switched = await client.waitFor("reset", value => Boolean(value.conversationId && value.conversationId !== origin), switchAt);
	assert.deepEqual(receipts(switched.messages), []);
	const outside = client.mark();
	client.send({ t: "rpc", cmd: { id: "stale-picker", type: "steer_subagent", subagentId: "writer", message: "stale" }, guard: { sessionId: origin } });
	assert.equal((await client.waitFor("response", value => value.res.id === "stale-picker", outside)).res.success, false);
	await client.rpc({ id: "complete-late", type: "get_test_emit", frames: [{ ...accepted, id: late.id }] });
	assert.equal((await client.waitFor("response", value => value.res.id === "late", outside)).res.success, true);
	assert.deepEqual(receipts((await h.connect()).snapshot.messages), []);
	assert.ok(!client.msgs.slice(outside).some(value => value.t === "event" && value.ev.type === "message_end" && receipts([value.ev.message]).length));

	const switchBackAt = client.mark();
	assert.equal((await client.rpc({ id: "return-home", type: "switch_session", sessionPath: originFile })).success, true);
	const rebound = await client.waitFor("reset", value => value.conversationId === origin, switchBackAt);
	const rows = receipts(rebound.messages);
	assert.equal(rows.length, 2);
	assert.deepEqual(rows[0], live.message);
	assert.equal(rows[1].content, text);
	assert.deepEqual(rows[1].record, { status: "accepted", subagentId: "second-recipient" });
	assert.notEqual(rows[0].messageId, rows[1].messageId);
	assert.ok(!client.msgs.slice(from).some(value => value.t === "event" && ["irc_message", "subagent_event"].includes(value.ev.type)));

	const before = h.meta();
	client.send({ t: "stop" });
	await client.waitFor("meta", value => value.meta.status === "stopped");
	await until(() => !alive(before.pid) && !alive(before.ompPid), "host and child exit");
	await h.start();
	const restored = await h.connect();
	assert.equal(restored.snapshot.conversationId, origin);
	assert.deepEqual(receipts(restored.snapshot.messages), rows);
	assert.equal(h.fakeCommands("steer_subagent").length, 3, "restart replay must not send any steering to OMP");
});
