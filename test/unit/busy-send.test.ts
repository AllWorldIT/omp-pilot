// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import type * as Esbuild from "esbuild";
import type * as Panel from "../../src/ext/panel";
import { type ChatTranscriptPage, type DispatchGuard, type HostToClient, type OmpFrame, type QueueOp, type SessionMeta, sessionDir } from "../../src/shared/protocol";
import { applyQueueOps, emptyQueue, MAX_NOTES, prepareQueueEdit, taskPrompt } from "../../src/shared/queue";
import { readFlags } from "../../src/shared/session-config";
import { parseConfigList } from "../../src/shared/session-discovery";
import { TRANSCRIPT_PAGE_SIZE, TranscriptPageIndex } from "../../src/shared/transcript-page";
import type { ChatSettingDefaults, FromWebview, ToWebview } from "../../src/shared/webview";
import { parseFromWebview } from "../../src/shared/webview-message";

let bundle: Promise<string> | undefined;
let sequence = 0;
async function harness({ queueAttachments }: { queueAttachments?: true } = {}) {
	const discovery = { args: [] as string[], launcher: {} as { model?: string }, config: "{}", models: "{}", calls: [] as string[][] };
	const api = {
		ThemeIcon: class {}, ThemeColor: class {},
		Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
		DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
		LogLevel: { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 },
		workspace: {
			getConfiguration: () => ({ get: (name: string) => name === "sendWhileBusy" ? "followUp" : name === "attachDirtyBuffers" ? true : name === "path" ? process.execPath : undefined }),
			textDocuments: [] as Array<{ uri: { scheme: string; fsPath: string }; isDirty: boolean; getText(): string }>,
			notebookDocuments: [],
			fs: { stat: async () => ({ size: 1 }), readFile: async () => Uint8Array.of(105) },
		},
		window: { showQuickPick: async (_items: unknown[]) => undefined as unknown, visibleTextEditors: [] },
		pickedFiles: [] as { fsPath: string }[],
		discovery,
		readFlags,
		parseConfigList,
		readRawMeta: (id: string) => id === indexedMeta.id ? indexedMeta : undefined,
	};
	Reflect.set(globalThis, "busySendVscode", api);
	bundle ??= (async () => {
		const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
		const result = await build({
			entryPoints: [path.resolve("src/ext/panel.ts")], bundle: true, write: false, platform: "node", format: "esm", target: "node22",
			plugins: [{ name: "busy-send-vscode", setup(builder) {
				builder.onResolve({ filter: /^\.\.\/shared\/(launch|session-config|session-discovery)$/ }, args => args.importer.endsWith("/ext/panel.ts") ? { path: args.path, namespace: "panel-discovery" } : undefined);
				builder.onLoad({ filter: /.*/, namespace: "panel-discovery" }, () => ({ loader: "js", contents: [
					'const api = Reflect.get(globalThis, "busySendVscode");',
					'export const readFlags = api.readFlags;',
					'export const parseConfigList = api.parseConfigList;',
					'export const newSessionLaunch = () => ({ ompArgs: api.discovery.args });',
					'export const readRawMeta = api.readRawMeta;',
					'export const readLauncherSettings = () => api.discovery.launcher;',
					'export const setSessionPermissionMode = async () => true;',
					'export const runOmp = async (_omp, args) => { api.discovery.calls.push(args); return args[0] === "config" ? api.discovery.config : api.discovery.models; };',
				].join("\n") }));
				builder.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "busy-send" }));
				builder.onResolve({ filter: /^\.\/file-picker$/ }, () => ({ path: "file-picker", namespace: "busy-send-picker" }));
				builder.onLoad({ filter: /.*/, namespace: "busy-send-picker" }, () => ({ loader: "js", contents: 'export const pickSessionFiles = async () => Reflect.get(globalThis, "busySendVscode").pickedFiles;' }));
				builder.onLoad({ filter: /.*/, namespace: "busy-send" }, () => ({ loader: "js", contents: [
					'const api = Reflect.get(globalThis, "busySendVscode");',
					'export const workspace = api.workspace;',
					'export const window = api.window;',
					'export const LogLevel = api.LogLevel;',
					'export class EventEmitter { event() { return { dispose() {} }; } fire() {} dispose() {} }',
					'export class CancellationTokenSource { token = { isCancellationRequested: false }; cancel() { this.token.isCancellationRequested = true; } dispose() {} }',
					...["commands", "env", "Uri", "RelativePattern", "ThemeIcon", "ThemeColor", "TreeItem", "TreeItemCollapsibleState", "ViewColumn", "StatusBarAlignment", "QuickPickItemKind", "DiagnosticSeverity", "ConfigurationTarget", "ProgressLocation", "languages", "Position", "Range", "SymbolKind", "Location", "MarkdownString", "SymbolInformation", "DocumentSymbol", "Disposable", "TreeItemCheckboxState", "DataTransferItem", "FileType", "TabInputText"].map(name => `export const ${name} = api[${JSON.stringify(name)}];`),
				].join("\n") }));
			} }],
		});
		return result.outputFiles[0]!.text;
	})();
	// The generated bundle injects a fresh VS Code boundary per test; static import cannot do that.
	const module = await import(`data:text/javascript;base64,${Buffer.from(await bundle).toString("base64")}#${++sequence}`) as typeof Panel;
	const meta: SessionMeta = { id: "pilot", cwd: "", title: "Test", status: "working", pid: 1, socket: "test", createdAt: 0, updatedAt: 0, changedFiles: 0, ompSessionId: "native", ompSessionFile: "/session.jsonl", permissionMode: "ask", permissionState: { status: "ready", revision: 1 } };
	let indexedMeta = meta;
	let state: Record<string, unknown> = { isStreaming: true, sessionId: "native", sessionFile: "/session.jsonl", steeringMode: "all", followUpMode: "one-at-a-time", interruptMode: "wait" };
	const calls: Array<{ command: Record<string, unknown>; guard?: DispatchGuard }> = [];
	let starredModels: string[] = [];
	const queueEdits: Array<{ ops: QueueOp[]; guard?: DispatchGuard }> = [];
	const draftEdits: Array<{ acknowledged: string[] } | { cleared: string }> = [];
	const draft = {
		acknowledgeAttachments(ids: string[]) { draftEdits.push({ acknowledged: ids }); },
		clearIf(id: string) { draftEdits.push({ cleared: id }); },
	};
	const posts: ToWebview[] = [];
	let admission: OmpFrame = { type: "response", success: true };
	let queueAdmission = (): OmpFrame | Promise<OmpFrame> => ({ type: "response", success: true });
	let rpc: ((command: Record<string, unknown>) => OmpFrame | Promise<OmpFrame>) | undefined;
	const client = {
		connected: true,
		async rpc(command: Record<string, unknown>, _timeout?: number, guard?: DispatchGuard) {
			calls.push({ command, guard });
			if (rpc) return rpc(command);
			return command.type === "get_state" ? { type: "response", success: true, data: state } : admission;
		},
		async editQueue(ops: QueueOp[], guard?: DispatchGuard) {
			queueEdits.push({ ops, guard });
			return queueAdmission();
		},
		write() { return true; },
	};
	const mirror = { meta, conversationId: meta.ompSessionId, current: { meta, ...(queueAttachments && { queueAttachments }) }, contextActionGuards: true };
	const panel = Object.create(module.ChatPanel.prototype) as Panel.ChatPanel;
	Object.assign(panel, { sessionId: "pilot", composerGeneration: 3, resetGeneration: 0, modelOptionsGeneration: 0, modelChangeGeneration: 0, modelStateGeneration: 0, modelChange: Promise.resolve(), disposed: false, snippets: [], pickedAttachments: new Set<string>(), state, connection: { client, mirror, draft }, sessions: { get: () => indexedMeta }, globalState: { get: () => starredModels, async update(_key: string, value: string[]) { starredModels = value; } }, checkpoints: { clearRedo() {} }, post: (message: ToWebview) => posts.push(message) });
	return {
		api, discovery, meta, state, client, calls, queueEdits, draftEdits, posts, panel,
		setIndexedMeta(next: Partial<SessionMeta>) { indexedMeta = { ...meta, ...next }; },
		setState(next: Record<string, unknown>) { state = next; },
		setAdmission(next: OmpFrame) { admission = next; },
		setRpc(handler: NonNullable<typeof rpc>) { rpc = handler; },
		setQueueAdmission(next: typeof queueAdmission) { queueAdmission = next; },
		showContext(next: Record<string, unknown>, nextMeta = meta, contextActionGuards = true) {
			mirror.meta = nextMeta;
			mirror.conversationId = nextMeta.ompSessionId;
			mirror.current.meta = nextMeta;
			mirror.contextActionGuards = contextActionGuards;
			Object.assign(panel, { webviewReady: true, contextHostReady: true, transcriptConversation: mirror.conversationId });
			this.receive({ t: "state", state: { sessionId: nextMeta.ompSessionId, ...next } });
		},
		receive(message: HostToClient) {
			Reflect.apply(Reflect.get(panel, "onHostMessage"), panel, [message]);
		},
		disconnect() {
			client.connected = false;
			Reflect.apply(Reflect.get(panel, "onConnectionChanged"), panel, [false]);
		},
		replaceContext(next: SessionMeta, state: Record<string, unknown>) {
			mirror.meta = next;
			mirror.conversationId = next.ompSessionId;
			mirror.current.meta = next;
			Object.assign(panel, { authoritativeTranscript: true, afterReset: [], changes: [], diffQueue: new Map(), inlineDiffSources: new Map(), changesByTool: new Map(), editTexts: new Map() });
			this.receive({ t: "reset", conversationId: next.ompSessionId, state: { sessionId: next.ompSessionId, ...state }, messages: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [] });
		},
		contextActions() {
			const message = posts.findLast(post => post.type === "contextActions");
			assert.ok(message);
			return message.state;
		},
		async discoverDefaults() {
			const load: unknown = Reflect.get(panel, "loadSettingDefaults");
			assert.equal(typeof load, "function");
			if (typeof load === "function") await Reflect.apply(load, panel, [meta.cwd]);
			return Reflect.get(panel, "settingDefaults") as ChatSettingDefaults;
		},
		async send(message: FromWebview) {
			const handler: unknown = Reflect.get(panel, "onWebviewMessage");
			assert.equal(typeof handler, "function");
			if (typeof handler === "function") await Reflect.apply(handler, panel, [message]);
		},
	};
}

