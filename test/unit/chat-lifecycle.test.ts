// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type * as Esbuild from "esbuild";
import type * as Extension from "../../src/ext/extension";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type HostToClient, type SessionMeta } from "../../src/shared/protocol";
import type { ToWebview } from "../../src/shared/webview";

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
	readonly posted = new Emitter<ToWebview>();
	readonly messages: ToWebview[] = [];
	readonly closed = new Emitter<void>();
	readonly changed = new Emitter<{ webviewPanel: Surface }>();
	readonly webview = {
		options: {}, cspSource: "test:",
		owner: this,
		get html(): string { return this.owner.html; },
		set html(value: string) { this.owner.live(); this.owner.html = value; },
		onDidReceiveMessage: this.received.event,
		asWebviewUri: (uri: Uri) => uri,
		postMessage: async (message: ToWebview) => {
			this.live();
			this.messages.push(message);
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

async function harness(t: TestContext, selection?: string, chatLocation = "editor", filename = "selection.ts") {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-chat-lifecycle-"));
	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = path.join(root, "state");
	const out = path.join(root, "out");
	fs.mkdirSync(out, { recursive: true });
	for (const file of ["host.js", "server.js", "omp-policy.mjs", "mcp.js"]) fs.writeFileSync(path.join(out, file), ["// runtime fixture", ""].join("\n"));
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
	const callbacks = new Map<string, (...args: unknown[]) => unknown>();
	const sidebarRequested = Promise.withResolvers<void>();
	const panels: Surface[] = [];
	const views: Surface[] = [];
	const errors: string[] = [];
	const warnings: string[] = [];
	const logs = new Emitter<string>();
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
	const folder = { uri: Uri.file(root), name: "workspace", index: 0 };
	const activeTextEditor = selection === undefined ? undefined : {
		document: { uri: Uri.file(path.join(root, filename)), languageId: "typescript", getText: () => selection },
		selection: { isEmpty: selection.length === 0, start: { line: 0, character: 0 }, end: { line: 0, character: selection.length } },
	};
	const settings: Record<string, unknown> = { vscodeTools: false, "server.autoStart": false, notifications: false, chatLocation, sessionScope: "all" };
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
			async executeCommand(name: string, ...args: unknown[]) {
				if (name === "ompPilot.chatView.focus") sidebarRequested.resolve();
				return callbacks.get(name)?.(...args);
			},
		},
		env: { machineId: "lifecycle-tests", clipboard: { writeText: async () => {} } },
		workspace: {
			isTrusted: true, workspaceFolders: activeTextEditor ? [folder] : [], textDocuments: [], notebookDocuments: [],
			getWorkspaceFolder: () => activeTextEditor ? folder : undefined,
			getConfiguration: () => ({ get: (key: string, fallback?: unknown) => settings[key] ?? fallback, inspect: () => undefined }),
			onDidChangeConfiguration: event(), onDidChangeWorkspaceFolders: event(), onDidOpenTextDocument: event(), onDidCloseTextDocument: event(), onDidChangeTextDocument: event(), onDidSaveTextDocument: event(),
			registerTextDocumentContentProvider: disposable, createFileSystemWatcher: watcher,
		},
		window: {
			state: { focused: true }, activeTextEditor, visibleTextEditors: [], terminals: [],
			tabGroups: { all: [], onDidChangeTabs: event(), onDidChangeTabGroups: event() },
			createTreeView: () => ({ selection: [], dispose() {}, onDidChangeSelection: event(), onDidExpandElement: event(), onDidCollapseElement: event(), onDidChangeCheckboxState: event() }),
			createStatusBarItem: status,
			createOutputChannel: (name: string) => ({ name, logLevel: 3, onDidChangeLogLevel: event(), dispose() {}, append() {}, appendLine() {}, replace() {}, clear() {}, show() {}, hide() {}, trace() {}, debug() {}, info: (message: string) => logs.fire(message), warn() {}, error() {} }),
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
	const record = (id: string, status: SessionMeta["status"] = "stopped", socket = path.join(root, `${id}.sock`), updatedAt = Date.now()) => {
		const dir = path.join(process.env.OMP_PILOT_HOME!, "sessions", id);
		fs.mkdirSync(dir, { recursive: true });
		const meta: SessionMeta = { id, title: `Chat ${id}`, cwd: root, status, pid: process.pid, socket, createdAt: 1, updatedAt, changedFiles: 0 };
		fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
		return dir;
	};
	const refresh = () => command("refresh");
	const resolve = () => { const view = new Surface(); views.push(view); assert.ok(provider); provider.resolveWebviewView(view); return view; };
	const close = async (surface: Surface) => { surface.received.fire({ type: "command", name: "closeSession" }); await sleep(0); };
	const openSidebar = async (id: string) => {
		const opened = command("openInSidebar", id);
		const view = resolve();
		await opened;
		return view;
	};
	const waitForConnection = (id: string) => waitFor(logs.event, message => message.startsWith(`[lifecycle] [${id}] host connected `));
	return { root, panels, errors, warnings, settings, workspaceState, record, refresh, resolve, openSidebar, close, command, waitForConnection, sidebarRequested: sidebarRequested.promise, confirm: (fn: typeof warning) => { warning = fn; } };
}

function waitFor<T>(event: (listener: (value: T) => void) => { dispose(): void }, match: (value: T) => boolean): Promise<T> {
	const ready = Promise.withResolvers<T>();
	const subscription = event(value => { if (match(value)) ready.resolve(value); });
	return ready.promise.finally(() => subscription.dispose());
}

function webviewMessage<K extends ToWebview["type"]>(surface: Surface, type: K): Promise<Extract<ToWebview, { type: K }>> {
	return waitFor(surface.posted.event, message => message.type === type) as Promise<Extract<ToWebview, { type: K }>>;
}

async function listenHost(t: TestContext, root: string) {
	const address = path.join(root, "host.sock");
	const accepted = Promise.withResolvers<net.Socket>();
	const frames: ClientToHost[] = [];
	const sockets = new Set<net.Socket>();
	const connections = new Emitter<net.Socket>();
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		const lines = createInterface({ input: socket });
		lines.on("error", () => {});
		lines.on("line", line => {
			const frame = JSON.parse(line) as ClientToHost;
			frames.push(frame);
			if (frame.t === "rpc") {
				const success = frame.cmd.type === "get_state";
				const res = { type: "response", id: frame.cmd.id, command: frame.cmd.type, success, ...(success ? { data: { isStreaming: false } } : { error: "The provider rejected the prompt." }) };
				socket.write(`${JSON.stringify({ t: "response", res } satisfies HostToClient)}\n`);
			}
		});
		accepted.resolve(socket);
		connections.fire(socket);
	});
	const listening = Promise.withResolvers<void>();
	server.listen(address, listening.resolve);
	await listening.promise;
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
	});
	return { address, accepted: accepted.promise, frames, nextConnection: () => waitFor(connections.event, () => true) };
}

