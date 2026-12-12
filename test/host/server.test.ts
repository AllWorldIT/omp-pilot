// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// The omp-pilot server against real hosts and the fake omp: launching queued stopped sessions by
// priority within the concurrency limit, stopping them when their queue is done unless someone
// watches, never rerunning a task a crash interrupted; and the host's viewer/activity fields it
// relies on.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { LogOutputChannel } from "vscode";
import type * as Esbuild from "esbuild";
import type * as ExtensionServer from "../../src/ext/server";
import { installRuntime } from "../../src/ext/runtime-bundle";
import { HostConnection } from "../../src/shared/host-conn";
import type { QueueTask, SessionMeta, TaskQueue } from "../../src/shared/protocol";
import { ServerClient, ensureServer, serviceKind, serviceUnitPaths, serviceUnitText, stopServer } from "../../src/shared/server-client";
import { alive, launch, removeSocket, until } from "./harness";
import { fixtureProcessEnv } from "../fixture-env.mjs";

const SERVER_JS = process.env.OMP_TEST_SERVER_JS ?? "";
const FAKE_OMP = process.env.OMP_TEST_FAKE_OMP ?? "";

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

/** A stopped session that has never run, with one task queued by the editor. */
function queuedSession(home: string, id: string, cwd: string, title: string, status: QueueTask["status"] = "pending"): void {
	const dir = path.join(home, "sessions", id);
	fs.mkdirSync(dir, { recursive: true });
	const now = Date.now();
	const meta: SessionMeta = { id, cwd, title: id, status: "stopped", pid: 0, socket: "", createdAt: now, updatedAt: now, changedFiles: 0 };
	const queue: TaskQueue = { tasks: [{ id: `${id}-t`, title, subtasks: [], status, createdAt: now }], autoRun: true };
	fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
	fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({ ompArgs: [] }));
	fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify(queue));
}

test("server: queued sessions start by priority within the limit; done ones stop unless watched; crash leftovers stay", async t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-server-"));
	const cwd = path.join(home, "work");
	const fake = path.join(home, "fake-sessions");
	for (const d of [cwd, fake, path.join(home, "sessions")]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(home, "launcher.json"), JSON.stringify({ ompPath: FAKE_OMP }));
	fs.writeFileSync(path.join(home, "scheduler.json"), JSON.stringify({ maxConcurrent: 1 }));
	fs.writeFileSync(
		path.join(home, "organize.json"),
		JSON.stringify({ version: 1, groups: [], lanes: [], collapsed: {}, sessions: { urgent: { priority: "urgent" }, low: { priority: "low" } } }),
	);
	queuedSession(home, "low", cwd, "slow 600");
	queuedSession(home, "urgent", cwd, "slow 600");
	queuedSession(home, "crashed", cwd, "echo again", "running");

	const meta = (id: string) => readJson<SessionMeta>(path.join(home, "sessions", id, "meta.json"));
	const queue = (id: string) => readJson<TaskQueue>(path.join(home, "sessions", id, "queue.json"));
	const pids = new Set<number>();
	const seen = (id: string) => {
		const m = meta(id);
		if (m?.pid) pids.add(m.pid);
		if (m?.ompPid) pids.add(m.ompPid);
		return m;
	};

	const server: ChildProcess = spawn(process.execPath, [SERVER_JS], {
		env: fixtureProcessEnv(home, { OMP_PILOT_HOME: home, FAKE_OMP_POLICY_ROOT: home, FAKE_OMP_SESSIONS: fake, OMP_PILOT_DONE_GRACE_MS: "300" }),
		stdio: "ignore",
	});
	let viewer: HostConnection | undefined;
	t.after(async () => {
		viewer?.close();
		server.kill("SIGTERM");
		const sockets = ["low", "urgent", "crashed"].flatMap(id => seen(id)?.socket ?? []);
		for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
		await until(() => [...pids].every(p => !alive(p)) && server.exitCode !== null, "processes to exit", 5000).catch(() => {});
		// Killed hosts leave their sockets, possibly in the short tmp fallback outside `home`.
		for (const s of sockets) removeSocket(s);
		fs.rmSync(home, { recursive: true, force: true });
	});

	// Urgent goes first; low stays stopped (no omp process) while the only slot is taken.
	await until(() => seen("urgent")?.status !== "stopped", "urgent launched", 15000);
	assert.equal(seen("low")?.status, "stopped");
	assert.equal(meta("urgent")?.launchedBy, "scheduler");

	// Someone opens low's chat as soon as it runs: it must survive its queue finishing.
	// Order without wall-clock timestamps (clocks can step, e.g. WSL2): with limit 1, low is only
	// launched once urgent released its slot, so urgent's task is done by the time low runs.
	const lowMeta = await until(() => {
		const m = seen("low");
		return m && m.status !== "stopped" && m.status !== "starting" && m.socket ? m : undefined;
	}, "low launched after urgent", 20000);
	assert.equal(queue("urgent")?.tasks[0].status, "done", "limit 1: low started only after urgent's task finished");
	viewer = (await HostConnection.open(lowMeta.socket, "panel")).conn;

	await until(() => meta("urgent")?.status === "stopped", "urgent stopped once its queue was done", 20000);
	await until(() => queue("low")?.tasks[0].status === "done", "low done", 20000);

	await sleep(3000);
	assert.notEqual(meta("low")?.status, "stopped", "a watched session is not stopped");
	viewer.close();
	viewer = undefined;
	await until(() => meta("low")?.status === "stopped", "low stopped once nobody watches", 15000);

	// A task a crash left "running" is never rerun unattended: it is settled as interrupted instead.
	assert.equal(meta("crashed")?.pid, 0);
	const settled = queue("crashed");
	assert.equal(settled?.tasks[0].status, "pending");
	assert.equal(typeof settled?.tasks[0].interrupted, "number");
	assert.equal(settled?.autoRun, false);
	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousHome;
	});
	const client = await ServerClient.connect();
	assert.ok(client, "server answers on its socket");
	const list = await client.request("list", {});
	t.after(() => client.close());
	assert.equal((await client.request("ping", {})).script, SERVER_JS);
	const diagnostics: string[] = [];
	await client.subscribe({ topic: "logs" }, event => {
		if (event.event === "log") diagnostics.push(event.message);
	});
	await until(() => diagnostics.some(message => message.includes("server started")), "initial scheduler diagnostics replayed");
	assert.equal(fs.existsSync(path.join(home, "server.log")), false);
	for (const id of ["urgent", "low"]) {
		for (const file of ["host.log", "startup-trace.jsonl"]) assert.equal(fs.existsSync(path.join(home, "sessions", id, file)), false);
	}
	await client.request("shutdown", {});
	await until(() => diagnostics.some(message => message.includes("shutdown request")), "live scheduler diagnostics streamed");
	assert.deepEqual(list.map(i => [i.meta.id, i.column, i.state]).sort(), [
		["crashed", "stopped", "interrupted"],
		["low", "stopped", "stopped"],
		["urgent", "stopped", "stopped"],
	]);
});

