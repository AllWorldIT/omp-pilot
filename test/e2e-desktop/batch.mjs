// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { prepareBatch } from "./batch-state.mjs";
import { formatComposerSummary } from "./composer-summary.mjs";
import { checkSurvivor, readJson, reapSessionProcesses, stopBatchDaemon } from "./session-cleanup.mjs";

// Full editor output stays on disk; keep routine Electron noise out of test output.
const noise = /^(\s+at .*(vscode-file:|\.vscode-test\/)|\[(main|AgentHost|CloudSandboxApi|AccountPolicyGate|ChatModelSelection|shared storage)\b|NativeExtensionHostFactory|filterEnabledExtensions|Via 'product\.json|Settings Sync:|workbench#open|Started local extension host|IExtensionHostStarter|(Started|Completed) initializing default profile)/;
function relayOutput(log, output) {
	let partial = "";
	return chunk => {
		fs.writeSync(log, chunk);
		const lines = (partial + chunk.toString()).split("\n");
		partial = lines.pop();
		for (const line of lines) if (process.env.OMP_E2E_VERBOSE || !noise.test(line)) output.write(`${line}\n`);
	};
}

function relayProgress(file) {
	const fd = fs.openSync(file, "w+");
	let offset = 0;
	let lastUpdate = performance.now();
	let nextHeartbeat = lastUpdate + 30_000;
	const relay = () => {
		const size = fs.fstatSync(fd).size;
		const now = performance.now();
		if (size > offset) {
			const data = Buffer.allocUnsafe(size - offset);
			const n = fs.readSync(fd, data, 0, data.length, offset);
			process.stdout.write(data.subarray(0, n));
			offset += n;
			lastUpdate = now;
			nextHeartbeat = now + 30_000;
		} else if (now >= nextHeartbeat) {
			console.log(`Desktop tests: still waiting (${Math.floor((now - lastUpdate) / 1000)}s since the last update)`);
			nextHeartbeat = now + 30_000;
		}
	};
	const timer = setInterval(relay, 500);
	return () => {
		clearInterval(timer);
		try { relay(); } finally { fs.closeSync(fd); }
	};
}

function stopEditor(editor) {
	try {
		if (!editor.pid) return;
		if (process.platform !== "win32") process.kill(-editor.pid, "SIGKILL");
		else {
			const result = spawnSync("taskkill", ["/pid", String(editor.pid), "/t", "/f"], { timeout: 5000 });
			if (result.status !== 0) editor.kill("SIGKILL");
		}
	} catch (error) {
		if (error.code !== "ESRCH") throw error;
	} finally {
		// A detached helper holding inherited pipes must not delay the editor's close event.
		editor.stdout.destroy();
		editor.stderr.destroy();
	}
}

async function runEditor({ executable, installed, display, timeoutMs, signal }, { workspace, userData, extensions, editorEnv }, log) {
	const linux = process.platform === "linux";
	signal.throwIfAborted();
	const editor = spawn(executable, [
		`--extensionDevelopmentPath=${installed}`, "--no-sandbox", "--disable-gpu-sandbox", "--disable-updates",
		"--skip-welcome", "--skip-release-notes", "--no-cached-data", "--disable-workspace-trust", workspace,
		// --disable-extensions would show a sticky prompt over native pickers. Use an empty extensions dir.
		`--user-data-dir=${userData}`, `--extensions-dir=${extensions}`, "--disable-gpu",
		...(linux && display.headless ? ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] : []),
		...(linux ? [`--ozone-platform=${display.wayland ? "wayland" : "x11"}`, "--password-store=basic"] : []),
		...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
		"--remote-debugging-port=0", "--new-window",
	], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", env: editorEnv });
	const closed = once(editor, "close");
	editor.stdout.on("data", relayOutput(log, process.stdout));
	editor.stderr.on("data", relayOutput(log, process.stderr));
	const deadline = AbortSignal.timeout(timeoutMs);
	const lifetime = AbortSignal.any([signal, deadline]);
	const abort = () => stopEditor(editor);
	lifetime.addEventListener("abort", abort, { once: true });
	try {
		const [code, exitSignal] = await closed;
		signal.throwIfAborted();
		if (deadline.aborted) {
			const stage = fs.existsSync(editorEnv.OMP_E2E_RESULT) ? "during editor shutdown" : "before the suite reported a result";
			throw new Error(`Desktop deadline of ${timeoutMs} ms exceeded ${stage}`);
		}
		if (code !== 0) throw new Error(`Editor exited with ${code ?? exitSignal}`);
	} finally {
		lifetime.removeEventListener("abort", abort);
	}
}

function copyDiagnostics(tmp, dest) {
	const keep = file => /\.(?:log|json|jsonl)$/.test(file);
	const files = fs.readdirSync(tmp, { withFileTypes: true }).filter(entry => entry.isFile() && keep(entry.name)).map(entry => entry.name);
	fs.mkdirSync(dest, { recursive: true });
	for (const file of [...files, "user-data/logs", "omp-home/sessions"]) {
		const source = path.join(tmp, file);
		if (fs.existsSync(source)) fs.cpSync(source, path.join(dest, file), { recursive: true, filter: f => fs.lstatSync(f).isDirectory() || keep(f) });
	}
	console.log(`Diagnostics copied to ${dest}`);
}

export function finishBatchFiles(root, artifacts, receipt, failed = !receipt.passed) {
	const tmp = path.join(root, receipt.product, receipt.batch);
	if (failed && artifacts) {
		try { copyDiagnostics(tmp, path.join(artifacts, receipt.product, receipt.batch)); }
		catch (error) {
			const message = `Could not copy diagnostics: ${error.message}`;
			console.error(message);
			receipt.error = receipt.error ? `${receipt.error}\n${message}` : message;
		}
	}
	if (failed || process.env.OMP_E2E_KEEP) console.log(`state kept in ${tmp} (editor log: ${path.join(tmp, "editor.log")})`);
	else fs.rmSync(tmp, { recursive: true, force: true });
}

export async function runDesktopBatch(options) {
	const { root, product, mode, batch, env, executable, timeoutMs, signal } = options;
	const label = `${product}/${batch}`;
	const tmp = path.join(root, product, batch);
	fs.mkdirSync(tmp, { recursive: true });
	const logPath = path.join(tmp, "editor.log");
	const log = fs.openSync(logPath, "w");
	const receipt = { product, batch, passed: false, selected: 0 };
	const errors = [];
	let state;
	console.log(`\nDesktop batch ${label}: ${executable} (deadline ${timeoutMs / 1000}s; logs: ${tmp})`);
	try {
		state = prepareBatch(tmp, options);
		const finishProgress = relayProgress(state.editorEnv.OMP_E2E_PROGRESS);
		try { await runEditor(options, state, log); }
		catch (error) { errors.push(error.message); }
		finally { finishProgress(); }
		// Quitting can fail after Mocha finished. Preserve the actual identity and selection either way.
		const result = readJson(state.editorEnv.OMP_E2E_RESULT);
		if (result) {
			receipt.editor = result.editor;
			if (Number.isSafeInteger(result.selected) && result.selected >= 0) receipt.selected = result.selected;
			if (result.passed !== true) throw new Error(result.error ?? "Extension-host suite failed");
			if (!receipt.editor?.executable || result.selected !== receipt.selected) throw new Error("Incomplete extension-host suite result");
			if (!receipt.selected && !env.OMP_E2E_GREP) throw new Error("No tests registered in this batch");
			console.log(`${label}: ${receipt.editor.name} ${receipt.editor.version}, ${receipt.selected} selected`);
		} else if (!errors.length) throw new Error("Editor exited without a suite result");
	} catch (error) {
		errors.push(error.message);
	} finally {
		fs.closeSync(log);
	}
	if (state && mode === "default" && batch === "sessions" && !signal.aborted) {
		try {
			const survivor = readJson(state.editorEnv.OMP_E2E_STATE);
			if (survivor) await checkSurvivor(survivor, state.sessionsRoot, signal);
			else if (!errors.length && !env.OMP_E2E_GREP) throw new Error("Suite did not record the surviving session");
		} catch (error) { errors.push(error.message); }
	}
	if (state) {
		const teardownFailed = error => {
			const message = `${label}: ${error.message}`;
			receipt.teardownError = receipt.teardownError ? `${receipt.teardownError}\n${message}` : message;
			errors.push(message);
		};
		if (state.daemonEnv) {
			try { await stopBatchDaemon(tmp, state.daemonEnv); }
			catch (error) { teardownFailed(error); }
		}
		try {
			const killed = await reapSessionProcesses(state.sessionsRoot, tmp, { abnormal: errors.length > 0 || signal.aborted });
			if (killed.length) errors.push(`Unexpected leftover host/OMP processes (killed ${killed.join(", ")})`);
		} catch (error) { teardownFailed(error); }
	}
	try {
		for (const file of ["live-subtasks.log", "history-benchmark.jsonl", "composer-benchmark.jsonl"]) {
			const report = path.join(tmp, file);
			if (!fs.existsSync(report)) continue;
			const text = fs.readFileSync(report, "utf8");
			if (file === "composer-benchmark.jsonl") console.log(formatComposerSummary(text));
			else process.stdout.write(text);
		}
	} catch (error) { errors.push(error.message); }
	receipt.passed = !errors.length;
	if (errors.length) {
		receipt.error = errors.join("\n");
		console.error(`${label} failed: ${receipt.error}`);
	}
	return receipt;
}