const context = { sessionId: "pilot", generation: 3 };

test("simultaneously visible edit cards each receive their own inline diff even with the same revision", { timeout: 3000 }, async () => {
	const h = await harness();
	const revision = 1;
	const generation = 3;
	const cards = [
		{ toolCallId: "edit-a", path: "/project/a.ts", newText: "first edit\n" },
		{ toolCallId: "edit-b", path: "/project/b.ts", newText: "second edit\n" },
	];
	const bothPosted = Promise.withResolvers<void>();
	Object.assign(h.panel, {
		webviewReady: true, diffGeneration: generation, diffQueue: new Map(), changesByTool: new Map(),
		inlineDiffSources: new Map(cards.map(({ toolCallId, path }) => [toolCallId, { toolCallId, paths: [path], revision }])),
		editTexts: new Map(cards.map(({ toolCallId, path, newText }) => [toolCallId, [{ path, oldText: "original\n", newText }]])),
		post(message: ToWebview) {
			h.posts.push(message);
			if (h.posts.length === cards.length) bothPosted.resolve();
		},
	});
	// Dispatch both visible-card requests before either asynchronous calculation finishes.
	await Promise.all(cards.map(({ toolCallId }) => h.send({ type: "requestDiff", generation, toolCallId, revision })));
	await bothPosted.promise;
	const replies = h.posts.filter(post => post.type === "diffs");
	for (const { toolCallId, path, newText } of cards) {
		const reply = replies.find(post => post.toolCallId === toolCallId);
		assert.equal(reply?.diffs[path].hunks[0].lines.find(line => line.t === "+")?.s, newText.slice(0, -1));
	}
});

test("the panel correlates older history and registers its raw edit evidence without resetting the chat", async () => {
	const h = await harness();
	const replies: ((reply: { page: ChatTranscriptPage | null }) => void)[] = [];
	const requests: { generation: number; before: string }[] = [];
	const texts = new Map();
	Object.assign(h.panel, { transcriptGeneration: 18, hostTranscriptGeneration: 4, diffRevision: 0, diffQueue: new Map(), changesByTool: new Map(), inlineDiffSources: new Map(), editTexts: texts });
	Object.assign(h.client, {
		readTranscriptPage(generation: number, before: string, done: (reply: { page: ChatTranscriptPage | null }) => void) {
			requests.push({ generation, before });
			replies.push(done);
		},
	});
	const evidence = { path: "/project/a.ts", oldText: "  before\n", newText: "  after\n" };
	const page: ChatTranscriptPage = { generation: 4, watermark: 21, rootCount: 100, offset: 4, before: "before-4", after: "after-4", anchor: "start-4", messages: [{ role: "toolResult", toolCallId: "edit", details: evidence }], subagents: [], runtimeEvents: [] };
	await h.send({ type: "requestTranscriptPage", generation: 18, requestId: 63, before: "older" });
	replies[0]({ page });
	assert.deepEqual(requests, [{ generation: 4, before: "older" }]);
	assert.deepEqual(texts.get("edit"), [evidence]);
	assert.deepEqual(h.posts, [
		{ type: "diffSource", source: { toolCallId: "edit", paths: [evidence.path], revision: 1 } },
		{ type: "transcriptPage", generation: 18, requestId: 63, page: { ...page, generation: 18 } },
	]);
	await h.send({ type: "requestTranscriptPage", generation: 18, requestId: 64, before: "earlier" });
	Object.assign(h.panel, { transcriptGeneration: 19 });
	replies[1]({ page });
	assert.equal(h.posts.length, 2, "the replacement transcript never receives a stale page");
});

test("the live panel sends explicit oldest history to the bound host generation", async () => {
	const h = await harness();
	const transcriptGeneration = 18;
	const hostGeneration = 4;
	const index = new TranscriptPageIndex("host", hostGeneration);
	index.rebuildRoot([{ role: "user", content: "first" }]);
	const page = index.page(0, null, undefined, "oldest");
	const requests: unknown[][] = [];
	Object.assign(h.panel, { transcriptGeneration, hostTranscriptGeneration: hostGeneration });
	Object.assign(h.client, {
		readTranscriptPage(generation: number, before: string | null, done: (reply: { page: ChatTranscriptPage }) => void, anchor?: string, direction?: string) {
			requests.push([generation, before, anchor, direction]);
			done({ page });
		},
	});

	await h.send({ type: "requestTranscriptPage", generation: transcriptGeneration, requestId: 62, before: null, direction: "oldest" });
	assert.deepEqual(requests, [[hostGeneration, null, undefined, "oldest"]]);
	assert.deepEqual(h.posts, [{ type: "transcriptPage", generation: transcriptGeneration, requestId: 62, page: { ...page, generation: transcriptGeneration } }]);
});

test("the stopped panel serves explicit oldest history in the webview generation", async () => {
	const h = await harness();
	const transcriptGeneration = 18;
	const recorded = new TranscriptPageIndex("recorded", 4);
	const messages = Array.from({ length: TRANSCRIPT_PAGE_SIZE + 1 }, (_, i) => ({ role: "user", content: `root ${i}` }));
	recorded.rebuildRoot(messages);
	Object.assign(h.panel, { transcriptGeneration, stoppedTranscript: recorded });
	h.client.connected = false;

	await h.send({ type: "requestTranscriptPage", generation: transcriptGeneration, requestId: 63, before: null, direction: "oldest" });
	assert.equal(h.posts.length, 1);
	const reply = h.posts[0];
	assert.ok(reply.type === "transcriptPage" && reply.page);
	assert.equal(reply.requestId, 63);
	assert.equal(reply.generation, transcriptGeneration);
	assert.equal(reply.page.generation, transcriptGeneration);
	assert.equal(reply.page.supportsOldest, true);
	assert.equal(reply.page.before, null);
	assert.ok(reply.page.after);
	assert.deepEqual(reply.page.messages, messages.slice(0, TRANSCRIPT_PAGE_SIZE));
});

test("a cached stopped page is excerpt-only and clears stale reader cursors", { timeout: 3000 }, async () => {
	const h = await harness();
	const stopped: SessionMeta = { ...h.meta, status: "stopped", ompSessionFile: undefined };
	const host = new TranscriptPageIndex("host");
	host.rebuildRoot(Array.from({ length: TRANSCRIPT_PAGE_SIZE + 1 }, (_, i) => `root ${i}`));
	const cached = host.page(0, null);
	const init = Promise.withResolvers<{ page?: ChatTranscriptPage; excerpt?: true }>();
	Object.assign(h.panel, {
		webviewReady: true,
		connection: { mirror: { current: { transcriptPage: cached } } },
		sessions: { get: () => stopped, queue: () => null, changes: () => [] },
		sendInit(...args: unknown[]) { init.resolve({ page: args.at(-2) as ChatTranscriptPage | undefined, excerpt: args.at(-1) as true | undefined }); },
		post(message: ToWebview) { if (message.type === "error") init.reject(new Error(message.message)); },
	});
	const restore: unknown = Reflect.get(h.panel, "restoreStopped");
	assert.ok(typeof restore === "function");
	Reflect.apply(restore, h.panel, [stopped]);

	const result = await init.promise;
	assert.ok(result.page);
	assert.deepEqual(result.page.messages, cached.messages);
	assert.equal(result.excerpt, true);
	assert.equal(result.page.before, null);
	assert.equal(result.page.after, null);
	assert.equal(result.page.anchor, null);
	assert.equal(result.page.supportsOldest, undefined);
});

