// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type * as Esbuild from "esbuild";
import type * as Extension from "../../src/ext/extension";
import type { SessionMeta } from "../../src/shared/protocol";

class Emitter<T> {
	private listeners = new Set<(value: T) => unknown>();
	readonly event = (listener: (value: T) => unknown) => {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	};
	fire(value: T): void { for (const listener of [...this.listeners]) listener(value); }
	dispose(): void { this.listeners.clear(); }
	capture(): (value: T) => void {
		const listeners = [...this.listeners];
		return value => { for (const listener of listeners) listener(value); };
	}
}

class Uri {
	readonly scheme = "file";
	constructor(readonly fsPath: string) {}
	static file(file: string): Uri { return new Uri(file); }
	static joinPath(base: Uri, ...parts: string[]): Uri { return new Uri(path.join(base.fsPath, ...parts)); }
	toString(): string { return `file://${this.fsPath}`; }
}

class Surface {
	private html = "";
	private dead = false;
	private label: string | undefined;
	readonly received = new Emitter<unknown>();
	readonly posted = new Emitter<unknown>();
	readonly closed = new Emitter<void>();
	readonly changed = new Emitter<{ webviewPanel: Surface }>();
	readonly webview = {
		options: {}, cspSource: "test:",
		owner: this,
		get html(): string { return this.owner.html; },
		set html(value: string) { this.owner.live(); this.owner.html = value; },
		onDidReceiveMessage: this.received.event,
		asWebviewUri: (uri: Uri) => uri,
		postMessage: async (message: unknown) => {
			this.live();
			this.posted.fire(message);
			return true;
		},
	};
	visible = true;
	active = true;
	viewColumn = 1;
	title = "";
	iconPath: unknown;
	reveals = 0;
	get description(): string | undefined { return this.label; }
	set description(value: string | undefined) { this.live(); this.label = value; }
	readonly onDidDispose = this.closed.event;
	readonly onDidChangeVisibility = this.changed.event;
	readonly onDidChangeViewState = this.changed.event;
	show(): void { this.live(); this.reveals++; }
	reveal(): void { this.show(); }
	dispose(): void { if (this.dead) return; this.dead = true; this.closed.fire(); }
	get disposed(): boolean { return this.dead; }
	private live(): void { assert.equal(this.dead, false, "must not write to a disposed surface"); }
}

class Memento {
	private values = new Map<string, unknown>();
	get<T>(key: string): T | undefined { return this.values.get(key) as T | undefined; }
	async update(key: string, value: unknown): Promise<void> { this.values.set(key, value); }
}

let bundle: string | undefined;
let moduleId = 0;
async function extension(api: unknown): Promise<typeof Extension> {
	Reflect.set(globalThis, "chatLifecycleVscode", api);
	if (!bundle) {
		const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
		const result = await build({
			entryPoints: [path.resolve("src/ext/extension.ts")], bundle: true, write: false, platform: "node", format: "esm", target: "node22",
			plugins: [{ name: "chat-lifecycle-vscode", setup(builder) {
				builder.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "chat-lifecycle" }));
				builder.onLoad({ filter: /.*/, namespace: "chat-lifecycle" }, () => ({ loader: "js", contents: [
					'const api = Reflect.get(globalThis, "chatLifecycleVscode");',
					...[
						"window", "workspace", "commands", "env", "Uri", "EventEmitter", "ThemeIcon", "ThemeColor", "RelativePattern", "TreeItem", "TreeItemCollapsibleState", "ViewColumn", "StatusBarAlignment", "ExtensionMode", "QuickPickItemKind", "DiagnosticSeverity", "ConfigurationTarget", "ProgressLocation", "languages", "CodeActionKind", "OverviewRulerLane",
						"LogLevel",
						"Disposable", "FileType", "Position", "Range", "SymbolKind", "Location", "MarkdownString", "SymbolInformation", "TabInputText", "TabInputTextDiff", "EndOfLine", "DocumentSymbol", "version", "Hover", "CodeAction", "Diagnostic", "CodeLens", "TreeItemCheckboxState", "DataTransferItem", "CancellationTokenSource",
					].map(name => `export const ${name} = api[${JSON.stringify(name)}] ?? class { constructor() { throw new Error("Unexpected VS Code boundary: ${name}"); } };`),
				].join("\n") }));
			} }],
		});
		bundle = result.outputFiles[0]!.text;
	}
	return import(`data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}#${++moduleId}`) as Promise<typeof Extension>;
}

