// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Session host lifecycle: stop, resume by id, crash recovery, SIGHUP, --goal, one host per session.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, Host, alive, isRecord, launch, textOf, until } from "./harness";
import { HOST_PROTOCOL_VERSION } from "../../src/shared/protocol";

/** Kills a session's host and omp like a crash or a power cut would (no chance to write "stopped"). */
async function crash(h: Host): Promise<void> {
	const { pid, ompPid } = h.meta();
	process.kill(pid, "SIGKILL");
	if (ompPid) process.kill(ompPid, "SIGKILL");
	await until(() => !alive(pid) && !alive(ompPid), "host and omp gone");
}

test("host crash mid-turn: resume preserves history but requires explicit continuation", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	c.send({ t: "rpc", cmd: { id: "long", type: "prompt", message: "slow 5000" } });
	await until(() => h.meta().status === "working", "turn running");
	const transcript = h.meta().ompSessionFile;
	await crash(h);
	await h.start();
	const { client, snapshot } = await h.connect("after-crash");
	assert.equal(snapshot.meta.status, "idle");
	assert.ok(snapshot.messages.some(m => isRecord(m) && m.role === "notice" && String(m.message).includes("side effects")));
	const argvs = h.fakeEntries().flatMap(e => (e.kind === "argv" && e.argv ? [e.argv] : []));
	const resumed = argvs[argvs.length - 1];
	assert.equal(resumed[resumed.indexOf("--resume") + 1], transcript);
	assert.ok(!resumed.includes("--restore"));
	assert.deepEqual(h.fakeCommands("prompt").map(p => p.message), ["slow 5000"]);
	const result = await client.prompt("echo explicit continuation");
	assert.equal(result.status, "completed");
});

test("two launches of one session at once start one host and one omp", async t => {
	const h = new Host(`t${process.pid}-twice`);
	t.after(() => h.dispose());
	await Promise.all([h.spawnLauncher(), h.spawnLauncher()]);
	const { pid } = await until(() => (h.metaOrUndefined()?.ompPid ? h.meta() : undefined), "a host started");
	await h.waitListening();
	await h.connect();
	await sleep(1000);
	assert.equal(h.fakeEntries().filter(e => e.kind === "argv").length, 1);
	// The second launch left the first host serving the session.
	assert.equal(h.meta().pid, pid);
	assert.ok(alive(pid));
});

test("omp exiting with an error: its last stderr line is the exit reason", async t => {
	const h = new Host(`t${process.pid}-stderr`);
	t.after(() => h.dispose());
	await h.spawnLauncher(["--omp-arg", "--restore"]);
	const stopped = await until(() => {
		const m = h.metaOrUndefined();
		return m?.status === "stopped" ? m : undefined;
	}, "host stopped");
	t.assert.equal(stopped.exitCode, 2);
	assert.match(stopped.exitReason ?? "", /^exit code 2: Error: --restore requires an interactive terminal/);
});

test("RPC output failure after live acknowledgement loss remains the primary saved cause", async t => {
	for (const [label, env, expected] of [
		["diagnostic", {}, /RPC output delivery failed.*RPC output spool limit/],
		["silent", { FAKE_OMP_SILENT_FAILURE: "1" }, /exit code 1/],
	] as const) {
		const h = await launch(t, { env });
		const { client } = await h.connect(label);
		const from = client.mark();
		client.send({ t: "rpc", cmd: { id: "failure", type: "prompt", message: "rpc-delivery-failure" } });
		await client.waitFor("meta", message => message.meta.permissionState?.status === "error", from);
		const liveError = client.msgs.flatMap(message => message.t === "meta" ? [message.meta.permissionState?.error ?? ""] : []).find(error => /acknowledgement/i.test(error));
		assert.ok(liveError);
		assert.ok(!liveError.includes("ENOENT"));
		fs.writeFileSync(path.join(h.cwd, ".release-rpc-failure"), "release");
		const stderr = label === "diagnostic"
			? await client.waitFor("log", message => message.message.includes("omp stderr") && message.message.includes("RPC output spool limit exceeded"), from)
			: undefined;
		const stopped = await client.waitFor("meta", message => message.meta.status === "stopped", from);
		assert.match(stopped.meta.exitReason ?? "", expected);
		assert.ok(!stopped.meta.exitReason?.includes("ENOENT"));
		if (stderr) {
			for (const diagnostic of [stderr.message, stopped.meta.exitReason ?? ""]) {
				assert.ok(diagnostic.endsWith("invalid key [REDACTED]; api_key=[REDACTED]; reset [REDACTED]; color [REDACTED]; repeat [REDACTED]; utf8 [REDACTED]; label[REDACTED]"));
				assert.doesNotMatch(diagnostic, /fixture-secret|fixture-rpc-credential/);
				assert.ok(!diagnostic.includes("\u001b") && !diagnostic.includes("\u009b"), "terminal styling must be stripped");
			}
		}
		assert.equal(stopped.meta.lastFailure?.reason, stopped.meta.exitReason);
		assert.equal(stopped.meta.lastFailure?.code, 1);
		const saved = h.meta();
		assert.equal(saved.exitReason, stopped.meta.exitReason);
		assert.deepEqual(saved.lastFailure, stopped.meta.lastFailure);
	}
});

