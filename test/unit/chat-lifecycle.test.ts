// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { setImmediate as yieldToLoop, setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type * as Esbuild from "esbuild";
import type { LogLevel, TerminalExitStatus } from "vscode";
import type * as Extension from "../../src/ext/extension";
import type { SessionTree } from "../../src/ext/tree";
import { gitOk } from "../../src/ext/worktree-git";
import { claimTerminalHandoff, hostLockPath, launchHost, readRawMeta, releaseTerminalHandoff, terminalHandoffActive, terminalLockPath, writeMetaFile } from "../../src/shared/launch";
import type { ViewNode } from "../../src/shared/organize-view";
import { lockOwner, processStamp, stampAlive } from "../../src/shared/process-lock";
import { writeLaunchArgs } from "../../src/shared/session-config";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type HostToClient, type SessionMeta } from "../../src/shared/protocol";
import type { DraftAttachments, ToWebview } from "../../src/shared/webview";
import { readSessionLifecycle, resumeStoppedSession, seededSessionReady, windowHostIdle } from "../e2e-desktop/suite/session-lifecycle";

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

const terminalExitReason = { Process: 2, User: 3 } as const;
const logLevels = { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 } as const;
const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=";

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
						"LogLevel", "TerminalExitReason", "extensions",
						"Disposable", "FileType", "Position", "Range", "SymbolKind", "Location", "MarkdownString", "SymbolInformation", "TabInputText", "TabInputTextDiff", "EndOfLine", "DocumentSymbol", "version", "Hover", "CodeAction", "Diagnostic", "CodeLens", "TreeItemCheckboxState", "DataTransferItem", "CancellationTokenSource",
					].map(name => `export const ${name} = api[${JSON.stringify(name)}] ?? class { constructor() { throw new Error("Unexpected VS Code boundary: ${name}"); } };`),
				].join("\n") }));
			} }],
		});
		bundle = result.outputFiles[0]!.text;
	}
	return import(`data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}#${++moduleId}`) as Promise<typeof Extension>;
}

async function harness(t: TestContext, selection?: string, chatLocation = "editor", { filename = "selection.ts", initialLogLevel = logLevels.Info }: { filename?: string; initialLogLevel?: LogLevel } = {}) {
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
	const logLevelChanged = new Emitter<LogLevel>();
	let logLevel = initialLogLevel;
	let warning: (message: string) => Promise<string | undefined> = async () => "Remove";
	let pick: ((items: readonly { id: string }[]) => { id: string } | undefined) | undefined;
	let provider: { resolveWebviewView(view: Surface): void } | undefined;
	let sessionsTree: Pick<SessionTree, "getChildren"> | undefined;
	const errorShown = new Emitter<string>();
	const terminals: { processId: Promise<number | undefined>; exitStatus: TerminalExitStatus | undefined; show(): void }[] = [];
	const terminal = { writer: undefined as { pid?: number } | undefined, opened: terminals, closed: new Emitter<(typeof terminals)[number]>() };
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
		TerminalExitReason: terminalExitReason,
		CodeActionKind: { QuickFix: "quickfix", Empty: "" }, OverviewRulerLane: { Left: 1 },
		TabInputTextDiff: class { constructor(readonly original: Uri, readonly modified: Uri) {} },
		EndOfLine: { LF: 1, CRLF: 2 },
		LogLevel: logLevels,
		Disposable: class { constructor(private readonly release: () => void) {} dispose(): void { this.release(); } },
		FileType: { File: 1, Directory: 2 }, TreeItemCheckboxState: { Unchecked: 0, Checked: 1 }, version: "1.100.0",
		extensions: { getExtension: (id: string) => assert.fail(`Unexpected extension lookup: ${id}`) },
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
			state: { focused: true }, activeTextEditor, visibleTextEditors: [], terminals,
			tabGroups: { all: [], onDidChangeTabs: event(), onDidChangeTabGroups: event() },
			createTreeView(name: string, options: { treeDataProvider: Pick<SessionTree, "getChildren"> }) {
				if (name === "ompPilot.sessions") sessionsTree = options.treeDataProvider;
				return { visible: false, selection: [], dispose() {}, onDidChangeVisibility: event(), onDidChangeSelection: event(), onDidExpandElement: event(), onDidCollapseElement: event(), onDidChangeCheckboxState: event() };
			},
			createStatusBarItem: status,
			createOutputChannel: (name: string) => ({ name, get logLevel() { return logLevel; }, onDidChangeLogLevel: logLevelChanged.event, dispose() {}, append() {}, appendLine() {}, replace() {}, clear() {}, show() {}, hide() {}, trace() {}, debug() {}, info: (message: string) => logs.fire(message), warn() {}, error() {} }),
			registerWebviewViewProvider(_name: string, value: typeof provider) { provider = value; return disposable(); },
			registerWebviewPanelSerializer: disposable, registerUriHandler: disposable, registerFileDecorationProvider: disposable, createTextEditorDecorationType: disposable,
			createWebviewPanel() { const panel = new Surface(); panels.push(panel); return panel; },
			createTerminal() {
				assert.ok(terminal.writer, "no terminal should be opened without a terminal writer fixture");
				const opened = { processId: Promise.resolve(terminal.writer.pid), exitStatus: undefined, show() {} };
				terminals.push(opened);
				return opened;
			},
			withProgress<T>(_options: unknown, run: () => Promise<T>): Promise<T> { return run(); },
			onDidChangeWindowState: event(), onDidChangeActiveTextEditor: event(), onDidStartTerminalShellExecution: event(), onDidEndTerminalShellExecution: event(), onDidCloseTerminal: terminal.closed.event, onDidChangeTextEditorSelection: event(), onDidChangeVisibleTextEditors: event(),
			async showWarningMessage(message: string) { warnings.push(message); return warning(message); },
			async showQuickPick(items: readonly { id: string }[]) { assert.ok(pick, "unexpected session picker"); return pick(items); },
			async showErrorMessage(message: string) { errors.push(message); errorShown.fire(message); return undefined; },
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
	const recordHandoff = (id: string, fields: Partial<SessionMeta>): string => {
		const dir = record(id);
		const meta = readRawMeta(id);
		assert.ok(meta);
		const transcript = path.join(dir, "history.jsonl");
		fs.writeFileSync(transcript, [JSON.stringify({ type: "session", version: 3, id, cwd: root, timestamp: new Date().toISOString() }), ""].join("\n"));
		writeMetaFile(id, { ...meta, ompSessionFile: transcript, ompSessionId: id, ...fields });
		writeLaunchArgs(id, ["--approval-mode", "always-ask"]);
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
	const setLogLevel = (level: LogLevel) => { logLevel = level; logLevelChanged.fire(level); };
	const sessionRows = (parent?: ViewNode) => { assert.ok(sessionsTree); return sessionsTree.getChildren(parent); };
	return { root, panels, errors, warnings, errorShown, terminal, settings, workspaceState, record, recordHandoff, refresh, sessionRows, resolve, openSidebar, close, command, executeCommand: api.commands.executeCommand, onLog: logs.event, waitForConnection, setLogLevel, sidebarRequested: sidebarRequested.promise, confirm: (fn: typeof warning) => { warning = fn; }, pickSession: (fn: typeof pick) => { pick = fn; } };
}

function waitFor<T>(event: (listener: (value: T) => void) => { dispose(): void }, match: (value: T) => boolean): Promise<T> {
	const ready = Promise.withResolvers<T>();
	const subscription = event(value => { if (match(value)) ready.resolve(value); });
	return ready.promise.finally(() => subscription.dispose());
}

function webviewMessage<K extends ToWebview["type"]>(surface: Surface, type: K): Promise<Extract<ToWebview, { type: K }>> {
	return waitFor(surface.posted.event, message => message.type === type) as Promise<Extract<ToWebview, { type: K }>>;
}

function bootstrapChat(surface: Surface) {
	const bootstrap = webviewMessage(surface, "bootstrap");
	surface.received.fire({ type: "ready" });
	return bootstrap;
}

async function listenHost(t: TestContext, root: string, onControlHello?: (socket: net.Socket) => void, { deferPrompt = false } = {}) {
	const address = path.join(root, "host.sock");
	const accepted = Promise.withResolvers<net.Socket>();
	const stopped = Promise.withResolvers<void>();
	const frames: ClientToHost[] = [];
	const frameReceived = new Emitter<{ socket: net.Socket; frame: ClientToHost }>();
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
			frameReceived.fire({ socket, frame });
			if (frame.t === "hello" && frame.client === "control") onControlHello?.(socket);
			if (frame.t === "stop") stopped.resolve();
			if (frame.t === "rpc" && !(deferPrompt && frame.cmd.type === "prompt")) {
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
	return { address, accepted: accepted.promise, stopped: stopped.promise, frames, onFrame: frameReceived.event, nextConnection: () => waitFor(connections.event, () => true) };
}

function hostSnapshot(dir: string, pid?: number): Extract<HostToClient, { t: "snapshot" }> {
	const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as SessionMeta;
	return { t: "snapshot", protocolVersion: HOST_PROTOCOL_VERSION, meta: { ...meta, pid: pid ?? meta.pid, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } }, messages: [], inflight: null, runningTools: [], pendingUi: [], state: null, commands: [], changes: [], presentation: { statuses: {}, widgets: {} }, subagents: [] };
}

function sendSnapshot(socket: net.Socket, dir: string, pid?: number): void {
	socket.write(`${JSON.stringify(hostSnapshot(dir, pid))}\n`);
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

test("closing an editor flushes its latest draft before the sidebar opens", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	const file = path.join(h.record("a"), "draft.json");
	await h.refresh();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	assert.equal((await bootstrapChat(editor)).draft, null);

	const first = { id: "first", text: "Unfinished", revision: "native1" };
	const latest = { id: "latest", text: ["  Unfinished  ", "\tmore text\t", "", ""].join("\n"), revision: "native2" };
	editor.received.fire({ type: "saveDraft", sessionId: "a", draft: first });
	editor.received.fire({ type: "saveDraft", sessionId: "a", previousId: first.id, draft: latest });
	editor.dispose();
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), latest);
	if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

	const side = await h.openSidebar("a");
	assert.deepEqual((await bootstrapChat(side)).draft, latest);
});