async function harness(t: TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-chat-lifecycle-"));
	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = path.join(root, "state");
	const out = path.join(root, "out");
	fs.mkdirSync(out, { recursive: true });
	for (const file of ["host.js", "server.js", "omp-policy.mjs", "mcp.js"]) fs.writeFileSync(path.join(out, file), ["// runtime fixture", ""].join("\n"));
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
	const callbacks = new Map<string, (...args: unknown[]) => unknown>();
	const panels: Surface[] = [];
	const views: Surface[] = [];
	const errors: string[] = [];
	const warnings: string[] = [];
	let warning: (message: string) => Promise<string | undefined> = async () => "Remove";
	let provider: { resolveWebviewView(view: Surface): void } | undefined;
	const subscriptions: { dispose(): unknown }[] = [];
	const workspaceState = new Memento();
	const globalState = new Memento();
	const disposable = () => ({ dispose() {} });
	const event = () => new Emitter<unknown>().event;
	const watcher = () => ({ dispose() {}, onDidCreate: event(), onDidChange: event(), onDidDelete: event() });
	const status = () => ({ dispose() {}, show() {}, hide() {} });
	class ThemeIcon { static File = new ThemeIcon("file"); constructor(readonly id: string, readonly color?: unknown) {} }
	const settings: Record<string, unknown> = { vscodeTools: false, "server.autoStart": false, notifications: false, chatLocation: "editor", sessionScope: "all" };
	const api = {
		Uri, EventEmitter: Emitter, ThemeIcon, ThemeColor: class { constructor(readonly id: string) {} }, RelativePattern: class {}, TreeItem: class {},
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }, ViewColumn: { Active: -1, Beside: -2 }, StatusBarAlignment: { Left: 1 }, ExtensionMode: { Development: 2 }, QuickPickItemKind: { Separator: -1 }, DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 }, ConfigurationTarget: { Global: 1, Workspace: 2 }, ProgressLocation: { Window: 10 },
		CodeActionKind: { QuickFix: "quickfix", Empty: "" }, OverviewRulerLane: { Left: 1 },
		TabInputTextDiff: class { constructor(readonly original: Uri, readonly modified: Uri) {} },
		EndOfLine: { LF: 1, CRLF: 2 },
		LogLevel: { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 },
		Disposable: class { constructor(private readonly release: () => void) {} dispose(): void { this.release(); } },
		FileType: { File: 1, Directory: 2 }, TreeItemCheckboxState: { Unchecked: 0, Checked: 1 }, version: "1.100.0",
		languages: { registerCodeActionsProvider: disposable, registerCodeLensProvider: disposable, registerHoverProvider: disposable },
		commands: {
			registerCommand(name: string, fn: (...args: unknown[]) => unknown) { callbacks.set(name, fn); return disposable(); },
			async executeCommand(name: string, ...args: unknown[]) { return callbacks.get(name)?.(...args); },
		},
		env: { machineId: "lifecycle-tests", clipboard: { writeText: async () => {} } },
		workspace: {
			isTrusted: true, workspaceFolders: [], textDocuments: [],
			getConfiguration: () => ({ get: (key: string, fallback?: unknown) => settings[key] ?? fallback, inspect: () => undefined }),
			onDidChangeConfiguration: event(), onDidChangeWorkspaceFolders: event(), onDidOpenTextDocument: event(), onDidCloseTextDocument: event(), onDidChangeTextDocument: event(), onDidSaveTextDocument: event(),
			registerTextDocumentContentProvider: disposable, createFileSystemWatcher: watcher,
		},
		window: {
			state: { focused: true }, visibleTextEditors: [], terminals: [],
			tabGroups: { all: [], onDidChangeTabs: event(), onDidChangeTabGroups: event() },
			createTreeView: () => ({ selection: [], dispose() {}, onDidChangeSelection: event(), onDidExpandElement: event(), onDidCollapseElement: event(), onDidChangeCheckboxState: event() }),
			createStatusBarItem: status,
			createOutputChannel: (name: string) => ({ name, logLevel: 3, onDidChangeLogLevel: event(), dispose() {}, append() {}, appendLine() {}, replace() {}, clear() {}, show() {}, hide() {}, trace() {}, debug() {}, info() {}, warn() {}, error() {} }),
			registerWebviewViewProvider(_name: string, value: typeof provider) { provider = value; return disposable(); },
			registerWebviewPanelSerializer: disposable, registerUriHandler: disposable, registerFileDecorationProvider: disposable, createTextEditorDecorationType: disposable,
			createWebviewPanel() { const panel = new Surface(); panels.push(panel); return panel; },
			onDidChangeWindowState: event(), onDidChangeActiveTextEditor: event(), onDidStartTerminalShellExecution: event(), onDidEndTerminalShellExecution: event(), onDidCloseTerminal: event(), onDidChangeTextEditorSelection: event(), onDidChangeVisibleTextEditors: event(),
			async showWarningMessage(message: string) { warnings.push(message); return warning(message); },
			async showErrorMessage(message: string) { errors.push(message); return undefined; },
			async showInformationMessage() { return undefined; },
			async showOpenDialog() { return undefined; },
		},
	};
	const ext = await extension(api);
	t.after(() => {
		for (const view of views) view.dispose();
		ext.deactivate();
		for (const sub of subscriptions.reverse()) sub.dispose();
		if (previousHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousHome;
		fs.rmSync(root, { recursive: true, force: true });
	});
	ext.activate({ subscriptions, extensionUri: Uri.file(root), extensionPath: root, globalStorageUri: Uri.file(path.join(root, "storage")), globalState, workspaceState, extensionMode: 1 } as unknown as Parameters<typeof ext.activate>[0]);
	const command = async (name: string, ...args: unknown[]) => {
		const callback = callbacks.get(`ompPilot.${name}`);
		assert.ok(callback, `registered command ${name}`);
		return callback(...args);
	};
	const record = (id: string, status: SessionMeta["status"] = "stopped", socket = path.join(root, `${id}.sock`)) => {
		const dir = path.join(process.env.OMP_PILOT_HOME!, "sessions", id);
		fs.mkdirSync(dir, { recursive: true });
		const meta: SessionMeta = { id, title: `Chat ${id}`, cwd: root, status, pid: process.pid, socket, createdAt: 1, updatedAt: Date.now(), changedFiles: 0 };
		fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
		return dir;
	};
	const refresh = () => command("refresh");
	const resolve = () => { const view = new Surface(); views.push(view); assert.ok(provider); provider.resolveWebviewView(view); return view; };
	const close = async (surface: Surface) => { surface.received.fire({ type: "command", name: "closeSession" }); await sleep(0); };
	return { root, panels, errors, warnings, workspaceState, record, refresh, resolve, close, command, confirm: (fn: typeof warning) => { warning = fn; } };
}

