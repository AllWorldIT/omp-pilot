// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as readline from "node:readline";
import { claimTerminalHandoff, launchHost, releaseTerminalHandoff, sendToHost, setSessionPermissionMode, terminalHandoffActive, terminalLockPath, terminalResumeArgs, transferTerminalHandoff, writeMetaFile } from "../../src/shared/launch";
import { lockOwner, processStamp } from "../../src/shared/process-lock";
import { HOST_PROTOCOL_VERSION, type SessionMeta, sessionDir } from "../../src/shared/protocol";
import { writeLaunchArgs, writeSessionToggles } from "../../src/shared/session-config";

function isolatedHome(t: { after(fn: () => void): void }): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-terminal-"));
	const old = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (old === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = old;
		fs.rmSync(home, { recursive: true, force: true });
	});
	return home;
}

function savedSession(home: string, policy: Partial<SessionMeta> = {}): SessionMeta {
	const meta: SessionMeta = {
		id: "session", cwd: home, title: "test", status: "stopped", pid: 0, socket: path.join(home, "host.sock"),
		createdAt: Date.now(), updatedAt: Date.now(), changedFiles: 0, ...policy,
	};
	fs.mkdirSync(sessionDir(meta.id), { recursive: true });
	writeMetaFile(meta.id, meta);
	return meta;
}

test("terminal resume preserves saved flags and loads the session capability overlay without host RPC defaults", t => {
	const home = isolatedHome(t);
	const saved = ["--profile", "work", "--config", path.join(home, "custom.yml"), "--model", "provider/model", "--thinking", "high", "--approval-mode", "always-ask", "--no-skills"];
	writeLaunchArgs("session", saved);
	writeSessionToggles("session", { disabled: [], tools: { "bash.enabled": false, "find.enabled": false } });
	const transcript = path.join(home, "canonical.jsonl");
	const overlay = path.join(path.dirname(terminalLockPath("session")), "session-overlay.yml");
	const argv = terminalResumeArgs("session", transcript, process.execPath, home);
	for (const [flag, value] of [["--profile", "work"], ["--model", "provider/model"], ["--thinking", "high"]]) assert.equal(argv[argv.indexOf(flag) + 1], value);
	assert.ok(argv.includes("--no-skills"));
	assert.deepEqual(argv.flatMap((flag, index) => flag === "--config" ? [argv[index + 1]] : []), [path.join(home, "custom.yml"), overlay]);
	assert.equal(argv[argv.lastIndexOf("--approval-mode") + 1], "always-ask");
	assert.equal(argv.filter(flag => flag === "--resume").length, 1);
	assert.equal(argv[argv.indexOf("--resume") + 1], transcript);
	assert.ok(!argv.includes("--mode") && !argv.includes("rpc") && !argv.includes("rpc-ui"));
	assert.deepEqual(JSON.parse(fs.readFileSync(overlay, "utf8")), { bash: { enabled: false }, find: { enabled: "off" } });
	assert.equal(fs.readFileSync(path.join(path.dirname(overlay), "launch.json"), "utf8"), JSON.stringify({ ompArgs: saved }));
});

test("terminal resume removes an obsolete capability overlay when no session overrides remain", t => {
	const home = isolatedHome(t);
	writeLaunchArgs("session", ["--model", "provider/model", "--approval-mode", "always-ask"]);
	writeSessionToggles("session", { disabled: [], tools: { "bash.enabled": false } });
	const transcript = path.join(home, "canonical.jsonl");
	const overlay = path.join(path.dirname(terminalLockPath("session")), "session-overlay.yml");
	terminalResumeArgs("session", transcript, process.execPath, home);
	assert.equal(fs.existsSync(overlay), true);
	writeSessionToggles("session", { disabled: [], tools: {} });
	assert.deepEqual(terminalResumeArgs("session", transcript, process.execPath, home), ["--model", "provider/model", "--approval-mode", "always-ask", "--resume", transcript]);
	assert.equal(fs.existsSync(overlay), false);
});

test("terminal handoff refuses explicitly selected stopped Plan", t => {
	const home = isolatedHome(t);
	savedSession(home, { permissionMode: "ask", permissionState: { status: "ready", revision: 1 } });
	writeLaunchArgs("session", ["--approval-mode", "plan"]);
	assert.throws(() => terminalResumeArgs("session", path.join(home, "canonical.jsonl"), process.execPath, home), /unavailable in Plan mode/);
});