test("the first bootstrap restores a preexisting draft without replaying it on a host snapshot", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	const host = await listenHost(t, h.root);
	const dir = h.record("a", "idle", host.address);
	const draft = { id: "recorded", text: "  Keep this draft\t", revision: "recorded1" };
	fs.writeFileSync(path.join(dir, "draft.json"), JSON.stringify(draft), { mode: 0o600 });
	await h.refresh();
	const socket = await host.accepted;
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	assert.deepEqual((await bootstrapChat(editor)).draft, draft);
	sendSnapshot(socket, dir);
	assert.equal((await initialized).draft, undefined);
});

test("the sidebar ignores draft edits for another session and late edits from a replaced binding", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	const a = path.join(h.record("a"), "draft.json");
	const b = path.join(h.record("b"), "draft.json");
	await h.refresh();
	const side = await h.openSidebar("a");
	await bootstrapChat(side);
	const stale = side.received.capture();
	side.received.fire({ type: "saveDraft", sessionId: "b", draft: { id: "foreign", text: "Wrong session" } });

	await h.command("openInSidebar", "b");
	const reopened = await bootstrapChat(side);
	assert.equal(reopened.meta.id, "b");
	assert.equal(reopened.draft, null);
	stale({ type: "saveDraft", sessionId: "a", draft: { id: "late", text: "Old sidebar" } });

	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	assert.equal((await bootstrapChat(editor)).draft, null);
	editor.dispose();
	side.dispose();
	assert.equal(fs.existsSync(a), false);
	assert.equal(fs.existsSync(b), false);
});

