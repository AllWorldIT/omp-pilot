#!/usr/bin/env node
// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Desktop e2e: runs the extension in real local VS Code against the scripted OMP fixture by default.
// --live selects the isolated real OMP/provider suite instead.
// --perf selects only the desktop benchmarks.
//
//   npm run test:e2e:desktop
//   npm run test:e2e:live
//   npm run test:perf
//
// Env: OMP_E2E_VSCODE_VERSION (default "stable"), OMP_E2E_KEEP=1 keeps the temp dir,
// OMP_E2E_VERBOSE=1 echoes VS Code's own log lines (always saved to <tmp>/vscode.log),
// OMP_E2E_ARTIFACTS=<dir> copies diagnostic logs on failure.
// OMP_E2E_GREP=<regex> selects Mocha tests; post-exit reattachment runs when its scenario is selected.
// OMP_E2E_HISTORY_ROWS scales the --perf history benchmark (default 100000).
// OMP_E2E_TIMEOUT_MS caps VS Code startup, suite execution, and shutdown (default 1800000).
//
// VS Code is downloaded once into .vscode-test/. Linux runs under Xvfb by default;
// USE_HEADLESS_TESTS=no uses the current desktop. All state (user data, extensions,
// OMP_PILOT_HOME, HOME, workspace) lives in a fresh temp dir.

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fixtureDisplayEnv, fixtureProcessEnv } from "../fixture-env.mjs";
import { formatComposerSummary } from "./composer-summary.mjs";
import { configureDesktopRun, desktopTestFiles } from "./suite-config.mjs";

const self = fileURLToPath(import.meta.url);
const here = path.dirname(self);
const repo = path.resolve(here, "..", "..");
const liveModelEnv = ["PLEXUS_API_KEY", "PLEXUS_API_URL", "PI_SLOW_MODEL"];

const { mode, env: suiteEnv } = configureDesktopRun(process.argv.slice(2), process.env);
const liveOnly = mode === "live";
const liveModel = liveOnly ? readLiveModel(process.env) : undefined;
if (liveOnly && !liveModel) process.exit(0);

const editorTimeoutMs = Number(process.env.OMP_E2E_TIMEOUT_MS ?? 30 * 60_000);
if (!Number.isInteger(editorTimeoutMs) || editorTimeoutMs < 1 || editorTimeoutMs > 2_147_483_647) {
	throw new Error("OMP_E2E_TIMEOUT_MS must be an integer from 1 to 2147483647");
}

const headless = process.env.USE_HEADLESS_TESTS !== "no";
const linux = process.platform === "linux";
const wayland = linux && !headless && Boolean(process.env.WAYLAND_DISPLAY);
if (linux && !headless && !wayland && !process.env.DISPLAY) {
	console.error("USE_HEADLESS_TESTS=no requires a Wayland (WAYLAND_DISPLAY) or X11 (DISPLAY) session for VS Code.");
	process.exit(1);
}
if (linux && headless && !process.env.OMP_E2E_XVFB) {
	const r = spawnSync("xvfb-run", ["-a", "-s", "-screen 0 1280x1024x24", process.execPath, self, ...process.argv.slice(2)], {
		stdio: "inherit",
		env: { ...process.env, OMP_E2E_XVFB: "1" },
	});
	if (r.error) console.error(`xvfb-run failed: ${r.error.message} (install xvfb or set USE_HEADLESS_TESTS=no on a graphical desktop)`);
	process.exit(r.status ?? 1);
}

// @vscode/test-electron reads npm_config_https_proxy, not the standard *_PROXY variables.
const testElectronProxy = process.env.npm_config_https_proxy
	?? process.env.npm_config_proxy
	?? process.env.HTTPS_PROXY
	?? process.env.https_proxy
	?? process.env.HTTP_PROXY
	?? process.env.http_proxy
	?? process.env.ALL_PROXY
	?? process.env.all_proxy;
if (testElectronProxy) process.env.npm_config_https_proxy ??= testElectronProxy;

const { downloadAndUnzipVSCode } = await import("@vscode/test-electron");
const esbuild = await import("esbuild");

const fakeOmp = path.join(repo, "test", "fake-omp.mjs");
if (!fs.existsSync(fakeOmp)) {
	console.error(`missing ${fakeOmp}`);
	process.exit(1);
}

