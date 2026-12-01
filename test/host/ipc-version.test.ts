// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { HOST_PROTOCOL_VERSION } from "../../src/shared/protocol";
import { Client, launch } from "./harness";

test("incompatible client gets actionable IPC error and cannot submit work", async t => {
	const host = await launch(t);
	const wrong = await Client.open(host.socket);
	t.after(() => wrong.close());
	wrong.send({ t: "hello", client: "old-client", protocolVersion: HOST_PROTOCOL_VERSION + 1 });
	const error = await wrong.waitFor("protocol_error");
	assert.equal(error.expected, HOST_PROTOCOL_VERSION);
	assert.match(error.message, /upgrade|restart/i);
	const { client } = await host.connect();
	const history = await client.rpc({ type: "get_messages", id: "history-after-rejection" });
	assert.equal(history.success, true);
	assert.ok(history.data && typeof history.data === "object" && "messages" in history.data);
	assert.deepEqual(history.data.messages, []);
});