test("acknowledgement loss after the child exit barrier does not replace the exit cause", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const from = client.mark();
	client.send({ t: "rpc", cmd: { id: "failure-after-exit", type: "prompt", message: "rpc-delivery-failure-after-exit" } });
	await client.event("notice", event => event.message === "Fake OMP exited; output is still open", from);
	fs.rmSync(path.join(h.dir, "policy-ack.json"), { force: true });
	client.send({ t: "rpc", cmd: { id: "after-exit", type: "prompt", message: "echo must not run" } });
	const response = await client.waitFor("response", message => message.res.id === "after-exit", from);
	assert.equal(response.res.success, false);
	assert.equal(client.msgs.some(message => message.t === "meta" && message.meta.permissionState?.status === "error"), false);
	fs.writeFileSync(path.join(h.cwd, ".release-rpc-failure"), "release");
	const stopped = await client.waitFor("meta", message => message.meta.status === "stopped", from);
	assert.match(stopped.meta.exitReason ?? "", /RPC output delivery failed/);
	assert.equal(h.meta().lastFailure?.reason, stopped.meta.exitReason);
});

test("intentional stop after acknowledgement removal does not become an RPC failure", async t => {
	const h = await launch(t, { env: { FAKE_OMP_DROP_ACK_ON_STOP: "1" } });
	const { client } = await h.connect();
	const from = client.mark();
	client.send({ t: "stop" });
	const stopped = await client.waitFor("meta", message => message.meta.status === "stopped", from);
	assert.equal(stopped.meta.exitReason, "stopped");
	assert.equal(stopped.meta.lastFailure, undefined);
	assert.equal(h.meta().lastFailure, undefined);
});

test("intentional stop after a recoverable stderr error does not record a failure", async t => {
	const h = await launch(t, { env: { FAKE_OMP_DROP_ACK_ON_STOP: "1" } });
	const { client } = await h.connect();
	const from = client.mark();
	const stderr = "Error: transient fixture error";
	assert.equal((await client.rpc({ id: "emit-recoverable-error", type: "test_emit", stderr })).success, true);
	await client.waitFor("log", message => message.message.endsWith(`omp stderr ${stderr}`), from);
	client.send({ t: "stop" });
	const stopped = await client.waitFor("meta", message => message.meta.status === "stopped", from);
	assert.equal(stopped.meta.exitReason, "stopped");
	assert.equal(stopped.meta.lastFailure, undefined);
	const saved = h.meta();
	assert.equal(saved.status, "stopped");
	assert.equal(saved.exitReason, "stopped");
	assert.equal(saved.lastFailure, undefined);
});

test("queue delivery failure resumes with a fresh acknowledgement and no task replay", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const oldNonce = JSON.parse(fs.readFileSync(path.join(h.dir, "policy-ack.json"), "utf8")).nonce;
	client.send({ t: "queue", ops: [{ op: "add", title: "rpc-delivery-failure" }, { op: "add", title: "echo queued successor" }, { op: "run" }] });
	await until(() => h.fakeCommands("prompt").length === 1, "queue failure prompt admitted");
	const from = client.mark();
	await client.waitFor("meta", message => message.meta.permissionState?.status === "error", from);
	fs.writeFileSync(path.join(h.cwd, ".release-rpc-failure"), "release");
	const stopped = await client.waitFor("meta", message => message.meta.status === "stopped", from);
	assert.match(stopped.meta.exitReason ?? "", /RPC output delivery failed/);
	assert.equal(h.meta().lastFailure?.reason, stopped.meta.exitReason);
	await until(() => !fs.existsSync(h.socket) && !alive(h.meta().pid), "failed host exit");
	await h.start();
	const { client: resumed, snapshot } = await h.connect("resumed-failure");
	assert.equal(snapshot.meta.status, "idle");
	assert.equal(snapshot.meta.exitReason, undefined);
	assert.equal(snapshot.meta.lastFailure?.reason, stopped.meta.exitReason);
	assert.ok(snapshot.queue);
	assert.deepEqual(snapshot.queue.tasks.map(task => task.status), ["pending", "pending"]);
	assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, "policy-ack.json"), "utf8")).nonce === oldNonce, false);
	assert.equal(h.fakeCommands("prompt").length, 1, "resume does not replay the failed task or successor");
	await resumed.prompt("echo explicit continuation");
	assert.equal(h.fakeCommands("prompt").length, 2);
});