test("server started after a reboot: queued work resumes, interrupted work is not rerun, a stale pid file doesn't block", async t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-reboot-"));
	const cwd = path.join(home, "work");
	const fake = path.join(home, "fake-sessions");
	for (const d of [cwd, fake, path.join(home, "sessions")]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(home, "launcher.json"), JSON.stringify({ ompPath: FAKE_OMP }));
	// Hosts that ran before the "reboot": their pid is gone; one was idle with work queued, one mid-task.
	const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
	queuedSession(home, "queued", cwd, "echo after reboot");
	queuedSession(home, "midtask", cwd, "slow 600", "running");
	const metaFile = (id: string) => path.join(home, "sessions", id, "meta.json");
	const meta = (id: string) => readJson<SessionMeta>(metaFile(id));
	const queue = (id: string) => readJson<TaskQueue>(path.join(home, "sessions", id, "queue.json"));
	for (const [id, status] of [["queued", "idle"], ["midtask", "working"]] as const) fs.writeFileSync(metaFile(id), JSON.stringify({ ...meta(id), status, pid: deadPid, socket: path.join(home, `${id}.sock`) }));
	// A pid file naming a live process that is not a server (pid reuse after a reboot), written long ago.
	fs.writeFileSync(path.join(home, "server.pid"), String(process.pid));
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(path.join(home, "server.pid"), old, old);

	const env = fixtureProcessEnv(home, { OMP_PILOT_HOME: home, FAKE_OMP_POLICY_ROOT: home, FAKE_OMP_SESSIONS: fake, OMP_PILOT_DONE_GRACE_MS: "300" });
	const pids = new Set<number>();
	const servers: ChildProcess[] = [0, 1, 2].map(() => spawn(process.execPath, [SERVER_JS], { env, stdio: "ignore" }));
	t.after(async () => {
		for (const s of servers) s.kill("SIGTERM");
		for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
		await until(() => [...pids].every(p => !alive(p)) && servers.every(s => s.exitCode !== null || s.signalCode !== null), "processes to exit", 5000).catch(() => {});
		fs.rmSync(home, { recursive: true, force: true });
	});

	await until(() => queue("queued")?.tasks[0].status === "done", "queued work ran after the reboot", 20000);
	const ran = meta("queued");
	if (ran?.pid) pids.add(ran.pid);
	if (ran?.ompPid) pids.add(ran.ompPid);
	assert.equal(ran?.launchedBy, "scheduler");

	await until(() => servers.filter(s => s.exitCode === null).length === 1, "the extra servers exit", 10000);
	assert.ok(servers.filter(s => s.exitCode !== null).every(s => s.exitCode === 0), "losing servers exit cleanly");

	const mid = queue("midtask");
	assert.equal(mid?.tasks[0].status, "pending");
	assert.equal(typeof mid?.tasks[0].interrupted, "number");
	assert.equal(mid?.autoRun, false);
	assert.equal(meta("midtask")?.pid, deadPid, "never relaunched");

	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousHome;
	});
	const client = await ServerClient.connect();
	assert.ok(client, "server answers on its socket");
	const list = await client.request("list", {});
	client.close();
	assert.equal(list.find(i => i.meta.id === "midtask")?.state, "interrupted");
	// No clients, nothing to do: the server stays up (it only exits when asked to).
	await sleep(3000);
	assert.equal(servers.filter(s => s.exitCode === null).length, 1);
});

