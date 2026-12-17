// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// OMP owns approvals; Pilot acknowledges native settings and adds a fail-closed Plan gate.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PLAN_PROMPT_PREFIX } from "../../src/shared/permissions";
import { launch, tempDir, until } from "./harness";

test("native mode ownership strips only conflicting approval flags", async t => {
	const h = await launch(t, { args: ["--omp-arg", "--approval-mode", "--omp-arg", "write", "--omp-arg", "--yolo", "--omp-arg", "--no-extensions"] });
	const { snapshot } = await h.connect();
	assert.equal(snapshot.meta.permissionMode, "auto");
	assert.equal(snapshot.meta.permissionState?.status, "ready");
	const argv = h.fakeEntries().find(entry => entry.kind === "argv")?.argv ?? [];
	assert.ok(!argv.includes("--approval-mode") && !argv.includes("--yolo"));
	assert.ok(argv.includes("--no-extensions"));
	assert.equal(argv[argv.lastIndexOf("--config") + 1], path.join(h.dir, "policy.yml"));
	assert.ok(String(argv[argv.lastIndexOf("--extension") + 1]).endsWith("omp-policy.mjs"));
});

test("native Auto and Edit execute writes without host approval answers", async t => {
	for (const mode of ["auto", "edits"]) {
		const h = await launch(t, { args: ["--omp-arg", "--approval-mode", "--omp-arg", mode] });
		const { client } = await h.connect();
		await client.prompt("write a.txt hi");
		assert.equal(fs.readFileSync(path.join(h.cwd, "a.txt"), "utf8"), "hi\n");
		assert.deepEqual(h.fakeCommands("extension_ui_response"), []);
	}
});

test("OMP cached default is preserved rather than collapsed into Ask", async t => {
	const h = await launch(t, { env: { FAKE_OMP_APPROVAL_DEFAULT: "always-ask-cached" } });
	assert.equal((await h.connect()).snapshot.meta.permissionMode, "cached");
	assert.equal(fs.readFileSync(path.join(h.dir, "policy.yml"), "utf8"), ["{}", ""].join("\n"));
	const home = tempDir(t, "omp-mode-default-");
	fs.writeFileSync(path.join(home, "launcher.json"), JSON.stringify({ mode: "plan" }));
	const planned = await launch(t, { home });
	assert.equal((await planned.connect()).snapshot.meta.permissionMode, "plan");
});

test("mode changes abort pending approval without answering it and acknowledge before publishing", async t => {
	const h = await launch(t, { args: ["--omp-arg", "--approval-mode", "--omp-arg", "ask"] });
	const { client } = await h.connect();
	client.send({ t: "rpc", cmd: { id: "p", type: "prompt", message: "write a.txt hi" } });
	await client.event("extension_ui_request", event => event.method === "select");
	const from = client.mark();
	client.send({ t: "mode", mode: "edits" });
	await client.waitFor("meta", message => message.meta.permissionMode === "edits" && message.meta.permissionState?.status === "ready", from);
	assert.equal(fs.existsSync(path.join(h.cwd, "a.txt")), false);
	assert.deepEqual(h.fakeCommands("extension_ui_response"), []);
	await client.prompt("write a.txt hi");
	assert.equal(fs.readFileSync(path.join(h.cwd, "a.txt"), "utf8"), "hi\n");
});

test("Plan denies mutations and direct execution without creating approval answers", async t => {
	const h = await launch(t, { args: ["--omp-arg", "--approval-mode", "--omp-arg", "plan"] });
	const { client } = await h.connect();
	await client.prompt("write a.txt hi");
	assert.equal(fs.existsSync(path.join(h.cwd, "a.txt")), false);
	assert.deepEqual(h.fakeCommands("extension_ui_response"), []);
	assert.ok(h.fakeCommands("prompt").some(command => command.message === `${PLAN_PROMPT_PREFIX}write a.txt hi`));
	for (const command of [{ type: "bash", command: "touch unsafe" }, { type: "prompt", message: "!touch unsafe" }, { type: "steer_subagent", subagentId: "writer", message: "write" }]) {
		const from = client.mark();
		client.send({ t: "rpc", cmd: { ...command, id: "denied" } });
		const response = await client.waitFor("response", message => message.res.id === "denied", from);
		assert.equal(response.res.success, false);
	}
	assert.equal(fs.existsSync(path.join(h.cwd, "unsafe")), false);
});

test("multiple clients can submit only one valid answer; invalid and stale answers never forward", async t => {
	const h = await launch(t, { args: ["--omp-arg", "--approval-mode", "--omp-arg", "ask"] });
	const { client: first } = await h.connect("first");
	const { client: second } = await h.connect("second");
	first.send({ t: "rpc", cmd: { id: "p", type: "prompt", message: "write a.txt hi" } });
	const request = await first.event("extension_ui_request", event => event.method === "select");
	const id = String(request.id);
	first.send({ t: "ui_response", res: { id, value: "not offered" } });
	first.send({ t: "ui_response", res: { id, confirmed: true } });
	first.send({ t: "ui_response", res: { id, value: "Deny" } });
	await first.waitFor("ui_resolved", message => message.id === id);
	second.send({ t: "ui_response", res: { id, value: "Approve" } });
	await first.event("prompt_result");
	assert.equal(h.fakeCommands("extension_ui_response").length, 1);
	assert.equal(h.fakeCommands("extension_ui_response")[0].value, "Deny");
	assert.equal(fs.existsSync(path.join(h.cwd, "a.txt")), false);
});