test("terminal handoff refuses inherited stopped Plan until a later explicit non-Plan selection", async t => {
	const home = isolatedHome(t);
	const transcript = path.join(home, "canonical.jsonl");
	const meta = savedSession(home, { permissionMode: "plan", permissionState: { status: "ready", revision: 1 } });
	writeLaunchArgs(meta.id, ["--model", "provider/model"]);
	assert.throws(() => terminalResumeArgs(meta.id, transcript, process.execPath, home), /unavailable in Plan mode/);
	writeLaunchArgs(meta.id, ["--model", "provider/model", "--approval-mode", "always-ask"]);
	assert.throws(() => terminalResumeArgs(meta.id, transcript, process.execPath, home), /unavailable in Plan mode/);

	assert.equal(await setSessionPermissionMode(meta, "ask"), true);
	assert.deepEqual(terminalResumeArgs(meta.id, transcript, process.execPath, home), ["--model", "provider/model", "--approval-mode", "always-ask", "--resume", transcript]);
});

test("terminal handoff applies a known inherited non-Plan policy to the native terminal", t => {
	const home = isolatedHome(t);
	const meta = savedSession(home, { permissionMode: "ask", permissionState: { status: "ready", revision: 1 } });
	const transcript = path.join(home, "canonical.jsonl");
	assert.deepEqual(terminalResumeArgs(meta.id, transcript, process.execPath, home), ["--approval-mode", "always-ask", "--resume", transcript]);
});

test("terminal handoff asks for a Pilot acknowledgement when the stopped policy is unknown", t => {
	const home = isolatedHome(t);
	const meta = savedSession(home);
	assert.throws(() => terminalResumeArgs(meta.id, path.join(home, "canonical.jsonl"), process.execPath, home), /resume.*Pilot.*acknowledg/i);
});

for (const status of ["initializing", "error"] as const) {
	test(`terminal handoff blocks a live ${status === "initializing" ? "pending" : "failed"} policy transition despite saved non-Plan flags`, t => {
		const home = isolatedHome(t);
		const meta = savedSession(home, {
			status: "idle", pid: process.pid, permissionMode: "ask", permissionState: { status, requested: "plan", revision: 2 },
		});
		writeLaunchArgs(meta.id, ["--approval-mode", "always-ask"]);
		assert.throws(() => terminalResumeArgs(meta.id, path.join(home, "canonical.jsonl"), process.execPath, home), /acknowledg/i);
	});
}

test("terminal reservation blocks duplicate handoffs and host launch before launch state is written", t => {
	isolatedHome(t);
	const token = claimTerminalHandoff("session");
	assert.ok(token);
	assert.equal(terminalHandoffActive("session"), true);
	assert.equal(claimTerminalHandoff("session"), undefined);
	assert.throws(() => launchHost({ hostScript: "unused", omp: "unused", hostVersion: "test", extraArgs: [] }, { id: "session", cwd: os.tmpdir() }), /reserved/);
	assert.equal(fs.existsSync(path.join(path.dirname(terminalLockPath("session")), "launch.json")), false);
	assert.equal(releaseTerminalHandoff("session", "another-token"), false);
	assert.equal(terminalHandoffActive("session"), true);
	assert.equal(releaseTerminalHandoff("session", token), true);
	assert.equal(terminalHandoffActive("session"), false);
});

test("terminal reservation follows the actual terminal process and becomes reclaimable on exit", async t => {
	isolatedHome(t);
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
	t.after(() => { child.kill(); });
	await once(child, "spawn");
	assert.ok(child.pid);
	const token = claimTerminalHandoff("session");
	assert.ok(token);
	assert.equal(transferTerminalHandoff("session", token, child.pid), true);
	assert.equal(lockOwner(terminalLockPath("session"))?.pid, child.pid);
	assert.equal(terminalHandoffActive("session"), true);
	assert.equal(claimTerminalHandoff("session"), undefined);
	const exited = once(child, "exit");
	child.kill();
	await exited;
	assert.equal(terminalHandoffActive("session"), false);
	const successor = claimTerminalHandoff("session");
	assert.ok(successor);
	assert.notEqual(successor, token);
	assert.equal(releaseTerminalHandoff("session", token), false, "an old terminal callback must not release a new owner");
	assert.equal(releaseTerminalHandoff("session", successor), true);
});

test("dead owners and stale partial locks recover, but a fresh partial lock fails closed", t => {
	isolatedHome(t);
	const file = terminalLockPath("session");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "");
	assert.equal(terminalHandoffActive("session"), true);
	assert.equal(claimTerminalHandoff("session"), undefined);
	const old = new Date(Date.now() - 10_000);
	fs.utimesSync(file, old, old);
	assert.equal(terminalHandoffActive("session"), false);
	const token = claimTerminalHandoff("session");
	assert.ok(token);
	assert.equal(releaseTerminalHandoff("session", token), true);
	const dead = spawnSync(process.execPath, ["-e", ""]).pid;
	fs.writeFileSync(file, JSON.stringify(processStamp(dead)));
	assert.equal(terminalHandoffActive("session"), false);
	assert.ok(claimTerminalHandoff("session"));
});