test("on-demand startup stays detached without automatically installing or rewriting a login service", async t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-start-"));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMP_PILOT_HOME: process.env.OMP_PILOT_HOME, OMP_PILOT_NO_SERVICE: process.env.OMP_PILOT_NO_SERVICE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.OMP_PILOT_HOME = path.join(home, ".omp", "pilot");
	delete process.env.OMP_PILOT_NO_SERVICE;
	let client: ServerClient | undefined;
	t.after(async () => {
		client?.close();
		await stopServer();
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(home, { recursive: true, force: true });
	});
	client = await ensureServer(SERVER_JS);
	assert.ok(client, "the scheduler starts without an installed service");
	const status = await client.request("status", {});
	assert.equal(status.server.running, true);
	assert.equal(status.service.installed, false);
	assert.equal(Object.hasOwn(status, "remote"), false, "status describes only the local scheduler");
	for (const file of Object.values(serviceUnitPaths(home))) assert.equal(fs.existsSync(file), false, "startup never writes a service unit");
	const kind = serviceKind();
	if (kind) {
		client.close();
		assert.ok(await stopServer());
		const file = serviceUnitPaths(home)[kind];
		const staleUnit = serviceUnitText(kind, process.execPath, path.join(home, "old-runtime", "server.js"), ["ELECTRON_RUN_AS_NODE=1", `OMP_PILOT_HOME=${process.env.OMP_PILOT_HOME}`]);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, staleUnit);
		client = await ensureServer(SERVER_JS);
		assert.ok(client, "a stale opt-in service does not prevent the requested scheduler from starting detached");
		assert.equal(fs.readFileSync(file, "utf8"), staleUnit, "startup never rewrites an existing service");
	}
});