test("stopped chat initialization retains usage only for its own conversation", async () => {
	const h = await harness();
	const contextUsage = { tokens: 321, contextWindow: 2048, percent: 15.7 };
	const responseUsage = { coverage: "complete", unavailableFiles: 0, responseCount: 1, missingUsageResponses: 1,
		totals: { input: 20, output: 5, cacheRead: null, cacheWrite: null, cacheReadPercent: null, cacheWritePercent: null, cacheSavingsPercent: null } } as const;
	const usage = { contextUsage, responseUsage };
	const stopped: SessionMeta = { ...h.meta, status: "stopped" };
	Object.assign(h.panel, { diffGeneration: 0, diffQueue: new Map(), inlineDiffSources: new Map(), changesByTool: new Map(), editTexts: new Map(), settingDefaultsCwd: stopped.cwd });
	const sendInit: unknown = Reflect.get(h.panel, "sendInit");
	assert.ok(typeof sendInit === "function");
	const stoppedState = (meta: SessionMeta) => {
		Reflect.apply(sendInit, h.panel, [meta, [], [], null, []]);
		const init = h.posts.findLast(post => post.type === "init");
		assert.ok(init && !init.connected);
		return init.state;
	};
	h.showContext(usage);
	assert.deepEqual(stoppedState(stopped), { sessionId: stopped.ompSessionId, ...usage });
	h.showContext(usage);
	assert.equal(stoppedState({ ...stopped, ompSessionId: "another" }), null);
	assert.deepEqual(stoppedState({ ...stopped, stoppedUsage: usage }), { sessionId: stopped.ompSessionId, ...usage });
});

test("a stopped JSONL transcript restores visible summaries and skill prompts in journal order", { timeout: 3000 }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-stopped-transcript-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "native.jsonl");
	const timestamp = "2026-01-02T03:04:05.000Z";
	const entries = [
		{ type: "session", id: "native", cwd: dir, timestamp },
		{ type: "message", id: "tree-user", parentId: null, timestamp, message: { role: "user", timestamp: Date.parse(timestamp), content: "Old request" } },
		{ type: "compaction", id: "compact", parentId: "tree-user", timestamp, summary: "Saved compaction summary", tokensBefore: 12 },
		{ type: "branch_summary", id: "branch", parentId: "compact", fromId: "tree-user", timestamp, summary: "Saved branch summary" },
		{ type: "custom_message", id: "hidden", parentId: "branch", timestamp, customType: "private-note", content: "Hidden custom message", display: false },
		{ type: "custom_message", id: "skill", parentId: "branch", timestamp, customType: "skill-prompt", content: "Visible skill prompt", display: true },
		...Array.from({ length: TRANSCRIPT_PAGE_SIZE }, (_, index) => ({
			type: "message", id: `tail-${index}`, parentId: "branch", timestamp,
			message: { role: "user", timestamp: Date.parse(timestamp) + index + 1, content: `Tail message ${index}` },
		})),
	];
	fs.writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const h = await harness();
	const stopped: SessionMeta = { ...h.meta, status: "stopped", ompSessionFile: file, ompSessionId: "native" };
	const initialized = Promise.withResolvers<{ page?: ChatTranscriptPage; excerpt?: true }>();
	const bindTranscript: unknown = Reflect.get(h.panel, "bindTranscript");
	assert.ok(typeof bindTranscript === "function");
	Object.assign(h.panel, {
		webviewReady: true, transcriptGeneration: 0,
		connection: { mirror: { current: undefined } },
		sessions: { get: () => stopped, queue: () => null, changes: () => [] },
		sendInit(...args: unknown[]) {
			const page = Reflect.apply(bindTranscript, h.panel, [args.at(-2), false, stopped.ompSessionId]) as ChatTranscriptPage | undefined;
			initialized.resolve({ page, excerpt: args.at(-1) as true | undefined });
		},
		post(message: ToWebview) {
			h.posts.push(message);
			if (message.type === "error") initialized.reject(new Error(message.message));
		},
	});
	const restore: unknown = Reflect.get(h.panel, "restoreStopped");
	assert.ok(typeof restore === "function");
	Reflect.apply(restore, h.panel, [stopped]);
	const initial = await initialized.promise;
	assert.ok(initial.page);
	assert.equal(initial.excerpt, undefined);
	assert.ok(initial.page.before);
	await h.send({ type: "requestTranscriptPage", generation: initial.page.generation, requestId: 71, before: initial.page.before });
	const reply = h.posts.at(-1);
	assert.ok(reply?.type === "transcriptPage" && reply.page);
	assert.deepEqual(reply.page.messages.map(message => (message as Record<string, unknown>).role), ["user", "compactionSummary", "branchSummary", "custom"]);
	assert.deepEqual(reply.page.messages.slice(1).map(message => (message as Record<string, unknown>).pilotTreeEntryId), ["compact", "branch", "skill"]);
	assert.equal(JSON.stringify(reply.page.messages).includes("Hidden custom message"), false);
	assert.equal(reply.page.messages.filter(message => (message as Record<string, unknown>).summary === "Saved compaction summary").length, 1);
	assert.equal(reply.page.messages.filter(message => (message as Record<string, unknown>).summary === "Saved branch summary").length, 1);
});

test("panel discovers only the default role suffix when task and slow share its model", async () => {
	const h = await harness();
	const selector = "plexus/openai-codex/gpt-6.1-sol";
	h.discovery.config = JSON.stringify({ modelRoles: { value: { default: `${selector}:medium`, task: `${selector}:high`, slow: `${selector}:xhigh` } }, defaultThinkingLevel: { value: "low" } });
	h.discovery.models = JSON.stringify({ models: [{ provider: "plexus", id: "openai-codex/gpt-6.1-sol" }] });
	const defaults = await h.discoverDefaults();
	assert.deepEqual(defaults.model, { provider: "plexus", id: "openai-codex/gpt-6.1-sol" });
	assert.equal(defaults.modelThinkingLevel, "medium");
	assert.equal(defaults.thinkingLevel, "low");
	assert.equal(defaults.launchThinkingLevel, undefined);
	assert.deepEqual(h.discovery.calls, [["config", "list", "--json"], ["models", "--json"]]);
});

for (const [args, launcherModel, expectedModel, suffix, explicit] of [
	[[], "test/other", "other", undefined, undefined],
	[["--model=test/other:high"], "test/default:low", "other", "high", undefined],
	[["--model", "test/other:max", "--thinking=low", "--thinking", "high"], undefined, "other", "max", "high"],
	[["--thinking", "auto"], undefined, "default", "medium", "auto"],
	[["--model", "test/literal:max"], undefined, "literal:max", undefined, undefined],
	[["--model", "test/missing:high"], undefined, undefined, undefined, undefined],
] as const) {
	test(`panel launch defaults respect model and thinking overrides: ${args.join(" ") || launcherModel}`, async () => {
		const h = await harness();
		h.discovery.args = [...args];
		h.discovery.launcher = { model: launcherModel };
		h.discovery.config = JSON.stringify({ modelRoles: { value: { default: "test/default:medium", task: "test/other:xhigh" } }, defaultThinkingLevel: { value: "low" } });
		h.discovery.models = JSON.stringify({ models: ["default", "other", "literal:max"].map(id => ({ provider: "test", id })) });
		const defaults = await h.discoverDefaults();
		assert.deepEqual(defaults.model, expectedModel ? { provider: "test", id: expectedModel } : undefined);
		assert.equal(defaults.modelThinkingLevel, suffix);
		assert.equal(defaults.launchThinkingLevel, explicit);
		assert.equal(defaults.thinkingLevel, "low");
	});
}

test("panel leaves role thinking unknown when the default selector is unresolved", async () => {
	const h = await harness();
	h.discovery.config = JSON.stringify({ modelRoles: { value: { default: "unresolved:medium", task: "test/other:high", slow: "test/other:xhigh" } } });
	h.discovery.models = JSON.stringify({ models: [{ provider: "test", id: "other" }] });
	const defaults = await h.discoverDefaults();
	assert.equal(defaults.model, undefined);
	assert.equal(defaults.modelThinkingLevel, undefined);
	assert.equal(defaults.thinkingLevel, undefined);
});

for (const level of ["medium", "auto"] as const) {
	test(`panel forwards validated ${level === "medium" ? "Default medium" : "native Auto"} without guessing reported state`, async () => {
		const h = await harness();
		const message = parseFromWebview({ type: "setThinking", level });
		assert.ok(message);
		await h.send(message);
		assert.deepEqual(h.calls.map(call => call.command), [{ type: "set_thinking_level", level }]);
		assert.equal(h.posts.some(post => post.type === "state"), false);
	});
}

test("rejected Default medium reset reports the error without speculative state", async () => {
	const h = await harness();
	h.setAdmission({ type: "response", success: false, error: "Thinking change rejected" });
	const message = parseFromWebview({ type: "setThinking", level: "medium" });
	assert.ok(message);
	await h.send(message);
	assert.deepEqual(h.calls.map(call => call.command), [{ type: "set_thinking_level", level: "medium" }]);
	assert.ok(h.posts.some(post => post.type === "error" && post.message === "Thinking change rejected"));
	assert.equal(h.posts.some(post => post.type === "state"), false);
});

test("opening model or thinking options refreshes effective state without replacing configured auto", async () => {
	const h = await harness();
	h.state.thinkingLevel = "auto";
	h.setState({ thinkingLevel: "high" });
	await h.send({ type: "getModels" });
	assert.deepEqual(h.calls.map(call => call.command.type), ["get_available_models", "get_available_thinking_levels", "get_state"]);
	const current = h.posts.find(message => message.type === "state");
	assert.ok(current?.type === "state");
	assert.equal(current.state?.thinkingLevel, "auto");
	assert.equal(current.state?.effectiveThinkingLevel, "high");
});