for (const closeEditor of [false, true]) test(`accepted commands clear only their matching draft ${closeEditor ? "after closing the editor" : "before acknowledging the editor"}`, { timeout: 10_000 }, async t => {
	const h = await harness(t);
	const file = path.join(h.record("a"), "draft.json");
	await h.refresh();
	const side = await h.openSidebar("a");
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	await Promise.all([bootstrapChat(side), bootstrapChat(editor), initialized]);
	const binding = editor.messages.findLast(message => message.type === "composerContext");
	assert.ok(binding);

	const first = { id: "first", text: "/tasks", revision: "native1" };
	const latest = { id: "latest", text: "  /tasks  ", revision: "native2" };
	const mirrored = webviewMessage(side, "draftChanged");
	editor.received.fire({ type: "saveDraft", sessionId: "a", draft: first });
	assert.deepEqual((await mirrored).draft, first);

	const staleResult = webviewMessage(editor, "promptResult");
	const replacement = webviewMessage(editor, "draftChanged");
	// The sidebar edits the draft while the local command is awaiting completion.
	editor.received.fire({ type: "prompt", text: first.text, context: binding.context, requestId: 1, draftId: first.id });
	side.received.fire({ type: "saveDraft", sessionId: "a", previousId: first.id, draft: latest });
	const updated = await replacement;
	assert.equal(updated.previousId, first.id);
	assert.deepEqual(updated.draft, latest);
	assert.deepEqual(await staleResult, { type: "promptResult", requestId: 1, accepted: true });
	assert.deepEqual(editor.messages.filter(message => message.type === "draftChanged").map(message => message.draft), [latest]);
	assert.deepEqual(side.messages.filter(message => message.type === "draftChanged").map(message => message.draft), [first]);

	const cleared = webviewMessage(side, "draftChanged");
	const result = closeEditor ? undefined : webviewMessage(editor, "promptResult");
	editor.received.fire({ type: "prompt", text: latest.text, context: binding.context, requestId: 2, draftId: latest.id });
	if (closeEditor) editor.dispose();
	const clear = await cleared;
	assert.equal(clear.sessionId, "a");
	assert.equal(clear.previousId, latest.id);
	assert.equal(clear.draft.text, "");
	assert.equal(clear.draft.revision, latest.revision);
	assert.ok(clear.draft.id && clear.draft.id !== first.id && clear.draft.id !== latest.id);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), clear.draft);
	if (result) {
		const acknowledged = await result;
		assert.deepEqual(acknowledged, { type: "promptResult", requestId: 2, accepted: true });
		const clearIndex = editor.messages.findIndex(message => message.type === "draftChanged" && message.previousId === latest.id);
		assert.deepEqual(editor.messages[clearIndex], clear);
		assert.ok(clearIndex < editor.messages.indexOf(acknowledged));
	} else {
		await h.command("openInEditor", "a");
		assert.deepEqual((await bootstrapChat(h.panels[1]!)).draft, clear.draft);
	}
});

test("a delayed batch of native edits cannot restore accepted text on the other surface", { timeout: 10_000 }, async t => {
	const h = await harness(t);
	const file = path.join(h.record("a"), "draft.json");
	await h.refresh();
	const side = await h.openSidebar("a");
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	await Promise.all([bootstrapChat(side), bootstrapChat(editor), initialized]);
	const binding = editor.messages.findLast(message => message.type === "composerContext");
	assert.ok(binding);

	const earlier = { id: "native1", text: "Earlier prompt", revision: "native1" };
	const draft = { id: "native2", text: "/tasks", revision: "native2" };
	const batch = [
		{ type: "saveDraft", sessionId: "a", draft: earlier },
		{ type: "saveDraft", sessionId: "a", previousId: earlier.id, draft },
	];
	const mirrored = waitFor(side.posted.event, message => message.type === "draftChanged" && message.draft.id === draft.id);
	for (const edit of batch) editor.received.fire(edit);
	await mirrored;

	const cleared = webviewMessage(side, "draftChanged");
	const accepted = webviewMessage(editor, "promptResult");
	editor.received.fire({ type: "prompt", text: draft.text, context: binding.context, requestId: 1, draftId: draft.id });
	const [clear, result] = await Promise.all([cleared, accepted]);
	assert.deepEqual(result, { type: "promptResult", requestId: 1, accepted: true });
	assert.equal(clear.draft.text, "");
	assert.equal(clear.draft.revision, draft.revision);

	const corrected = waitFor(side.posted.event, message => message.type === "draftChanged" && message.previousId === draft.id);
	for (const edit of batch) side.received.fire(edit);
	assert.deepEqual(await corrected, { type: "draftChanged", sessionId: "a", previousId: draft.id, draft: clear.draft });
	side.dispose();
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), clear.draft);
	assert.deepEqual((await bootstrapChat(editor)).draft, clear.draft);
});

test("the sidebar restores a draft image, inline file, and previously picked path after editor close", { timeout: 10_000 }, async t => {
	const h = await harness(t);
	const file = path.join(h.record("a"), "draft-attachments.json");
	const pickedPath = path.join(h.root, "picked.txt");
	fs.writeFileSync(pickedPath, ["Picked file", ""].join("\n"));
	const picked = { name: "picked.txt", path: pickedPath };
	const seed: DraftAttachments = { images: [], files: [picked], ids: ["picked"] };
	fs.writeFileSync(file, JSON.stringify(seed), { mode: 0o600 });
	await h.refresh();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	assert.deepEqual((await bootstrapChat(editor)).draftAttachments, seed);

	const inline = Buffer.from(["  Inline file", "\t", ""].join("\n"));
	const attachments: DraftAttachments = {
		images: [{ name: "preview.png", mimeType: "image/png", data: tinyPng }],
		files: [{ name: "inline.txt", mimeType: "text/plain", data: inline.toString("base64"), size: inline.length }, picked],
		ids: ["image", "inline", "picked"],
	};
	editor.received.fire({ type: "saveDraftAttachments", sessionId: "a", previousIds: seed.ids, attachments });
	editor.dispose();
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), attachments);
	if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	const side = await h.openSidebar("a");
	assert.deepEqual((await bootstrapChat(side)).draftAttachments, attachments);
});

test("saving attachments cannot persist a path that was never picked", { timeout: 10_000 }, async t => {
	const h = await harness(t);
	const file = path.join(h.record("a"), "draft-attachments.json");
	const unpicked = { name: "unpicked.txt", path: path.join(h.root, "unpicked.txt") };
	fs.writeFileSync(unpicked.path, ["Not selected", ""].join("\n"));
	const seed: DraftAttachments = { images: [], files: [{ name: "inline.txt", data: "YQ==" }], ids: ["inline"] };
	fs.writeFileSync(file, JSON.stringify(seed), { mode: 0o600 });
	await h.refresh();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	await bootstrapChat(editor);
	editor.received.fire({ type: "saveDraftAttachments", sessionId: "a", previousIds: seed.ids, attachments: {
		images: [], files: [...seed.files, unpicked], ids: [...seed.ids, "unpicked"],
	} });
	editor.dispose();
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), seed);
	const side = await h.openSidebar("a");
	assert.deepEqual((await bootstrapChat(side)).draftAttachments, seed);
});

