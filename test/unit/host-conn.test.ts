// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { test, type TestContext } from "node:test";
import { HostConnection } from "../../src/shared/host-conn";
import { HOST_PROTOCOL_VERSION } from "../../src/shared/protocol";

async function serverFor(t: TestContext, handle: (socket: net.Socket) => void): Promise<string> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-ipc-"));
	const address = process.platform === "win32" ? `\\\\.\\pipe\\pilot-test-${process.pid}-${path.basename(dir)}` : path.join(dir, "s.sock");
	const sockets = new Set<net.Socket>();
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		handle(socket);
	});
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(address, () => listening.resolve());
	await listening.promise;
	return address;
}

function snapshot(socket: net.Socket): void {
	socket.write(`${JSON.stringify({ t: "snapshot", protocolVersion: HOST_PROTOCOL_VERSION, meta: {}, messages: [], pendingUi: [], runningTools: [], commands: [], changes: [], state: null, inflight: null, presentation: { statuses: {}, widgets: {} }, subagents: [] })}\n`);
}

test("private host connection refuses incompatible IPC before use", async t => {
	const address = await serverFor(t, socket => {
		readline.createInterface({ input: socket }).once("line", () => {
			socket.end(`${JSON.stringify({ t: "protocol_error", expected: HOST_PROTOCOL_VERSION + 1, received: HOST_PROTOCOL_VERSION, message: "Upgrade or restart the session host: incompatible IPC." })}\n`);
		});
	});
	await assert.rejects(HostConnection.open(address, "test", 1000), /Upgrade or restart/);
});

test("private host RPC correlates reversed responses and clears requests on connection loss", async t => {
	const received: Array<{ id: string; type: string }> = [];
	const address = await serverFor(t, socket => {
		readline.createInterface({ input: socket }).on("line", line => {
			const message = JSON.parse(line);
			if (message.t === "hello") {
				assert.equal(message.protocolVersion, HOST_PROTOCOL_VERSION);
				snapshot(socket);
			} else if (message.t === "rpc") {
				received.push(message.cmd);
				if (received.length === 2) {
					for (const command of [...received].reverse()) socket.write(`${JSON.stringify({ t: "response", res: { type: "response", id: command.id, command: command.type, success: true, data: command.type } })}\n`);
				} else if (received.length === 3) socket.end();
			}
		});
	});
	const { conn } = await HostConnection.open(address, "test");
	const [first, second] = await Promise.all([conn.rpc({ type: "get_state" }), conn.rpc({ type: "get_available_models" })]);
	assert.equal(first.data, "get_state");
	assert.equal(second.data, "get_available_models");
	const lost = await conn.rpc({ type: "prompt", message: "do not replay" });
	assert.equal(lost.success, false);
	assert.match(String(lost.error), /closed the connection/);
	assert.equal(received.filter(command => command.type === "prompt").length, 1);
});