test("model options retain catalogue defaults independently of configured and effective effort", async () => {
	for (const configured of ["auto", "high"]) {
		const h = await harness();
		h.state.thinkingLevel = configured;
		let model = { provider: "new", id: "first", reasoning: true, thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "low" } };
		let effective = "high";
		h.setRpc(command => ({ type: "response", success: true, data: command.type === "get_state" ? { model, thinkingLevel: effective, resolvedThinkingLevel: effective } : command.type === "get_available_models" ? { models: [model] } : { levels: ["low", "high"] } }));
		for (const effort of ["high", "low"]) {
			effective = effort;
			await h.send({ type: "getModels" });
			const current = h.posts.filter(message => message.type === "state").at(-1);
			const options = h.posts.filter(message => message.type === "models").at(-1);
			assert.ok(current?.type === "state" && options?.type === "models");
			assert.equal(current.state?.thinkingLevel, configured);
			assert.equal(current.state?.model?.thinkingDefaultLevel, "low");
			assert.equal(options.models[0]?.thinkingDefaultLevel, "low");
		}
		model = { ...model, id: "second", thinking: { ...model.thinking, defaultLevel: "high" } };
		await h.send({ type: "setModel", provider: model.provider, id: model.id });
		const current = h.posts.filter(message => message.type === "state").at(-1);
		assert.ok(current?.type === "state");
		assert.equal(current.state?.model?.thinkingDefaultLevel, "high");
	}
});

for (const [configured, levels, reset] of [["max", [], true], ["high", ["off", "low"], true], ["high", ["off", "high"], false], ["off", [], false], ["auto", [], false]] as const) {
	test(`model selection ${reset ? "resets unsupported" : "retains valid"} ${configured} with ${levels.join(",") || "no concrete levels"}`, async () => {
		const h = await harness();
		h.state.thinkingLevel = configured;
		const model = { provider: "new", id: "limited", reasoning: true };
		let effective = "low";
		h.setRpc(command => {
			if (command.type === "get_available_models") return { type: "response", success: true, data: { models: [model] } };
			if (command.type === "get_available_thinking_levels") return { type: "response", success: true, data: { levels } };
			if (command.type === "get_state") return { type: "response", success: true, data: { model, thinkingLevel: effective } };
			if (command.type === "set_thinking_level") effective = "medium";
			return { type: "response", success: true };
		});
		await h.send({ type: "setModel", ...model });
		assert.deepEqual(h.calls.filter(call => call.command.type === "set_thinking_level").map(call => call.command.level), reset ? ["auto"] : []);
		const options = h.posts.filter(message => message.type === "models").at(-1);
		assert.ok(options?.type === "models");
		assert.deepEqual(options.levels, levels);
		const current = h.posts.filter(message => message.type === "state").at(-1);
		assert.ok(current?.type === "state");
		assert.equal(current.state?.thinkingLevel, reset ? "auto" : configured);
		assert.equal(current.state?.effectiveThinkingLevel, reset ? "medium" : "low");
	});
}

test("starring a model during compatibility discovery still resets unsupported thinking to auto", async () => {
	const h = await harness();
	h.state.thinkingLevel = "max";
	const model = { provider: "new", id: "limited" };
	const discovering = Promise.withResolvers<void>();
	const selectionLevels = Promise.withResolvers<OmpFrame>();
	let firstLevels = true;
	h.setRpc(command => {
		if (command.type === "get_available_thinking_levels") {
			if (firstLevels) {
				firstLevels = false;
				discovering.resolve();
				return selectionLevels.promise;
			}
			return { type: "response", success: true, data: { levels: ["low"] } };
		}
		return { type: "response", success: true, data: command.type === "get_state" ? { model, thinkingLevel: "low" } : { models: [model] } };
	});
	const change = h.send({ type: "setModel", ...model });
	await discovering.promise;
	await h.send({ type: "starModel", ...model });
	selectionLevels.resolve({ type: "response", success: true, data: { levels: ["low"] } });
	await change;
	assert.deepEqual(h.calls.filter(call => call.command.type === "set_thinking_level").map(call => call.command.level), ["auto"]);
	const current = h.posts.filter(message => message.type === "state").at(-1);
	assert.ok(current?.type === "state");
	assert.equal(current.state?.thinkingLevel, "auto");
	const options = h.posts.filter(message => message.type === "models").at(-1);
	assert.ok(options?.type === "models");
	assert.deepEqual(options.starred, ["new/limited"]);
});

for (const [selectionSucceeds, refreshSucceeds] of [[false, true], [true, true], [true, false]]) {
	test(`an obsolete compatibility ${selectionSucceeds ? "result" : "failure"} cannot replace a newer model refresh ${refreshSucceeds ? "result" : "failure"}`, async () => {
		const h = await harness();
		h.state.thinkingLevel = "max";
		const model = { provider: "new", id: "limited" };
		const discovering = Promise.withResolvers<void>();
		const selection = Promise.withResolvers<OmpFrame>();
		let initial = true;
		h.setRpc(command => {
			if (command.type === "get_available_thinking_levels" && initial) {
				initial = false;
				discovering.resolve();
				return selection.promise;
			}
			if (!refreshSucceeds && !initial && command.type === "get_available_models") return { type: "response", success: false, error: "Provider unavailable" };
			return { type: "response", success: true, data: command.type === "get_state" ? { model } : command.type === "get_available_models" ? { models: [model] } : { levels: ["low"] } };
		});
		const change = h.send({ type: "setModel", ...model });
		await discovering.promise;
		await h.send({ type: "starModel", ...model });
		const beforeSelection = h.posts.slice();
		selection.resolve(selectionSucceeds ? { type: "response", success: true, data: { levels: [refreshSucceeds ? "max" : "low"] } } : { type: "response", success: false, error: "Thinking levels could not be loaded" });
		await change;
		assert.deepEqual(h.calls.filter(call => call.command.type === "set_thinking_level").map(call => call.command.level), ["auto"]);
		if (!refreshSucceeds) {
			assert.ok(beforeSelection.some(message => message.type === "modelsUnavailable" && message.reason === "failed"));
			assert.deepEqual(h.posts, beforeSelection, "An older compatibility result must not publish model options or state after a failed refresh");
			return;
		}
		const options = h.posts.at(-1);
		assert.ok(options?.type === "models");
		assert.deepEqual(options.levels, ["low"]);
		assert.deepEqual(options.starred, ["new/limited"]);
	});
}

test("failed model thinking reset reports the error without claiming auto", async () => {
	const h = await harness();
	h.state.thinkingLevel = "max";
	const model = { provider: "new", id: "limited" };
	h.setRpc(command => ({ type: "response", success: command.type !== "set_thinking_level", error: command.type === "set_thinking_level" ? "Reset rejected" : undefined, data: command.type === "get_state" ? { model, thinkingLevel: "low" } : command.type === "get_available_thinking_levels" ? { levels: [] } : { models: [model] } }));
	await h.send({ type: "setModel", ...model });
	assert.ok(h.posts.some(message => message.type === "error" && message.message === "Reset rejected"));
	assert.equal(h.posts.some(message => message.type === "state" && message.state?.thinkingLevel === "auto"), false);
});

test("stale model option response cannot replace the newly selected model levels", async () => {
	const h = await harness();
	h.state.thinkingLevel = "high";
	const oldLevels = Promise.withResolvers<OmpFrame>();
	let selected = false;
	const model = { provider: "new", id: "limited" };
	h.setRpc(command => {
		if (command.type === "set_model") selected = true;
		if (command.type === "get_available_thinking_levels") return selected ? { type: "response", success: true, data: { levels: ["low"] } } : oldLevels.promise;
		return { type: "response", success: true, data: command.type === "get_state" ? { model, thinkingLevel: "low" } : { models: [model] } };
	});
	const old = h.send({ type: "getModels" });
	await Promise.resolve();
	await h.send({ type: "setModel", ...model });
	oldLevels.resolve({ type: "response", success: true, data: { levels: ["max"] } });
	await old;
	assert.ok(h.posts.filter(message => message.type === "models").every(message => !message.levels.includes("max")));
});

test("model catalogue failure settles separately from a successful empty catalogue and can recover", async () => {
	const h = await harness();
	let catalogue: OmpFrame = { type: "response", success: true, data: { models: [] } };
	h.setRpc(command => command.type === "get_available_models" ? catalogue : { type: "response", success: true, data: {} });
	await h.send({ type: "getModels" });
	const empty = h.posts.at(-1);
	assert.ok(empty?.type === "models");
	assert.deepEqual(empty.models, []);

	catalogue = { type: "response", success: false, error: "Provider unavailable" };
	h.posts.length = 0;
	await h.send({ type: "getModels" });
	assert.deepEqual(h.posts, [{ type: "modelsUnavailable", reason: "failed" }, { type: "error", message: "Provider unavailable" }]);

	catalogue = { type: "response", success: true, data: { models: [{ provider: "test", id: "available" }] } };
	await h.send({ type: "getModels" });
	const loaded = h.posts.at(-1);
	assert.ok(loaded?.type === "models");
	assert.deepEqual(loaded.models.map(({ provider, id }) => [provider, id]), [["test", "available"]]);
});

test("an offline model request settles even if a model change is outstanding", async () => {
	const h = await harness();
	const pending = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => pending.promise);
	const change = h.send({ type: "setModel", provider: "test", id: "available" });
	await Promise.resolve();
	assert.deepEqual(h.posts, [{ type: "modelsUnavailable", reason: "invalidated" }]);

	h.client.connected = false;
	const offline = h.send({ type: "getModels" });
	try {
		await Promise.resolve();
		assert.deepEqual(h.posts.at(-1), { type: "modelsUnavailable", reason: "failed" });
		assert.deepEqual(h.calls.map(call => call.command.type), ["set_model"]);
	} finally {
		pending.resolve({ type: "response", success: false, error: "Connection closed" });
		await Promise.all([change, offline]);
	}
});