for (const compatible of [true, false]) {
	test(`control connection ${compatible ? "handshakes before sending" : "rejects incompatible hosts without sending"} a command`, async t => {
		const home = isolatedHome(t);
		const socket = process.platform === "win32" ? `\\\\.\\pipe\\omp-terminal-test-${process.pid}-${compatible}` : path.join(home, "host.sock");
		const received: unknown[] = [];
		const server = net.createServer(sock => {
			const lines = readline.createInterface({ input: sock });
			lines.on("line", line => {
				const frame = JSON.parse(line) as { t: string };
				received.push(frame);
				if (frame.t === "hello") sock.write(`${JSON.stringify({ t: "snapshot", protocolVersion: compatible ? HOST_PROTOCOL_VERSION : HOST_PROTOCOL_VERSION + 1 })}\n`);
			});
			sock.on("close", () => lines.close());
		});
		t.after(() => { server.close(); });
		server.listen(socket);
		await once(server, "listening");
		const meta: SessionMeta = { id: "session", cwd: home, title: "test", status: "idle", pid: process.pid, socket, createdAt: 0, updatedAt: 0, changedFiles: 0 };
		assert.equal(await sendToHost(meta, { t: "stop" }), compatible);
		// Await peer EOF so command delivery, not just the client's write callback, is observed.
		const closed = once(server, "close");
		server.close();
		await closed;
		assert.deepEqual(received, compatible ? [{ t: "hello", client: "control", protocolVersion: HOST_PROTOCOL_VERSION }, { t: "stop" }] : [{ t: "hello", client: "control", protocolVersion: HOST_PROTOCOL_VERSION }]);
	});
}

for (const { name, reply, result } of [
	{ name: "sends the exact stop after accepting a compatible snapshot", reply: "idle", result: true },
	{ name: "returns the declined waiting host snapshot despite its older version", reply: "waiting", result: "snapshot" },
	{ name: "reports an explicitly confirmed older protocol without sending stop", reply: HOST_PROTOCOL_VERSION - 1, result: "older-protocol" },
	{ name: "rejects a newer protocol error without sending stop", reply: HOST_PROTOCOL_VERSION + 1, result: false },
	{ name: "rejects a disconnect without protocol evidence or sending stop", reply: null, result: false },
] as const) {
	test(`guarded control connection ${name}`, { timeout: 5000 }, async t => {
		const home = isolatedHome(t);
		const socket = process.platform === "win32" ? `\\\\.\\pipe\\omp-terminal-test-${process.pid}-guarded-${reply}` : path.join(home, "host.sock");
		const meta: SessionMeta = { id: "session", cwd: home, title: "test", status: "idle", pid: 1, socket, createdAt: 0, updatedAt: 0, changedFiles: 0 };
		const response = typeof reply === "number"
			? { t: "protocol_error" as const, expected: reply, received: HOST_PROTOCOL_VERSION, message: "Protocol mismatch" }
			: reply === null ? null : {
				t: "snapshot" as const,
				protocolVersion: reply === "waiting" ? HOST_PROTOCOL_VERSION - 1 : HOST_PROTOCOL_VERSION,
				meta: { ...meta, status: reply, pid: reply === "waiting" ? 2 : meta.pid, updatedAt: 1 },
			};
		const received: { t: string }[] = [];
		const server = net.createServer(sock => {
			t.after(() => { sock.destroy(); });
			const lines = readline.createInterface({ input: sock });
			lines.on("line", line => {
				const frame = JSON.parse(line) as { t: string };
				received.push(frame);
				if (frame.t !== "hello") return;
				if (response === null) {
					sock.end();
					return;
				}
				const message = `${JSON.stringify(response)}\n`;
				if (response.t === "protocol_error") sock.end(message);
				else sock.write(message);
			});
			sock.on("close", () => lines.close());
		});
		t.after(() => { server.close(); });
		server.listen(socket);
		await once(server, "listening");

		const checked: SessionMeta[] = [];
		const actual = await sendToHost(meta, { t: "stop" }, snapshot => {
			checked.push(snapshot);
			return snapshot.status === "idle" && snapshot.pid === meta.pid;
		});
		// Drain the server side before asserting that no command came after the hello.
		const closed = once(server, "close");
		server.close();
		await closed;

		const snapshot = response?.t === "snapshot" ? response.meta : undefined;
		assert.deepEqual(checked, snapshot ? [snapshot] : []);
		assert.deepEqual(actual, result === "snapshot" ? snapshot : result);
		assert.equal(received.shift()?.t, "hello");
		assert.deepEqual(received, result === true ? [{ t: "stop" }] : []);
	});
}