for (const concurrent of [false, true]) test(concurrent ? "prompt admission preserves attachment additions from both panels" : "prompt admission clears only submitted attachment IDs and preserves new attachments and text", { timeout: 10_000 }, async t => {
	const h = await harness(t);
	const host = await listenHost(t, h.root, undefined, { deferPrompt: true });
	const dir = h.record("a", "idle", host.address);
	const file = path.join(dir, "draft-attachments.json");
	const textFile = path.join(dir, "draft.json");
	const draft = { id: "unsent", text: "Unsent text" };
	const picked = { name: "picked.txt", path: path.join(h.root, "picked.txt") };
	fs.writeFileSync(picked.path, ["Picked file", ""].join("\n"));
	const sent: DraftAttachments = concurrent ? { images: [], files: [picked], ids: ["picked"] } : {
		images: [{ name: "before.png", mimeType: "image/png", data: tinyPng }], files: [picked], ids: ["before", "picked"],
	};
	fs.writeFileSync(file, JSON.stringify(sent), { mode: 0o600 });
	fs.writeFileSync(textFile, JSON.stringify(draft), { mode: 0o600 });
	await h.refresh();
	const socket = await host.accepted;
	const side = await h.openSidebar("a");
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	await Promise.all([bootstrapChat(side), bootstrapChat(editor)]);
	sendSnapshot(socket, dir);
	await initialized;
	const binding = editor.messages.findLast(message => message.type === "composerContext");
	assert.ok(binding);

	const pending = waitFor(host.onFrame, ({ frame }) => frame.t === "rpc" && frame.cmd.type === "prompt");
	const accepted = webviewMessage(editor, "promptResult");
	editor.received.fire({ type: "prompt", text: "", context: binding.context, requestId: 1, images: sent.images, files: sent.files, attachmentIds: sent.ids });
	const { socket: sender, frame } = await pending;
	assert.ok(frame.t === "rpc" && frame.cmd.type === "prompt");
	assert.ok(typeof frame.cmd.message === "string" && frame.cmd.message.includes(picked.path));

	const remaining: DraftAttachments = {
		images: [{ name: "replacement.png", mimeType: "image/png", data: tinyPng }],
		files: [{ name: "added.txt", data: "YQ==" }], ids: ["replacement", "added"],
	};
	const merged: DraftAttachments = { images: remaining.images, files: [picked, ...remaining.files], ids: ["replacement", "picked", "added"] };
	const edited: DraftAttachments = concurrent ? { images: remaining.images, files: [picked], ids: ["replacement", "picked"] } : merged;
	const stale: DraftAttachments | undefined = concurrent ? { images: [], files: [picked, ...remaining.files], ids: ["picked", "added"] } : undefined;
	const replacement = webviewMessage(editor, "draftAttachmentsChanged");
	const peer = stale && webviewMessage(side, "draftAttachmentsChanged");
	const corrected = stale && waitFor(editor.posted.event, message => message.type === "draftAttachmentsChanged" && message.previousIds.includes("added"));
	side.received.fire({ type: "saveDraftAttachments", sessionId: "a", previousIds: sent.ids, attachments: edited });
	// Both edits leave their surfaces before either receives a host update.
	if (stale) editor.received.fire({ type: "saveDraftAttachments", sessionId: "a", previousIds: sent.ids, attachments: stale });
	assert.deepEqual(await replacement, { type: "draftAttachmentsChanged", sessionId: "a", previousIds: sent.ids, attachments: edited });
	if (stale) {
		const [update, correction] = await Promise.all([peer, corrected]);
		assert.deepEqual(update, { type: "draftAttachmentsChanged", sessionId: "a", previousIds: edited.ids, attachments: merged });
		assert.deepEqual(correction, { type: "draftAttachmentsChanged", sessionId: "a", previousIds: stale.ids, attachments: merged });
	}

	const newerDraft = { id: "newer", text: "Text typed while sending" };
	if (concurrent) {
		const updatedText = webviewMessage(editor, "draftChanged");
		side.received.fire({ type: "saveDraft", sessionId: "a", previousId: draft.id, draft: newerDraft });
		assert.deepEqual((await updatedText).draft, newerDraft);
	}

	const editorClear = webviewMessage(editor, "draftAttachmentsChanged");
	const sideClear = webviewMessage(side, "draftAttachmentsChanged");
	sender.write(`${JSON.stringify({ t: "response", res: { type: "response", id: frame.cmd.id, command: "prompt", success: true } } satisfies HostToClient)}\n`);
	const [clear, mirrored, result] = await Promise.all([editorClear, sideClear, accepted]);
	assert.deepEqual(clear, { type: "draftAttachmentsChanged", sessionId: "a", previousIds: merged.ids, attachments: remaining });
	assert.deepEqual(mirrored, clear);
	assert.deepEqual(result, { type: "promptResult", requestId: 1, accepted: true });
	assert.ok(editor.messages.indexOf(clear) < editor.messages.indexOf(result));
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), remaining);
	assert.deepEqual(JSON.parse(fs.readFileSync(textFile, "utf8")), concurrent ? newerDraft : draft);
});

test("an attachment edit exceeding the combined limit resyncs its writer without replacing the accepted tray", { timeout: 10_000 }, async t => {
	const h = await harness(t);
	const file = path.join(h.record("a"), "draft-attachments.json");
	const ids = Array.from({ length: 19 }, (_, i) => `seed-${i}`);
	const seed: DraftAttachments = { images: [], files: ids.map(id => ({ name: `${id}.txt`, data: "YQ==" })), ids };
	fs.writeFileSync(file, JSON.stringify(seed), { mode: 0o600 });
	await h.refresh();
	const side = await h.openSidebar("a");
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	await Promise.all([bootstrapChat(side), bootstrapChat(editor)]);

	const accepted: DraftAttachments = { images: [], files: [...seed.files, { name: "sidebar.txt", data: "Yg==" }], ids: [...ids, "sidebar"] };
	const stale: DraftAttachments = { images: [], files: [...seed.files, { name: "editor.txt", data: "Yw==" }], ids: [...ids, "editor"] };
	const mirrored = webviewMessage(editor, "draftAttachmentsChanged");
	side.received.fire({ type: "saveDraftAttachments", sessionId: "a", previousIds: ids, attachments: accepted });
	assert.deepEqual((await mirrored).attachments, accepted);

	const corrected = webviewMessage(editor, "draftAttachmentsChanged");
	editor.received.fire({ type: "saveDraftAttachments", sessionId: "a", previousIds: ids, attachments: stale });
	assert.deepEqual(await corrected, { type: "draftAttachmentsChanged", sessionId: "a", previousIds: stale.ids, attachments: accepted });
	assert.ok(h.warnings.some(warning => /attachment limit/i.test(warning)));
	editor.dispose();
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), accepted);
	assert.deepEqual((await bootstrapChat(side)).draftAttachments, accepted);
});