test("removing a pending prompt while offline sends nothing", async () => {
	const h = await harness();
	h.client.connected = false;
	await h.send({ type: "removeQueued", text: "continue", queue: "followUp" });
	assert.deepEqual(h.calls, []);
	const warning = h.posts[0];
	assert.ok(warning?.type === "notice" && warning.level === "warning");
	assert.match(warning.text, /No removal request was sent/);
});

test("a lost queue-removal acknowledgement warns of delivery without retrying", async () => {
	const h = await harness();
	const response = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => response.promise);
	const remove = h.send({ type: "removeQueued", text: "continue", queue: "steering" });
	h.client.connected = false;
	response.resolve({ type: "response", success: false, error: "Connection to session host closed" });
	await remove;
	assert.deepEqual(h.calls, [{ command: { type: "remove_queued_message", message: "continue", queue: "steering" }, guard: { sessionId: "native", sessionFile: "/session.jsonl" } }]);
	assert.equal(h.posts.length, 1);
	const warning = h.posts[0];
	assert.ok(warning?.type === "notice" && warning.level === "warning");
	assert.match(warning.text, /Could not confirm removal.*may still be delivered/);
});

test("queue removal distinguishes a removed message from one that is no longer pending", async () => {
	const h = await harness();
	h.setAdmission({ type: "response", success: true, data: { removed: false } });
	await h.send({ type: "removeQueued", text: "already adopted", queue: "steering" });
	const warning = h.posts[0];
	assert.ok(warning?.type === "notice" && warning.level === "warning");
	assert.match(warning.text, /no longer pending/);

	h.setAdmission({ type: "response", success: true, data: { removed: true } });
	await h.send({ type: "removeQueued", text: "still pending", queue: "followUp" });
	assert.deepEqual(h.posts, [warning], "Only authoritative queue events should change the displayed queue.");
});

for (const [delivery, expectedType, behavior] of [["steer", "prompt", "steer"], ["followUp", "prompt", "followUp"], ["interrupt", "abort_and_prompt", undefined]] as const) {
	test(`${delivery} sends one correlated native admission with the image payload intact`, async () => {
		const h = await harness();
		const images = [{ data: "aQ==", mimeType: "image/png", name: "image.png" }];
		await h.send({ type: "prompt", text: "continue", images, delivery, requestId: 7, context });
		assert.deepEqual(h.calls.map(call => call.command.type), ["get_state", expectedType]);
		assert.deepEqual(h.calls[1], { command: { type: expectedType, message: "continue", images: [{ type: "image", data: "aQ==", mimeType: "image/png" }], ...(behavior ? { streamingBehavior: behavior } : {}) }, guard: { sessionId: "native", sessionFile: "/session.jsonl", busy: true } });
		assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 7, accepted: true });
		assert.equal(h.posts.some(message => message.type === "event"), false, "admission is not completion evidence");
	});
}

function attachmentWorkspace(t: TestContext): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-picked-files-"));
	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = path.join(root, "state");
	t.after(() => {
		if (previousHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousHome;
		fs.rmSync(root, { recursive: true, force: true });
	});
	return root;
}

test("a mixed file pick warns about an unsupported path and sends only the valid picks", async t => {
	const root = attachmentWorkspace(t);
	const h = await harness();
	Object.assign(h.panel, { webviewReady: true, composerBound: true });
	h.state.isStreaming = false;
	const validPath = path.join(root, "report.txt");
	const invalidPath = path.join(root, "skip\nreport.txt");
	h.api.pickedFiles = [validPath, invalidPath, path.join(root, "snapshot.png")].map(fsPath => ({ fsPath }));

	await h.send({ type: "pickFiles" });
	assert.ok(h.posts.some(message => message.type === "notice" && message.level === "warning" && message.text.includes("skip\\nreport.txt")));
	assert.ok(!h.posts.some(message => message.type === "insertText"));
	assert.equal(h.calls.length, 0, "picking files should not send the draft");
	const staged = h.posts.find(message => message.type === "attachFiles");
	assert.deepEqual(staged?.files, [{ name: "report.txt", path: validPath, size: 1 }]);
	assert.deepEqual(staged?.images, [{ data: "aQ==", mimeType: "image/png", name: "snapshot.png" }]);

	const prompt = parseFromWebview({ type: "prompt", text: "Review this report.", files: staged?.files, images: staged?.images, requestId: 7, context });
	assert.ok(prompt, "the staged files should pass the send payload validator");
	await h.send(prompt);
	assert.deepEqual(h.calls.at(-1)?.command, {
		type: "prompt",
		message: ["Review this report.", "", "Attached files (read them with your read tool):", `- ${validPath} (1 KB)`].join("\n"),
		images: [{ type: "image", data: "aQ==", mimeType: "image/png" }],
	});
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 7, accepted: true });
});

test("implicit prompts use configured follow-up delivery and explicit actions do not mutate configuration", async () => {
	const h = await harness();
	await h.send({ type: "prompt", text: "plain draft", requestId: 1, context });
	assert.equal(h.calls.at(-1)?.command.streamingBehavior, "followUp");
	await h.send({ type: "prompt", text: "explicit steering", delivery: "steer", requestId: 2, context });
	await h.send({ type: "prompt", text: "next draft", requestId: 3, context });
	assert.equal(h.calls.at(-1)?.command.streamingBehavior, "followUp");
});

test("first Send follows the host's ready policy while the Sessions index still shows startup", async () => {
	const h = await harness();
	h.state.isStreaming = false;
	h.setIndexedMeta({ status: "starting", ompSessionId: undefined, ompSessionFile: undefined, permissionState: { status: "initializing", revision: 0 } });
	await h.send({ type: "prompt", text: "first draft", requestId: 1, context });
	assert.deepEqual(h.calls.at(-1), {
		command: { type: "prompt", message: "first draft" },
		guard: { sessionId: "native", sessionFile: "/session.jsonl" },
	});
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 1, accepted: true });
});

test("Send cannot use a ready Sessions entry when the host has started switching policy", async () => {
	const h = await harness();
	h.setIndexedMeta({});
	h.meta.permissionState = { status: "initializing", revision: 2 };
	await h.send({ type: "prompt", text: "keep this draft", requestId: 2, context });
	assert.deepEqual(h.calls.map(call => call.command.type), ["get_state"]);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 2, accepted: false, message: "Session permission policy is not ready; nothing was sent or changed." });
});

test("native admission rejection remains correlated and never substitutes another delivery", async () => {
	const h = await harness();
	h.setAdmission({ type: "response", success: false, error: "Unsupported abort_and_prompt" });
	await h.send({ type: "prompt", text: "draft", delivery: "interrupt", requestId: 5, context });
	assert.deepEqual(h.calls.map(call => call.command.type), ["get_state", "abort_and_prompt"]);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 5, accepted: false, message: "Unsupported abort_and_prompt" });
});

test("busy actions reject stale conversations, idle state, unavailable policy and command drafts without sending", async () => {
	for (const variant of ["stale", "idle", "policy", "native-session", "snippet"] as const) {
		const h = await harness();
		if (variant === "idle") h.state.isStreaming = false;
		if (variant === "policy") h.meta.permissionState = { status: "initializing", revision: 2 };
		if (variant === "native-session") h.state.sessionId = "another";
		await h.send({ type: "prompt", text: variant === "snippet" ? "/p:snippet" : "draft", delivery: "steer", requestId: 9, context: variant === "stale" ? { ...context, generation: 2 } : context });
		assert.equal(h.calls.every(call => call.command.type === "get_state"), true, variant);
		assert.equal(h.posts.at(-1)?.type, "promptResult");
		assert.equal((h.posts.at(-1) as Extract<ToWebview, { type: "promptResult" }>).accepted, false, variant);
	}
});

