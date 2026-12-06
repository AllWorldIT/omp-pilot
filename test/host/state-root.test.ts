// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

test("scheduler startup rejects a relative root before creating or modifying Pilot state", t => {
	const server = process.env.OMP_TEST_SERVER_JS;
	assert.ok(server, "run the host suite via test/run.mjs to bundle the scheduler");
	const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-root-start-"));
	t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
	const home = path.join(sandbox, "home");
	const workspace = path.join(sandbox, "editor-workspace");
	const hostCwd = path.join(sandbox, "host-cwd");
	const tmp = path.join(sandbox, "tmp");
	const dirs = [home, workspace, hostCwd, tmp];
	for (const dir of dirs) fs.mkdirSync(dir);
	const env = {
		// Keep Windows process startup working without inheriting user configuration or Node preloads.
		SystemRoot: process.env.SystemRoot,
		HOME: home, USERPROFILE: home,
		TMPDIR: tmp, TMP: tmp, TEMP: tmp,
		OMP_PILOT_HOME: path.join("chosen-state", "pilot"),
	};

	const assertRejected = (cwd: string): void => {
		const result = spawnSync(process.execPath, [server], { cwd, env, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
		assert.ifError(result.error);
		assert.ok(result.status, `expected startup failure in ${cwd}: ${result.stderr}`);
		assert.match(result.stderr, /OMP_PILOT_HOME[^\r\n]*\babsolute\b/i);
	};

	for (const cwd of [workspace, hostCwd]) {
		assertRejected(cwd);
		for (const dir of dirs) assert.deepEqual(fs.readdirSync(dir), [], `startup must leave ${dir} untouched`);
	}

	// An editor may already have created state at the old relative location.
	const savedSession = path.join(workspace, env.OMP_PILOT_HOME, "sessions", "kept");
	fs.mkdirSync(savedSession, { recursive: true });
	const queue = path.join(savedSession, "queue.json");
	const savedQueue = ['{"tasks":[],"autoRun":false}', ""].join("\n");
	fs.writeFileSync(queue, savedQueue);
	const tree = fs.readdirSync(sandbox, { recursive: true }).sort();
	assertRejected(workspace);
	assert.deepEqual(fs.readdirSync(sandbox, { recursive: true }).sort(), tree);
	assert.equal(fs.readFileSync(queue, "utf8"), savedQueue);
});
