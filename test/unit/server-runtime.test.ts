// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { LogOutputChannel } from "vscode";
import type * as Esbuild from "esbuild";
import type * as Server from "../../src/ext/server";
import { installRuntime } from "../../src/ext/runtime-bundle";
import type { ServerOps } from "../../src/shared/server-protocol";

type Ping = ServerOps["ping"]["result"];
let bundle: string | undefined;
let moduleId = 0;

async function serverModule(boundary: object): Promise<typeof Server> {
	Reflect.set(globalThis, "serverRuntimeBoundary", boundary);
	if (!bundle) {
		const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
		const clientPath = path.resolve("src/shared/server-client.ts");
		const result = await build({
			entryPoints: [path.resolve("src/ext/server.ts")], bundle: true, write: false, platform: "node", format: "esm", target: "node22",
			plugins: [{ name: "server-runtime-boundaries", setup(builder) {
				builder.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "server-runtime" }));
				builder.onResolve({ filter: /^\.\.\/shared\/server-client$/ }, args => args.importer === path.resolve("src/ext/server.ts") ? { path: "client", namespace: "server-runtime" } : undefined);
				builder.onLoad({ filter: /.*/, namespace: "server-runtime" }, args => ({ loader: "js", resolveDir: process.cwd(), contents: [
					'const boundary = Reflect.get(globalThis, "serverRuntimeBoundary");',
					...(args.path === "vscode" ? [
						"export const workspace = boundary.workspace;",
						"export const commands = boundary.commands;",
						"export const window = boundary.window;",
						"export const ConfigurationTarget = boundary.ConfigurationTarget;",
					] : [
						`export * from ${JSON.stringify(clientPath)};`,
						"export const ServerClient = { connect: async () => boundary.connect() };",
						"export const ensureServer = async (script) => boundary.ensure(script);",
						"export const stopServer = async () => boundary.stop();",
					]),
				].join("\n") }));
			} }],
		});
		bundle = result.outputFiles[0]!.text;
	}
	return import(`data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}#${++moduleId}`) as Promise<typeof Server>;
}