function sendSnapshot(socket: net.Socket, dir: string, pid?: number): void {
	const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as SessionMeta;
	const snapshot: HostToClient = { t: "snapshot", protocolVersion: HOST_PROTOCOL_VERSION, meta: { ...meta, pid: pid ?? meta.pid, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } }, messages: [], inflight: null, runningTools: [], pendingUi: [], state: null, commands: [], changes: [], presentation: { statuses: {}, widgets: {} }, subagents: [] };
	socket.write(`${JSON.stringify(snapshot)}\n`);
}

test("close releases only its originating surface and can reopen without losing the record", async t => {
	const h = await harness(t);
	const dir = h.record("a");
	await h.refresh();
	const side = await h.openSidebar("a");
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

for (const snapshotFirst of [true, false]) test(`selection inserts once into the cold draft with ${snapshotFirst ? "host snapshot" : "webview ready"} first`, { timeout: 2_000 }, async t => {
	const h = await harness(t, "const selected = 1;");
	const host = await listenHost(t, h.root);
	const dir = h.record("a", "idle", host.address);
	await h.refresh();
	const socket = await host.accepted;
	if (snapshotFirst) {
		const connected = h.waitForConnection("a");
		sendSnapshot(socket, dir);
		await connected;
	}
	await h.command("askAboutSelection");
	const editor = h.panels[0]!;
	const { messages } = editor;
	const bootstrap = webviewMessage(editor, "bootstrap");
	const initialized = webviewMessage(editor, "init");
	editor.received.fire({ type: "ready" });
	await bootstrap;
	if (!snapshotFirst) sendSnapshot(socket, dir);
	await initialized;
	const insertions = messages.filter(message => message.type === "insertText");
	assert.deepEqual(insertions.map(message => message.text), [["selection.ts:1", "```typescript", "const selected = 1;", "```", ""].join("\n")]);
	assert.ok(messages.indexOf(insertions[0]!) > messages.findIndex(message => message.type === "bootstrap"));
	assert.equal(insertions[0]?.requireFocus, true);
	assert.ok(messages.slice(messages.indexOf(insertions[0]!) + 1).some(message => message.type === "focusComposer" && message.requireFocus));
	assert.deepEqual(host.frames.filter(frame => frame.t === "rpc"), [], "asking about a selection only edits the draft");
});

test("Explain reports direct send failures before webview readiness without retrying on either handshake", { timeout: 2_000 }, async t => {
	const h = await harness(t, "const selected = 1;");
	const host = await listenHost(t, h.root);
	const dir = h.record("a", "idle", host.address);
	await h.refresh();
	const socket = await host.accepted;
	await h.command("explainSelection");
	assert.deepEqual(h.errors, ["Session is not connected. Wait for the chat to connect before trying again."]);
	const connected = h.waitForConnection("a");
	sendSnapshot(socket, dir);
	await connected;
	await h.command("explainSelection");
	assert.deepEqual(h.errors.slice(1), ["The provider rejected the prompt."]);
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	editor.received.fire({ type: "ready" });
	await initialized;
	assert.deepEqual(host.frames.flatMap(frame => frame.t === "rpc" ? [frame.cmd.type] : []), ["get_state", "prompt"]);
});

test("only the newest cold sidebar open binds when the provider resolves", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	h.record("a"); h.record("b");
	await h.refresh();
	const older = h.command("openInSidebar", "a");
	const newer = h.command("openInSidebar", "b");
	await older;
	const side = h.resolve();
	await newer;
	assert.equal(side.description, "Chat b");
	assert.equal(h.workspaceState.get("ompPilot.sidebarSession"), "b");
});

for (const command of ["askAboutSelection", "sendSelection"]) test(`${command} waits for a cold sidebar and inserts into it after binding`, { timeout: 2_000 }, async t => {
	const h = await harness(t, "const fromEditor = true;", "sidebar");
	h.record("a", "idle");
	await h.refresh();
	const asked = h.command(command);
	await h.sidebarRequested;
	const side = h.resolve();
	await asked;
	const insertion = webviewMessage(side, "insertText");
	side.received.fire({ type: "ready" });
	const delivered = await insertion;
	assert.match(delivered.text, /const fromEditor = true;/);
	const bound = side.messages.find(message => message.type === "bootstrap");
	assert.equal(bound?.meta.id, "a");
	assert.ok(side.messages.indexOf(bound!) < side.messages.indexOf(delivered));
	assert.deepEqual(h.panels, []);
});

for (const command of ["addToChat", "sendSelection"]) test(`${command} leaves the draft unchanged when a file path cannot be inserted exactly`, async t => {
	const filename = `release's "draft" notes.md`;
	const h = await harness(t, "", "editor", filename);
	h.record("a", "idle");
	await h.refresh();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const ready = webviewMessage(editor, "bootstrap");
	editor.received.fire({ type: "ready" });
	await ready;
	if (command === "addToChat") {
		await h.command(command, undefined, [Uri.file(path.join(h.root, "valid.md")), Uri.file(path.join(h.root, filename))]);
	} else await h.command(command);
	assert.match(h.warnings.at(-1) ?? "", /attach.*by path/i);
	assert.equal(editor.messages.some(message => message.type === "insertText"), false);
});

test("Add to Chat does not join filenames into a Markdown code span", async t => {
	const h = await harness(t, "");
	h.record("a", "idle");
	await h.refresh();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const ready = webviewMessage(editor, "bootstrap");
	editor.received.fire({ type: "ready" });
	await ready;
	await h.command("addToChat", undefined, ["a.md`v1", "b.md`v2"].map(name => Uri.file(path.join(h.root, name))));
	assert.match(h.warnings.at(-1) ?? "", /attach.*by path/i);
	assert.equal(editor.messages.some(message => message.type === "insertText"), false);
});

for (const replacement of ["session", "view"] as const) test(`a replacement sidebar ${replacement} never receives the unready chat's selection draft`, { timeout: 2_000 }, async t => {
	const h = await harness(t, "old selection");
	h.record("a", "idle"); h.record("b");
	await h.refresh();
	const side = await h.openSidebar("a");
	side.received.fire({ type: "chatFocused" });
	const stale = side.received.capture();
	await h.command("askAboutSelection");
	assert.deepEqual(h.panels, []);
	let current = side;
	if (replacement === "session") await h.command("openInSidebar", "b");
	else { side.dispose(); current = h.resolve(); }
	const bound = webviewMessage(current, "bootstrap");
	stale({ type: "ready" });
	current.received.fire({ type: "ready" });
	assert.equal((await bound).meta.id, replacement === "session" ? "b" : "a");
	assert.equal(current.messages.some(message => message.type === "insertText"), false);
});

test("stopping a cold chat drops an insertion aimed at the live composer", { timeout: 2_000 }, async t => {
	const h = await harness(t, "selected before stop");
	h.record("a", "idle");
	await h.refresh();
	await h.command("askAboutSelection");
	const editor = h.panels[0]!;
	const { messages } = editor;
	h.record("a", "stopped");
	await h.refresh();
	const initialized = webviewMessage(editor, "init");
	editor.received.fire({ type: "ready" });
	assert.equal((await initialized).meta.status, "stopped");
	assert.equal(messages.some(message => message.type === "insertText"), false);
});

for (const closure of ["refreshed stop", "saved stop", "live disconnect"] as const) test(`chat reports ${closure} without confusing stop and lost connection`, { timeout: 2_000 }, async t => {
	const h = await harness(t);
	const host = await listenHost(t, h.root);
	const dir = h.record("a", "idle", host.address);
	await h.refresh();
	const socket = await host.accepted;
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const { messages } = editor;
	const initialized = webviewMessage(editor, "init");
	editor.received.fire({ type: "ready" });
	sendSnapshot(socket, dir);
	await initialized;
	const disconnected = waitFor(editor.posted.event, message => message.type === "connection" && !message.connected);
	if (closure !== "live disconnect") h.record("a", "stopped", host.address);
	if (closure === "refreshed stop") await h.refresh();
	else socket.end();
	const disconnectAt = messages.indexOf(await disconnected);
	const stopAt = messages.findIndex(message => message.type === "meta" && message.meta.status === "stopped");
	if (closure !== "live disconnect") assert.ok(stopAt >= 0 && stopAt < disconnectAt);
	else assert.equal(stopAt, -1);
});

for (const current of ["stopped", "idle"] as const) test(`in-place Resume uses the current ${current} record before the Sessions watcher refreshes`, { timeout: 2_000 }, async t => {
	const h = await harness(t);
	h.settings.path = process.execPath;
	const host = await listenHost(t, h.root);
	const stopped = current === "stopped";
	const dir = h.record("a", stopped ? "idle" : "stopped", host.address);
	await h.refresh();
	const sidebar = await h.openSidebar("a");
	const reveals = sidebar.reveals;
	const launch = path.join(dir, "launch.json");
	// Disk changes and the click occur in the same turn, before the watcher can update the index.
	h.record("a", current, host.address, stopped ? 1 : Date.now());
	const resumed = h.command("resumeSession", "a", true);
	if (stopped) h.record("a", "idle", host.address);
	await resumed;
	assert.equal(fs.existsSync(launch), stopped);
	assert.deepEqual(h.errors, []);
	assert.deepEqual(h.panels, []);
	assert.equal(sidebar.reveals, reveals);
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

test("a live successor on the same socket accepts editor actions even when the index missed the stop", { timeout: 2_000 }, async t => {
	const h = await harness(t, "const resumed = true;");
	const host = await listenHost(t, h.root);
	const dir = h.record("a", "idle", host.address);
	await h.refresh();
	const predecessor = await host.accepted;
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	editor.received.fire({ type: "ready" });
	sendSnapshot(predecessor, dir);
	const original = await initialized;
	const stopped = webviewMessage(editor, "meta");
	const reconnected = host.nextConnection();
	predecessor.end(`${JSON.stringify({ t: "meta", meta: { ...original.meta, status: "stopped" } } satisfies HostToClient)}\n`);
	assert.equal((await stopped).meta.status, "stopped");
	const successor = await reconnected;
	const restored = webviewMessage(editor, "init");
	sendSnapshot(successor, dir, original.meta.pid + 1);
	assert.equal((await restored).connected, true);
	const insertion = webviewMessage(editor, "insertText");
	await h.command("askAboutSelection");
	const delivered = await insertion;
	assert.match(delivered.text, /const resumed = true;/);
	assert.equal(delivered.requireFocus, undefined);
	await h.command("explainSelection");
	assert.deepEqual(host.frames.flatMap(frame => frame.t === "rpc" ? [frame.cmd.type] : []), ["get_state", "prompt"]);
	assert.deepEqual(h.errors, ["The provider rejected the prompt."]);
});

test("sidebar switching and physical teardown preserve the replacement selection and restoration", async t => {
	const h = await harness(t);
	h.record("a"); h.record("b");
	await h.refresh();
	const side = await h.openSidebar("a");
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
	assert.equal(restored.reveals, 0, "passive restoration and focus after close do not reveal the closed chat");
});

test("deferred sidebar open overrides a stale reader until a reload reports it applied", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	h.record("a");
	await h.refresh();
	const side = await h.openSidebar("a");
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

test("deletion clears an unresolved sidebar selection and allows opening a new one", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	h.record("a"); h.record("b");
	await h.refresh();
	const opening = h.command("openInSidebar", "a");
	await h.command("deleteSession", "a");
	await opening;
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
	const side = await h.openSidebar("a");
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
	const side = await h.openSidebar("a");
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
	const side = await h.openSidebar("a");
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
	const side = await h.openSidebar("a");
	await h.command("openInEditor", "a");
	await h.close(side);
	await h.close(h.panels[0]!);
	assert.equal(socket.destroyed, false);
	assert.equal(fs.existsSync(dir), true);
	await h.command("openInSidebar", "a");
	assert.equal(side.description, "Chat a");
});