test("close releases only its originating surface and can reopen without losing the record", async t => {
	const h = await harness(t);
	const dir = h.record("a");
	await h.refresh();
	await h.command("openInSidebar", "a");
	const side = h.resolve();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	await h.close(editor);
	assert.equal(editor.disposed, true);
	assert.equal(side.description, "Chat a");
	assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), "a");
	assert.equal(fs.existsSync(dir), true);
	await h.command("openInEditor", "a");
	assert.equal(h.panels.length, 2);
	await h.close(side);
	assert.equal(side.disposed, false);
	assert.match(side.webview.html, /Choose a session/);
	assert.equal(side.description, undefined);
	assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), undefined);
	assert.equal(h.panels[1]!.disposed, false);
	await h.close(side);
	await h.command("openInSidebar", "a");
	assert.equal(side.description, "Chat a");
});

test("the composer rejects former export slash commands without sending the draft", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	h.record("a");
	await h.refresh();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const { promise: reply, resolve } = Promise.withResolvers<{ accepted?: boolean; message?: string }>();
	const subscription = editor.posted.event(message => {
		const result = message as { type: string; requestId?: number; accepted?: boolean; message?: string };
		if (result.type === "promptResult" && result.requestId === 1) resolve(result);
	});
	t.after(() => subscription.dispose());
	editor.received.fire({ type: "ready" });
	editor.received.fire({ type: "prompt", text: "  /export output.html", requestId: 1 });
	const result = await reply;
	assert.equal(result.accepted, false);
	assert.equal(result.message, "Conversation export is not available in Pilot.");
});

