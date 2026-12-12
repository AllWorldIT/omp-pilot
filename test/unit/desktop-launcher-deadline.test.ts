// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

test("desktop deadline fails the run, retains diagnostics, and stops the editor and its processes", {
	skip: process.platform === "win32" ? "Uses a POSIX executable fixture and process inspection" : false,
}, async () => {
	// Real processes must outlive the launcher's wall-clock deadline; fake timers cannot test OS cleanup.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-deadline-"));
	const editor = path.join(root, "editor.mjs");
	const processes = path.join(root, "processes.json");
	const artifacts = path.join(root, "artifacts");
	const isRunning = (pid: number) => {
		const row = spawnSync("ps", ["-ww", "-o", "stat=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
		assert.ifError(row.error);
		return row.status === 0 && !row.stdout.trimStart().startsWith("Z") && row.stdout.includes(root);
	};
	try {
		fs.writeFileSync(editor, [
			"#!/usr/bin/env node",
			'import { spawn } from "node:child_process";',
			'import { mkdirSync, writeFileSync } from "node:fs";',
			'import { join } from "node:path";',
			'const args = ["-e", "setTimeout(() => {}, 15_000)", process.env.OMP_E2E_WORKSPACE];',
			'const helper = spawn(process.execPath, args, { stdio: "inherit" });',
			'const host = spawn(process.execPath, args, { detached: true, stdio: "ignore" });',
			'const unpublished = spawn(process.execPath, args, { detached: true, stdio: "ignore" });',
			'const innocent = spawn(process.execPath, args, { detached: true, stdio: "ignore", env: { ...process.env, OMP_PILOT_HOME: process.env.OMP_PILOT_HOME + "-other", OMP_E2E_WORKSPACE: process.env.OMP_E2E_WORKSPACE + "-other" } });',
			'const session = join(process.env.OMP_PILOT_HOME, "sessions", "deadline-fixture");',
			'mkdirSync(session, { recursive: true });',
			'writeFileSync(join(session, "meta.json"), JSON.stringify({ pid: host.pid }));',
			'writeFileSync(new URL("processes.json", import.meta.url), JSON.stringify([process.pid, helper.pid, host.pid, unpublished.pid, innocent.pid]));',
			'console.log("deadline fixture: editor and helpers started");',
			'writeFileSync(process.env.OMP_E2E_PROGRESS, "Desktop tests: [1/1] deadline fixture\\nDesktop tests: FAIL deadline fixture: example failure\\n");',
			"setTimeout(() => {}, 15_000);",
			"",
		].join("\n"), { mode: 0o700 });
		// Exercise the real launcher and cleanup, but substitute a process fixture for the GUI executable.
		const result = spawnSync(process.execPath, ["test/e2e-desktop/run.mjs", "--interactive", "--batch", "sessions"], {
			encoding: "utf8",
			timeout: 12_000,
			killSignal: "SIGKILL",
			env: {
				...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`, TMPDIR: root,
				DISPLAY: ":deadline-fixture", OMP_E2E_VSCODE_PATH: editor, OMP_E2E_GREP: "deadline-fixture", OMP_E2E_TIMEOUT_MS: "1500",
				OMP_E2E_KEEP: "", OMP_E2E_ARTIFACTS: artifacts,
			},
		});
		assert.ifError(result.error);
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 1, output);
		assert.match(output, /Desktop deadline of 1500 ms exceeded before the suite reported a result/);
		const progress = "Desktop tests: [1/1] deadline fixture\nDesktop tests: FAIL deadline fixture: example failure\n";
		assert.ok(result.stdout.includes(progress), output);
		const retained = /^state kept in (.+) \(editor log:/m.exec(output)?.[1];
		assert.ok(retained, output);
		const receipt = JSON.parse(fs.readFileSync(path.join(artifacts, "desktop-summary.json"), "utf8"));
		assert.equal(receipt.passed, false);
		assert.equal(receipt.batches[0].teardownError, undefined);
		assert.match(receipt.batches[0].error, /Desktop deadline of 1500 ms exceeded/);
		for (const dir of [retained, path.join(artifacts, "vscode", "sessions")]) {
			assert.match(fs.readFileSync(path.join(dir, "editor.log"), "utf8"), /deadline fixture: editor and helpers started/);
			assert.equal(fs.readFileSync(path.join(dir, "desktop-progress.log"), "utf8"), progress);
		}
		const pids = JSON.parse(fs.readFileSync(processes, "utf8")) as number[];
		assert.equal(new Set(pids).size, 5);
		assert.ok(pids.every(pid => Number.isInteger(pid) && pid > 1));
		const until = Date.now() + 2_000;
		while (pids.slice(0, 4).some(isRunning) && Date.now() < until) await sleep(25);
		assert.deepEqual(pids.slice(0, 4).filter(isRunning), [], "timed-out editor, same-group helper, published host, and unpublished host must all exit");
		assert.ok(isRunning(pids[4]), "a process without both exact batch markers must survive cleanup");
	} finally {
		if (fs.existsSync(processes)) {
			const pids = JSON.parse(fs.readFileSync(processes, "utf8")) as number[];
			for (const pid of pids) {
				if (!Number.isInteger(pid) || pid < 2 || !isRunning(pid)) continue;
				try { process.kill(pid, "SIGKILL"); } catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
			}
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});
