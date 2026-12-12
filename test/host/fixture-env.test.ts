// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fixtureDisplayEnv, fixtureProcessEnv } from "../fixture-env.mjs";

const fakeOmp = path.resolve("test/fake-omp.mjs");

test("fixture process env owns HOME and includes only portable launch env and explicit overrides", () => {
	const home = path.join(os.tmpdir(), "synthetic-fixture-home");
	const previous = process.env.FIXTURE_ENV_SENTINEL;
	process.env.FIXTURE_ENV_SENTINEL = "synthetic-secret-marker";
	try {
		const env = fixtureProcessEnv(home, { FIXTURE_SCENARIO: "synthetic-override" });
		assert.equal(env.HOME, home);
		assert.equal(env.USERPROFILE, home);
		assert.equal(env.FIXTURE_SCENARIO, "synthetic-override");
		assert.equal(env.FIXTURE_ENV_SENTINEL, undefined);
		const pathEntry = Object.keys(env).find(key => key.toUpperCase() === "PATH");
		assert.equal(env[pathEntry ?? "PATH"], process.env.PATH);
	} finally {
		if (previous === undefined) delete process.env.FIXTURE_ENV_SENTINEL;
		else process.env.FIXTURE_ENV_SENTINEL = previous;
	}
});

test("fixture display env forwards only defined GUI endpoints", () => {
	const names = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS"];
	const previous = new Map<string, string | undefined>(names.map(name => [name, process.env[name]] as const));
	const previousSentinel = process.env.DISPLAY_FIXTURE_SENTINEL;
	try {
		for (const name of names) process.env[name] = `synthetic-${name}`;
		delete process.env.WAYLAND_DISPLAY;
		process.env.DISPLAY_FIXTURE_SENTINEL = "not-forwarded";
		const env = fixtureDisplayEnv();
		assert.deepEqual(Object.keys(env).sort(), names.filter(name => name !== "WAYLAND_DISPLAY").sort());
		assert.equal(env.DISPLAY, "synthetic-DISPLAY");
		assert.equal(env.DISPLAY_FIXTURE_SENTINEL, undefined);
	} finally {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		if (previousSentinel === undefined) delete process.env.DISPLAY_FIXTURE_SENTINEL;
		else process.env.DISPLAY_FIXTURE_SENTINEL = previousSentinel;
	}
});

test("fake policy handshake writes only an in-root ACK and refuses missing, outside, and symlink roots", t => {
	const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fixture-policy-"));
	t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
	const root = path.join(sandbox, "pilot-home");
	const outside = path.join(sandbox, "outside");
	const sessions = path.join(root, "fake-sessions");
	fs.mkdirSync(sessions, { recursive: true });
	fs.mkdirSync(outside);
	const state = path.join(root, "policy.json");
	const config = path.join(root, "policy.yml");
	const ack = path.join(root, "policy-ack.json");
	const policy = { sessionId: "synthetic-session", nonce: "synthetic-nonce", revision: 7, mode: "ask", blocked: false };
	fs.writeFileSync(state, JSON.stringify(policy));
	fs.writeFileSync(config, ["tools:", "  approvalMode: always-ask", ""].join("\n"));
	const run = (rootOverride: string | undefined, statePath = state, configPath = config, ackPath = ack, input = "") => spawnSync(process.execPath, [fakeOmp], {
		input,
		encoding: "utf8",
		timeout: 5000,
		env: fixtureProcessEnv(path.join(sandbox, "home"), {
			OMP_PILOT_HOME: path.join(sandbox, "home", ".omp", "pilot"),
			FAKE_OMP_SESSIONS: sessions,
			...(rootOverride === undefined ? {} : { FAKE_OMP_POLICY_ROOT: rootOverride }),
			OMP_PILOT_POLICY_STATE: statePath,
			OMP_PILOT_POLICY_CONFIG: configPath,
			OMP_PILOT_POLICY_ACK: ackPath,
		}),
	});

	const syncRequest = `${JSON.stringify({ type: "prompt", id: "refresh", message: "/omp-pilot-policy-sync" })}\n`;
	const valid = run(root, state, config, ack, syncRequest);
	assert.equal(valid.status, 0, valid.stderr);
	const written = JSON.parse(fs.readFileSync(ack, "utf8"));
	assert.equal(written.nonce, policy.nonce);
	assert.equal(written.revision, policy.revision);
	assert.equal(written.nativeMode, "always-ask");
	assert.equal(written.ompSessionId.length > 0, true);

	const outsideAck = path.join(outside, "policy-ack.json");
	const sentinel = "outside ACK remains untouched";
	fs.writeFileSync(outsideAck, sentinel);
	const noRoot = run(undefined, state, config, outsideAck);
	assert.notEqual(noRoot.status, 0);
	assert.equal(fs.readFileSync(outsideAck, "utf8"), sentinel);

	const outsidePath = path.join(sandbox, "pilot-home-escape", "policy-ack.json");
	fs.mkdirSync(path.dirname(outsidePath), { recursive: true });
	fs.writeFileSync(outsidePath, sentinel);
	const escaped = run(root, state, config, outsidePath);
	assert.notEqual(escaped.status, 0);
	assert.equal(fs.readFileSync(outsidePath, "utf8"), sentinel);
	const outsideState = path.join(outside, "policy.json");
	fs.writeFileSync(outsideState, JSON.stringify(policy));
	const ackBeforeReadAttempts = fs.readFileSync(ack, "utf8");
	const escapedState = run(root, outsideState, config, ack);
	assert.notEqual(escapedState.status, 0);
	assert.equal(fs.readFileSync(ack, "utf8"), ackBeforeReadAttempts);
	const outsideConfig = path.join(outside, "policy.yml");
	fs.writeFileSync(outsideConfig, ["tools:", "  approvalMode: always-ask", ""].join("\n"));
	const escapedConfig = run(root, state, outsideConfig, ack);
	assert.notEqual(escapedConfig.status, 0);
	assert.equal(fs.readFileSync(ack, "utf8"), ackBeforeReadAttempts);

	if (process.platform !== "win32") {
		const symlinkAck = path.join(root, "linked-ack.json");
		fs.symlinkSync(outsideAck, symlinkAck);
		const linked = run(root, state, config, symlinkAck);
		assert.notEqual(linked.status, 0);
		assert.equal(fs.readFileSync(outsideAck, "utf8"), sentinel);
	}
});