for (const removeCommand of ["deleteSession", "organize.deleteSelected"]) for (const location of ["sidebar", "editor", "both"] as const) {
	test(`${removeCommand} removes ${location} chats, preserves unrelated chats, and never restores the deleted selection`, async t => {
		const h = await harness(t);
		const dir = h.record("a");
		h.record("b");
		await h.refresh();
		const side = h.resolve();
		if (location !== "editor") await h.command("openInSidebar", "a");
		if (location !== "sidebar") await h.command("openInEditor", "a");
		await h.command("openInEditor", "b");
		const other = h.panels.at(-1)!;
		await h.command(removeCommand, "a");
		assert.equal(fs.existsSync(dir), false);
		assert.equal(other.disposed, false);
		if (location !== "sidebar") assert.equal(h.panels[0]!.disposed, true);
		assert.match(side.webview.html, /Choose a session/);
		assert.equal(side.description, undefined);
		assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), undefined);
		side.dispose();
		assert.match(h.resolve().webview.html, /Choose a session/);
	});
}

test("sidebar switching and physical teardown preserve the replacement selection and restoration", async t => {
	const h = await harness(t);
	h.record("a"); h.record("b");
	await h.refresh();
	await h.command("openInSidebar", "a");
	const side = h.resolve();
	const staleMessages = side.received.capture();
	await h.command("openInSidebar", "b");
	staleMessages({ type: "command", name: "closeSession" });
	assert.equal(side.description, "Chat b");
	assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), "b");
	side.received.fire({ type: "ready" });
	side.dispose();
	await sleep(60);
	assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), "b");
	const restored = h.resolve();
	assert.equal(restored.description, "Chat b");
	await h.close(restored);
	await h.command("focus");
	assert.equal(restored.reveals, 1, "closed controller is not retained as last active");
});

test("deferred sidebar open overrides a stale reader until a reload reports it applied", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	h.record("a");
	await h.refresh();
	await h.command("openInSidebar", "a");
	const side = h.resolve();
	async function restore(surface: Surface, followOutputId?: string): Promise<string[]> {
		const openings: string[] = [];
		const { promise, resolve } = Promise.withResolvers<void>();
		const subscription = surface.posted.event(message => {
			const { type, id } = message as { type: string; id: string };
			if (type === "followOutput") openings.push(id);
			if (type === "init") resolve();
		});
		try {
			surface.received.fire({ type: "ready", anchor: "paused-reader", followOutputId });
			await promise;
			return openings;
		} finally { subscription.dispose(); }
	}
	const [openId, ...extra] = await restore(side);
	assert.ok(openId);
	assert.deepEqual(extra, []);
	assert.deepEqual(await restore(side), [openId], "replay when reload missed the open");
	assert.deepEqual(await restore(side, openId), [], "preserve a pause made after the open");
	side.dispose();
	assert.deepEqual(await restore(h.resolve(), openId), [], "passive sidebar restoration does not reopen the session");
});