test("missing, stale and unsupported policy acknowledgement block startup dispatch", async t => {
	for (const flag of ["FAKE_OMP_POLICY_MISSING", "FAKE_OMP_POLICY_STALE", "FAKE_OMP_POLICY_ERROR"]) {
		const h = await launch(t, { env: { [flag]: "1", OMP_PILOT_RPC_TIMEOUT_MS: "300", OMP_PILOT_STARTUP_TIMEOUT_MS: "3000" } });
		await until(() => h.meta().status === "stopped", "unsupported policy startup");
		assert.match(h.meta().exitReason ?? "", /policy|acknowledg/i);
		assert.equal(h.meta().permissionMode, undefined);
		assert.deepEqual(h.fakeCommands("prompt"), []);
	}
});

test("invalid and stale live acknowledgements fail closed for prompts and queue work", async t => {
	for (const mutation of [
		(ack: Record<string, unknown>) => { ack.nonce = "stale"; },
		(ack: Record<string, unknown>) => { ack.extensionNonce = 7; },
		undefined,
	]) {
		const h = await launch(t);
		const { client } = await h.connect();
		const ackFile = path.join(h.dir, "policy-ack.json");
		if (mutation) {
			const ack = JSON.parse(fs.readFileSync(ackFile, "utf8")) as Record<string, unknown>;
			mutation(ack);
			fs.writeFileSync(ackFile, JSON.stringify(ack));
		} else fs.rmSync(ackFile);
		const from = client.mark();
		client.send({ t: "rpc", cmd: { id: "blocked-prompt", type: "prompt", message: "echo must not run" } });
		const response = await client.waitFor("response", message => message.res.id === "blocked-prompt", from);
		assert.equal(response.res.success, false);
		const failed = await client.waitFor("meta", message => message.meta.permissionState?.status === "error", from);
		assert.match(failed.meta.permissionState?.error ?? "", /acknowledgement/i);
		assert.ok(!failed.meta.permissionState?.error?.includes("ENOENT"));
		client.send({ t: "queue", ops: [{ op: "add", title: "echo queued must not run" }, { op: "run" }] });
		await client.waitFor("queue", message => message.queue?.tasks[0]?.status === "pending", from);
		assert.deepEqual(h.fakeCommands("prompt"), []);
	}
});

test("corrupt state and unproven subagent stop prevent active Plan acknowledgement", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	fs.writeFileSync(path.join(h.dir, "policy.json"), "invalid");
	const from = client.mark();
	client.send({ t: "rpc", cmd: { id: "blocked", type: "prompt", message: "write a.txt hi" } });
	const response = await client.waitFor("response", message => message.res.id === "blocked", from);
	assert.equal(response.res.success, false);
	assert.equal(fs.existsSync(path.join(h.cwd, "a.txt")), false);
	const writers = await launch(t, { env: { FAKE_OMP_ACTIVE_SUBAGENT: "1" } });
	const attached = await writers.connect();
	attached.client.send({ t: "mode", mode: "plan" });
	const failed = await attached.client.waitFor("meta", message => message.meta.permissionState?.status === "error");
	assert.equal(failed.meta.permissionMode, undefined);
	assert.match(failed.meta.permissionState?.error ?? "", /subagents/);
});

test("native safety and misleading approval-title prompts remain interactive in Auto", async t => {
	const h = await launch(t, { args: ["--omp-arg", "--approval-mode", "--omp-arg", "auto"] });
	const { client } = await h.connect();
	client.send({ t: "rpc", cmd: { id: "safety", type: "prompt", message: "safety" } });
	const request = await client.event("extension_ui_request", event => event.method === "select");
	assert.match(String(request.title), /Restricted folder/);
	assert.deepEqual(h.fakeCommands("extension_ui_response"), []);
	client.send({ t: "ui_response", res: { id: String(request.id), value: "Deny" } });
	await client.event("prompt_result");
	assert.equal(h.fakeCommands("extension_ui_response").length, 1);
});

test("failed session changes rebind the actual session without clearing active tools", async t => {
	const h = await launch(t);
	const { client, snapshot } = await h.connect();
	client.send({ t: "rpc", cmd: { id: "running", type: "prompt", message: "slow 10000" } });
	const started = await client.event("tool_execution_start");
	// The fixture announces the tool before checking approval. Wait until it is actually running
	// before the switch temporarily blocks new tool approvals.
	await client.event("tool_execution_update", event => event.toolCallId === started.toolCallId);
	const from = client.mark();
	const response = await client.rpc({ id: "missing-session", type: "switch_session", sessionPath: path.join(h.cwd, "missing.jsonl") });
	assert.equal(response.success, false);
	const rebound = await client.waitFor("meta", message => message.meta.permissionState?.status === "ready", from);
	assert.equal(rebound.meta.ompSessionId, snapshot.meta.ompSessionId);
	assert.equal(rebound.meta.permissionMode, "auto");
	const reset = await client.waitFor("reset", undefined, from);
	assert.deepEqual(reset.runningTools?.map(tool => tool.toolCallId), [started.toolCallId]);
	const observer = await h.connect("observer-after-failed-switch");
	assert.deepEqual(observer.snapshot.runningTools.map(tool => tool.toolCallId), [started.toolCallId]);
	assert.equal(observer.snapshot.meta.status, "working");
	await client.rpc({ id: "stop-current-turn", type: "abort" });
	await client.event("session_settled");
});