async function fixture(t: TestContext, version: string, identity: "missing" | "stale" | "current", options: {
	autoStart?: boolean;
	subscriptionError?: string;
	connect?: Promise<void>;
	ping?: Promise<void>;
	ensure?: Promise<void>;
	stopResult?: boolean;
	absentAfterStop?: boolean;
	replacement?: "unchanged" | Partial<Ping>;
} = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-server-runtime-"));
	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = path.join(root, "state");
	const subscriptions: { dispose(): unknown }[] = [];
	const dispose = () => { for (const subscription of subscriptions.splice(0).reverse()) subscription.dispose(); };
	t.after(() => {
		dispose();
		if (previousHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousHome;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const out = path.join(root, "out");
	fs.mkdirSync(out);
	for (const file of ["host.js", "server.js", "omp-policy.mjs", "mcp.js"]) fs.writeFileSync(path.join(out, file), ["// runtime fixture", ""].join("\n"));
	const script = path.join(installRuntime(out, "0.1.0"), "server.js");
	let info: Ping = { pid: 123, version, root, startedAt: 1 };
	if (identity === "current") info.script = script;
	if (identity === "stale") {
		fs.writeFileSync(path.join(out, "server.js"), ["// previous runtime fixture", ""].join("\n"));
		info.script = path.join(installRuntime(out, "0.1.0"), "server.js");
		fs.writeFileSync(path.join(out, "server.js"), ["// runtime fixture", ""].join("\n"));
	}
	let subscriptionError = options.subscriptionError;
	let absent = false;
	const subscribed = Promise.withResolvers<void>();
	const warned = Promise.withResolvers<void>();
	const calls = { ensure: [] as string[], stops: 0, connects: 0, pings: 0, subscriptions: 0, closes: 0 };
	const messages: string[] = [];
	const warnings: string[] = [];
	const client = () => ({
		closed: false,
		close() { if (!this.closed) calls.closes++; this.closed = true; },
		async request() { calls.pings++; await options.ping; return info; },
		async subscribe(_args: unknown, onEvent: (event: { event: "log"; message: string }) => void) {
			calls.subscriptions++;
			if (subscriptionError) throw new Error(subscriptionError);
			onEvent({ event: "log", message: "server started" });
			subscribed.resolve();
		},
	});
	const module = await serverModule({
		workspace: {
			isTrusted: true,
			getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === "server.autoStart" ? options.autoStart ?? fallback : fallback, inspect: () => undefined }),
			onDidChangeConfiguration: () => ({ dispose() {} }),
		},
		commands: { registerCommand: () => ({ dispose() {} }) },
		window: {
			async showWarningMessage() { throw new Error("Unexpected warning dialog"); },
			async showInformationMessage() { throw new Error("Unexpected information dialog"); },
			async showErrorMessage() { throw new Error("Unexpected error dialog"); },
		},
		ConfigurationTarget: { Global: 1 },
		async connect() { calls.connects++; await options.connect; return absent ? undefined : client(); },
		async ensure(installed: string) {
			calls.ensure.push(installed);
			await options.ensure;
			absent = false;
			if (calls.ensure.length > 1 && options.replacement !== "unchanged") info = { ...info, pid: 456, startedAt: 2, version: "0.1.0", script: installed, ...options.replacement };
			return client();
		},
		stop() { calls.stops++; absent = options.absentAfterStop ?? false; return options.stopResult ?? true; },
	});
	// Control startup/diagnostic scheduling without waiting for wall-clock intervals.
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const log: LogOutputChannel = {
		name: "OMP Pilot Server", logLevel: 3,
		onDidChangeLogLevel: () => ({ dispose() {} }),
		trace() {}, debug() {}, error() {},
		info(message: string) { messages.push(message); },
		warn(message: string) { warnings.push(message); warned.resolve(); },
		append() {}, appendLine() {}, replace() {}, clear() {}, show() {}, hide() {}, dispose() {},
	};
	const control = module.registerServer({ context: { extensionPath: root, subscriptions }, sessions: { version: "0.1.0" } } as Parameters<typeof module.registerServer>[0], log);
	return {
		control, calls, messages, warnings, script, subscribed: subscribed.promise, warned: warned.promise, dispose,
		setInfo(update: Partial<Ping>) { info = { ...info, ...update }; },
		setSubscriptionError(error: string | undefined) { subscriptionError = error; },
	};
}

for (const identity of ["missing", "stale"] as const) {
	test(`server startup replaces the same version with ${identity} runtime identity before subscribing`, async t => {
		const f = await fixture(t, "0.1.0", identity);
		assert.equal(f.calls.connects, 0, "activation must not subscribe to the stale scheduler");
		t.mock.timers.tick(1500);
		await f.subscribed;
		assert.equal(f.calls.stops, 1);
		assert.deepEqual(f.calls.ensure, [f.script, f.script]);
		assert.equal(f.calls.subscriptions, 1);
		assert.ok(f.messages.includes("[scheduler] server started"));
		assert.deepEqual(f.warnings, []);
	});
}

test("server startup replaces an older version even when its runtime identity matches", async t => {
	const f = await fixture(t, "0.0.9", "current");
	await f.control.ensureRunning();
	await f.subscribed;
	assert.equal(f.calls.stops, 1);
	assert.deepEqual(f.calls.ensure, [f.script, f.script]);
});

for (const version of ["0.0.9", "0.1.0"]) {
	test(`server replacement rejects unchanged ${version} runtime after shutdown fails`, async t => {
		const f = await fixture(t, version, "stale", { stopResult: false, replacement: "unchanged" });
		await assert.rejects(f.control.ensureRunning(), /server replacement is incompatible/);
		assert.equal(f.calls.stops, 1);
		assert.deepEqual(f.calls.ensure, [f.script, f.script]);
	});
}

test("server replacement accepts a correct runtime after the old server disappears before stop", async t => {
	const f = await fixture(t, "0.1.0", "stale", { stopResult: false, absentAfterStop: true });
	assert.match(await f.control.ensureRunning(), /server 0\.1\.0 running \(pid 456\)/);
	assert.equal(f.calls.stops, 1);
	assert.deepEqual(f.calls.ensure, [f.script, f.script]);
});

for (const version of ["0.0.9", "0.1.0", "0.2.0"]) {
	test(`server replacement ${version === "0.2.0" ? "accepts newer" : "rejects incompatible"} ${version} race winner`, async t => {
		const f = await fixture(t, "0.1.0", "stale", { replacement: { pid: 789, version, script: undefined } });
		if (version === "0.2.0") assert.match(await f.control.ensureRunning(), /server 0\.2\.0 running \(pid 789\)/);
		else await assert.rejects(f.control.ensureRunning(), /server replacement is incompatible/);
		assert.equal(f.calls.stops, 1, "do not retry or stop a newer winner");
		assert.deepEqual(f.calls.ensure, [f.script, f.script]);
	});
}

test("server startup replaces a scheduler whose reported bundle was deleted", async t => {
	const f = await fixture(t, "0.1.0", "current");
	f.setInfo({ script: path.join(path.dirname(f.script), "deleted-server.js") });
	assert.match(await f.control.ensureRunning(), /server 0\.1\.0 running/);
	assert.equal(f.calls.stops, 1);
	assert.deepEqual(f.calls.ensure, [f.script, f.script]);
});

test("server startup reports a missing expected installed script explicitly", async t => {
	const f = await fixture(t, "0.1.0", "current");
	fs.unlinkSync(f.script);
	await assert.rejects(f.control.ensureRunning(), /Could not resolve scheduler runtime script .*server\.js: .*ENOENT/);
	assert.equal(f.calls.stops, 0);
});

test("server startup preserves unexpected reported script resolution errors", async t => {
	const f = await fixture(t, "0.1.0", "current");
	f.setInfo({ script: path.join(f.script, "invalid.js") });
	await assert.rejects(f.control.ensureRunning(), /Could not resolve scheduler runtime script .*invalid\.js: .*ENOTDIR/);
	assert.equal(f.calls.stops, 0);
});

for (const identity of ["missing", "stale"] as const) {
	test(`server startup never downgrades a newer server with ${identity} runtime identity`, async t => {
		const f = await fixture(t, "0.2.0", identity);
		assert.match(await f.control.ensureRunning(), /server 0\.2\.0 running/);
		await f.subscribed;
		assert.equal(f.calls.stops, 0);
		assert.deepEqual(f.calls.ensure, [f.script]);
	});
}

test("current server retains its runtime and streams diagnostics after startup", async t => {
	const f = await fixture(t, "0.1.0", "current");
	await f.control.ensureRunning();
	await f.subscribed;
	assert.equal(f.calls.stops, 0);
	assert.deepEqual(f.calls.ensure, [f.script]);
	assert.equal(f.calls.subscriptions, 1);
	assert.ok(f.messages.includes("[scheduler] server started"));
	t.mock.timers.tick(3000);
	assert.equal(f.calls.subscriptions, 1, "keep the existing diagnostic subscription");
});

test("diagnostic subscription errors remain visible after startup compatibility checks", async t => {
	const f = await fixture(t, "0.1.0", "current", { subscriptionError: "diagnostics denied" });
	await f.control.ensureRunning();
	await f.warned;
	assert.deepEqual(f.warnings, ["Could not connect scheduler diagnostics: Error: diagnostics denied"]);
});

for (const identity of ["missing", "current", "stale"] as const) {
	test(`autoStart=false passively streams diagnostics from a supported ${identity} runtime without replacing it`, async t => {
		const f = await fixture(t, "0.1.0", identity, { autoStart: false });
		t.mock.timers.tick(1500);
		await f.subscribed;
		assert.deepEqual(f.calls.ensure, []);
		assert.equal(f.calls.stops, 0);
		assert.equal(f.calls.pings, 1);
		assert.equal(f.calls.subscriptions, 1);
		assert.ok(f.messages.includes("[scheduler] server started"));
		t.mock.timers.tick(6000);
		await setImmediate();
		assert.equal(f.calls.subscriptions, 1);
		assert.deepEqual(f.warnings, []);
	});
}

test("autoStart=false probes unsupported diagnostics once per server instance without warnings", async t => {
	const f = await fixture(t, "0.1.0", "missing", { autoStart: false, subscriptionError: "unknown subscription" });
	t.mock.timers.tick(1500);
	await setImmediate();
	for (let attempt = 0; attempt < 3; attempt++) {
		t.mock.timers.tick(3000);
		await setImmediate();
	}
	assert.equal(f.calls.connects, 4);
	assert.equal(f.calls.pings, 4);
	assert.equal(f.calls.closes, 4);
	assert.equal(f.calls.subscriptions, 1);
	assert.deepEqual(f.calls.ensure, []);
	assert.equal(f.calls.stops, 0);
	assert.deepEqual(f.warnings, []);
});

test("script identity does not imply log subscription support", async t => {
	const f = await fixture(t, "0.1.0", "current", { autoStart: false, subscriptionError: "unknown subscription" });
	t.mock.timers.tick(1500);
	await setImmediate();
	t.mock.timers.tick(3000);
	await setImmediate();
	assert.equal(f.calls.subscriptions, 1);
	assert.deepEqual(f.warnings, []);
	assert.deepEqual(f.calls.ensure, []);
	assert.equal(f.calls.stops, 0);
});

for (const changed of ["pid", "startedAt"] as const) {
	test(`passive diagnostics reprobe when unsupported server ${changed} changes`, async t => {
		const f = await fixture(t, "0.1.0", "missing", { autoStart: false, subscriptionError: "unknown subscription" });
		t.mock.timers.tick(1500);
		await setImmediate();
		assert.equal(f.calls.subscriptions, 1);
		f.setInfo({ [changed]: 999 });
		f.setSubscriptionError(undefined);
		t.mock.timers.tick(3000);
		await f.subscribed;
		assert.equal(f.calls.subscriptions, 2);
		assert.ok(f.messages.includes("[scheduler] server started"));
		assert.deepEqual(f.calls.ensure, []);
		assert.equal(f.calls.stops, 0);
		assert.deepEqual(f.warnings, []);
	});
}

for (const error of ["diagnostics denied", "unknown subscription: logs"]) {
	test(`passive diagnostics keeps unrelated rejection visible: ${error}`, async t => {
		const f = await fixture(t, "0.1.0", "missing", { autoStart: false, subscriptionError: error });
		t.mock.timers.tick(1500);
		await f.warned;
		t.mock.timers.tick(3000);
		await setImmediate();
		assert.equal(f.calls.subscriptions, 2, "only the exact unsupported response is cached");
		assert.deepEqual(f.warnings, Array(2).fill(`Could not connect scheduler diagnostics: Error: ${error}`));
		assert.deepEqual(f.calls.ensure, []);
		assert.equal(f.calls.stops, 0);
	});
}

test("diagnostics wait for startup replacement even when it spans polling intervals", async t => {
	const ensure = Promise.withResolvers<void>();
	const f = await fixture(t, "0.1.0", "stale", { ensure: ensure.promise });
	t.mock.timers.tick(1500);
	await setImmediate();
	t.mock.timers.tick(6000);
	await setImmediate();
	assert.equal(f.calls.connects, 0);
	assert.equal(f.calls.subscriptions, 0);
	ensure.resolve();
	await f.subscribed;
	assert.equal(f.calls.stops, 1);
	assert.deepEqual(f.calls.ensure, [f.script, f.script]);
	assert.equal(f.calls.subscriptions, 1);
});

test("startup invalidates a passive diagnostic probe before replacing its stale runtime", async t => {
	const ping = Promise.withResolvers<void>();
	const f = await fixture(t, "0.1.0", "stale", { autoStart: false, ping: ping.promise });
	t.mock.timers.tick(1500);
	await setImmediate();
	assert.equal(f.calls.pings, 1);
	const running = f.control.ensureRunning();
	await setImmediate();
	assert.equal(f.calls.closes, 1, "starting closes the in-flight passive probe");
	ping.resolve();
	await running;
	await f.subscribed;
	assert.equal(f.calls.stops, 1);
	assert.deepEqual(f.calls.ensure, [f.script, f.script]);
	assert.equal(f.calls.subscriptions, 1, "only the replacement scheduler is subscribed");
});

for (const pending of ["connect", "ping"] as const) {
	test(`disposing diagnostics during pending ${pending} closes the client without subscribing`, async t => {
		const ready = Promise.withResolvers<void>();
		const f = await fixture(t, "0.1.0", "current", { autoStart: false, [pending]: ready.promise });
		t.mock.timers.tick(1500);
		await setImmediate();
		assert.equal(f.calls.connects, 1);
		if (pending === "ping") assert.equal(f.calls.pings, 1);
		f.dispose();
		if (pending === "ping") assert.equal(f.calls.closes, 1, "dispose closes a pending ping immediately");
		ready.resolve();
		await setImmediate();
		assert.equal(f.calls.closes, 1);
		assert.equal(f.calls.subscriptions, 0);
		assert.deepEqual(f.warnings, []);
	});
}