const screenshot = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==", mimeType: "image/png", name: "screenshot.png" };
const animation = { data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", mimeType: "image/gif" };
const inlineFile = { name: "trace.bin", mimeType: "application/octet-stream", size: 2, data: "/wA=" };
const emptyFile = { name: "empty.txt", mimeType: "text/plain", size: 0, data: "" };

test("Queue new task captures the same snippet, editor context and mixed attachments as Send", async t => {
	const root = attachmentWorkspace(t);
	const h = await harness({ queueAttachments: true });
	h.meta.cwd = root;
	const dirtyFile = path.join(root, "src.ts");
	fs.writeFileSync(dirtyFile, ["const fromDisk = false;", ""].join("\n"));
	const dirtyText = ["const unsaved = true;"].join("\n");
	h.api.workspace.textDocuments.push({ uri: h.api.Uri.file(dirtyFile), isDirty: true, getText: () => dirtyText });
	const selection = "featureEnabled()";
	const documentLines = [
		"// unsaved editor text",
		`const enabled = ${selection};`,
	];
	Object.assign(h.api.window, {
		activeTextEditor: {
			selections: [{ isEmpty: false }],
			document: {
				uri: { scheme: "untitled", path: "Untitled-1" },
				lineCount: documentLines.length,
				isDirty: true,
				languageId: "typescript",
				getText: (range?: unknown) => range ? selection : documentLines.join("\n"),
			},
		},
	});
	const first = "Review :: inspect; summarize";
	Object.assign(h.panel, { snippets: [{ name: "review", source: "settings", prompt: `${first}\nCheck {{selection}}.` }] });
	const text = "/p:review Include @file and the attachments.";
	const attachments = { images: [screenshot], files: [inlineFile] };

	await h.send({ type: "prompt", text, ...attachments, requestId: 21, context });
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 21, accepted: true });
	const native = h.calls.at(-1)?.command;
	assert.ok(native?.type === "prompt" && typeof native.message === "string");
	assert.deepEqual(native.images, [{ type: "image", data: screenshot.data, mimeType: screenshot.mimeType }]);
	const [instructions, fileReference] = native.message.split("\n\nAttached files (read them with your read tool):\n- ");
	const fileInfo = ` (${inlineFile.name}, ${inlineFile.mimeType}, 1 KB)`;
	assert.ok(fileReference?.endsWith(fileInfo));
	const storedPath = fileReference.slice(0, -fileInfo.length);
	assert.deepEqual(fs.readFileSync(storedPath), Buffer.from(inlineFile.data, "base64"));
	assert.ok(instructions.startsWith(`${first}\nCheck ${selection}.\n\nInclude @file and the attachments.`));
	assert.ok(instructions.includes(documentLines.join("\n")));
	assert.ok(instructions.includes(dirtyText));
	assert.doesNotMatch(instructions, /fromDisk/);
	const notes = instructions.slice(first.length + 1).trimEnd();

	const sendCallCount = h.calls.length;
	await h.send({ type: "prompt", text: `/queue ${text}`, ...attachments, requestId: 22, context });
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 22, accepted: true });

	const task = { op: "add", title: "Review", subtasks: ["inspect", "summarize"], notes, ...attachments };
	assert.deepEqual(h.queueEdits, [{ ops: [task], guard: { sessionId: "native", sessionFile: "/session.jsonl" } }]);
	assert.equal(h.calls.length, sendCallCount);
});

test("queueing a snippet captures both editor mentions before the user switches editors", async t => {
	const h = await harness({ queueAttachments: true });
	const root = attachmentWorkspace(t);
	h.meta.cwd = root;
	h.api.workspace.textDocuments.push({ uri: h.api.Uri.file(path.join(root, "dirty.ts")), isDirty: true, getText: () => "unsaved buffer" });
	function focusEditor(name: string) {
		const selection = `${name}Token`;
		const lines = [`const ${selection} = 1;`, ""];
		Object.assign(h.api.window, { activeTextEditor: {
			selections: [{ isEmpty: false, start: { line: 0 }, end: { line: 0, character: 6 + selection.length } }],
			document: {
				uri: h.api.Uri.file(path.join(root, `${name}.ts`)), languageId: "typescript", lineCount: lines.length,
				getText: (range?: unknown) => range ? selection : lines.join("\n"),
			},
		} });
	}
	Object.assign(h.panel, { snippets: [{ name: "review", source: "settings", prompt: "Check {{selection}} in {{file}}" }] });
	focusEditor("first");
	const submission = h.send({ type: "prompt", text: "/queue /p:review Compare @selection with @file", requestId: 1, context });
	focusEditor("other");
	await submission;

	const task = h.queueEdits[0]?.ops[0];
	assert.ok(task?.op === "add" && task.notes);
	assert.equal(task.title, "Check firstToken in first.ts");
	assert.ok(task.notes.includes("`first.ts:1`"));
	assert.ok(task.notes.includes("const firstToken = 1;"));
	assert.ok(task.notes.includes("unsaved buffer"));
	assert.doesNotMatch(task.notes, /otherToken|other\.ts/);
});

test("a command-looking draft is saved as a task but still runs only through normal Send", async () => {
	const h = await harness();
	const text = "!ping -6 ::1";
	await h.send({ type: "prompt", text: `/queue ${text}`, requestId: 24, context });
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 24, accepted: true });
	await h.send({ type: "prompt", text, delivery: "steer", requestId: 25, context });
	const refusal = h.posts.at(-1);
	assert.ok(refusal?.type === "promptResult" && refusal.requestId === 25 && refusal.accepted === false);
	assert.match(refusal.message ?? "", /command/i);
	assert.deepEqual(h.queueEdits, [{
		ops: [{ op: "add", title: text, subtasks: [], notes: undefined }],
		guard: { sessionId: "native", sessionFile: "/session.jsonl" },
	}]);
	assert.equal(h.calls.length, 0);

	await h.send({ type: "prompt", text, requestId: 26, context });
	assert.deepEqual(h.calls.map(call => call.command), [{ type: "bash", command: "ping -6 ::1" }]);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 26, accepted: true });
});

for (const text of ["!echo 'a  b'", "!printf '%s' 'a\x20\x20\nb'"]) {
	test(`/queue and /task preserve quoted arguments in ${JSON.stringify(text)} when dispatched`, async () => {
		const h = await harness();
		await h.send({ type: "prompt", text: `/task ${text}`, requestId: 1, context });
		await h.send({ type: "prompt", text: `/queue ${text}`, requestId: 2, context });
		const queue = applyQueueOps(emptyQueue(), h.queueEdits.flatMap(edit => edit.ops));
		assert.equal(queue.tasks.length, 2);
		for (const [index, task] of queue.tasks.entries()) {
			assert.deepEqual(task.subtasks, []);
			assert.ok(taskPrompt(task, { index: index + 1, total: 2 }, "queue.json").includes(text));
		}
	});
}

test("Queue new task admits a full-length working draft without truncating its instructions", async () => {
	const h = await harness({ queueAttachments: true });
	const draft = "a".repeat(MAX_NOTES - 1) + "!";
	const prompt = parseFromWebview({ type: "prompt", text: `/queue ${draft}`, requestId: 1, context });
	assert.ok(prompt);
	await h.send(prompt);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 1, accepted: true });
	const queue = prepareQueueEdit("queue.json", emptyQueue(), h.queueEdits[0].ops);
	assert.equal(queue.tasks[0].notes, draft);
});

test("snippet expansion beyond the task notes limit rejects the request without clearing the draft", async () => {
	const h = await harness({ queueAttachments: true });
	Object.assign(h.panel, { snippets: [{ name: "long", source: "settings", prompt: ["Review", "x".repeat(MAX_NOTES)].join("\n") }] });
	const requestId = 27;
	const prompt = parseFromWebview({ type: "prompt", text: "/queue /p:long Keep the final instruction.", files: [inlineFile], draftId: "long-task", attachmentIds: ["trace"], requestId, context });
	assert.ok(prompt);
	await h.send(prompt);
	assert.deepEqual(h.queueEdits, []);
	assert.deepEqual(h.draftEdits, []);
	assert.ok(h.calls.every(call => call.command.type === "get_state"));
	const result = h.posts.at(-1);
	assert.ok(result?.type === "promptResult" && result.requestId === requestId && result.accepted === false);
	assert.match(result.message ?? "", /Task details are too long after expanding context/i);
});

test("a file picked from an earlier task is staged independently of that task's lifetime", async () => {
	const h = await harness({ queueAttachments: true });
	Object.assign(h.panel, { webviewReady: true, composerBound: true });
	const name = `queue.json.file-${"b".repeat(64)}-report.txt`;
	h.api.pickedFiles = [{ fsPath: path.join(sessionDir("earlier"), name) }];
	await h.send({ type: "pickFiles" });
	const staged = h.posts.find(message => message.type === "attachFiles");
	assert.ok(staged);
	await h.send({ type: "prompt", text: "/queue", files: staged.files, requestId: 1, context });
	const op = h.queueEdits[0]?.ops[0];
	assert.ok(op?.op === "add");
	assert.deepEqual(op.files, [{ name, data: "aQ==", size: 1 }]);
});

test("queueing a file preserves long instructions and never acknowledges a truncated draft", async () => {
	const h = await harness({ queueAttachments: true });
	const first = "Instruction ".repeat(50) + "read the report";
	const text = `${first}\nKeep the final section.`;
	await h.send({ type: "prompt", text: `/task ${text}`, files: [inlineFile], requestId: 1, context });
	const op = h.queueEdits[0]?.ops[0];
	assert.ok(op?.op === "add");
	assert.equal(op.notes, text);
	const notes = "a".repeat(20_001);
	await h.send({ type: "prompt", text: `/task Review\n${notes}`, files: [inlineFile], requestId: 2, context });
	const second = h.queueEdits[1]?.ops[0];
	assert.ok(second?.op === "add");
	assert.equal(second.notes, notes);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 2, accepted: true });
});

for (const variant of ["stale context", "unavailable policy"] as const) {
	test(`Queue new task preserves its attached draft when ${variant} prevents admission`, async () => {
		const h = await harness({ queueAttachments: true });
		if (variant === "unavailable policy") h.meta.permissionState = { status: "initializing", revision: 2 };
		const requestId = 9;
		await h.send({ type: "prompt", text: "/queue", files: [inlineFile], draftId: "task-draft", attachmentIds: ["trace"], requestId, context: variant === "stale context" ? { ...context, generation: 2 } : context });
		assert.deepEqual(h.queueEdits, []);
		assert.deepEqual(h.calls, []);
		assert.deepEqual(h.draftEdits, []);
		const result = h.posts.at(-1);
		assert.ok(result?.type === "promptResult" && result.requestId === requestId && result.accepted === false);
	});
}