test("an unreadable draft does not block the chat or expose its text in a warning", async t => {
	const h = await harness(t);
	const dir = h.record("a");
	fs.writeFileSync(path.join(dir, "draft.json"), ['{"text":"private incomplete prompt', ""].join("\n"));
	await h.refresh();
	const side = await h.openSidebar("a");
	const ready = webviewMessage(side, "bootstrap");
	side.received.fire({ type: "ready" });
	assert.equal((await ready).draft, null);
	assert.match(h.warnings.join("\n"), /draft/i);
	assert.doesNotMatch(h.warnings.join("\n"), /private incomplete prompt/);
});

test("the composer rejects former export slash commands and retains the unsent draft on disk", async t => {
	const h = await harness(t);
	const dir = h.record("a");
	await h.refresh();
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const ready = webviewMessage(editor, "bootstrap");
	editor.received.fire({ type: "ready" });
	await ready;
	const binding = editor.messages.findLast(message => message.type === "composerContext");
	assert.ok(binding);
	const draft = { id: "unsent", text: "  /export output.html" };
	editor.received.fire({ type: "saveDraft", sessionId: "a", draft });
	const reply = webviewMessage(editor, "promptResult");
	editor.received.fire({ type: "prompt", text: draft.text, draftId: draft.id, context: binding.context, requestId: 1 });
	const result = await reply;
	assert.equal(result.accepted, false);
	assert.equal(result.message, "Conversation export is not available in Pilot.");
	editor.dispose();
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "draft.json"), "utf8")), draft);
});

test("a late queue receipt cannot acknowledge a different file draft after webview reload", { timeout: 10_000 }, async t => {
	const h = await harness(t);
	const host = await listenHost(t, h.root);
	const snapshot = hostSnapshot(h.record("a", "idle", host.address));
	snapshot.queueAttachments = true;
	await h.refresh();
	const socket = await host.accepted;
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	await bootstrapChat(editor);
	socket.write(`${JSON.stringify(snapshot)}\n`);
	const init = await initialized;
	assert.ok(init.commands.some(command => command.name === "task"), "bare /task must be a completion distinct from /tasks");
	const submit = async (name: string) => {
		const binding = editor.messages.findLast(message => message.type === "composerContext");
		assert.ok(binding);
		const pending = waitFor(host.onFrame, ({ frame }) => frame.t === "queue");
		editor.received.fire({ type: "prompt", text: "/task", context: binding.context, requestId: 1, files: [{ name, data: "YQ==" }] });
		const { frame } = await pending;
		assert.ok(frame.t === "queue" && frame.requestId);
		return frame.requestId;
	};
	const old = await submit("before.txt");
	await bootstrapChat(editor);
	const current = await submit("after.txt");
	const refusal = waitFor(editor.posted.event, message => message.type === "promptResult" && !message.accepted);
	for (const [id, success] of [[old, true], [current, false]] as const) {
		socket.write(`${JSON.stringify({ t: "response", res: { type: "response", id, command: "queue", success } } satisfies HostToClient)}\n`);
	}
	await refusal;
	assert.deepEqual(editor.messages.filter(message => message.type === "promptResult").map(message => message.accepted), [false]);
});