// ---------- isolated state ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-e2e-"));
const dirs = {
	userData: path.join(tmp, "user-data"),
	extensions: path.join(tmp, "extensions"),
	ompHome: path.join(tmp, "omp-home"),
	home: path.join(tmp, "home"),
	workspace: path.join(tmp, "workspace"),
	fakeSessions: path.join(tmp, "fake-omp-pilot"),
};
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
const baseEnv = fixtureProcessEnv(dirs.home);
const editorEnv = { ...baseEnv, ...fixtureDisplayEnv(), ...suiteEnv };
if (!liveModel && process.platform === "linux") {
	// Observe desktop handoff without opening the user's browser.
	const bin = path.join(tmp, "bin");
	const log = path.join(tmp, "open-external.json");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "xdg-open"), [
		"#!/usr/bin/env node",
		`require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));`,
		"",
	].join("\n"), { mode: 0o700 });
	editorEnv.PATH = `${bin}${path.delimiter}${editorEnv.PATH}`;
	// Electron can also hand HTTPS URLs to the default handler through GIO.
	const data = path.join(dirs.home, ".local", "share");
	const config = path.join(dirs.home, ".config");
	const applications = path.join(data, "applications");
	fs.mkdirSync(applications, { recursive: true });
	fs.mkdirSync(config, { recursive: true });
	fs.writeFileSync(path.join(applications, "omp-e2e-open.desktop"), [
		"[Desktop Entry]", "Type=Application", "Name=OMP Desktop Test Opener",
		`Exec=${JSON.stringify(path.join(bin, "xdg-open"))} %u`, "MimeType=x-scheme-handler/https;", "NoDisplay=true", "",
	].join("\n"));
	fs.writeFileSync(path.join(config, "mimeapps.list"), "[Default Applications]\nx-scheme-handler/https=omp-e2e-open.desktop;\n");
	editorEnv.XDG_DATA_HOME = data;
	editorEnv.XDG_CONFIG_HOME = config;
	editorEnv.OMP_E2E_OPEN_EXTERNAL_LOG = log;
}
if (liveModel) {
	// Only the explicit live run needs the network settings for the requested provider.
	for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
		if (process.env[name]) editorEnv[name] = process.env[name];
	}
	const agentDir = path.join(dirs.home, ".omp", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "models.yml"), [
		"providers:",
		"  plexus:",
		`    baseUrl: ${JSON.stringify(liveModel.baseUrl)}`,
		"    apiKey: PLEXUS_API_KEY",
		"    api: openai-completions",
		"    models:",
		`      - id: ${JSON.stringify(liveModel.id)}`,
		"",
	].join("\n"));
	Object.assign(editorEnv, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_NO_TITLE: "1",
		PI_SLOW_MODEL: liveModel.selector,
		PLEXUS_API_KEY: process.env.PLEXUS_API_KEY.trim(),
	});
}
const stateFile = path.join(tmp, "e2e-state.json");
const resultFile = path.join(tmp, "e2e-result.json");
const progressFile = path.join(tmp, "desktop-progress.log");
const fakeLog = path.join(tmp, "fake-omp.log");
const historyReport = path.join(tmp, "history-benchmark.jsonl");
const composerReport = path.join(tmp, "composer-benchmark.jsonl");
fs.writeFileSync(path.join(dirs.workspace, "existing.txt"), "original line\n");
// A git repository (one commit) for the Source Control commands.
for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]]) {
	const r = spawnSync("git", args, { cwd: dirs.workspace, stdio: "inherit", timeout: 30_000, killSignal: "SIGKILL", env: { ...baseEnv, GIT_CONFIG_NOSYSTEM: "1" } });
	if (r.status !== 0) {
		console.error(`git ${args.join(" ")} failed: ${r.error?.message ?? r.status ?? r.signal}`);
		process.exit(1);
	}
}
fs.mkdirSync(path.join(dirs.userData, "User"), { recursive: true });
fs.writeFileSync(
	path.join(dirs.userData, "User", "settings.json"),
	JSON.stringify(
		{
			// omp.path is machine-scoped: a workspace can't set it.
			"ompPilot.path": liveModel ? "omp" : fakeOmp,
			...(liveModel ? { "ompPilot.extraArgs": ["--model", `plexus/${liveModel.id}`, "--thinking", "off", "--tools", "read"] } : {}),
			"security.workspace.trust.enabled": false,
			"workbench.startupEditor": "none",
			"telemetry.telemetryLevel": "off",
			"extensions.autoCheckUpdates": false,
			"extensions.autoUpdate": false,
			"files.autoSave": "off",
			// The SCM menu fixtures target the main checkout, not worktrees from other cases.
			"git.detectWorktrees": false,
			"window.dialogStyle": "custom",
			// Use VS Code's renderer context menus so the isolated workbench can drive them via DevTools.
			"window.menuStyle": "custom",
			"update.mode": "none",
			"files.simpleDialog.enable": true,
			"window.restoreWindows": "none",
			"chat.disableAIFeatures": true,
		},
		null,
		1,
	),
);