test("Queue new task keeps selected and inline files and the image until durable admission", { timeout: 3000 }, async () => {
	const h = await harness({ queueAttachments: true });
	Object.assign(h.panel, { webviewReady: true, composerBound: true });
	const reportPath = path.join(os.tmpdir(), "report.txt");
	h.api.pickedFiles = [{ fsPath: reportPath }];
	await h.send({ type: "pickFiles" });
	const staged = h.posts.find(message => message.type === "attachFiles");
	const pickedFile = { name: "report.txt", path: reportPath, size: 1 };
	assert.deepEqual(staged?.files, [pickedFile]);
	assert.equal(h.queueEdits.length, 0, "picking files should not queue the draft");

	const dispatched = Promise.withResolvers<void>();
	const admission = Promise.withResolvers<OmpFrame>();
	h.setQueueAdmission(() => {
		dispatched.resolve();
		return admission.promise;
	});
	const requestId = 10;
	const images = [screenshot];
	const files = [...staged!.files, emptyFile];
	const draftId = "task-draft";
	const attachmentIds = ["screenshot", "report", "empty"];
	const prompt = parseFromWebview({ type: "prompt", text: "/queue Title :: first; second\nnotes", images, files, draftId, attachmentIds, requestId, context });
	assert.ok(prompt);
	const submission = h.send(prompt);
	await Promise.race([dispatched.promise, submission]);
	assert.deepEqual(h.queueEdits, [{ ops: [{ op: "add", title: "Title", subtasks: ["first", "second"], notes: "notes", images, files: [pickedFile, emptyFile] }], guard: { sessionId: "native", sessionFile: "/session.jsonl" } }]);
	assert.deepEqual(h.draftEdits, []);
	assert.equal(h.posts.some(message => message.type === "promptResult"), false);

	const staleRequestId = requestId + 1;
	await h.send({ type: "prompt", text: "/queue", files: [inlineFile], draftId: "stale-draft", attachmentIds: ["trace"], requestId: staleRequestId, context: { ...context, generation: 2 } });
	const pendingResults = h.posts.filter(message => message.type === "promptResult");
	assert.deepEqual(pendingResults.map(result => [result.requestId, result.accepted]), [[staleRequestId, false]]);
	assert.deepEqual(h.draftEdits, []);

	admission.resolve({ type: "response", success: true });
	await submission;
	assert.deepEqual(h.calls, []);
	assert.deepEqual(h.draftEdits, [{ acknowledged: attachmentIds }, { cleared: draftId }]);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId, accepted: true });
});

for (const { text, images, files, title } of [
	{ text: "/queue Review the screenshot", images: [screenshot], title: "Review the screenshot" },
	{ text: "/queue ", images: [screenshot], title: "(see attached image)" },
	{ text: "/task", images: [screenshot, animation], title: "(see attached images)" },
	{ text: "/queue", files: [emptyFile], title: "(see attached file)" },
	{ text: "/queue", files: [inlineFile, emptyFile], title: "(see attached files)" },
	{ text: "/task", images: [screenshot], files: [inlineFile], title: "(see attached images and files)" },
	{ text: "/queue Review the trace and screenshot", images: [screenshot], files: [inlineFile], title: "Review the trace and screenshot" },
]) {
	test(`${JSON.stringify(text)} queues attachments with title ${title} while idle`, async () => {
		const h = await harness({ queueAttachments: true });
		h.state.isStreaming = false;
		const requestId = 11;
		const prompt = parseFromWebview({ type: "prompt", text, ...(images && { images }), ...(files && { files }), requestId, context });
		assert.ok(prompt);
		await h.send(prompt);
		assert.equal(h.queueEdits.length, 1);
		assert.equal(h.queueEdits[0]?.ops.length, 1);
		const op = h.queueEdits[0]?.ops[0];
		assert.ok(op?.op === "add");
		assert.equal(op.title, title);
		if (images) assert.deepEqual(op.images, images);
		if (files) assert.deepEqual(op.files, files);
		assert.deepEqual(h.calls, []);
		assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId, accepted: true });
	});
}

for (const { kind, attachments, attachmentIds } of [
	{ kind: "images", attachments: { images: [screenshot] }, attachmentIds: ["screenshot"] },
	{ kind: "files", attachments: { files: [inlineFile] }, attachmentIds: ["trace"] },
]) {
	test(`an older host refuses queued ${kind} without discarding them or falling back to chat`, async () => {
		const h = await harness();
		const requestId = 13;
		await h.send({ type: "prompt", text: "/task Review this", ...attachments, draftId: "task-draft", attachmentIds, requestId, context });
		assert.equal(h.queueEdits.length, 0);
		assert.ok(h.calls.every(call => call.command.type === "get_state"));
		assert.deepEqual(h.draftEdits, []);
		const result = h.posts.at(-1);
		assert.ok(result?.type === "promptResult" && result.requestId === requestId && result.accepted === false);
		assert.match(result.message ?? "", /\battachments\b/i);
		assert.match(result.message ?? "", /\bhost\b/i);

		await h.send({ type: "prompt", text: "/task Review the report", requestId: requestId + 1, context });
		assert.equal(h.queueEdits.length, 1);
		const op = h.queueEdits[0]?.ops[0];
		assert.ok(op?.op === "add");
		assert.equal(op.title, "Review the report");
		assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: requestId + 1, accepted: true });
	});
}

test("failed mixed task admission keeps the draft and reports the durable queue error", async () => {
	const h = await harness({ queueAttachments: true });
	h.setQueueAdmission(() => ({ type: "response", success: false, error: "Queue storage unavailable" }));
	const requestId = 14;
	await h.send({ type: "prompt", text: "/queue Review the trace and screenshot", images: [screenshot], files: [inlineFile], draftId: "task-draft", attachmentIds: ["screenshot", "trace"], requestId, context });
	assert.equal(h.queueEdits.length, 1);
	assert.ok(h.calls.every(call => call.command.type === "get_state"));
	assert.deepEqual(h.draftEdits, []);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId, accepted: false, message: "Queue storage unavailable" });
});

for (const [index, command, mode] of [[0, "set_steering_mode", "all"], [1, "set_follow_up_mode", "all"], [2, "set_interrupt_mode", "immediate"]] as const) {
	test(`Delivery settings ${command} reads native session values and never mutates the draft`, async () => {
		const h = await harness();
		const pickers: unknown[][] = [];
		h.api.window.showQuickPick = async items => { pickers.push(items); return items[pickers.length === 1 ? index : 0]; };
		await h.send({ type: "deliverySettings", context });
		assert.equal(pickers.length, 2);
		assert.deepEqual(h.calls.map(call => call.command.type), ["get_state", "get_state", "get_state", command]);
		assert.deepEqual(h.calls.at(-1)?.command, { type: command, mode });
		assert.equal(h.posts.some(message => ["promptResult", "clearComposerIf", "insertText"].includes(message.type)), false);
	});
}

test("Delivery settings cancellation and Plan restrictions never write settings", async () => {
	for (const plan of [false, true]) {
		const h = await harness();
		if (plan) h.meta.permissionMode = "plan";
		await h.send({ type: "deliverySettings", context });
		assert.deepEqual(h.calls.map(call => call.command.type), ["get_state"]);
		if (plan) assert.match((h.posts.at(-1) as Extract<ToWebview, { type: "error" }>).message, /Plan/);
	}
});

test("Delivery settings revalidates busy state and native setting changes after picker handoff", async () => {
	for (const change of ["idle", "setting", "plan"] as const) {
		const h = await harness();
		let picked = 0;
		h.api.window.showQuickPick = async items => {
			picked++;
			if (picked === 2) {
				if (change === "idle") h.state.isStreaming = false;
				if (change === "setting") h.state.steeringMode = "one-at-a-time";
				if (change === "plan") h.meta.permissionMode = "plan";
			}
			return items[0];
		};
		await h.send({ type: "deliverySettings", context });
		assert.equal(h.calls.every(call => call.command.type === "get_state"), true, change);
		assert.equal(h.posts.at(-1)?.type, "error", change);
	}
});

test("unselected disk attachments reject before native admission", async () => {
	const h = await harness();
	await h.send({ type: "prompt", text: "message", files: [{ name: "private.txt", path: "/private.txt" }], delivery: "followUp", requestId: 12, context });
	assert.deepEqual(h.calls.map(call => call.command.type), ["get_state"]);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 12, accepted: false, message: "Attachment was not selected in this chat." });
});

test("a forged disk path rejects the entire attached task before admission", async () => {
	const h = await harness({ queueAttachments: true });
	const requestId = 15;
	const files = [{ name: "private.txt", path: "/private.txt" }];
	const prompt = parseFromWebview({ type: "prompt", text: "/queue", images: [screenshot], files, draftId: "task-draft", attachmentIds: ["screenshot", "private"], requestId, context });
	assert.ok(prompt);
	await h.send(prompt);
	assert.deepEqual(h.queueEdits, []);
	assert.ok(h.calls.every(call => call.command.type === "get_state"));
	assert.deepEqual(h.draftEdits, []);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId, accepted: false, message: "Attachment was not selected in this chat." });
});