async function bundledServer(t: TestContext, legacy: boolean): Promise<void> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-symlink-"));
	const saved = Object.fromEntries(["HOME", "USERPROFILE", "OMP_PILOT_HOME", "XDG_CONFIG_HOME", "APPDATA"].map(key => [key, process.env[key]]));
	const subscriptions: { dispose(): unknown }[] = [];
	let client: ServerClient | undefined;
	Object.assign(process.env, { HOME: home, USERPROFILE: home, OMP_PILOT_HOME: path.join(home, "state-link"), XDG_CONFIG_HOME: path.join(home, "config"), APPDATA: path.join(home, "appdata") });
	t.after(async () => {
		for (const subscription of subscriptions.reverse()) subscription.dispose();
		client?.close();
		await stopServer();
		Reflect.deleteProperty(globalThis, "symlinkServerVscode");
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(home, { recursive: true, force: true });
	});
	const state = path.join(home, "state");
	fs.mkdirSync(state);
	fs.symlinkSync(state, process.env.OMP_PILOT_HOME!, process.platform === "win32" ? "junction" : "dir");
	const out = path.join(home, "out");
	fs.mkdirSync(out);
	for (const file of ["host.js", "server.js", "omp-policy.mjs", "mcp.js"]) fs.copyFileSync(path.join(path.dirname(SERVER_JS), file), path.join(out, file));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	if (legacy) {
		// Reproduce the previous server's ping while retaining its real transport and logs handler.
		await build({
			entryPoints: [path.resolve("src/server/main.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: path.join(out, "server.js"),
			plugins: [{ name: "legacy-ping", setup(builder) {
				builder.onLoad({ filter: /src[\\/]server[\\/]main\.ts$/ }, args => ({ loader: "ts", resolveDir: path.dirname(args.path), contents: fs.readFileSync(args.path, "utf8").replace(", script: __filename", "") }));
			} }],
		});
	}
	const version = "0.1.0";
	const script = path.join(installRuntime(out, version), "server.js");
	const messages: string[] = [];
	const warnings: string[] = [];
	Reflect.set(globalThis, "symlinkServerVscode", {
		workspace: {
			isTrusted: true,
			getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === "server.autoStart" ? false : fallback, inspect: () => undefined }),
			onDidChangeConfiguration: () => ({ dispose() {} }),
		},
		commands: { registerCommand: () => ({ dispose() {} }) },
		window: {},
		ConfigurationTarget: { Global: 1 },
	});
	const result = await build({
		entryPoints: [path.resolve("src/ext/server.ts")], bundle: true, write: false, platform: "node", format: "esm", target: "node22",
		plugins: [{ name: "symlink-server-vscode", setup(builder) {
			builder.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "symlink-server" }));
			builder.onLoad({ filter: /.*/, namespace: "symlink-server" }, () => ({ loader: "js", contents: [
				'const boundary = Reflect.get(globalThis, "symlinkServerVscode");',
				"export const workspace = boundary.workspace;",
				"export const commands = boundary.commands;",
				"export const window = boundary.window;",
				"export const ConfigurationTarget = boundary.ConfigurationTarget;",
			].join("\n") }));
		} }],
	});
	// The generated bundle must load after installing its isolated VS Code boundary.
	const module = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0]!.text).toString("base64")}#${legacy ? "legacy" : "current"}`) as typeof ExtensionServer;
	const log: LogOutputChannel = {
		name: "OMP Pilot", logLevel: 3, onDidChangeLogLevel: () => ({ dispose() {} }),
		trace() {}, debug() {}, error(message: string) { warnings.push(message); },
		info(message: string) { messages.push(message); }, warn(message: string) { warnings.push(message); },
		append() {}, appendLine() {}, replace() {}, clear() {}, show() {}, hide() {}, dispose() {},
	};
	if (legacy) {
		client = await ensureServer(script);
		assert.ok(client);
		const first = await client.request("ping", {});
		assert.equal(first.script, undefined);
		module.registerServer({ context: { extensionPath: home, subscriptions }, sessions: { version } } as Parameters<typeof module.registerServer>[0], log);
		await until(() => messages.some(message => /^\[scheduler\] \[[^\]]+\] server started \{/.test(message)), "script-less scheduler diagnostics replay");
		assert.equal((await client.request("ping", {})).pid, first.pid, "passive attachment never replaces the script-less scheduler");
	} else {
		const control = module.registerServer({ context: { extensionPath: home, subscriptions }, sessions: { version } } as Parameters<typeof module.registerServer>[0], log);
		await control.ensureRunning();
		client = await ServerClient.connect();
		assert.ok(client);
		const first = await client.request("ping", {});
		assert.equal(first.script, fs.realpathSync(script), "the real CommonJS scheduler reports its canonical filename");
		assert.notEqual(first.script, script, "the requested immutable runtime retains the state-root symlink spelling");
		assert.match(await control.ensureRunning(), new RegExp(`running \\(pid ${first.pid}\\)`));
		assert.equal((await client.request("ping", {})).pid, first.pid, "a second extension ensure preserves the live scheduler connection and PID");
	}
	assert.equal(messages.some(message => message.startsWith("restarting OMP Pilot server")), false);
	await until(() => messages.some(message => /^\[scheduler\] \[[^\]]+\] server started \{/.test(message)), "bundled scheduler diagnostics replay");
	assert.deepEqual(warnings, []);
}

test("extension startup retains the bundled scheduler PID under a symlinked state root", t => bundledServer(t, false));
test("passive diagnostics streams real bundled server logs when ping has no script", t => bundledServer(t, true));

test("host: meta.viewers counts people, not the omp-pilot server or omp-pilot show; prompts stamp userActiveAt", async t => {
	const h = await launch(t);
	// Startup (omp's state, title, transcript file) may still touch meta on a slow machine: wait until it settles.
	let idleSince = h.meta().updatedAt;
	for (let stable = 0; stable < 2; ) {
		await sleep(300);
		const now = h.meta().updatedAt;
		stable = now === idleSince ? stable + 1 : 0;
		idleSince = now;
	}
	const { client } = await h.connect("panel");
	await until(() => h.meta().viewers === 1, "viewer counted");
	await h.connect("omp-pilot-server");
	await h.connect("omp-pilot-show");
	await sleep(300);
	assert.equal(h.meta().viewers, 1);
	assert.equal(h.meta().userActiveAt, undefined);
	// Someone looking is not activity: lists sorted by it must not reorder when a session is opened.
	assert.equal(h.meta().updatedAt, idleSince);
	await client.prompt("echo hi");
	await until(() => h.meta().userActiveAt, "prompt marks user activity");
	await client.close();
	await until(() => h.meta().viewers === 0, "viewer dropped");
});