const sessionsRoot = path.join(dirs.ompHome, "sessions");

// VS Code's own chatter (workbench logs, its internal stack traces) goes only to vscode.log
// unless OMP_E2E_VERBOSE is set; mocha output and anything unrecognised is echoed.
const vscodeLogPath = path.join(tmp, "vscode.log");
const vscodeLog = fs.createWriteStream(vscodeLogPath);
const NOISE =
	/^(\s+at .*(vscode-file:|\.vscode-test\/)|\[(main|AgentHost|CloudSandboxApi|AccountPolicyGate|ChatModelSelection|shared storage)\b|NativeExtensionHostFactory|filterEnabledExtensions|Via 'product\.json|Settings Sync:|workbench#open|Started local extension host|IExtensionHostStarter|(Started|Completed) initializing default profile)/;
function echo(out) {
	let partial = "";
	return new Writable({
		write(chunk, _enc, done) {
			vscodeLog.write(chunk);
			const lines = (partial + chunk.toString()).split("\n");
			partial = lines.pop() ?? "";
			for (const l of lines) if (process.env.OMP_E2E_VERBOSE || !NOISE.test(l)) out.write(`${l}\n`);
			done();
		},
	});
}

let failed = false;
const results = [];
const check = (name, ok, detail = "") => {
	results.push(`${ok ? "✔" : "✘"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failed = true;
	return ok;
};

try {
	const installed = path.join(tmp, "pilot-extension");
	fs.mkdirSync(installed);
	const build = spawnSync(process.execPath, ["build.mjs", `--desktop-outdir=${path.join(installed, "out")}`], {
		cwd: repo, stdio: "inherit", env: baseEnv, timeout: 120_000, killSignal: "SIGKILL",
	});
	if (build.status !== 0) throw build.error ?? new Error(`Extension build exited with ${build.status ?? build.signal}`);
	fs.cpSync(path.join(repo, "media"), path.join(installed, "media"), { recursive: true });
	const banner = path.join("docs", "images", "pilot-banner.svg");
	fs.mkdirSync(path.join(installed, path.dirname(banner)), { recursive: true });
	fs.copyFileSync(path.join(repo, banner), path.join(installed, banner));
	// Bundle straight into the isolated installation so concurrent runs do not share output.
	const installedTests = path.join(installed, "desktop-tests");
	await withDeadline(esbuild.build({
		entryPoints: ["native-entry.ts", ...desktopTestFiles(mode).map(file => `${file}.ts`)].map(file => path.join(here, "suite", file)),
		outdir: installedTests,
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "es2022",
		sourcemap: "inline",
		external: ["vscode", "mocha"],
		logLevel: "warning",
	}), 120_000, "Building desktop tests");
	fs.symlinkSync(path.join(repo, "node_modules"), path.join(installed, "node_modules"), "junction");
	const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	fs.writeFileSync(path.join(installed, "package.json"), JSON.stringify({ ...manifest, main: "./desktop-tests/native-entry.js" }));
	const version = process.env.OMP_E2E_VSCODE_VERSION || "stable";
	const vscodeExecutablePath = await withDeadline(
		downloadAndUnzipVSCode({ version, cachePath: path.join(repo, ".vscode-test") }),
		300_000, "Resolving or downloading VS Code",
	);
	console.log(`Desktop editor: ${vscodeExecutablePath}`);
	console.log(`Desktop tests: starting VS Code (deadline ${editorTimeoutMs / 1000}s; logs: ${tmp})`);
	fs.writeFileSync(progressFile, "");
	let progressOffset = 0;
	let lastUpdate = performance.now();
	let nextHeartbeat = lastUpdate + 30_000;
	const relayProgress = (heartbeat = false) => {
		const progress = fs.readFileSync(progressFile, "utf8");
		const end = progress.lastIndexOf("\n") + 1;
		const now = performance.now();
		if (end > progressOffset) {
			process.stdout.write(progress.slice(progressOffset, end));
			progressOffset = end;
			lastUpdate = now;
			nextHeartbeat = now + 30_000;
		} else if (heartbeat && now >= nextHeartbeat) {
			console.log(`Desktop tests: still waiting (${Math.floor((now - lastUpdate) / 1000)}s since the last update)`);
			nextHeartbeat = now + 30_000;
		}
	};
	const progressTimer = setInterval(() => relayProgress(true), 500);
	try {
		const editor = spawn(vscodeExecutablePath, [
			`--extensionDevelopmentPath=${installed}`,
			"--no-sandbox", "--disable-gpu-sandbox", "--disable-updates", "--skip-welcome", "--skip-release-notes", "--no-cached-data", "--disable-workspace-trust",
			dirs.workspace,
			`--user-data-dir=${dirs.userData}`,
			// A fresh profile and extension directory isolate user state. --disable-extensions shows a sticky
			// VS Code prompt that can steal focus from workbench picker interactions.
			`--extensions-dir=${dirs.extensions}`,
			"--disable-gpu",
			// Xvfb's compositor can report a test window as occluded even when its webview is visible.
			...(linux && headless ? ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] : []),
			...(linux ? [`--ozone-platform=${wayland ? "wayland" : "x11"}`] : []),
			// Ephemeral loopback port, used only to drive real controls in the isolated test window.
			"--remote-debugging-port=0",
			"--new-window",
			// Keep the test VS Code out of the OS keychain: on macOS it shares the "Code Safe Storage"
			// item (same bundle id) with the user's VS Code and would make it ask for access again.
			...(process.platform === "darwin" ? ["--use-mock-keychain"] : process.platform === "linux" ? ["--password-store=basic"] : []),
		], {
			stdio: ["ignore", "pipe", "pipe"],
			// On POSIX the isolated editor and its helpers share a group we can terminate.
			detached: process.platform !== "win32",
			env: {
				...editorEnv,
				FAKE_OMP_POLICY_ROOT: dirs.ompHome,
				OMP_PILOT_HOME: dirs.ompHome,
				FAKE_OMP_SESSIONS: dirs.fakeSessions,
				FAKE_OMP_LOG: fakeLog,
				OMP_E2E_WORKSPACE: dirs.workspace,
				OMP_E2E_STATE: stateFile,
				OMP_E2E_RESULT: resultFile,
				OMP_E2E_PROGRESS: progressFile,
				OMP_E2E_DEVTOOLS: path.join(dirs.userData, "DevToolsActivePort"),
				FAKE_OMP_DELAY: "5",
				FAKE_OMP_STARTUP_NOTICES: JSON.stringify([{ source: "toolCommands", level: "info", message: "Tool commands: added mcp__vscode_definition" }]),
				// The omp-pilot server would outlive the test VS Code; the server has its own host tests.
				OMP_PILOT_NO_SERVER: "1",
			},
		});
		editor.stdout.pipe(echo(process.stdout));
		editor.stderr.pipe(echo(process.stderr));
		const deadline = AbortSignal.timeout(editorTimeoutMs);
		let code, signal;
		try {
			[code, signal] = await once(editor, "close", { signal: deadline });
		} catch (error) {
			if (error?.name !== "AbortError" || !deadline.aborted) throw error;
			stopTimedOutEditor(editor);
			const result = readJson(resultFile);
			throw new Error(`Desktop deadline of ${editorTimeoutMs} ms exceeded ${result ? "during VS Code shutdown" : "before the suite reported a result"}${result?.error ? `\n${result.error}` : ""}`);
		}
		if (code !== 0) throw new Error(`VS Code exited with ${code ?? signal}`);
		const result = readJson(resultFile);
		if (result?.passed !== true) throw new Error(result?.error ?? "VS Code exited without a suite result");
		check("extension-host suite passed (VS Code exited 0)", true);
	} catch (err) {
		check("extension-host suite passed", false, String(err?.message ?? err));
	} finally {
		clearInterval(progressTimer);
		relayProgress();
	}

	// Reattach to and stop the designated survivor even if another desktop test failed.
	if (mode === "default") {
		const state = readJson(stateFile);
		if (state) await checkSurvivor(state);
		else if (!failed && !suiteEnv.OMP_E2E_GREP) check("suite recorded the surviving session", false, stateFile);
	}
} catch (err) {
	check("runner", false, String(err?.stack ?? err));
} finally {
	const leftovers = killLeftovers();
	check("no leftover host/omp processes", leftovers.length === 0, leftovers.length ? `killed ${leftovers.join(", ")}` : "");
	console.log("\n── desktop e2e summary ──");
	const liveMeasurements = path.join(tmp, "live-subtasks.log");
	if (fs.existsSync(liveMeasurements)) process.stdout.write(fs.readFileSync(liveMeasurements, "utf8"));
	if (fs.existsSync(historyReport)) process.stdout.write(fs.readFileSync(historyReport, "utf8"));
	if (fs.existsSync(composerReport)) {
		try {
			console.log(formatComposerSummary(fs.readFileSync(composerReport, "utf8")));
		} catch (error) {
			check("composer benchmark report", false, String(error));
		}
	}
	for (const r of results) console.log(r);
	const logClosed = Promise.withResolvers();
	vscodeLog.end(logClosed.resolve);
	await logClosed.promise;
	if (failed && process.env.OMP_E2E_ARTIFACTS) saveArtifacts(path.resolve(process.env.OMP_E2E_ARTIFACTS));
	if (failed || process.env.OMP_E2E_KEEP) console.log(`state kept in ${tmp} (full VS Code output: ${vscodeLogPath})`);
	else fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

function saveArtifacts(dest) {
	const keep = /(\.log|\.json|\.jsonl)$/;
	const sources = [vscodeLogPath, progressFile, fakeLog, stateFile, resultFile, historyReport, composerReport, path.join(dirs.userData, "logs"), sessionsRoot];
	for (const src of sources) {
		if (!fs.existsSync(src)) continue;
		try {
			fs.cpSync(src, path.join(dest, path.relative(tmp, src)), {
				recursive: true,
				filter: f => fs.lstatSync(f).isDirectory() || keep.test(f),
			});
		} catch (err) {
			console.error(`could not copy ${src}: ${err?.message ?? err}`);
		}
	}
	console.log(`diagnostics copied to ${dest}`);
}

// ---------- helpers ----------
async function withDeadline(work, timeoutMs, stage) {
	const cancel = new AbortController();
	try {
		return await Promise.race([work, sleep(timeoutMs, undefined, { signal: cancel.signal }).then(() => {
			throw new Error(`${stage} exceeded ${timeoutMs} ms`);
		})]);
	} finally {
		cancel.abort();
	}
}

function stopTimedOutEditor(editor) {
	try {
		if (editor.pid && process.platform !== "win32") process.kill(-editor.pid, "SIGKILL");
		else if (editor.pid) {
			const killed = spawnSync("taskkill", ["/pid", String(editor.pid), "/t", "/f"], { timeout: 5_000, killSignal: "SIGKILL" });
			if (killed.status !== 0) editor.kill("SIGKILL");
		}
	} catch (error) {
		if (error.code !== "ESRCH") console.error(`Could not stop timed-out VS Code: ${error.message}`);
	} finally {
		// A helper holding an inherited pipe must not keep the runner waiting.
		editor.stdout.destroy();
		editor.stderr.destroy();
		editor.unref();
	}
}

function readLiveModel(env) {
	const missing = liveModelEnv.filter(name => !env[name]?.trim());
	if (missing.length) {
		console.log(`Skipping live AI desktop tests: missing ${missing.join(", ")}`);
		return undefined;
	}
	let url;
	try {
		url = new URL(env.PLEXUS_API_URL.trim());
	} catch {
		throw new Error("PLEXUS_API_URL must be a valid HTTPS API base URL");
	}
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
		throw new Error("PLEXUS_API_URL must be an HTTPS API base URL without credentials, query or fragment");
	}
	if (url.pathname === "/") url.pathname = "/v1";
	const selector = env.PI_SLOW_MODEL.trim().replace(/^plexus\//, "");
	const id = selector.replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
	if (!id || /\s/.test(id)) throw new Error("PI_SLOW_MODEL must name a Plexus model");
	return { id, selector: `plexus/${selector}`, baseUrl: url.href.replace(/\/+$/, "") };
}

async function checkSurvivor(state) {
	const metaPath = path.join(sessionsRoot, state.id, "meta.json");
	check("session host alive after VS Code exited", pidAlive(state.pid), `pid ${state.pid}`);
	check("omp alive after VS Code exited", pidAlive(state.ompPid), `pid ${state.ompPid}`);
	const meta = readJson(metaPath);
	check("meta.json still running", !!meta && meta.status !== "stopped" && meta.pid === state.pid, meta ? `status ${meta.status}` : "missing");

	const conn = await connect(state.socket).catch(err => {
		check("socket accepts a new client", false, String(err.message));
		return undefined;
	});
	if (!conn) return;
	conn.send({ t: "hello", client: "e2e-runner", protocolVersion: state.protocolVersion });
	const snap = await conn.next(m => m.t === "snapshot", 5000);
	check("snapshot after reattach", snap?.meta?.id === state.id && Array.isArray(snap.messages), snap ? `${snap.messages.length} messages` : "timeout");
	const texts = JSON.stringify(snap?.messages ?? []);
	check("transcript retained across VS Code exit", texts.includes("write hello.txt hi"));

	conn.send({ t: "stop" });
	const stoppedMeta = await conn.next(m => m.t === "meta" && m.meta.status === "stopped", 15000);
	check("host reports stopped over socket", !!stoppedMeta);
	conn.close();
	check("host exited after stop", await waitUntil(() => !pidAlive(state.pid), 15000), `pid ${state.pid}`);
	check("omp exited after stop", await waitUntil(() => !pidAlive(state.ompPid), 15000), `pid ${state.ompPid}`);
	check("socket removed", await waitUntil(() => !fs.existsSync(state.socket), 5000), state.socket);
	const finalMeta = readJson(metaPath);
	check("meta.json stopped", finalMeta?.status === "stopped" && finalMeta?.exitReason === "stopped", JSON.stringify({ status: finalMeta?.status, exitReason: finalMeta?.exitReason }));
}

function killLeftovers() {
	const killed = [];
	let ids = [];
	try {
		ids = fs.readdirSync(sessionsRoot);
	} catch {
		return killed;
	}
	for (const id of ids) {
		const meta = readJson(path.join(sessionsRoot, id, "meta.json"));
		for (const pid of [meta?.pid, meta?.ompPid]) {
			if (typeof pid === "number" && pidAlive(pid) && isOurs(pid)) {
				try {
					process.kill(pid, "SIGKILL");
					killed.push(`${id}:${pid}`);
				} catch {
					/* raced */
				}
			}
		}
	}
	return killed;
}

/** `ps` row (procps or BSD ps: macOS has no /proc); undefined once the process is gone. */
function psRow(pid) {
	const r = spawnSync("ps", ["-ww", "-o", "stat=,command=", "-p", String(pid)], { encoding: "utf8" });
	const m = /^(\S+)\s+(.*)$/.exec((r.stdout ?? "").trim());
	return r.status === 0 && m ? { stat: m[1], command: m[2] } : undefined;
}

/** Guards against pid reuse: only kill processes whose command line points into this run. */
function isOurs(pid) {
	const cmd = psRow(pid)?.command ?? "";
	return cmd.includes(sessionsRoot) || cmd.includes(dirs.workspace) || cmd.includes(fakeOmp);
}

function pidAlive(pid) {
	if (typeof pid !== "number") return false;
	try {
		process.kill(pid, 0);
	} catch (err) {
		return err.code === "EPERM";
	}
	// Zombies (exited, not yet reaped by init) count as dead.
	const row = psRow(pid);
	return !!row && !row.stat.startsWith("Z");
}

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

async function waitUntil(fn, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return true;
		await sleep(100);
	}
	return fn();
}

function connect(socket) {
	return new Promise((resolve, reject) => {
		const sock = net.createConnection(socket);
		const timer = setTimeout(() => sock.destroy(new Error("Timed out connecting to the surviving session host")), 5_000);
		sock.once("connect", () => clearTimeout(timer));
		sock.once("close", () => clearTimeout(timer));
		const backlog = [];
		const waiters = [];
		const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
		rl.on("error", () => {}); // socket errors surface via the connect promise / timeouts
		rl.on("line", line => {
			if (!line.trim()) return;
			const msg = JSON.parse(line);
			const w = waiters.findIndex(x => x.pred(msg));
			if (w >= 0) waiters.splice(w, 1)[0].resolve(msg);
			else backlog.push(msg);
		});
		sock.once("error", reject);
		sock.once("connect", () =>
			resolve({
				send: msg => sock.write(`${JSON.stringify(msg)}\n`),
				close: () => sock.end(),
				next: (pred, timeoutMs) => {
					const i = backlog.findIndex(pred);
					if (i >= 0) return Promise.resolve(backlog.splice(i, 1)[0]);
					return new Promise(res => {
						const waiter = { pred, resolve: res };
						waiters.push(waiter);
						setTimeout(() => {
							const j = waiters.indexOf(waiter);
							if (j >= 0) {
								waiters.splice(j, 1);
								res(undefined);
							}
						}, timeoutMs);
					});
				},
			}),
		);
	});
}