test("Stop correlates request acknowledgement without creating interruption outcome evidence", async () => {
	const h = await harness();
	await h.send({ type: "abort", requestId: 13, context });
	assert.deepEqual(h.calls.map(call => call.command.type), ["abort"]);
	assert.deepEqual(h.posts, [{ type: "abortResult", requestId: 13, accepted: true }]);
});

test("Context menu and slash compact share one admission before progress and release it after refusal", async () => {
	const h = await harness();
	h.showContext({ isCompacting: false });
	const result = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => result.promise);
	const first = h.send({ type: "command", name: "compact", contextGeneration: context.generation });
	assert.equal(h.contextActions().compactPending, true);
	await h.send({ type: "prompt", text: "/compact", requestId: 14, context });
	assert.deepEqual(h.calls, [{ command: { type: "compact" }, guard: { sessionId: h.meta.ompSessionId, sessionFile: h.meta.ompSessionFile } }]);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 14, accepted: false, message: "Compaction is already in progress." });
	result.resolve({ type: "response", success: false, error: "Not enough history" });
	await first;
	assert.equal(h.contextActions().compactPending, false);
	assert.ok(h.posts.some(post => post.type === "error" && post.message === "Not enough history"));
	h.setRpc(() => ({ type: "response", success: true }));
	await h.send({ type: "prompt", text: "/compact", requestId: 15, context });
	assert.deepEqual(h.calls.map(call => call.command.type), ["compact", "compact"]);
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 15, accepted: true });
});

test("Context actions reject unavailable or read-only conversations and do not guess an unset toggle", async () => {
	const h = await harness();
	const manual = { type: "command", name: "compact", contextGeneration: context.generation } as const;
	const auto = { ...manual, name: "toggleAutoCompact" } as const;
	h.showContext({ isCompacting: true });
	assert.equal(h.contextActions().compacting, true);
	assert.equal(h.contextActions().autoCompactionEnabled, undefined);
	await h.send(manual);
	await h.send(auto);
	for (const mode of ["plan", "stopped"] as const) {
		h.showContext({ autoCompactionEnabled: true }, mode === "plan" ? { ...h.meta, permissionMode: "plan" } : { ...h.meta, status: "stopped" });
		assert.equal(h.contextActions().writable, false, mode);
		await h.send(manual);
		await h.send(auto);
	}
	assert.deepEqual(h.calls, []);
});

test("an older host without Context action guards remains readable and rejects Context mutations", async () => {
	const h = await harness();
	h.showContext({ autoCompactionEnabled: true }, h.meta, false);
	assert.equal(h.contextActions().writable, false);
	assert.equal(h.contextActions().hostUpgradeRequired, true);
	assert.equal(h.contextActions().autoCompactionEnabled, true);
	for (const name of ["compact", "toggleAutoCompact"] as const) {
		await h.send({ type: "command", name, contextGeneration: context.generation });
		const report = h.posts.at(-1);
		assert.match(report?.type === "error" ? report.message : report?.type === "notice" ? report.text : "", /Upgrade Session Host/);
	}
	for (const text of ["/compact", "/compact snapcompact", "/compact:snapcompact"]) {
		await h.send({ type: "prompt", text, requestId: 17, context });
		const result = h.posts.at(-1);
		assert.ok(result?.type === "promptResult" && !result.accepted);
		assert.match(result.message ?? "", /Upgrade Session Host/);
	}
	assert.equal(h.calls.length, 0);
	await h.send({ type: "prompt", text: "ordinary chat", requestId: 18, context });
	assert.ok(h.calls.some(({ command }) => command.type === "prompt" && command.message === "ordinary chat"));
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId: 18, accepted: true });
});

test("Context toggle waits for native confirmation, retains state on refusal, and drops duplicate setters", async () => {
	const h = await harness();
	h.showContext({ autoCompactionEnabled: true });
	const action = { type: "command", name: "toggleAutoCompact", contextGeneration: context.generation } as const;
	const result = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => result.promise);
	const pending = h.send(action);
	assert.equal(h.contextActions().autoCompactionPending, true);
	assert.equal(h.contextActions().autoCompactionEnabled, true);
	await h.send(action);
	assert.deepEqual(h.calls.map(call => call.command), [{ type: "set_auto_compaction", enabled: false }]);
	result.resolve({ type: "response", success: false, error: "Auto-compaction override refused" });
	await pending;
	assert.equal(h.contextActions().autoCompactionPending, false);
	assert.equal(h.contextActions().autoCompactionEnabled, true);
	assert.ok(h.posts.some(post => post.type === "notice" && post.level === "error" && post.text === "Auto-compaction override refused"));
	h.setRpc(() => {
		h.receive({ t: "state", state: { sessionId: h.meta.ompSessionId, autoCompactionEnabled: false } });
		return { type: "response", success: true, data: { enabled: false } };
	});
	await h.send(action);
	assert.deepEqual(h.calls.map(call => call.command.type), ["set_auto_compaction", "set_auto_compaction"]);
	assert.equal(h.contextActions().autoCompactionEnabled, false);
	assert.ok(h.posts.some(post => post.type === "notice" && post.level === "info" && post.text === "Auto-compaction off."));
});

test("Context disconnect and replacement drop stale actions without settling the next conversation's toggle", async () => {
	const h = await harness();
	h.showContext({ autoCompactionEnabled: true });
	const action = { type: "command", name: "toggleAutoCompact", contextGeneration: context.generation } as const;
	const old = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => old.promise);
	const oldAction = h.send(action);
	h.disconnect();
	assert.equal(h.contextActions().autoCompactionPending, false);
	assert.equal(h.contextActions().writable, false);
	const offlineGeneration = h.contextActions().generation;
	await h.send({ ...action, contextGeneration: offlineGeneration });
	await h.send({ ...action, name: "compact", contextGeneration: offlineGeneration });
	assert.equal(h.calls.length, 1);
	h.client.connected = true;
	const next = { ...h.meta, ompSessionId: "next-native", ompSessionFile: "/next.jsonl" };
	h.showContext({ autoCompactionEnabled: false }, next);
	await h.send(action);
	assert.equal(h.calls.length, 1);
	const successor = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => successor.promise);
	const nextAction = h.send({ ...action, contextGeneration: h.contextActions().generation });
	assert.deepEqual(h.calls.at(-1), { command: { type: "set_auto_compaction", enabled: true }, guard: { sessionId: next.ompSessionId, sessionFile: next.ompSessionFile, expectedAutoCompactionEnabled: false } });
	old.resolve({ type: "response", success: true });
	await oldAction;
	assert.equal(h.calls.length, 2, "Late setter acknowledgement must not query or mutate the new conversation");
	assert.equal(h.contextActions().autoCompactionPending, true);
	assert.equal(h.contextActions().autoCompactionEnabled, false);
	successor.resolve({ type: "response", success: false, error: "Not applied" });
	await nextAction;
	assert.equal(h.contextActions().autoCompactionPending, false);
});

test("a same-conversation transcript reset does not invalidate the pending slash compaction draft", async () => {
	const h = await harness();
	h.showContext({ isCompacting: false });
	const result = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => result.promise);
	const requestId = 19;
	const submission = h.send({ type: "prompt", text: "/compact", requestId, context });
	assert.equal(h.calls.at(-1)?.command.type, "compact");
	h.replaceContext(h.meta, { isCompacting: false });
	assert.ok(h.posts.some(post => post.type === "reset" && post.conversationId === h.meta.ompSessionId));
	const refresh = h.posts.findLast(post => post.type === "composerContext");
	assert.ok(refresh);
	assert.notEqual(refresh.context.generation, context.generation, "Other actions must still invalidate on reset");
	assert.equal(refresh.retainPromptId, requestId);
	result.resolve({ type: "response", success: true });
	await submission;
	assert.deepEqual(h.posts.at(-1), { type: "promptResult", requestId, accepted: true });
});

test("Context transcript replacement discards the old slash outcome and keeps the successor's compaction pending", async () => {
	const h = await harness();
	h.showContext({ isCompacting: false });
	const first = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => first.promise);
	const old = h.send({ type: "prompt", text: "/compact", requestId: 16, context });
	assert.equal(h.contextActions().compactPending, true);
	const successor = { ...h.meta, ompSessionId: "successor-native", ompSessionFile: "/successor.jsonl" };
	h.replaceContext(successor, { isCompacting: false });
	const nextComposer = h.posts.findLast(post => post.type === "composerContext");
	assert.ok(nextComposer);
	assert.notDeepEqual(nextComposer.context, context);
	assert.equal(nextComposer.retainPromptId, undefined);
	assert.equal(h.contextActions().compactPending, false);
	const latest = Promise.withResolvers<OmpFrame>();
	h.setRpc(() => latest.promise);
	const next = h.send({ type: "command", name: "compact", contextGeneration: h.contextActions().generation });
	assert.deepEqual(h.calls.at(-1), { command: { type: "compact" }, guard: { sessionId: successor.ompSessionId, sessionFile: successor.ompSessionFile } });
	first.resolve({ type: "response", success: false, error: "Old conversation refusal" });
	await old;
	assert.equal(h.contextActions().compactPending, true);
	assert.ok(!h.posts.some(post => post.type === "promptResult" && post.requestId === 16));
	assert.ok(!h.posts.some(post => post.type === "error" && post.message === "Old conversation refusal"));
	latest.resolve({ type: "response", success: true });
	await next;
	assert.equal(h.contextActions().compactPending, false);
});