test("stop → meta stopped, socket removed, host and omp exit; restart with the same id resumes", async t => {
	const h = await launch(t);
	const { client: c1 } = await h.connect();
	await c1.prompt("echo remember me");
	await c1.waitFor("meta", m => m.meta.status === "idle" && m.meta.lastText === "remember me");
	// meta.json writes are debounced (~150 ms).
	const before = await until(() => {
		const m = h.meta();
		return m.lastText === "remember me" && m.ompSessionFile ? m : undefined;
	}, "meta.json flush");

	c1.send({ t: "stop" });
	const stopped = await c1.waitFor("meta", m => m.meta.status === "stopped");
	assert.equal(stopped.meta.exitReason, "stopped");
	await until(() => !fs.existsSync(h.socket), "socket removal");
	await until(() => !alive(before.pid) && !alive(before.ompPid), "host and omp exit");
	assert.equal(h.meta().status, "stopped");

	await h.start();
	const { snapshot } = await h.connect("after-restart");
	assert.notEqual(snapshot.meta.pid, before.pid);
	assert.equal(snapshot.meta.status, "idle");
	assert.equal(snapshot.meta.title, "echo remember me");
	assert.equal(snapshot.meta.ompSessionFile, before.ompSessionFile);
	assert.equal(snapshot.meta.createdAt, before.createdAt);
	const argvs = h.fakeEntries().flatMap(e => (e.kind === "argv" && e.argv ? [e.argv] : []));
	assert.equal(argvs.length, 2);
	assert.equal(argvs[1][argvs[1].indexOf("--resume") + 1], before.ompSessionFile);
	assert.deepEqual(
		snapshot.messages.map(m => [isRecord(m) ? m.role : undefined, textOf(m)]),
		[
			["user", "echo remember me"],
			["assistant", "remember me"],
		],
	);
});

test("a resume while the stopped host is still exiting keeps the new host's socket", { skip: process.platform === "win32" && "no SIGSTOP on Windows" }, async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const oldPid = h.meta().pid;
	c.send({ t: "stop" });
	await c.waitFor("meta", m => m.meta.status === "stopped");
	// Freeze the old host between "stopped" and its exit, start the successor, then let it finish exiting.
	process.kill(oldPid, "SIGSTOP");
	try {
		await h.start();
	} finally {
		process.kill(oldPid, "SIGCONT");
	}
	await until(() => !alive(oldPid), "old host exit");
	assert.ok(fs.existsSync(h.socket), "successor's socket survives the old host's exit");
	const { snapshot } = await h.connect("after-resume");
	assert.notEqual(snapshot.meta.pid, oldPid);
});

test("host ignores SIGHUP and keeps serving", { skip: process.platform === "win32" && "Windows can't send SIGHUP" }, async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const { pid, ompPid } = h.meta();
	process.kill(pid, "SIGHUP");
	// The handler logs once it has run; then the process must still be there.
	await c.waitFor("log", message => /SIGHUP ignored/.test(message.message));
	assert.ok(alive(pid), "host survived SIGHUP");
	assert.ok(alive(ompPid), "omp survived SIGHUP");
	const result = await c.prompt("echo still here");
	assert.equal(result.status, "completed");
});