test("a reloaded webview cannot inherit an outstanding /compact request ID", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	const host = await listenHost(t, h.root);
	const snapshot = hostSnapshot(h.record("a", "idle", host.address));
	snapshot.meta.ompSessionId = snapshot.conversationId = "native";
	snapshot.contextActionGuards = true;
	await h.refresh();
	const socket = await host.accepted;
	await h.command("openInEditor", "a");
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	editor.received.fire({ type: "ready" });
	socket.write(`${JSON.stringify(snapshot)}\n`);
	await initialized;
	const origin = editor.messages.findLast(message => message.type === "composerContext");
	assert.ok(origin);

	// Reload synchronously before the host socket can deliver the old request's outcome.
	const released = waitFor(editor.posted.event, message => message.type === "contextActions" && !message.state.compactPending);
	const reset = webviewMessage(editor, "reset");
	editor.received.fire({ type: "prompt", text: "/compact", requestId: 1, context: origin.context });
	editor.received.fire({ type: "ready" });
	socket.write(`${JSON.stringify({ t: "reset", conversationId: snapshot.conversationId, messages: [], state: null, inflight: null, runningTools: [], presentation: snapshot.presentation, subagents: [] } satisfies HostToClient)}\n`);
	await Promise.all([reset, released]);
	assert.ok(host.frames.some(frame => frame.t === "rpc" && frame.cmd.type === "compact"));
	assert.ok(!editor.messages.some(message => message.type === "composerContext" && message.retainPromptId === 1));
	assert.ok(!editor.messages.some(message => message.type === "promptResult" && message.requestId === 1));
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

test("SCM review needs the window's own host snapshot and never replays an early send", { timeout: 20_000 }, async t => {
	const h = await harness(t);
	await gitOk(h.root, ["init", "--quiet"]);
	const host = await listenHost(t, h.root);
	const id = "review";
	const snapshot = hostSnapshot(h.record(id, "idle", host.address));
	const { meta } = snapshot;
	meta.viewers = 1;
	writeMetaFile(id, meta);
	fs.writeFileSync(hostLockPath(id), JSON.stringify({ ...processStamp(), id, cwd: h.root }));
	const log: string[] = [];
	const subscription = h.onLog(message => log.push(message));
	t.after(() => subscription.dispose());
	const observe = () => readSessionLifecycle(id, log.join("\n"));
	const review = () => h.command("scm.review", { rootUri: Uri.file(h.root) });
	await h.refresh();
	const socket = await host.accepted;
	// The record already says idle with ready permissions and a viewer, but the window has no snapshot.
	assert.equal(windowHostIdle(meta, observe()), false);
	await review();
	assert.deepEqual(h.errors, ["Session is not connected. Wait for the chat to connect before trying again."]);

	const idle = waitFor(h.onLog, message => message.startsWith(`[lifecycle] [${id}] host status=idle `));
	socket.write(`${JSON.stringify(snapshot)}\n`);
	await idle;
	assert.equal(windowHostIdle({ ...meta, pid: meta.pid + 1 }, observe()), false);
	assert.equal(windowHostIdle(meta, observe()), true);
	await review();
	assert.deepEqual(h.errors.slice(1), ["The provider rejected the prompt."]);
	assert.deepEqual(host.frames.flatMap(frame => frame.t === "rpc" ? [frame.cmd.type] : []), ["get_state", "prompt"]);

	const disconnected = waitFor(h.onLog, message => message === `[lifecycle] [${id}] host disconnected`);
	socket.end();
	await disconnected;
	assert.equal(windowHostIdle(meta, observe()), false);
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
	const h = await harness(t, "", "editor", { filename });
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

test("seeded Stop waits for both window turns and persisted changes, then sends one stop without confirmation", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	// The Stop command may fall back to SIGTERM if IPC fails; never advertise this test's PID.
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
	const exited = once(child, "exit");
	t.after(async () => { child.kill(); await exited; });
	await once(child, "spawn");
	assert.ok(child.pid);
	const id = "survival";
	const controlEnds: Promise<unknown>[] = [];
	const host = await listenHost(t, h.root, socket => {
		controlEnds.push(once(socket, "end"));
		sendSnapshot(socket, dir);
	});
	const dir = h.recordHandoff(id, { status: "idle", socket: host.address, pid: child.pid, hostProcess: processStamp(child.pid) });
	const startup = readRawMeta(id);
	assert.ok(startup);
	const log: string[] = [];
	const subscription = h.onLog(message => log.push(message));
	t.after(() => subscription.dispose());
	const observe = () => readSessionLifecycle(id, log.join("\n"));
	await h.refresh();
	const socket = await host.accepted;
	await h.command("openInEditor", id);
	const editor = h.panels[0]!;
	const initialized = webviewMessage(editor, "init");
	editor.received.fire({ type: "ready" });
	sendSnapshot(socket, dir);
	await initialized;
	assert.equal(seededSessionReady(readRawMeta(id), observe()), false, "startup idle is not a seeded session");

	// The seed observer has finished both turns; release the queued frames to the window separately.
	const first: SessionMeta = { ...startup, changedFiles: 1, updatedAt: startup.updatedAt + 2 };
	const finished: SessionMeta = { ...startup, changedFiles: 2, updatedAt: startup.updatedAt + 4 };
	const deliver = (frame: HostToClient, marker: string) => {
		const delivered = waitFor(h.onLog, message => message.startsWith(`[lifecycle] [${id}] ${marker}`));
		socket.write(`${JSON.stringify(frame)}\n`);
		return delivered;
	};
	const beginTurn = (completed: SessionMeta) => {
		const meta: SessionMeta = { ...completed, status: "working", changedFiles: completed.changedFiles - 1, updatedAt: completed.updatedAt - 1 };
		return deliver({ t: "meta", meta }, "window status=idle->working ");
	};
	const settlement = { t: "event", ev: { type: "session_settled" } } satisfies HostToClient;
	await beginTurn(first);
	await deliver({ t: "meta", meta: first }, "window status=working->idle ");
	await deliver(settlement, "host session_settled");
	const firstIdle = observe();
	await beginTurn(finished);
	const latestWorking = observe();
	await deliver({ t: "meta", meta: finished }, "window status=working->idle ");
	const latestUnsettled = observe();
	await deliver(settlement, "host session_settled");
	const current = observe();
	assert.equal(seededSessionReady(readRawMeta(id), current), false, "the window finished, but startup idle is still on disk");

	writeMetaFile(id, finished);
	const persisted = readRawMeta(id);
	assert.equal(seededSessionReady(persisted, firstIdle), false, "persisted changes do not make the first idle current");
	assert.equal(seededSessionReady(persisted, latestWorking), false, "persisted changes do not clear the window's working status");
	assert.equal(seededSessionReady(persisted, latestUnsettled), false, "both idle edges still need both settlements");
	assert.equal(seededSessionReady(persisted, current), true);
	await h.command("stopSession", id);
	assert.deepEqual(h.warnings, []);
	await Promise.all([host.stopped, ...controlEnds]);
	assert.deepEqual(host.frames.filter(frame => frame.t === "stop"), [{ t: "stop" }]);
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

test("ordinary Resume launches and reopens the chat before the Sessions watcher notices the stop", { timeout: 2_000 }, async t => {
	const h = await harness(t);
	h.settings.path = process.execPath;
	const host = await listenHost(t, h.root);
	const id = "survival";
	const dir = h.record(id, "idle", host.address);
	await h.refresh();
	await h.command("openInEditor", id);
	const original = h.panels[0]!;
	original.dispose();
	const launch = path.join(dir, "launch.json");
	assert.equal(fs.existsSync(launch), false);
	// Resume must consult the stopped record written in this turn, not the still-running index.
	h.record(id, "stopped", host.address, 1);
	await resumeStoppedSession(id, (name, ...args) => {
		const result = h.executeCommand(name, ...args);
		// The fake host advertises readiness only after the real launcher requests a new start.
		if (fs.existsSync(launch)) h.record(id, "idle", host.address);
		return result;
	});
	assert.deepEqual(h.errors, []);
	assert.equal(fs.existsSync(launch), true, "Resume must launch, not merely open the indexed running chat");
	assert.equal(h.panels.length, 2);
	const reopened = h.panels[1]!;
	assert.notEqual(reopened, original);
	const bound = webviewMessage(reopened, "bootstrap");
	reopened.received.fire({ type: "ready" });
	const { meta } = await bound;
	assert.equal(meta.id, id);
	assert.equal(meta.status, "idle");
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

test("delivery gaps warn for the current Trace period and transport loss without dropping the editor connection", { timeout: 20_000 }, async t => {
	const h = await harness(t, "const selected = 1;", "editor", { initialLogLevel: logLevels.Trace });
	const host = await listenHost(t, h.root);
	const dir = h.record("a", "idle", host.address);
	const helloReceived = waitFor(host.onFrame, ({ frame }) => frame.t === "hello");
	await h.refresh();
	const { socket, frame: hello } = await helloReceived;
	assert.ok(hello.t === "hello" && hello.trace && hello.debug);
	assert.match(hello.client, /^vscode:[^/]+\/1$/);

	const disabled = waitFor(host.onFrame, ({ frame }) => frame.t === "trace");
	h.setLogLevel(logLevels.Off);
	const off = await disabled;
	assert.equal(off.socket, socket);
	assert.deepEqual(off.frame, { t: "trace", enabled: false, debug: false });

	const enabled = waitFor(host.onFrame, ({ frame }) => frame.t === "trace");
	h.setLogLevel(logLevels.Trace);
	const on = await enabled;
	assert.equal(on.socket, socket);
	const currentOwner = `${hello.client.slice(0, -2)}/2`;
	assert.deepEqual(on.frame, { t: "trace", enabled: true, debug: true, owner: currentOwner });

	const initialized = h.waitForConnection("a");
	sendSnapshot(socket, dir);
	await initialized;
	await h.command("explainSelection");

	const currentWarning = "Current Trace delivery was truncated";
	const transportWarning = "Session delivery was interrupted";
	const transportWarned = Promise.withResolvers<void>();
	h.confirm(async message => {
		if (message === transportWarning) transportWarned.resolve();
		return undefined;
	});
	const gaps = [
		{ t: "delivery_gap", generation: 1, message: "Previous Trace delivery was truncated", traceOwner: hello.client },
		{ t: "delivery_gap", generation: 1, message: currentWarning, traceOwner: currentOwner },
		{ t: "delivery_gap", generation: 1, message: transportWarning },
	] satisfies HostToClient[];
	// The transport warning arrives last on the same socket, after both Trace gaps were processed.
	socket.write(gaps.map(gap => `${JSON.stringify(gap)}\n`).join(""));
	await transportWarned.promise;
	assert.deepEqual(h.warnings, [currentWarning, transportWarning]);

	const nextPrompt = waitFor(host.onFrame, ({ frame }) => frame.t === "rpc" && frame.cmd.type === "prompt");
	await h.command("explainSelection");
	assert.equal((await nextPrompt).socket, socket);
	assert.equal(host.frames.filter(frame => frame.t === "hello").length, 1);
	assert.deepEqual(host.frames.flatMap(frame => frame.t === "rpc" ? [frame.cmd.type] : []), ["get_state", "prompt", "get_state", "prompt"]);
	assert.deepEqual(h.errors, ["The provider rejected the prompt.", "The provider rejected the prompt."]);
});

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

test("Remove Selected Stopped Sessions keeps pinned records and their open chats", async t => {
	const h = await harness(t);
	const pinned = h.record("a");
	const other = h.record("b");
	await h.refresh();
	await h.command("organize.pin", "a");
	const side = await h.openSidebar("a");
	const rows = ["a", "b"].map(id => ({ kind: "session", meta: readRawMeta(id) }));
	await h.command("organize.deleteSelected", rows[0], rows);
	assert.equal(fs.existsSync(other), false);
	assert.equal(fs.existsSync(pinned), true);
	assert.equal(side.description, "Chat a");
});

test("bulk removal keeps the record when pin state becomes unreadable during confirmation", async t => {
	const h = await harness(t);
	const dir = h.record("a");
	await h.refresh();
	h.confirm(async () => {
		fs.mkdirSync(path.join(h.root, "state", "organize.json"));
		return "Remove";
	});
	await h.command("organize.deleteSelected", "a");
	assert.equal(fs.existsSync(dir), true);
	assert.match(h.errors.at(-1)!, /pinned sessions/);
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

for (const removeCommand of ["organize.deleteSelected", "removeAllStoppedSessions"]) for (const startup of ["during confirmation", "between scans", "during the session picker"]) {
	if (startup === "during the session picker" && removeCommand === "removeAllStoppedSessions") continue;
	test(`${removeCommand} keeps queued work when startup begins ${startup} with stopped metadata`, async t => {
		const h = await harness(t);
		const a = h.record("a", "stopped", undefined, 2);
		const b = h.record("b", "stopped", undefined, 1);
		const launch = path.join(a, "launch.json");
		const launchRecord = [JSON.stringify({ ompArgs: [] }), ""].join("\n");
		fs.writeFileSync(launch, launchRecord);
		// Distinguish an in-place, same-content rewrite even on a coarse filesystem clock.
		fs.utimesSync(launch, 1, 1);
		const queue = path.join(a, "queue.json");
		const queued = [JSON.stringify({ autoRun: false, tasks: [{ id: "queued", title: "Keep this task", status: "pending", createdAt: 1, subtasks: [] }] }), ""].join("\n");
		fs.writeFileSync(queue, queued);
		await h.refresh();
		const [project] = h.sessionRows();
		assert.ok(project?.kind === "project");
		const rows = h.sessionRows(project);
		let started = false;
		const start = () => {
			// The launcher rewrites this file before a host can publish new metadata.
			fs.writeFileSync(launch, launchRecord);
			started = true;
		};
		const opendir = fs.promises.opendir;
		const bTree = fs.realpathSync.native(b);
		const scan = startup === "between scans" ? t.mock.method(fs.promises, "opendir", (dir: fs.PathLike, options?: fs.OpenDirOptions) => {
			// B's preflight starts after A's preflight and before any deletion scan.
			if (dir === bTree && !started) start();
			return opendir(dir, options);
		}) : undefined;
		if (startup === "during confirmation") h.confirm(async () => { start(); return "Remove"; });
		if (startup === "during the session picker") h.pickSession(items => {
			start();
			return items.find(item => item.id === "a");
		});
		try {
			if (startup === "during the session picker") await h.command(removeCommand);
			else if (removeCommand === "organize.deleteSelected") await h.command(removeCommand, rows[0], rows);
			else await h.command(removeCommand, project);
		} finally { scan?.mock.restore(); }
		assert.equal(readRawMeta("a")?.status, "stopped");
		assert.equal(fs.readFileSync(queue, "utf8"), queued);
		assert.equal(fs.existsSync(b), startup !== "between scans");
		assert.match(h.errors.at(-1) ?? "", /session launch changed/i);
	});
}

test("bulk removal keeps a record without a verifiable launch file", async t => {
	const h = await harness(t);
	const dir = h.record("a");
	fs.mkdirSync(path.join(dir, "launch.json"));
	await h.refresh();
	await h.command("organize.deleteSelected", "a");
	assert.equal(readRawMeta("a")?.status, "stopped");
	assert.match(h.errors.at(-1) ?? "", /cannot verify the session launch/i);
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

test("interactive Stop warns while a due start is still recorded but auto-run is off", async t => {
	const h = await harness(t);
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
	await once(child, "spawn");
	t.after(() => { child.kill(); });
	assert.ok(child.pid);
	const id = "due-stop";
	const dir = h.record(id, "idle");
	const meta = readRawMeta(id);
	assert.ok(meta);
	const writer = processStamp(child.pid);
	writeMetaFile(id, { ...meta, pid: child.pid, hostProcess: writer });
	const startAt = Date.now() - 1_000;
	const file = path.join(dir, "queue.json");
	const persisted = JSON.stringify({ tasks: [{ id: "due", title: "Due task", status: "pending", createdAt: 1, subtasks: [] }], autoRun: false, startAt });
	fs.writeFileSync(file, persisted);
	await h.refresh();
	h.confirm(async () => undefined);
	await h.command("stopSession", id);
	assert.match(h.warnings.at(-1) ?? "", /Stop/);
	assert.ok(stampAlive(writer));
	assert.equal(fs.readFileSync(file, "utf8"), persisted);
});

for (const status of [undefined, "initializing", "error"] as const) {
	test(`the handoff command opens no terminal for a live policy that is ${status ?? "unknown"}`, async t => {
		const h = await harness(t);
		h.settings.path = process.execPath;
		const id = "handoff";
		h.recordHandoff(id, {
			status: "idle", permissionMode: "ask", permissionState: status && { status, requested: "plan", revision: 2 },
		});
		await h.refresh();
		await h.command("continueInTerminal", id);
		assert.match(h.warnings.at(-1) ?? "", /resume.*Pilot.*acknowledg/i);
		assert.deepEqual(h.terminal.opened, []);
		assert.equal(terminalHandoffActive(id), false);
	});
}

for (const writer of ["background host", "terminal OMP process"] as const) {
	test(`terminal handoff fails closed while the ${writer} still owns the transcript`, async t => {
		const h = await harness(t);
		h.settings.path = process.execPath;
		const processFixture = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
		const exited = once(processFixture, "exit");
		t.after(() => { processFixture.kill(); });
		await once(processFixture, "spawn");
		assert.ok(processFixture.pid);
		const owner = processStamp(processFixture.pid);
		const id = "handoff";
		const host = writer === "background host" ? await listenHost(t, h.root, socket => sendSnapshot(socket, dir, owner.pid)) : undefined;
		const dir = h.recordHandoff(id, {
			status: host ? "idle" : "stopped", pid: host ? owner.pid : 0,
			...(host && { hostProcess: owner, socket: host.address }),
			permissionMode: "ask", permissionState: { status: "ready", revision: 1 },
		});
		if (host) fs.writeFileSync(hostLockPath(id), JSON.stringify(owner));
		else h.terminal.writer = { pid: owner.pid };
		await h.refresh();

		// Advance wall time while leaving socket I/O and process identity checks real.
		const now = Date.now;
		let offset = 0;
		const clock = t.mock.method(Date, "now", () => now() + offset);
		const message = waitFor(h.errorShown.event, () => true);
		try {
			const handoff = h.command("continueInTerminal", id);
			if (host) {
				assert.equal(await Promise.race([host.stopped.then(() => true), handoff.then(() => false)]), true, "the handoff must ask the running host to stop");
				// The stop request has reached the peer; let the command enter its writer-exit wait.
				await yieldToLoop();
				offset = 21_000;
				await handoff;
				assert.ok(host.frames.some(frame => frame.t === "stop"));
				assert.deepEqual(h.terminal.opened, []);
				assert.equal(terminalHandoffActive(id), false, "the unused terminal reservation does not replace the background host lock");
				assert.equal(lockOwner(hostLockPath(id))?.pid, owner.pid);
				assert.match(await message, /no terminal was opened/i);
				assert.match(await message, /verify that both processes have exited before retrying/i);
			} else {
				await handoff;
				const [terminal] = h.terminal.opened;
				assert.ok(terminal);
				assert.equal(lockOwner(terminalLockPath(id))?.pid, owner.pid);
				h.terminal.closed.fire(terminal);
				// The close callback awaits the already-resolved process identity before setting its deadline.
				await Promise.resolve();
				offset = 21_000;
				assert.match(await message, /background resume was withheld/i);
				assert.match(await message, /do not clear an active reservation/i);
				assert.equal(terminalHandoffActive(id), true);
				assert.equal(claimTerminalHandoff(id), undefined);
			}
			assert.ok(stampAlive(owner));
			assert.match(await message, new RegExp(writer, "i"));
		} finally {
			clock.mock.restore();
		}
		if (!host) {
			processFixture.stdin.end();
			await exited;
			const successor = claimTerminalHandoff(id);
			assert.ok(successor, "the terminal reservation is reclaimable when its writer actually exits");
			assert.equal(releaseTerminalHandoff(id, successor), true);
		}
	});
}

test("a surviving background OMP writer blocks handoff and resume after its host exits", async t => {
	const h = await harness(t);
	h.settings.path = process.execPath;
	const host = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
	const omp = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
	const hostExited = once(host, "exit");
	const ompExited = once(omp, "exit");
	t.after(async () => { host.kill(); omp.kill(); await Promise.all([hostExited, ompExited]); });
	await Promise.all([once(host, "spawn"), once(omp, "spawn")]);
	assert.ok(host.pid && omp.pid);
	const hostProcess = processStamp(host.pid);
	const ompProcess = processStamp(omp.pid);
	const id = "handoff";
	h.recordHandoff(id, {
		status: "idle", pid: host.pid, hostProcess, ompPid: omp.pid, ompProcess, ompDescendantsUnknown: false,
		permissionMode: "ask", permissionState: { status: "ready", revision: 1 },
	});
	host.stdin.end();
	await hostExited;
	await h.refresh();

	const now = Date.now;
	let offset = 0;
	const clock = t.mock.method(Date, "now", () => now() + offset);
	try {
		const handoff = h.command("continueInTerminal", id);
		await yieldToLoop();
		offset = 21_000;
		await handoff;
	} finally {
		clock.mock.restore();
	}
	assert.match(h.errors.at(-1) ?? "", /no terminal was opened.*background.*omp/i);
	assert.deepEqual(h.terminal.opened, []);
	assert.ok(stampAlive(ompProcess));
	assert.equal(lockOwner(terminalLockPath(id))?.pid, omp.pid);
	const launcher = { hostScript: path.join(h.root, "out", "host.js"), omp: process.execPath, hostVersion: "test", extraArgs: [] };
	assert.throws(() => launchHost(launcher, { id, cwd: h.root }), /reserved/i);

	omp.stdin.end();
	await ompExited;
	assert.equal(terminalHandoffActive(id), false);
	assert.equal(launchHost(launcher, { id, cwd: h.root }), id);
});

test("terminal handoff keeps the reservation when closing the terminal does not confirm writer exit", async t => {
	const h = await harness(t);
	h.settings.path = process.execPath;
	h.terminal.writer = {};
	const id = "handoff";
	h.recordHandoff(id, { pid: 0 });
	await h.refresh();
	await h.command("continueInTerminal", id);
	const [terminal] = h.terminal.opened;
	assert.ok(terminal);
	terminal.exitStatus = { code: undefined, reason: terminalExitReason.User };
	const failure = waitFor(h.errorShown.event, () => true);
	h.terminal.closed.fire(terminal);
	assert.match(await failure, /could not verify that the terminal OMP process exited/i);
	assert.equal(terminalHandoffActive(id), true);
	await h.command("continueInTerminal", id);
	assert.match(h.errors.at(-1) ?? "", /already reserved for a terminal handoff/i);
	assert.deepEqual(h.terminal.opened, [terminal]);
});
