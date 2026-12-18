// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { finishBatchFiles, runDesktopBatch } from "../e2e-desktop/batch.mjs";
import { stopBatchDaemon } from "../e2e-desktop/session-cleanup.mjs";

test("live teardown stops only the daemon owned by this batch", {
	skip: process.platform === "win32" ? "Uses a POSIX process fixture" : false,
}, async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-private-daemon-"));
	const daemon = spawn(process.execPath, ["-e", "process.stdin.resume()", "__omp_worker_daemon"], {
		env: { OMP_PILOT_HOME: path.join(root, "omp-home"), OMP_E2E_WORKSPACE: path.join(root, "workspace") },
	});
	const exited = once(daemon, "exit");
	try {
		await once(daemon, "spawn");
		const env = { PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}`, HOME: root, OMP_DAEMON_DIR: root };
		fs.writeFileSync(path.join(root, "omp"), [
			"#!/usr/bin/env node",
			`console.log(JSON.stringify({ daemon: { pid: ${daemon.pid} } }));`,
			"",
		].join("\n"), { mode: 0o700 });
		// Even a reported daemon PID cannot authorize stopping another batch's process.
		const other = path.join(root, "other");
		fs.mkdirSync(other);
		await assert.rejects(stopBatchDaemon(other, env), /Could not verify ownership/);
		assert.equal(daemon.signalCode, null);
		await stopBatchDaemon(root, env);
		assert.deepEqual(await exited, [null, "SIGTERM"]);
	} finally {
		if (daemon.kill("SIGKILL")) await exited;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("a failed editor shutdown preserves the suite receipt, even if diagnostics cannot be copied", {
	skip: process.platform === "win32" ? "Uses a POSIX executable process fixture" : false,
}, async t => {
	if (process.platform === "linux") {
		// Model a foreign process in /proc even when the test runner has a single UID.
		const kill = process.kill;
		t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
			if (pid === process.pid) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
			return kill(pid, signal);
		});
	}
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-result-"));
	try {
		const executable = path.join(root, "receipt.mjs");
		fs.writeFileSync(executable, [
			"#!/usr/bin/env node",
			'import { writeFileSync } from "node:fs";',
			'const editor = { name: "process fixture", version: "1", executable: process.argv[1] };',
			"writeFileSync(process.env.OMP_E2E_RESULT, JSON.stringify({ passed: true, selected: 3, editor }));",
			"process.exitCode = 7;",
			"",
		].join("\n"), { mode: 0o700 });
		// Verify the fixture's diagnostics here instead of reporting a spurious desktop failure in the test log.
		const messages: string[] = [];
		const errors: string[] = [];
		t.mock.method(console, "log", (line: string) => { messages.push(line); });
		t.mock.method(console, "error", (line: string) => { errors.push(line); });
		const receipt = await runDesktopBatch({
			root, repo: process.cwd(), installed: root, executable, product: "vscode", mode: "default", batch: "chat",
			display: { env: {}, headless: true, wayland: false }, env: {}, timeoutMs: 5000, signal: new AbortController().signal,
		});
		assert.equal(receipt.passed, false);
		assert.equal(receipt.teardownError, undefined);
		assert.equal(receipt.selected, 3);
		assert.deepEqual(receipt.editor, { name: "process fixture", version: "1", executable });
		assert.ok(receipt.error);
		assert.match(receipt.error, /Editor exited with 7/);
		// An unusable artifact destination must not replace the original failure or discard its evidence.
		const dest = path.join(root, "artifacts");
		fs.writeFileSync(dest, "");
		finishBatchFiles(root, dest, receipt);
		assert.match(receipt.error, /Editor exited with 7\nCould not copy diagnostics/);
		assert.equal(errors.join("\n"), `vscode/chat failed: ${receipt.error}`);
		const batchDir = path.join(root, "vscode", "chat");
		assert.ok(messages.some(line => line.includes(`state kept in ${batchDir}`)), messages.join("\n"));
		const retained = JSON.parse(fs.readFileSync(path.join(batchDir, "e2e-result.json"), "utf8"));
		assert.equal(retained.editor.executable, executable);
		assert.equal(retained.selected, 3);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