test("--goal creates the goal once and titles the session; not re-sent on resume", async t => {
	const h = await launch(t, { args: ["--goal", "Ship it"] });
	const { client: c } = await h.connect();
	const goals = await until(() => {
		const g = h.fakeCommands("goal");
		return g.length > 0 ? g : undefined;
	}, "goal create");
	assert.deepEqual(
		goals.map(g => [g.op, g.objective]),
		[["create", "Ship it"]],
	);
	const meta = await c.waitFor("meta", m => m.meta.title === "Goal: Ship it");
	assert.ok(meta);
	const state = await c.waitFor("state", m => isRecord(m.state) && isRecord(m.state.goal));
	assert.ok(isRecord(state.state) && isRecord(state.state.goal));
	assert.equal(state.state.goal.objective, "Ship it");

	c.send({ t: "stop" });
	await until(() => !alive(h.meta().pid) && !fs.existsSync(h.socket), "host exit");
	await h.start(["--goal", "Ship it"]);
	const { client: c2 } = await h.connect("after-restart");
	// A get_state round trip through omp is ordered after anything onReady sent (incl. a goal).
	await c2.rpc({ id: "sync", type: "get_state" });
	assert.equal(h.fakeCommands("goal").length, 1, "goal not re-created for an existing session");
});

test("omp dying takes the host down cleanly: meta stopped with the exit reason", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const { pid, ompPid } = h.meta();
	assert.ok(ompPid);
	process.kill(ompPid, "SIGKILL");
	const stopped = await c.waitFor("meta", m => m.meta.status === "stopped");
	// Windows terminates a killed process with exit code 1; no signal is reported.
	assert.equal(stopped.meta.exitReason, process.platform === "win32" ? "exit code 1" : "signal SIGKILL");
	await until(() => !alive(pid) && !fs.existsSync(h.socket), "host exit");
	assert.equal(h.meta().status, "stopped");
	assert.equal(h.meta().exitReason, stopped.meta.exitReason);
});

test("omp exit signal wins over a prior failed stdin write", { skip: process.platform === "win32" && "Windows runs OMP through a cmd shim and does not report Unix exit signals" }, async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const { ompPid } = h.meta();
	assert.ok(ompPid);
	const id = "answer-before-exit";
	const pending = "timeout-before-exit";
	await client.rpc({ id: "questions", type: "get_test_emit", frames: [
		{ type: "extension_ui_request", id, method: "editor", title: "Answer before OMP exits" },
		{ type: "extension_ui_request", id: pending, method: "input", title: "Expires before OMP exits" },
	] });
	const from = client.mark();
	const questionStatus = (id: string, status: string) => client.event("message_end", ev => {
		const question = isRecord(ev.message) ? ev.message.record : undefined;
		return isRecord(question) && question.id === id && question.status === status;
	}, from);
	await client.rpc({ id: "close-input", type: "test_close_input", frameOnSignal: {
		type: "extension_ui_request", id: "final-cancel", method: "cancel", targetId: pending, reason: "timeout",
	} });
	await client.event("notice", ev => ev.message === "Fake input pipe closed", from);
	client.send({ t: "ui_response", res: { id, value: "undeliverable" } });
	// Wait for failed delivery before signaling, regardless of which write first saw the closed pipe.
	await questionStatus(id, "failed");
	process.kill(ompPid, "SIGUSR2");
	await questionStatus(pending, "timed-out");
	// Use a signal the host's own escalation never sends.
	process.kill(ompPid, "SIGINT");
	const stopped = await client.waitFor("meta", m => m.meta.status === "stopped", from);
	assert.equal(stopped.meta.exitReason, "signal SIGINT");
	assert.equal(stopped.meta.exitCode, null);
	const saved = h.meta();
	assert.equal(saved.status, "stopped");
	assert.equal(saved.exitReason, "signal SIGINT");
	assert.equal(saved.exitCode, null);
});

test("an incomplete history reply after a failed stdin write wins over a clean OMP exit", { skip: process.platform === "win32" && "Windows can't send SIGUSR2" }, async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const { ompPid } = h.meta();
	assert.ok(ompPid);
	const pageCount = h.fakeCommands("get_messages_page").length;
	assert.equal((await client.rpc({ id: "hold-history", type: "get_test_hold_history_page" })).success, true);
	assert.equal((await client.rpc({ id: "refresh-history", type: "get_test_emit", frames: [
		{ type: "auto_compaction_end", result: { summary: "refresh" } },
	] })).success, true);
	const page = await until(() => h.fakeCommands("get_messages_page")[pageCount], "outstanding history request");
	const from = client.mark();
	assert.equal((await client.rpc({ id: "close-input", type: "test_close_input", exitAfterSignal: true, frameOnSignal: {
		type: "response", id: page.id, command: page.type, success: true, data: { messages: [], totalMessages: 1 },
	} })).success, true);
	await client.event("notice", ev => ev.message === "Fake input pipe closed", from);
	client.send({ t: "rpc", cmd: { id: "write-after-close", type: "get_state" } });
	await client.waitFor("log", m => m.message.includes("stopping: stdin error:"), from);
	process.kill(ompPid, "SIGUSR2");
	const stopped = await client.waitFor("meta", m => m.meta.status === "stopped", from);
	assert.match(stopped.meta.exitReason ?? "", /^OMP transport failed: invalid get_messages_page response: .*incomplete message history/);
	assert.equal(stopped.meta.exitCode, 0);
	const saved = h.meta();
	assert.equal(saved.status, "stopped");
	assert.equal(saved.exitReason, stopped.meta.exitReason);
	assert.equal(saved.exitCode, 0);
});