test("deletion clears an unresolved sidebar selection and allows opening a new one", async t => {
	const h = await harness(t);
	h.record("a"); h.record("b");
	await h.refresh();
	await h.command("openInSidebar", "a");
	await h.command("deleteSession", "a");
	assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), undefined);
	const side = h.resolve();
	assert.match(side.webview.html, /Choose a session/);
	await h.command("openInSidebar", "b");
	assert.equal(side.description, "Chat b");
});

for (const removeCommand of ["deleteSession", "organize.deleteSelected"]) test(`${removeCommand}: cancelled and failed deletion keep editor and sidebar chats usable`, async t => {
	const h = await harness(t);
	const dir = h.record("a");
	await h.refresh();
	await h.command("openInSidebar", "a");
	const side = h.resolve();
	await h.command("openInEditor", "a");
	h.confirm(async () => undefined);
	await h.command(removeCommand, "a");
	assert.equal(h.panels[0]!.disposed, false);
	assert.equal(side.description, "Chat a");
	h.confirm(async () => "Remove");
	const remove = fs.rmSync;
	const mocked = t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
		if (target === dir) throw new Error("record is read-only");
		return remove(target, options);
	});
	syncBuiltinESMExports();
	try { await h.command(removeCommand, "a"); }
	finally { mocked.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(fs.existsSync(dir), true);
	assert.equal(h.panels[0]!.disposed, false);
	assert.equal(side.description, "Chat a");
	assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), "a");
	assert.match(h.errors.at(-1)!, /record is read-only/);
});

for (const removeCommand of ["deleteSession", "organize.deleteSelected"]) test(`${removeCommand} rechecks a session resumed during its confirmation modal`, async t => {
	const h = await harness(t);
	const dir = h.record("a");
	await h.refresh();
	await h.command("openInSidebar", "a");
	const side = h.resolve();
	await h.command("openInEditor", "a");
	h.confirm(async () => { h.record("a", "idle"); return "Remove"; });
	await h.command(removeCommand, "a");
	assert.equal(fs.existsSync(dir), true);
	assert.equal(h.panels[0]!.disposed, false);
	assert.equal(side.description, "Chat a");
	assert.match(h.warnings.at(-1)!, /Stop the session/);
});

test("transient unreadable metadata does not close existing chats", async t => {
	const h = await harness(t);
	const dir = h.record("a");
	await h.refresh();
	await h.command("openInSidebar", "a");
	const side = h.resolve();
	await h.command("openInEditor", "a");
	fs.writeFileSync(path.join(dir, "meta.json"), ["{", ""].join("\n"));
	await h.refresh();
	assert.equal(h.panels[0]!.disposed, false);
	assert.equal(side.description, "Chat a");
	h.record("a");
	await h.refresh();
	await h.close(side);
	assert.equal(h.panels[0]!.disposed, false);
});

test("closing both running-session surfaces leaves the actual host connection alive", async t => {
	const h = await harness(t);
	const socketPath = path.join(h.root, "host.sock");
	const connected = Promise.withResolvers<net.Socket>();
	const server = net.createServer(socket => { connected.resolve(socket); socket.on("error", () => {}); });
	const listening = Promise.withResolvers<void>();
	server.listen(socketPath, listening.resolve);
	await listening.promise;
	let socket: net.Socket | undefined;
	t.after(async () => {
		socket?.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
	});
	const dir = h.record("a", "idle", socketPath);
	await h.refresh();
	socket = await connected.promise;
	await h.command("openInSidebar", "a");
	const side = h.resolve();
	await h.command("openInEditor", "a");
	await h.close(side);
	await h.close(h.panels[0]!);
	assert.equal(socket.destroyed, false);
	assert.equal(fs.existsSync(dir), true);
	await h.command("openInSidebar", "a");
	assert.equal(side.description, "Chat a");
});
