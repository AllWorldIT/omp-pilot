// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { launchHost } from "../../src/shared/launch";
import { Host, alive, launch, tempDir, textOf, until } from "./harness";

test("a fork has independent history and resumes under the same Pilot parent", async t => {
	const home = tempDir(t, "omp-pilot-fork-");
	const parent = await launch(t, { home });
	const { client: original, snapshot } = await parent.connect();
	const source = snapshot.meta.ompSessionFile;
	assert.ok(source);
	await original.prompt("echo original history");
	const before = fs.readFileSync(source);

	const fork = await launch(t, { home, args: ["--fork", source, "--parent-session-id", parent.id, "--title", "Fork of original"] });
	const { client, snapshot: child } = await fork.connect();
	const file = child.meta.ompSessionFile;
	assert.ok(file);
	assert.notEqual(file, source);
	assert.notEqual(child.meta.ompSessionId, snapshot.meta.ompSessionId);
	assert.equal(child.meta.parentSessionId, parent.id);
	assert.equal(child.meta.title, "Fork of original");
	assert.ok(child.messages.some(message => textOf(message) === "original history"));
	await client.prompt("echo only in the fork");

	client.send({ t: "stop" });
	const stopped = await client.waitFor("meta", message => message.meta.status === "stopped");
	await until(() => !alive(stopped.meta.pid), "fork host exited");
	await fork.start();
	const { snapshot: resumed } = await fork.connect();
	assert.equal(resumed.meta.parentSessionId, parent.id);
	assert.equal(resumed.meta.ompSessionFile, file);
	assert.ok(!resumed.meta.ompSessionFiles?.includes(source));
	assert.ok(resumed.messages.some(message => textOf(message) === "only in the fork"));
	assert.deepEqual(fs.readFileSync(source), before);
});

test("fork arguments cannot resume or select another session", t => {
	const target = new Host(`t${process.pid}-fork-args`);
	t.after(() => target.dispose());
	const file = path.join(target.cwd, "parent.jsonl");
	fs.writeFileSync(file, [JSON.stringify({ type: "session", id: "parent-omp" }), ""].join("\n"));
	const launcher = { hostScript: process.env.OMP_TEST_HOST_JS!, omp: process.env.OMP_TEST_FAKE_OMP!, hostVersion: "test", extraArgs: [] };
	const fork = { cwd: target.cwd, forkFrom: { sessionId: "parent-pilot", file } };
	assert.throws(() => launchHost(launcher, { ...fork, id: "existing-pilot" }), /must start a new Pilot session/);
	assert.throws(() => launchHost(launcher, { ...fork, resumeFile: file }), /without a resume file/);
	assert.throws(() => launchHost(launcher, { ...fork, forkFrom: { sessionId: "..", file } }), /valid Pilot session IDs/);
	assert.throws(() => launchHost(launcher, { ...fork, forkFrom: { ...fork.forkFrom, file: path.join(target.cwd, "missing.jsonl") } }), /parent OMP transcript is missing/);
	for (const ompArgs of [["--resume", file], ["-r", file], ["--continue"], [`--fork=${file}`], ["--session-id=parent-omp"], ["--no-session"]]) {
		assert.throws(() => launchHost(launcher, { ...fork, ompArgs }), /saved OMP option/);
	}
});

test("a failed fork cannot silently resume the parent or start a blank conversation", async t => {
	const fork = new Host(`t${process.pid}-fork-failed`, { FAKE_OMP_STARTUP_ERROR: "1" });
	t.after(() => fork.dispose());
	const file = path.join(fork.cwd, "parent.jsonl");
	const source = [JSON.stringify({ type: "session", id: "parent-omp" }), ""].join("\n");
	fs.writeFileSync(file, source);
	assert.equal(await fork.spawnLauncher(["--fork", file, "--parent-session-id", "parent-pilot"]), 0);
	const failed = await until(() => {
		const meta = fork.metaOrUndefined();
		return meta?.status === "stopped" ? meta : undefined;
	}, "failed fork stopped");
	assert.match(failed.exitReason ?? "", /could not fork requested conversation/);
	assert.equal(failed.parentSessionId, "parent-pilot");
	assert.equal(failed.ompSessionFile, undefined);
	assert.equal(failed.ompSessionFiles, undefined);
	assert.equal(await fork.spawnLauncher([], false), 1);
	assert.match(fork.meta().exitReason ?? "", /never recorded its own OMP transcript/);
	assert.equal(fs.readFileSync(file, "utf8"), source);
});