test("session folder deleted under a running host: stopping still exits host and omp", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	const { pid, ompPid } = h.meta();
	fs.rmSync(h.dir, { recursive: true, force: true });
	c.send({ t: "stop" });
	await until(() => !alive(pid) && !alive(ompPid), "host and omp exit");
});

test("shutdown delivers final stdout before stopped metadata", async t => {
	const h = await launch(t, { env: { FAKE_OMP_FINAL_NOTICE: "1" } });
	const { client } = await h.connect();
	const from = client.mark();
	client.send({ t: "stop" });
	await client.event("notice", ev => ev.message === "Final output drained", from);
	await client.waitFor("meta", m => m.meta.status === "stopped", from);
});

for (const [label, env, expected] of [
	["incompatible capabilities", { FAKE_OMP_V1_ONLY: "1" }, /lossless protocol v2/],
	["malformed framing", { FAKE_OMP_BAD_FRAME: "1" }, /OMP transport failed/],
	["missing ready", { FAKE_OMP_READY_DELAY: "5000", OMP_PILOT_STARTUP_TIMEOUT_MS: "100" }, /startup timed out/],
	["unanswered startup request", { FAKE_OMP_IGNORE_COMMAND: "get_state", OMP_PILOT_RPC_TIMEOUT_MS: "100" }, /get_state timed out/],
] as const) {
	test(`startup ${label} stops with a clear failure`, async t => {
		const h = new Host(`t${process.pid}-${label.replaceAll(" ", "-")}`, env);
		t.after(() => h.dispose());
		await h.spawnLauncher();
		const stopped = await until(() => {
			const meta = h.metaOrUndefined();
			return meta?.status === "stopped" ? meta : undefined;
		}, "failed startup stopped");
		assert.match(stopped.exitReason ?? "", expected);
		assert.deepEqual(h.fakeCommands("prompt"), []);
	});
}

test("no-ready startup errors preserve the cause before a help hint and redact likely credentials", async t => {
	const h = new Host(`t${process.pid}-startup-diagnostic`, { FAKE_OMP_STARTUP_ERROR: "1" });
	t.after(() => h.dispose());
	await h.spawnLauncher();
	const stopped = await until(() => {
		const meta = h.metaOrUndefined();
		return meta?.status === "stopped" ? meta : undefined;
	}, "startup failure stopped");
	assert.match(stopped.exitReason ?? "", /no usable provider api_key=\[REDACTED\]/);
	assert.match(stopped.exitReason ?? "", /before ready/);
	assert.ok(!stopped.exitReason?.includes("Run omp --help"), "trailing help hint must not replace the cause");
	assert.ok((stopped.exitReason?.length ?? 0) < 400, "published diagnostic stays bounded");
	assert.equal(fs.existsSync(path.join(h.dir, "host.log")), false);
});

test("startup execution deadline resumes after its human question is answered", async t => {
	const h = await launch(t, { env: {
		FAKE_OMP_STARTUP_ASK: "1", FAKE_OMP_IGNORE_COMMAND: "get_state",
		OMP_PILOT_RPC_TIMEOUT_MS: "1000", OMP_PILOT_STARTUP_TIMEOUT_MS: "1000",
	} });
	await until(() => h.fakeCommands("negotiate_protocol").length === 1, "startup dialog blocking negotiation");
	await sleep(1200);
	assert.equal(h.meta().status, "starting");
	const client = await Client.open(h.socket);
	t.after(() => client.close());
	client.send({ t: "hello", client: "startup-timeout", protocolVersion: HOST_PROTOCOL_VERSION });
	await client.waitFor("snapshot", snapshot => snapshot.pendingUi.some(ui => ui.id === "startup-ask"));
	client.send({ t: "ui_response", res: { id: "startup-ask", value: "answered" } });
	const stopped = await client.waitFor("meta", message => message.meta.status === "stopped");
	assert.match(stopped.meta.exitReason ?? "", /timed out/);
});
