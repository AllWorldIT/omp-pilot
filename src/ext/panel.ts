// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import * as vscode from "vscode";
import { attachedFilesPrompt, attachmentBasename } from "../shared/attached-files";
import { INLINE_DIFF_TEXT_LIMIT, inlineDiffTexts } from "../shared/diff";
import { parseModels, resolveModelSelector } from "../shared/models";
import { archivedTranscriptPath, locateTranscript } from "../shared/omp-paths";
import { planCommandProblem } from "../shared/native-policy";
import { isNativeSharePrompt } from "../shared/native-share";
import { PLAN_PROMPT_PREFIX, permissionModeInArgs, permissionModeOf } from "../shared/permissions";
import type { ChatTranscriptPage, FileChange, HostToClient, OmpFrame, SessionMeta, TaskQueue } from "../shared/protocol";
import { DIALOG_METHODS, EMPTY_BLOB, blobPath, isManualCompactionPrompt, needsExtendedQueue, sessionDir } from "../shared/protocol";
import { fitsTaskTitle, isQueueAttachmentPath, MAX_NOTES, MAX_SUBTASKS, MAX_TITLE, QUEUE_INPUT_UPGRADE } from "../shared/queue";
import { loadRecordedSubagents } from "../shared/recorded-subagents";
import { newSessionLaunch, readFlags } from "../shared/session-config";
import { parseConfigList, runOmp } from "../shared/session-discovery";
import { type PromptSnippet, expandPlaceholders, matchSnippetCommand } from "../shared/snippets";
import { TranscriptPageIndex } from "../shared/transcript-page";
import { parseTranscriptLine, scanLines } from "../shared/transcript-files";
import type { ChatSettingDefaults, ComposerContext, ContextActionsState, DiffsByPath, FileAttachment, FromWebview, ImageAttachment, InlineDiffSource, ModelOption, PanelCommand, SlashCommand, SlimState, ToolEvidenceSettings, ToWebview, TranscriptReceipt, WebviewEventBatch } from "../shared/webview";
import { CONTEXT_HOST_UPGRADE } from "../shared/webview";
import { modelDefaultThinkingLevel, THINKING_LEVELS } from "../shared/thinking";
import { expandContextMentions, placeholderValues } from "./chat-context";
import type { HostClient } from "./client";
import { type DialogSurface, type SessionConnection } from "./dialogs";
import { LifecycleLog } from "./lifecycle-log";
import { boundedString, integer, messageId, messageRecord, parseFromWebview, WEBVIEW_LIMITS } from "../shared/webview-message";
import { prepareDirtyContext } from "./dirty-context";
import { Checkpoints } from "./checkpoints";
import { type CommandContext, type ContextActionRequest, LOCAL_COMMANDS, confirmSessionShare, handleComposerInput, runSessionAction } from "./commands";
import { readLauncherSettings, readRawMeta, setSessionPermissionMode } from "../shared/launch";
import { parseTaskInput } from "./tasks";
import { chatSymbolInfo, openChatSymbol } from "./bridge";
import { type SnapshotProvider, openFile, openTextDiff, openToolDiff } from "./diff";
import { openLink } from "./links";
import { pickSessionFiles } from "./file-picker";
import { canReplacePanelMessage } from "./panel-outbox";
import type { SessionManager } from "./sessions";
import { resolveOmpPath } from "./sessions";
import { loadSnippets, promptsDir, snippetCommands } from "./prompt-snippets";
import { slimFrame, slimMessage, slimRunningTool } from "./slim";
import { chatPage } from "./views/chat-page";

const STARRED_MODELS_KEY = "ompPilot.starredModels";

export const VIEW_TYPE = "ompPilot.chat";

/** Where a chat renders: an editor tab or the side bar view. */
export interface ChatSurface {
	readonly webview: vscode.Webview;
	readonly visible: boolean;
	/** Editor column of the chat (undefined in the side bar: files open in the active column). */
	readonly viewColumn: vscode.ViewColumn | undefined;
	title: string;
	reveal(): void;
	readonly onDidDispose: vscode.Event<void>;
	readonly onDidChangeVisibility: vscode.Event<unknown>;
	/** Called when the controller is done: editor tabs close, the side bar view stays. */
	release(): void;
	/** Per-session chrome: tab icon (editor tabs) or a header mark (side bar). */
	decorate(d: ChatDecoration | undefined): void;
}

/** Session chrome supplied by a feature module (Organize: the session's color). */
export interface ChatDecoration {
	/** Editor tab icon. */
	icon?: vscode.Uri;
	/** Short prefix of the side bar header (e.g. a colored emoji dot). */
	mark?: string;
}

let chatDecorator: (sessionId: string) => ChatDecoration | undefined = () => undefined;
const decorationEmitter = new vscode.EventEmitter<void>();

/** Installs the decoration source of all chats; call again (same function is fine) when its answers change. */
export function setChatDecorator(fn: (sessionId: string) => ChatDecoration | undefined): void {
	chatDecorator = fn;
	decorationEmitter.fire();
}

export function panelSurface(panel: vscode.WebviewPanel, icon: vscode.Uri): ChatSurface {
	panel.iconPath = icon;
	let shown = icon.toString();
	return {
		get webview() {
			return panel.webview;
		},
		get visible() {
			return panel.visible;
		},
		get viewColumn() {
			return panel.viewColumn;
		},
		get title() {
			return panel.title;
		},
		set title(t: string) {
			panel.title = t;
		},
		reveal: () => panel.reveal(undefined, false),
		onDidDispose: panel.onDidDispose,
		onDidChangeVisibility: panel.onDidChangeViewState,
		release: () => panel.dispose(),
		decorate: d => {
			const next = d?.icon ?? icon;
			if (next.toString() === shown) return;
			shown = next.toString();
			panel.iconPath = next;
		},
	};
}

export function viewSurface(view: vscode.WebviewView, release: () => void): ChatSurface {
	let base = "";
	let mark = "";
	return {
		get webview() {
			return view.webview;
		},
		get visible() {
			return view.visible;
		},
		viewColumn: undefined,
		get title() {
			return base;
		},
		set title(t: string) {
			base = t;
			view.description = mark + t;
		},
		reveal: () => view.show(false),
		onDidDispose: view.onDidDispose,
		onDidChangeVisibility: view.onDidChangeVisibility,
		release,
		decorate: d => {
			const next = d?.mark ? `${d.mark} ` : "";
			if (next === mark) return;
			mark = next;
			view.description = mark + base;
		},
	};
}

const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

function rec(v: unknown): Record<string, unknown> | undefined {
	// JSON objects from omp frames; arrays/primitives excluded.
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Disk is only a source for an explicitly stopped, read-only session. */
async function readTranscript(file: string | undefined): Promise<unknown[] | undefined> {
	if (!file) return;
	const read = async (candidate: string): Promise<unknown[]> => {
		const messages: unknown[] = [];
		await scanLines(candidate, 0, line => {
			const entry = parseTranscriptLine(line);
			if (!entry) return;
			let message: Record<string, unknown> | undefined;
			if (entry.type === "message") {
				message = rec(entry.message);
				if (message?.role === "custom" && message.display === false) return;
			} else {
				const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : undefined;
				if (entry.type === "compaction" && typeof entry.summary === "string") {
					message = { role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore, timestamp };
				} else if (entry.type === "branch_summary" && typeof entry.summary === "string") {
					message = { role: "branchSummary", summary: entry.summary, fromId: entry.fromId, timestamp };
				} else if (entry.type === "custom_message" && entry.customType === "skill-prompt" && entry.display === true &&
					(typeof entry.content === "string" || Array.isArray(entry.content))) {
					message = { role: "custom", customType: entry.customType, content: entry.content, display: true, details: entry.details, attribution: entry.attribution, timestamp };
				}
			}
			if (message) {
				if (typeof entry.id === "string") message.pilotTreeEntryId = entry.id;
				messages.push(message);
			}
		});
		return messages;
	};
	try {
		return await read(file);
	} catch {
		const archived = archivedTranscriptPath(file);
		if (archived) return read(archived).catch(() => undefined);
	}
}

const INLINE_FILES = 12;
const INLINE_QUEUE = 32;
const WEBVIEW_EVENT_BATCH = 512;
type DiffRequest = Extract<FromWebview, { type: "requestDiff" }>;
type TranscriptPageRequest = Extract<FromWebview, { type: "requestTranscriptPage" }>;
type EditText = { path: string; oldText: string; newText: string };
type ComposerAction = Extract<ToWebview, { type: "insertText" | "focusComposer" }>;
type ContextAction = "compact" | "toggleAutoCompact";

function mergeCommands(server: SlashCommand[], snippets: PromptSnippet[]): SlashCommand[] {
	const available = server.filter(c => c.name.toLowerCase() !== "export" && c.name !== "fork");
	const names = new Set(available.map(c => c.name));
	return [...available, ...LOCAL_COMMANDS.filter(c => !names.has(c.name)), ...snippetCommands(snippets)];
}

const COMMAND_PREFIX = /^\s*[/!$]/;

function taskFields(message: string) {
	const newline = message.indexOf("\n");
	const first = newline < 0 ? message : message.slice(0, newline).trimEnd();
	// Command arguments can contain literal :: (for example an IPv6 address).
	const literal = COMMAND_PREFIX.test(first) || first.startsWith("::");
	const { title, subtasks } = literal ? { title: first, subtasks: [] } : parseTaskInput(first);
	// Display fields collapse whitespace, and dispatch separates the title from the details with a blank line.
	const keepFirst = literal ? !fitsTaskTitle(message)
		: !fitsTaskTitle(title) || subtasks.length > MAX_SUBTASKS || !subtasks.every(fitsTaskTitle);
	let notes = "";
	if (keepFirst) notes = message.trimEnd();
	else if (newline >= 0) notes = message.slice(newline + 1).replace(/^\r?\n/, "").trimEnd();
	if (notes.length > MAX_NOTES) throw new Error("Task details are too long after expanding context. Split the draft or attach long text as a file.");
	return {
		title: title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title,
		subtasks: keepFirst ? [] : subtasks,
		notes: notes || undefined,
	};
}

export class ChatPanel implements vscode.Disposable {
	private static filePicker: { panel: ChatPanel; source: vscode.CancellationTokenSource } | undefined;
	private get client(): HostClient | undefined { return this.connection.client; }
	private readonly dialogSurface: DialogSurface;
	private readonly subs: vscode.Disposable[] = [];
	private webviewReady = false;
	private chatFocused = false;
	private composerBound = false;
	private deferredComposerActions: ComposerAction[] | undefined;
	private followOutputId: string | undefined;
	private get snapshot(): Extract<HostToClient, { t: "snapshot" }> | undefined { return this.connection.mirror.current; }
	private state: SlimState | null = null;
	private contextHostReady = false;
	private contextOperations?: Partial<Record<ContextAction, { promptId?: number }>>;
	private lastContextActions?: ContextActionsState;
	private serverCommands: SlashCommand[] = [];
	private settingDefaults: ChatSettingDefaults = {};
	private settingDefaultsCwd: string | undefined;
	private settingDefaultsLoad: Promise<void> | undefined;
	private settingDefaultsRefreshPending = false;
	/** Prompt snippets offered as `/p:<name>` (settings + the session folder's .omp/prompts). */
	private snippets: PromptSnippet[] = [];
	private changes: FileChange[] = [];
	private readonly pickedAttachments = new Set<string>();
	/** Full edit details (with oldText/newText) by toolCallId, for diffs of history the host did not snapshot. */
	private readonly editTexts = new Map<string, EditText[]>();
	private readonly changesByTool = new Map<string, FileChange>();
	private readonly inlineDiffSources = new Map<string, InlineDiffSource>();
	private readonly diffQueue = new Map<string, DiffRequest>();
	private activeDiff: DiffRequest | undefined;
	private diffGeneration = 0;
	private diffRevision = 0;
	private authoritativeTranscript = false;
	private stoppedRestore: object | undefined;
	private stoppedMeta: SessionMeta | undefined;
	private stoppedTranscript: TranscriptPageIndex | undefined;
	private transcriptGeneration = 0;
	private scaleGeneration = 0;
	private transcriptConversation: string | undefined;
	private hostTranscriptGeneration: number | undefined;
	private transcriptAnchor: string | undefined;
	private pendingTranscriptHead: object | undefined;
	private outbox: (ToWebview | undefined)[] = [];
	private outboxIndex = 0;
	/** Notices to show once the host replaces the transcript (fork / new / switch). */
	private readonly afterReset: ToWebview[] = [];
	private resetGeneration = 0;
	private composerGeneration = 0;
	private webviewInstance = {};
	private modelOptionsGeneration = 0;
	private publishedModelOptions:
		| { request: number; ready: true; model: SlimState["model"]; levels: string[] }
		| { request: number; ready: false }
		| undefined;
	private modelChangeGeneration = 0;
	private modelChange: Promise<void> = Promise.resolve();
	private modelStateGeneration = 0;
	private flushTimer: NodeJS.Timeout | undefined;
	private disposed = false;
	private lastClient: HostClient | undefined;
	private lastStatus: SessionMeta["status"] | undefined;
	private readonly lifecycle: LifecycleLog;
	private eventReceipt = 0;
	private pendingEventBatch: { receipt: number; logged: boolean; postedAt?: number; receivedAt?: number; appliedAt?: number } | undefined;
	private readonly scaleSurface = {
		visible: () => this.surface.visible,
		stats: () => {
			const batch = this.pendingEventBatch;
			const now = Date.now();
			const age = (at: number | undefined) => at === undefined ? undefined : Math.max(0, now - at);
			return { generation: this.scaleGeneration, outboxDepth: this.outbox.length - this.outboxIndex,
				inFlightBatches: Number(!!batch), pendingBatchReceipt: batch?.receipt,
				pendingBatchPostedMs: age(batch?.postedAt), pendingBatchReceivedMs: age(batch?.receivedAt),
				pendingBatchAppliedMs: age(batch?.appliedAt), editEntries: this.editTexts.size,
				diffEntries: this.inlineDiffSources.size, pendingDiffs: this.diffQueue.size,
				pageEntries: this.stoppedTranscript?.rowCount, outboxSlots: this.outbox.length,
				changeEntries: this.changesByTool.size, pickedAttachments: this.pickedAttachments.size,
				afterReset: this.afterReset.length, activeDiffs: Number(this.activeDiff !== undefined),
				pendingTranscriptHead: Number(this.pendingTranscriptHead !== undefined),
				serverCommands: this.serverCommands.length, promptSnippets: this.snippets.length,
			};
		},
		request: (id: number) => this.webviewReady ? this.postDiagnostic({ type: "scaleSample", id }) : Promise.resolve(false),
	};
	private readonly disposeEmitter = new vscode.EventEmitter<void>();
	readonly onDidDispose = this.disposeEmitter.event;
	private readonly focusEmitter = new vscode.EventEmitter<void>();
	readonly onDidFocus = this.focusEmitter.event;
	private readonly checkpoints: Checkpoints;

	constructor(
		readonly sessionId: string,
		readonly surface: ChatSurface,
		private readonly sessions: SessionManager,
		private readonly snapshots: SnapshotProvider,
		private readonly extensionUri: vscode.Uri,
		private readonly globalState: vscode.Memento,
		private readonly connection: SessionConnection,
		pilotLog: vscode.LogOutputChannel,
		private readonly openFork: (parent: SessionMeta) => Promise<void>,
	) {
		this.lifecycle = new LifecycleLog(pilotLog, sessionId, "chat");
		surface.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(extensionUri, "out"), vscode.Uri.joinPath(extensionUri, "docs", "images")],
		};
		this.dialogSurface = {
			available: () => !this.disposed && this.webviewReady && this.surface.visible,
			assign: requests => this.post({ type: "dialogs", requests }),
		};
		const panel = this;
		this.checkpoints = new Checkpoints({
			sessionId,
			get client() {
				return panel.client;
			},
			get filesDisabled() { return panel.meta?.reviewRestore === true; },
			get state() {
				return panel.state;
			},
			get changes() {
				return panel.changes;
			},
			get resetGeneration() {
				return panel.resetGeneration;
			},
			transcript: () => this.transcriptMessages(),
			findUserEntry: text => this.findUserEntry(text),
			insertText: text => this.insertText(text),
			post: msg => this.post(msg),
			postAfterReset: (msg, generation) => {
				if (generation !== undefined && this.resetGeneration > generation) this.post(msg);
				else this.afterReset.push(msg);
			},
		});
		surface.webview.html = chatPage(surface.webview, extensionUri, sessions.version);
		this.subs.push(
			connection.draft.onDidChange(({ source, message }) => {
				if (this.composerBound && source !== surface.webview) this.post(message);
			}),
			surface.webview.onDidReceiveMessage((raw: unknown) => {
				try {
					const message = parseFromWebview(raw);
					if (message) void this.onWebviewMessage(message).catch(error => this.post({ type: "error", message: `Action failed: ${error instanceof Error ? error.message : String(error)}` }));
					else if (messageRecord(raw) && (raw.type === "saveDraft" || raw.type === "saveDraftAttachments")) this.post({ type: "notice", level: "warning", text: "The draft or its attachments could not be saved. Keep a copy before closing this chat." });
					else if (messageRecord(raw) && (raw.type === "prompt" || raw.type === "abort") && integer(raw.requestId)) this.post({ type: raw.type === "prompt" ? "promptResult" : "abortResult", requestId: raw.requestId, accepted: false, message: "Invalid action payload; draft and attachments were not sent." });
					else if (messageRecord(raw) && raw.type === "uiResponse" && messageRecord(raw.res) && messageId(raw.res.id)) {
						this.post({ type: "uiRejected", id: raw.res.id, message: "Invalid or oversized dialog answer; review it and try again." });
					}
				} catch (error) { this.post({ type: "error", message: `Invalid action: ${error instanceof Error ? error.message : String(error)}` }); }
			}),
			pilotLog.onDidChangeLogLevel(() => { if (this.webviewReady) void this.postDiagnostic({ type: "eventDiagnostics", enabled: this.lifecycle.debugEnabled }); }),
			surface.onDidChangeVisibility(() => {
				if (!surface.visible) this.chatFocused = false;
				if (surface.visible && this.webviewReady) {
					this.connection.scale?.surfaceRevealed(this.scaleSurface);
					void this.postDiagnostic({ type: "eventDiagnostics", enabled: this.lifecycle.debugEnabled });
				}
				this.connection.dialogs.refresh();
			}),
			surface.onDidDispose(() => this.dispose(false)),
			sessions.onDidChange(() => this.onSessionsChanged()),
			decorationEmitter.event(() => this.updateTitle()),
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration("ompPilot.chat.snippets")) this.reloadSnippets();
				if (e.affectsConfiguration("ompPilot.chat.toolCardsCollapsed") || e.affectsConfiguration("ompPilot.chat.read") || e.affectsConfiguration("ompPilot.chat.evidence") || e.affectsConfiguration("ompPilot.sendWhileBusy")) this.postChatConfig();
				if (e.affectsConfiguration("ompPilot.path") || e.affectsConfiguration("ompPilot.extraArgs")) this.refreshSettingDefaults();
			}),
		);
		if (connection.scale) this.subs.push(connection.scale.register(this.scaleSurface));
		const cwd = this.meta?.cwd;
		if (cwd) {
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(promptsDir(cwd)), "*.md"));
			this.subs.push(watcher, watcher.onDidCreate(() => this.reloadSnippets()), watcher.onDidChange(() => this.reloadSnippets()), watcher.onDidDelete(() => this.reloadSnippets()));
		}
		this.updateTitle();
		this.lastStatus = this.meta?.status;
		const unregister = this.connection.dialogs.register(this.dialogSurface);
		this.lastClient = this.client;
		this.subs.push({ dispose: unregister }, connection.onMessage(message => this.onHostMessage(message)), connection.onConnection(connected => this.onConnectionChanged(connected)));
	}

	private starredModels(): string[] {
		const v = this.globalState.get<unknown>(STARRED_MODELS_KEY);
		return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
	}

	private postModelsFailure(message?: string, request = ++this.modelOptionsGeneration): undefined {
		this.publishedModelOptions = { request, ready: false };
		this.post({ type: "modelsUnavailable", reason: "failed" });
		if (message) this.post({ type: "error", message });
		return undefined;
	}

	private async postModels(selection?: { provider: string; id: string }, changeGeneration = this.modelChangeGeneration): Promise<string[] | undefined> {
		const client = this.client;
		if (!client?.connected) return this.postModelsFailure();
		const generation = this.resetGeneration;
		const modelGeneration = this.modelStateGeneration;
		const request = ++this.modelOptionsGeneration;
		const model = this.state?.model;
		const [models, levels, state] = await Promise.all([client.rpc({ type: "get_available_models" }), client.rpc({ type: "get_available_thinking_levels" }), client.rpc({ type: "get_state" })]);
		// Ordinary option refreshes must not cancel the selected model's compatibility check.
		const latestRequest = this.modelOptionsGeneration === request;
		if (this.disposed || this.client !== client || this.resetGeneration !== generation || this.modelChangeGeneration !== changeGeneration || (!selection && !latestRequest)) return;
		if (!selection && this.modelStateGeneration !== modelGeneration) return this.postModelsFailure(undefined, request);
		const latestModel = this.state?.model;
		const published = this.publishedModelOptions;
		const newerOutcome = published && published.request > request ? published : undefined;
		if (selection && newerOutcome?.ready && newerOutcome.model?.provider === selection.provider && newerOutcome.model.id === selection.id && latestModel?.provider === selection.provider && latestModel.id === selection.id) {
			// Use the latest options for the compatibility check without replacing the open picker.
			return newerOutcome.levels;
		}
		const current = rec(state.data);
		const selected = rec(current?.model);
		const expected = selection ?? model;
		if (!models.success || !levels.success || !state.success) {
			// A more recent refresh owns the picker status; a compatibility failure only ends this check.
			if (latestRequest) this.postModelsFailure(String(models.error ?? levels.error ?? state.error ?? "Could not refresh model thinking options."), request);
			return;
		}
		if (expected && (selected?.provider !== expected.provider || selected?.id !== expected.id)) {
			if (latestRequest) this.postModelsFailure(selection ? "Model changed before its thinking options could be refreshed." : undefined, request);
			return;
		}
		if (latestModel && latestModel !== model && (latestModel.provider !== selected?.provider || latestModel.id !== selected?.id)) {
			if (latestRequest) this.postModelsFailure(undefined, request);
			return;
		}
		const lv = rec(levels.data)?.levels;
		const available = Array.isArray(lv) ? lv.filter((level): level is string => typeof level === "string" && THINKING_LEVELS.some(known => known === level)) : [];
		// A settled newer refresh owns the picker even if it failed; this result can still check compatibility.
		if (newerOutcome) return available;
		const list = rec(models.data)?.models;
		const catalogueModel = Array.isArray(list) ? list.map(rec).find(model => model?.provider === selected?.provider && model?.id === selected?.id) : undefined;
		if (current) {
			this.state = { ...this.state, ...(selected && typeof selected.provider === "string" && typeof selected.id === "string" ? { model: { provider: selected.provider, id: selected.id, name: typeof selected.name === "string" ? selected.name : undefined, reasoning: typeof selected.reasoning === "boolean" ? selected.reasoning : undefined, contextWindow: typeof selected.contextWindow === "number" ? selected.contextWindow : undefined, thinkingDefaultLevel: modelDefaultThinkingLevel(catalogueModel) } } : {}), effectiveThinkingLevel: typeof current.effectiveThinkingLevel === "string" ? current.effectiveThinkingLevel : typeof current.thinkingLevel === "string" ? current.thinkingLevel : undefined, resolvedThinkingLevel: typeof current.resolvedThinkingLevel === "string" ? current.resolvedThinkingLevel : undefined };
			this.post({ type: "state", state: this.state });
		}
		this.publishedModelOptions = { request, ready: true, model: this.state?.model, levels: available };
		this.post({
			type: "models",
			models: (Array.isArray(list) ? list : []).flatMap((raw): ModelOption[] => {
				const model = rec(raw);
				if (!model || typeof model.provider !== "string" || typeof model.id !== "string") return [];
				return [{
					provider: model.provider,
					id: model.id,
					name: typeof model.name === "string" ? model.name : undefined,
					reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
					thinkingDefaultLevel: modelDefaultThinkingLevel(model),
					input: Array.isArray(model.input) ? model.input.filter((value): value is string => typeof value === "string") : undefined,
					contextWindow: model.contextWindow === null || (typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow)) ? model.contextWindow : undefined,
				}];
			}),
			levels: available,
			model: this.state?.model,
			starred: this.starredModels(),
		});
		return available;
	}

	/** omp's realtime voice (`live_start`): the microphone and speaker of the machine omp runs on. */
	private async startVoice(): Promise<void> {
		const client = this.client;
		if (!client?.connected) {
			this.post({ type: "notice", level: "warning", text: "Resume the session first: voice talks to the running omp." });
			return;
		}
		if (vscode.env.remoteName) {
			const ok = await vscode.window.showWarningMessage(
				"Start voice on the remote machine?",
				{ modal: true, detail: `omp runs on the ${vscode.env.remoteName} side, so voice uses that machine's microphone and speaker, which a server usually lacks. Voice works best in a local window.` },
				"Start Anyway",
			);
			if (ok !== "Start Anyway") return;
		}
		const voice = vscode.workspace.getConfiguration("ompPilot").get<string>("voice.name");
		const res = await client.rpc({ type: "live_start", ...(voice ? { voice } : {}) }, 60_000);
		// Native voice failures and cancellations are already handled by the host.
		if (res.success || res.voiceFailureReported === true || res.voiceStartCancelled === true || this.client !== client) return;
		const error = String(res.error ?? "live_start failed");
		// A retiring controller can reject a retry too; this reply does not prove it is listening.
		if (/already active/i.test(error)) return;
		const hint = /unknown command|unsupported/i.test(error)
			? "This omp has no realtime voice: update it (OMP Pilot: Update omp)."
			: /auth|login|credential|token|401|403/i.test(error)
				? "Voice uses OpenAI's realtime model through a ChatGPT login: run /login and pick OpenAI (ChatGPT)."
				: "";
		this.post({ type: "notice", level: "error", text: `Voice could not start: ${error}${hint ? `\n${hint}` : ""}` });
	}

	get meta(): SessionMeta | undefined {
		return this.sessions.get(this.sessionId);
	}

	get isVisible(): boolean {
		return this.surface.visible;
	}

	reveal(): void {
		// Revealing a focused webview moves keyboard focus to its outer iframe.
		if (!this.disposed && !(this.chatFocused && this.surface.visible)) this.surface.reveal();
	}

	followOutput(): void {
		this.transcriptAnchor = undefined;
		this.followOutputId = crypto.randomUUID();
		if (this.webviewReady) this.post({ type: "followOutput", id: this.followOutputId });
	}

	/** Telemetry controls do not consume delivery credit or wait behind transcript work. */
	private postDiagnostic(message: Extract<ToWebview, { type: "eventDiagnostics" | "scaleSample" }>): Thenable<boolean> {
		return this.surface.webview.postMessage(message).then(accepted => accepted, () => false);
	}

	post(msg: ToWebview): void {
		if (this.disposed || !this.webviewReady) {
			if (msg.type === "event") this.lifecycle.dropEvent(this.disposed ? "panel-disposed" : "webview-not-ready", msg.ev);
			return;
		}
		const last = this.outbox.length - 1;
		const before = this.outbox[last];
		// A native edit can also arrive directly in the event stream. Keep its ID as a merge boundary.
		if (before?.type === "draftChanged" && msg.type === "draftChanged" && before.draft.id !== before.draft.revision && before.draft.id === msg.previousId) {
			this.outbox[last] = { ...msg, previousId: before.previousId };
		} else if (before?.type === "draftAttachmentsChanged" && msg.type === "draftAttachmentsChanged" && before.attachments.ids === msg.previousIds) {
			this.outbox[last] = { ...msg, previousIds: before.previousIds };
		} else if (canReplacePanelMessage(before, msg)) {
			if (msg.type === "event") this.lifecycle.dropEvent("superseded-adjacent", msg.ev);
			this.outbox[last] = msg;
		}
		else this.outbox.push(msg);
		this.scheduleFlush(40);
	}

	private scheduleFlush(delay: number): void {
		if (this.disposed || this.outboxIndex === this.outbox.length || this.pendingEventBatch) return;
		this.flushTimer ??= setTimeout(() => this.flush(), delay);
	}

	private releaseEventBatch(receipt: number): typeof this.pendingEventBatch {
		const batch = this.pendingEventBatch;
		if (batch?.receipt !== receipt) return;
		this.pendingEventBatch = undefined;
		this.scheduleFlush(0);
		return batch;
	}

	private flush(): void {
		this.flushTimer = undefined;
		const startedAt = this.connection.scale?.startTiming();
		const post = (message: Exclude<ToWebview, { type: "event" }> | WebviewEventBatch, summary?: string) => {
			const posted = this.surface.webview.postMessage(message);
			const receipt = message.type === "events" ? message.receipt : undefined;
			if (summary || receipt !== undefined) void posted.then(accepted => {
				if (summary) this.lifecycle.write(`post=${accepted ? "accepted" : "not-delivered"} ${summary}`);
				if (!accepted && receipt !== undefined && message.type === "events") {
					this.releaseEventBatch(receipt);
					this.lifecycle.drop(`webview-rejected batch=${receipt} count=${message.events.length}`);
				}
			}, () => {
				if (summary) this.lifecycle.write(`post=failed ${summary}`);
				if (receipt !== undefined && message.type === "events") {
					this.releaseEventBatch(receipt);
					this.lifecycle.drop(`webview-post-failed batch=${receipt} count=${message.events.length}`);
				}
			});
		};
		let events: OmpFrame[] | undefined;
		let transcriptReceipts: (TranscriptReceipt | null)[] | undefined;
		let samples: string[] | undefined;
		const flushEvents = () => {
			if (!events) return;
			const receipt = ++this.eventReceipt;
			const logged = !!samples || this.lifecycle.debugEnabled;
			const batchSummary = logged ? this.lifecycle.batch(receipt, events) : undefined;
			const postedAt = this.lifecycle.debugEnabled ? Date.now() : undefined;
			this.pendingEventBatch = { receipt, logged, postedAt };
			post({ type: "events", events, receipt, transcriptReceipts,
				...(postedAt !== undefined ? { scalePostedAt: postedAt } : {}),
			}, samples && `${batchSummary} ${samples.join("; ")}`);
			events = undefined;
			transcriptReceipts = undefined;
			samples = undefined;
		};
		while (this.outboxIndex < this.outbox.length && !this.pendingEventBatch) {
			const m = this.outbox[this.outboxIndex]!;
			// A control boundary belongs after the preceding batch has been applied.
			if (m.type !== "event" && events) break;
			this.outbox[this.outboxIndex++] = undefined;
			if (m.type === "followOutput" && m.id !== this.followOutputId) continue;
			if ((m.type === "insertText" || m.type === "focusComposer") && !this.composerBound) {
				m.requireFocus = true;
				(this.deferredComposerActions ??= []).push(m);
				continue;
			}
			if (m.type !== "event") {
				let summary: string | undefined;
				switch (m.type) {
					case "connection": summary = `connected=${m.connected}`; break;
					case "meta": summary = this.lifecycle.meta(m.meta); break;
					case "state": summary = this.lifecycle.state(m.state); break;
					case "init":
					case "reset":
						this.lifecycle.resetSampling();
						summary = `${m.type} subagents=${m.transcriptPage?.subagents.length ?? m.subagents.length}`;
						break;
				}
				// Hydrate once, at delivery: later snapshots must never replace unsent edits.
				if (!this.composerBound && (m.type === "bootstrap" || m.type === "init")) {
					m.draft = this.connection.draft.read();
					m.draftAttachments = this.connection.draft.readAttachments();
				}
				// Only host-restored records and picker-authorized peer updates grant path access.
				const tray = m.type === "draftAttachmentsChanged" ? m.attachments : m.type === "bootstrap" || m.type === "init" ? m.draftAttachments : undefined;
				if (tray) for (const file of tray.files) if (file.path) this.pickedAttachments.add(file.path);
				post(m, summary);
				if (m.type === "bootstrap" || m.type === "init") {
					// These messages bind the session and restore its draft before any explicit action.
					this.composerBound = true;
					const actions = this.deferredComposerActions;
					this.deferredComposerActions = undefined;
					if (actions) for (const action of actions) post(action);
				}
				continue;
			}
			const ev = slimFrame(m.ev);
			if (ev) {
				(events ??= []).push(ev);
				if (m.transcriptReceipt && !transcriptReceipts) transcriptReceipts = Array(events.length - 1).fill(null);
				transcriptReceipts?.push(m.transcriptReceipt ?? null);
				const summary = this.lifecycle.event(ev);
				if (summary) (samples ??= []).push(summary);
				if (events.length === WEBVIEW_EVENT_BATCH) flushEvents();
			} else this.lifecycle.dropEvent("no-webview-projection", m.ev);
		}
		if (this.outboxIndex === this.outbox.length) {
			this.outbox = [];
			this.outboxIndex = 0;
		} else if (this.outboxIndex > 16_384 && this.outboxIndex * 2 >= this.outbox.length) {
			this.outbox = this.outbox.slice(this.outboxIndex);
			this.outboxIndex = 0;
		}
		flushEvents();
		this.connection.scale?.finishTiming("panelFlush", startedAt);
	}

	private postComposerContext(retainPromptId?: number): void {
		this.post({ type: "composerContext", context: { sessionId: this.sessionId, generation: this.composerGeneration }, retainPromptId });
	}

	/** Identifies the panel before the host transcript exists, without replacing browser state. */
	private bootstrap(meta: SessionMeta): void {
		this.postComposerContext();
		this.postChatConfig();
		this.post({ type: "bootstrap", meta, connected: meta.status !== "stopped" && !!this.client?.connected, home: os.homedir(), commands: mergeCommands(this.serverCommands, this.snippets) });
		this.postContextActions(true);
	}

	private publishStopped(meta: SessionMeta): void {
		const previous = this.stoppedMeta;
		this.stoppedMeta = meta;
		if (previous?.pid === meta.pid && previous.socket === meta.socket) return;
		this.pendingTranscriptHead = undefined;
		this.authoritativeTranscript = false;
		this.contextHostReady = false;
		this.contextOperations = undefined;
		if (this.deferredComposerActions) this.deferredComposerActions = this.deferredComposerActions.filter(action => action.type !== "insertText");
		let write = this.outboxIndex;
		for (let read = write; read < this.outbox.length; read++) {
			const message = this.outbox[read];
			if (message?.type !== "insertText") this.outbox[write++] = message;
		}
		this.outbox.length = write;
		this.post({ type: "meta", meta });
		this.postContextActions();
	}

	private onConnectionChanged(connected: boolean): void {
		if (this.disposed) return;
		this.contextHostReady = false;
		this.contextOperations = undefined;
		this.cancelFilePicker();
		this.composerGeneration++;
		this.postComposerContext();
		if (!connected) {
			const meta = this.meta;
			if (meta?.status === "stopped") {
				// The transport detaches in the Sessions listener registered before this panel's.
				this.onSessionsChanged();
				return;
			}
			if (!this.stoppedMeta && meta && this.client) {
				// The host persists its terminal status before closing. Do not infer a stop from socket failure.
				const recorded = readRawMeta(this.sessionId);
				if (recorded?.status === "stopped" && recorded.pid === meta.pid && recorded.socket === this.client.socketPath) this.publishStopped(recorded);
			}
		}
		this.post({ type: "connection", connected });
		this.postContextActions();
		if (connected && this.webviewReady) this.refreshSettingDefaults();
	}

	private onSessionsChanged(): void {
		if (this.disposed) return;
		const meta = this.meta;
		if (!meta) return;
		this.updateTitle();
		const previous = this.lastStatus;
		this.lastStatus = meta.status;
		const client = this.client;
		const transportChanged = this.lastClient !== client;
		this.lastClient = client;
		if (meta.status === "stopped" && previous !== "stopped") {
			this.publishStopped(meta);
			this.post({ type: "connection", connected: false });
			this.restoreStopped(meta);
		} else if (meta.status !== "stopped" && (previous === "stopped" || transportChanged)) {
			this.contextHostReady = false;
			this.contextOperations = undefined;
			this.stoppedMeta = undefined;
			this.cancelFilePicker();
			this.composerGeneration++;
			this.stoppedRestore = undefined;
			this.stoppedTranscript = undefined;
			this.pendingTranscriptHead = undefined;
			this.transcriptGeneration++;
			this.hostTranscriptGeneration = undefined;
			this.authoritativeTranscript = false;
			this.bootstrap(meta);
		} else if (previous === undefined) {
			this.bootstrap(meta);
		} else if (meta.status === "starting" && !this.stoppedMeta && !this.snapshot) {
			this.post({ type: "meta", meta });
		}
	}

	private updateTitle(): void {
		if (this.disposed) return;
		const meta = this.meta;
		if (!meta) return;
		const mark = meta.status === "working" ? "● " : meta.status === "waiting" ? "◆ " : "";
		this.surface.title = `${mark}${meta.title}`;
		this.surface.decorate(chatDecorator(this.sessionId));
	}

	private reloadSnippets(): void {
		this.snippets = loadSnippets(this.meta?.cwd);
		this.post({ type: "commands", commands: mergeCommands(this.serverCommands, this.snippets) });
	}

	private postChatConfig(): void {
		const chat = vscode.workspace.getConfiguration("ompPilot.chat");
		this.post({
			type: "chatConfig",
			toolCardsCollapsed: chat.get<boolean>("toolCardsCollapsed", true),
			sendWhileBusy: vscode.workspace.getConfiguration("ompPilot").get<string>("sendWhileBusy") === "followUp" ? "followUp" : "steer",
			settingDefaults: this.settingDefaults,
			readEvidence: {
				showOriginalOutput: chat.get<boolean>("read.showOriginalOutput", false),
				showCompleteArguments: chat.get<boolean>("read.showCompleteArguments", false),
				showRawResultEvidence: chat.get<boolean>("read.showRawResultEvidence", false),
			},
			toolEvidence: chat.get<ToolEvidenceSettings>("evidence", {}),
		});
	}

	/** Query only folder config, never capabilities or the active session's overlay/flags. */
	private refreshSettingDefaults(): void {
		const cwd = this.meta?.cwd;
		if (!cwd || this.disposed) return;
		if (this.settingDefaultsLoad) {
			this.settingDefaultsRefreshPending = true;
			return;
		}
		this.settingDefaultsRefreshPending = false;
		this.settingDefaultsCwd = cwd;
		this.settingDefaults = {};
		this.postChatConfig();
		this.settingDefaultsLoad = this.loadSettingDefaults(cwd).catch(() => {
			// Missing/failing config discovery leaves unknown defaults neutral.
		}).finally(() => {
			this.settingDefaultsLoad = undefined;
			if (this.disposed) return;
			if (this.settingDefaultsRefreshPending) this.refreshSettingDefaults();
			else this.postChatConfig();
		});
	}

	private async loadSettingDefaults(cwd: string): Promise<void> {
		const launcher = readLauncherSettings();
		const extraArgs = vscode.workspace.getConfiguration("ompPilot").get<string[]>("extraArgs") ?? [];
		const args = newSessionLaunch(cwd, extraArgs).ompArgs;
		const flags = readFlags(args);
		const omp = resolveOmpPath();
		const output = omp ? await runOmp(omp, ["config", "list", "--json"], cwd) : undefined;
		if (this.disposed || this.meta?.cwd !== cwd || this.settingDefaultsRefreshPending) return;
		const config = output === undefined ? new Map<string, unknown>() : parseConfigList(output);
		const thinking = config.get("defaultThinkingLevel");
		const roles = config.get("modelRoles");
		const selector = flags.model ?? launcher.model ?? (messageRecord(roles) ? roles.default : undefined);
		let model: ChatSettingDefaults["model"];
		let modelThinkingLevel: string | undefined;
		if (omp && typeof selector === "string" && selector) {
			const listing = await runOmp(omp, ["models", "--json"], cwd);
			if (this.disposed || this.meta?.cwd !== cwd || this.settingDefaultsRefreshPending) return;
			if (listing !== undefined) {
				try {
					// Resolve only the selected launch/default selector, never another role sharing its model.
					const match = resolveModelSelector(selector, parseModels(listing));
					if (match) {
						model = { provider: match.model.provider, id: match.model.id };
						modelThinkingLevel = match.thinkingLevel;
					}
				} catch {
					// Unsupported model discovery leaves this default unknown, without losing the others.
				}
			}
		}
		this.settingDefaults = {
			model,
			thinkingLevel: typeof thinking === "string" && thinking ? thinking : undefined,
			launchThinkingLevel: flags.thinking,
			modelThinkingLevel,
			permissionMode: permissionModeInArgs(args) ?? launcher.mode ?? permissionModeOf(config.get("tools.approvalMode")),
		};
	}

	// ---------- diffs ----------
	private async readInlineBlob(hash: string | null): Promise<string | undefined> {
		if (hash === null || hash === EMPTY_BLOB) return "";
		if (!/^[\da-f]{40}$/.test(hash)) return;
		try {
			const file = await fs.promises.open(blobPath(this.sessionId, hash), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
			try {
				const stat = await file.stat();
				if (!stat.isFile() || stat.size > INLINE_DIFF_TEXT_LIMIT) return;
				const bytes = Buffer.alloc(stat.size + 1);
				let offset = 0;
				while (offset < bytes.length) {
					const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
					if (!bytesRead) break;
					offset += bytesRead;
				}
				if (offset === stat.size) return bytes.toString("utf8", 0, offset);
			} finally {
				await file.close();
			}
		} catch {
			// A missing or unreadable blob leaves the file row and received OMP evidence intact.
		}
	}

	private setDiffSource(toolCallId: string, paths: string[]): InlineDiffSource {
		const source = { toolCallId, paths, revision: ++this.diffRevision };
		this.inlineDiffSources.set(toolCallId, source);
		this.diffQueue.delete(toolCallId);
		return source;
	}

	private resetDiffSources(changes: readonly FileChange[], messages: unknown[]): void {
		this.diffGeneration++;
		this.diffQueue.clear();
		this.inlineDiffSources.clear();
		this.changesByTool.clear();
		this.editTexts.clear();
		this.changes = [...changes];
		for (const change of changes) {
			this.changesByTool.set(change.toolCallId, change);
			this.setDiffSource(change.toolCallId, change.files.map(file => file.path));
		}
		this.indexEdits(messages);
	}

	private currentDiff(request: DiffRequest): boolean {
		return !this.disposed && this.webviewReady && request.generation === this.diffGeneration && this.inlineDiffSources.get(request.toolCallId)?.revision === request.revision;
	}

	private enqueueDiff(request: DiffRequest): void {
		if (!this.currentDiff(request)) return;
		const { generation, toolCallId, revision } = request;
		const active = this.activeDiff;
		if (active?.generation === generation && active.toolCallId === toolCallId && active.revision === revision) return;
		const queued = this.diffQueue.get(toolCallId);
		if (queued?.generation === generation && queued.revision === revision) return;
		if (this.diffQueue.size >= INLINE_QUEUE) {
			this.postDiff(request, {});
			return;
		}
		this.diffQueue.set(request.toolCallId, request);
		if (!this.activeDiff) void this.drainDiffQueue();
	}

	private postDiff({ generation, toolCallId, revision }: DiffRequest, diffs: DiffsByPath): void {
		this.post({ type: "diffs", generation, toolCallId, revision, diffs });
	}

	private async drainDiffQueue(): Promise<void> {
		for (const request of this.diffQueue.values()) {
			this.diffQueue.delete(request.toolCallId);
			this.activeDiff = request;
			try {
				const diffs = await this.computeDiffs(request);
				if (this.currentDiff(request)) this.postDiff(request, diffs);
			} catch {
				if (this.currentDiff(request)) this.postDiff(request, {});
			} finally {
				this.activeDiff = undefined;
			}
		}
	}

	private async computeDiffs(request: DiffRequest): Promise<DiffsByPath> {
		const out: DiffsByPath = Object.create(null);
		const files = this.changesByTool.get(request.toolCallId)?.files ?? this.editTexts.get(request.toolCallId) ?? [];
		let remaining = INLINE_DIFF_TEXT_LIMIT;
		for (const file of files.slice(0, INLINE_FILES)) {
			await yieldToLoop();
			if (!this.currentDiff(request)) break;
			const before = "oldText" in file ? file.oldText : await this.readInlineBlob(file.before);
			if (before === undefined || before.length > remaining || !this.currentDiff(request)) continue;
			const after = "newText" in file ? file.newText : await this.readInlineBlob(file.after);
			if (after === undefined || before.length + after.length > remaining || !this.currentDiff(request)) continue;
			remaining -= before.length + after.length;
			const diff = inlineDiffTexts(before, after);
			if (diff) out[file.path] = diff;
		}
		return out;
	}

	private indexEdits(messages: unknown[], notify = false, keepExisting = false): void {
		const startedAt = messages.length ? this.connection.scale?.startTiming() : undefined;
		for (const m of messages) {
			const r = rec(m);
			if (r?.role !== "toolResult" || typeof r.toolCallId !== "string") continue;
			if (keepExisting && this.editTexts.has(r.toolCallId)) continue;
			const d = rec(r.details);
			if (!d) continue;
			if (rec(d.xdev)) continue;
			const files: EditText[] = [];
			const add = (x: Record<string, unknown> | undefined) => {
				if (x && typeof x.path === "string" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(x.path) && typeof x.oldText === "string" && typeof x.newText === "string") files.push({ path: x.path, oldText: x.oldText, newText: x.newText });
			};
			add(d);
			if (Array.isArray(d.perFileResults)) for (const f of d.perFileResults) add(rec(f));
			if (!files.length) continue;
			this.editTexts.set(r.toolCallId, files);
			if (this.changesByTool.has(r.toolCallId)) continue;
			const source = this.setDiffSource(r.toolCallId, files.map(file => file.path));
			if (notify) this.post({ type: "diffSource", source });
		}
		this.connection.scale?.finishTiming("editIndex", startedAt);
	}

	// ---------- host -> webview ----------
	private onHostMessage(m: HostToClient): void {
		if (this.disposed) return;
		if ((m.t === "meta" || m.t === "snapshot") && m.meta.status === "stopped") {
			this.publishStopped(m.meta);
			if (m.t === "meta") return;
		}
		if (m.t === "snapshot") {
			// A successor can reuse the socket before the debounced Sessions index observes the stop.
			if (this.stoppedMeta && m.meta.status !== "stopped" && (m.meta.pid !== this.stoppedMeta.pid || m.meta.socket !== this.stoppedMeta.socket)) this.stoppedMeta = undefined;
			this.stoppedRestore = undefined;
			this.stoppedTranscript = undefined;
			this.pendingTranscriptHead = undefined;
			this.authoritativeTranscript = m.meta.status !== "starting" && m.meta.status !== "stopped";
			this.cancelFilePicker();
			this.composerGeneration++;
			this.sendSnapshot(m);
			return;
		}
		if (!this.webviewReady) {
			if (m.t === "event") this.lifecycle.dropEvent("webview-not-ready", m.ev);
			return;
		}
		switch (m.t) {
			case "event": {
				const ev = m.ev;
				if (ev.type === "message_end") this.indexEdits([ev.message], true);
				if (ev.type === "available_commands_update") {
					this.serverCommands = Array.isArray(ev.commands) ? (ev.commands as SlashCommand[]) : [];
					this.post({ type: "commands", commands: mergeCommands(this.serverCommands, this.snippets) });
					return;
				}
				if (ev.type === "extension_ui_request" && typeof ev.method === "string" && (Object.hasOwn(DIALOG_METHODS, ev.method) || ev.method === "cancel")) return;
				if (this.pendingTranscriptHead && m.transcriptReceipt) return;
				const receipt = m.transcriptReceipt;
				const transcriptReceipt = receipt && receipt.generation === this.hostTranscriptGeneration ? { ...receipt, generation: this.transcriptGeneration } : undefined;
				// Compare raw snapshots before discarding redundant deltas so restart markers still fence the outbox.
				this.post({ type: "event", ev, transcriptReceipt });
				return;
			}
			case "state":
				if (this.state?.model?.provider !== rec(rec(m.state)?.model)?.provider || this.state?.model?.id !== rec(rec(m.state)?.model)?.id) ++this.modelStateGeneration;
				this.state = (m.state as SlimState) ?? null;
				this.post({ type: "state", state: this.state });
				this.postContextActions();
				return;
			case "meta":
				this.post({ type: "meta", meta: m.meta });
				this.postContextActions();
				return;
			case "change": {
				const previous = this.changesByTool.get(m.change.toolCallId);
				if (previous) this.changes[this.changes.indexOf(previous)] = m.change;
				else this.changes.push(m.change);
				this.changesByTool.set(m.change.toolCallId, m.change);
				const source = this.setDiffSource(m.change.toolCallId, m.change.files.map(file => file.path));
				this.post({ type: "change", change: m.change, source });
				return;
			}
			case "ui_resolved":
				this.post({ type: "uiResolved", id: m.id });
				return;
			case "ui_rejected":
				this.post({ type: "uiRejected", id: m.id, message: m.message });
				return;
			case "queue":
				this.post({ type: "queue", queue: m.queue });
				return;
			case "reset": {
				if (!this.authoritativeTranscript) return;
				const finishingHead = !!this.pendingTranscriptHead;
				this.pendingTranscriptHead = undefined;
				this.resetGeneration++;
				this.cancelFilePicker();
				this.composerGeneration++;
				const snap = finishingHead ? this.snapshot : undefined;
				if (snap) this.sendSnapshot(snap);
				else {
					const page = this.bindTranscript(m.transcriptPage, true, m.conversationId || this.meta?.ompSessionId || this.sessionId);
					// A /compact refresh can precede its acknowledgement. bindTranscript drops the reservation on a real switch.
					this.postComposerContext(this.contextOperations?.compact?.promptId);
					this.state = (m.state as SlimState) ?? null;
					this.resetDiffSources(this.connection.mirror.changes ?? this.changes, page?.messages ?? m.messages);
					this.post({ type: "reset", messages: page ? [] : m.messages.map(x => slimMessage(x)), state: this.state, changes: [...this.changes], diffGeneration: this.diffGeneration, inlineDiffSources: [...this.inlineDiffSources.values()], inflight: m.inflight ? { messageId: m.inflight.messageId, message: slimMessage(m.inflight.message) } : null, runningTools: m.runningTools.map(slimRunningTool), presentation: m.presentation, subagents: page ? [] : m.subagents, runtimeEvents: page ? undefined : m.runtimeEvents, transcriptPage: page, conversationId: m.conversationId });
					this.postContextActions(true);
				}
				for (const msg of this.afterReset.splice(0)) this.commandContext().post(msg);
				return;
			}
			case "response":
				return;
		}
	}

	private sendSnapshot(snap: NonNullable<ChatPanel["snapshot"]>, refreshPage = false): void {
		if (!this.webviewReady) return;
		const { meta, transcriptPage } = snap;
		if (meta.status === "starting") {
			// The host's initial handshake provides metadata and dialogs, not an authoritative transcript.
			this.bootstrap(meta);
			return;
		}
		const anchor = this.transcriptAnchor;
		this.transcriptAnchor = undefined;
		const client = this.client;
		if (transcriptPage && client?.connected && (refreshPage || anchor)) {
			const pending = this.pendingTranscriptHead = {};
			client.readTranscriptPage(transcriptPage.generation, null, reply => {
				if (this.disposed || this.pendingTranscriptHead !== pending || client !== this.client) return;
				this.pendingTranscriptHead = undefined;
				const current = this.snapshot;
				if (!current || current.transcriptPage?.generation !== transcriptPage.generation) return;
				const page = reply?.page ?? current.transcriptPage;
				const control = reply?.page ? { ...current, inflight: reply.inflight === undefined ? current.inflight : reply.inflight, runningTools: reply.runningTools ?? current.runningTools } : current;
				this.sendInit(current.meta, [], current.changes, current.queue ?? null, [], control, page);
			}, anchor);
			return;
		}
		this.sendInit(meta, snap.messages, snap.changes, snap.queue ?? null, snap.subagents, snap, transcriptPage);
	}

	private bindTranscript(page: ChatTranscriptPage | undefined, fromHost: boolean, conversation: string): ChatTranscriptPage | undefined {
		if (conversation !== this.transcriptConversation) {
			this.transcriptConversation = conversation;
			this.scaleGeneration++;
			this.contextOperations = undefined;
		}
		this.transcriptGeneration++;
		this.hostTranscriptGeneration = fromHost ? page?.generation : undefined;
		return page && { ...page, generation: this.transcriptGeneration };
	}

	private relayTranscriptPage({ generation, requestId, before, anchor, direction }: TranscriptPageRequest): void {
		if (generation !== this.transcriptGeneration || this.pendingTranscriptHead) return;
		const finish = (page?: ChatTranscriptPage | null, error?: string) => {
			if (this.disposed || generation !== this.transcriptGeneration || this.pendingTranscriptHead) return;
			if (!page) this.post({ type: "transcriptPage", generation, requestId, error: error ?? "This transcript page is no longer available." });
			else {
				this.indexEdits(page.messages, true, true);
				this.post({ type: "transcriptPage", generation, requestId, page: { ...page, generation } });
			}
		};
		const recorded = this.stoppedTranscript;
		if (recorded) {
			const startedAt = this.connection.scale?.startTiming();
			const page = recorded.page(0, before, anchor, direction);
			this.connection.scale?.finishTiming("stoppedPage", startedAt);
			finish(page);
			return;
		}
		const client = this.client;
		const hostGeneration = this.hostTranscriptGeneration;
		if (!client?.connected || hostGeneration === undefined) {
			finish(null, "Transcript history is unavailable while the session host is disconnected.");
			return;
		}
		client.readTranscriptPage(hostGeneration, before, (reply, error) => {
			if (client === this.client) finish(reply?.page?.generation === hostGeneration ? reply.page : null, error);
		}, anchor, direction);
	}

	private restoreStopped(meta: SessionMeta): void {
		if (!this.webviewReady || meta.status !== "stopped" || this.stoppedRestore) return;
		const restore = this.stoppedRestore = {};
		const root = meta.ompSessionFile ? locateTranscript(meta.ompSessionFile) : undefined;
		const recorded = root && meta.ompSessionId ? loadRecordedSubagents(root, meta.ompSessionId) : [];
		void Promise.all([readTranscript(meta.ompSessionFile), recorded]).then(([messages, frames]) => {
			const current = this.meta;
			if (this.disposed || restore !== this.stoppedRestore || current?.status !== "stopped") return;
			if (current.ompSessionFile !== meta.ompSessionFile || current.ompSessionId !== meta.ompSessionId) {
				this.stoppedRestore = undefined;
				this.restoreStopped(current);
				return;
			}
			let queue: TaskQueue | null = null;
			let queueError = current.queueError;
			try {
				queue = this.sessions.queue(this.sessionId);
			} catch (error) {
				queueError = `Task queue unavailable; automatic dispatch is blocked: ${error instanceof Error ? error.message : String(error)}`;
			}
			const startedAt = this.connection.scale?.startTiming();
			const retained = messages === undefined ? this.snapshot?.transcriptPage : undefined;
			let page: ChatTranscriptPage;
			if (retained) {
				this.stoppedTranscript = undefined;
				page = { ...retained, before: null, after: null, anchor: null, activeSubagents: undefined, supportsOldest: undefined };
			} else {
				const index = new TranscriptPageIndex(`recorded:${encodeURIComponent(current.ompSessionId ?? this.sessionId)}`);
				index.rebuildRoot(messages ?? []);
				for (const frame of frames) index.replaceSubagent({ ...frame, payload: { ...rec(frame.payload), registryInactive: true } });
				this.stoppedTranscript = index;
				page = index.page(0, null, this.transcriptAnchor);
			}
			this.connection.scale?.finishTiming("stoppedIndex", startedAt);
			this.transcriptAnchor = undefined;
			this.sendInit(current, [], this.sessions.changes(this.sessionId), queue, [], undefined, page, retained ? true : undefined);
			this.stoppedRestore = undefined;
			if (queueError && queueError !== current.queueError) this.post({ type: "error", message: queueError });
		}).catch(error => {
			if (this.disposed || this.stoppedRestore !== restore) return;
			this.stoppedRestore = undefined;
			this.post({ type: "error", message: `Could not restore the stopped transcript: ${error instanceof Error ? error.message : String(error)}` });
		});
	}

	private sendInit(meta: SessionMeta, messages: unknown[], changes: readonly FileChange[], queue: TaskQueue | null, subagents: OmpFrame[], snap?: NonNullable<ChatPanel["snapshot"]>, transcriptPage?: ChatTranscriptPage, transcriptExcerpt?: true): void {
		const start = performance.now();
		const liveState = (snap?.state as SlimState) ?? null;
		if (meta.status === "stopped") {
			const last = liveState ?? this.state;
			const usage = meta.stoppedUsage ?? (meta.ompSessionId && last?.sessionId === meta.ompSessionId ? last : undefined);
			this.state = usage ? { sessionId: meta.ompSessionId, contextUsage: usage.contextUsage, responseUsage: usage.responseUsage } : null;
		} else this.state = liveState;
		this.contextHostReady = !!snap && meta.status !== "starting" && meta.status !== "stopped" && this.client?.connected === true;
		this.serverCommands = (snap?.commands as SlashCommand[]) ?? [];
		const conversationId = snap?.conversationId ?? meta.ompSessionId;
		const page = this.bindTranscript(transcriptPage, meta.status !== "stopped", conversationId || meta.id);
		this.resetDiffSources(changes, page?.messages ?? messages);
		this.snippets = loadSnippets(meta.cwd);
		this.postChatConfig();
		this.postComposerContext();
		this.post({
			type: "init",
			meta,
			messages: page ? [] : messages.map(x => slimMessage(x)),
			inflight: snap?.inflight ? { messageId: snap.inflight.messageId, message: slimMessage(snap.inflight.message, true) } : null,
			runningTools: (snap?.runningTools ?? []).map(slimRunningTool),
			pendingUi: meta.status === "stopped" ? [] : this.connection.dialogs.assigned(this.dialogSurface),
			presentation: snap?.presentation ?? { statuses: {}, widgets: {} },
			subagents: page ? [] : subagents,
			runtimeEvents: page ? undefined : snap?.runtimeEvents ?? [],
			transcriptPage: page,
			transcriptExcerpt,
			conversationId,
			state: this.state,
			commands: mergeCommands(this.serverCommands, this.snippets),
			changes: [...this.changes],
			diffGeneration: this.diffGeneration,
			inlineDiffSources: [...this.inlineDiffSources.values()],
			connected: meta.status !== "stopped" && !!this.client?.connected,
			home: os.homedir(),
			queue,
		});
		this.postContextActions(true);
		if (meta.queueError) this.post({ type: "error", message: meta.queueError });
		this.post({ type: "checkpoints", redo: this.checkpoints.redoCount });
		performance.clearMeasures("omp-pilot:panel:init");
		performance.measure("omp-pilot:panel:init", { start });
		this.connection.scale?.finishTiming("panelInit", start);
		if (this.settingDefaultsCwd !== meta.cwd) this.refreshSettingDefaults();
	}

	/** Submit an editor action once, independently of webview readiness. */
	async sendPrompt(text: string): Promise<void> {
		this.reveal();
		await this.submitPrompt({ type: "prompt", text }, message => { void vscode.window.showErrorMessage(message); });
	}

	private postComposerAction(action: ComposerAction): void {
		if (this.disposed || (action.type === "insertText" && (this.stoppedMeta || this.meta?.status === "stopped"))) return;
		if (!this.composerBound || (action.type === "insertText" && this.chatFocused)) action.requireFocus = true;
		if (this.webviewReady) this.post(action);
		else (this.deferredComposerActions ??= []).push(action);
	}

	insertText(text: string): void {
		this.postComposerAction({ type: "insertText", text });
	}

	focusComposer(): void {
		this.postComposerAction({ type: "focusComposer" });
	}

	private candidatePath(candidate: string): string {
		const cwd = this.meta?.cwd ?? os.homedir();
		const expanded = candidate.startsWith("~/") ? path.join(os.homedir(), candidate.slice(2)) : candidate;
		return path.resolve(cwd, expanded);
	}

	private assertPicked(files: FileAttachment[]): void {
		if (files.some(file => file.path && !this.pickedAttachments.has(file.path))) throw new Error("Attachment was not selected in this chat.");
	}

	/** Writes pasted/dropped chat files next to the session; picked files stay references. */
	private storeAttachments(files: FileAttachment[]): string {
		this.assertPicked(files);
		const dir = path.join(sessionDir(this.sessionId), "attachments");
		fs.mkdirSync(dir, { recursive: true });
		return attachedFilesPrompt(files, f => {
			if (f.path) return f.path;
			const file = path.join(dir, `${crypto.randomUUID()}-${attachmentBasename(f.name)}`);
			fs.writeFileSync(file, Buffer.from(f.data!, "base64"));
			return file;
		});
	}

	/** The displayed binding, not persisted metadata, owns a Context action. */
	private contextMeta(): SessionMeta | undefined {
		const { mirror } = this.connection;
		const meta = mirror.meta;
		if (this.contextHostReady && this.client?.connected && !this.stoppedMeta && meta?.ompSessionId &&
			meta.status !== "starting" && meta.status !== "stopped" &&
			this.transcriptConversation === (mirror.conversationId || meta.ompSessionId) &&
			(this.state?.sessionId === undefined || this.state.sessionId === meta.ompSessionId)) return meta;
	}

	private contextActions(meta: SessionMeta | undefined): ContextActionsState {
		const state = meta ? this.state : undefined;
		const enabled = state?.autoCompactionEnabled;
		const hostUpgradeRequired = !!meta && this.connection.mirror.contextActionGuards !== true;
		return {
			generation: this.composerGeneration,
			writable: !hostUpgradeRequired && meta?.permissionState?.status === "ready" && meta.permissionMode !== "plan",
			...(hostUpgradeRequired ? { hostUpgradeRequired: true } : {}),
			compacting: state?.contextCompacting === true || state?.isCompacting === true,
			compactPending: !!meta && (!!this.contextOperations?.compact || state?.manualCompactionPending === true),
			autoCompactionPending: !!meta && (!!this.contextOperations?.toggleAutoCompact || state?.autoCompactionPending === true),
			...(typeof enabled === "boolean" ? { autoCompactionEnabled: enabled } : {}),
		};
	}

	private postContextActions(force = false): void {
		const state = this.contextActions(this.contextMeta());
		const last = this.lastContextActions;
		if (!force && last && state.generation === last.generation && state.writable === last.writable && state.hostUpgradeRequired === last.hostUpgradeRequired && state.compacting === last.compacting &&
			state.compactPending === last.compactPending && state.autoCompactionPending === last.autoCompactionPending && state.autoCompactionEnabled === last.autoCompactionEnabled) return;
		this.lastContextActions = state;
		this.post({ type: "contextActions", state });
	}

	private reserveContextAction(name: ContextAction, promptId?: number): ContextActionRequest | string {
		const meta = this.contextMeta();
		const client = this.client;
		const actions = this.contextActions(meta);
		const refuse = (message: string) => {
			// The view may already have disabled the clicked control while awaiting admission.
			this.postContextActions(true);
			return message;
		};
		if (!actions.writable || !meta || !client) {
			if (this.stoppedMeta || this.meta?.status === "stopped") return refuse("Session is stopped. Resume it first.");
			if (meta?.permissionMode === "plan") return refuse("Context changes are unavailable in read-only Plan mode.");
			if (actions.hostUpgradeRequired) return refuse(CONTEXT_HOST_UPGRADE);
			return refuse("Context changes are unavailable until the session is connected and writable.");
		}
		if (name === "compact" && (actions.compactPending || actions.compacting)) return refuse("Compaction is already in progress.");
		if (name === "toggleAutoCompact") {
			if (actions.autoCompactionPending) return refuse("An auto-compaction change is already pending.");
			if (actions.autoCompactionEnabled === undefined) return refuse("OMP has not reported the auto-compaction setting.");
		}
		const conversation = this.transcriptConversation;
		const guard = { sessionId: meta.ompSessionId, sessionFile: meta.ompSessionFile };
		const token = { promptId };
		(this.contextOperations ??= {})[name] = token;
		this.postContextActions();
		const current = () => {
			if (this.disposed || !client.connected || this.client !== client || this.transcriptConversation !== conversation || this.contextOperations?.[name] !== token) return false;
			if (token.promptId !== promptId) return false;
			const live = this.contextMeta();
			return live?.ompSessionId === guard.sessionId;
		};
		return {
			client, guard, autoCompactionEnabled: actions.autoCompactionEnabled, current,
			release: () => {
				if (this.contextOperations?.[name] !== token) return;
				delete this.contextOperations[name];
				this.postContextActions();
			},
		};
	}

	private commandContext(promptId?: number): CommandContext {
		return {
			client: this.client,
			meta: this.meta,
			state: this.state,
			reserveContextAction: name => this.reserveContextAction(name, promptId),
			post: msg => {
				this.post(msg);
				if (msg.type === "notice") this.client?.write({ t: "note", level: msg.level, message: msg.text, markdown: msg.markdown });
			},
			insertText: text => this.insertText(text),
			postAfterReset: msg => this.afterReset.push(msg),
		};
	}

	private assertComposerContext(context?: ComposerContext): void {
		if (this.disposed || (context && (context.sessionId !== this.sessionId || context.generation !== this.composerGeneration))) throw new Error("The active conversation changed. Review the current draft and choose again.");
	}

	/** Query native state after every asynchronous preparation/picker, never infer delivery policy. */
	private async deliveryState(context: ComposerContext, client: HostClient, busyRequired: boolean): Promise<{ state: Record<string, unknown>; meta: SessionMeta }> {
		this.assertComposerContext(context);
		if (client !== this.client || !client.connected) throw new Error("Session is disconnected. Nothing was sent or changed; review its state before retrying.");
		const result = await client.rpc({ type: "get_state" });
		this.assertComposerContext(context);
		if (client !== this.client || !client.connected) throw new Error("The session connection changed. Choose again after reconnecting.");
		if (!result.success) throw new Error(String(result.error ?? "Cannot read current session delivery state."));
		const state = rec(result.data);
		if (!state || typeof state.isStreaming !== "boolean") throw new Error("OMP did not report current session activity; the action is unavailable.");
		// Use metadata from the same host stream as chat, not the debounced Sessions index.
		const meta = this.connection.mirror.meta;
		if ((typeof state.sessionId === "string" && meta?.ompSessionId && state.sessionId !== meta.ompSessionId) || (typeof state.sessionFile === "string" && meta?.ompSessionFile && state.sessionFile !== meta.ompSessionFile)) throw new Error("The active OMP conversation changed. Choose again on the current conversation.");
		if (busyRequired && !state.isStreaming) throw new Error("The agent is no longer working. Choose an action for the current session state.");
		if (meta?.permissionState?.status !== "ready" || !meta.permissionMode) throw new Error("Session permission policy is not ready; nothing was sent or changed.");
		return { state, meta };
	}

	/** Capture the editor context now, even when the task runs after the editor has closed. */
	private async withPromptContext(text: string): Promise<string> {
		const cwd = this.meta?.cwd;
		// Resolve editor mentions alongside snippet expansion, before dirty-buffer I/O can yield focus.
		const [expansion, dirtyContext] = await Promise.all([expandContextMentions(text, cwd), prepareDirtyContext(cwd)]);
		for (const u of expansion.unavailable) this.post({ type: "notice", level: "warning", text: `@${u.kind}: ${u.reason}` });
		if (!dirtyContext) return expansion.text;
		return expansion.text ? `${expansion.text}\n\n${dirtyContext}` : dirtyContext;
	}

	private async submitPrompt(m: Extract<FromWebview, { type: "prompt" }>, reportFailure?: (message: string) => void): Promise<void> {
		const recipient = this.webviewInstance;
		try {
			this.assertComposerContext(m.context);
			const context = m.context ?? { sessionId: this.sessionId, generation: this.composerGeneration };
			const client = this.client;
			const images = m.images ?? [];
			const files = m.files ?? [];
			const attached = images.length + files.length > 0;
			const command = COMMAND_PREFIX.test(m.text);
			if (m.delivery && command) throw new Error("Send this command normally to preserve its command parsing and policy.");
			const queued = /^\/(?:queue|task)(?:\s+([\s\S]+))?$/.exec(m.text.trim());
			const draft = queued ? queued[1] ?? "" : m.text;
			if (!draft.trim() && !attached) throw new Error("Enter a message before sending.");
			const snippet = matchSnippetCommand(draft, this.snippets);
			const text = snippet ? [this.fillSnippet(snippet.snippet.prompt), snippet.rest].filter(Boolean).join("\n\n") : draft;
			const imagePrompt = images.length === 1 ? "(see attached image)" : "(see attached images)";
			if (queued) {
				this.assertPicked(files);
				const instructions = text.trim();
				if (!instructions && !attached) throw new Error("A queued task needs a title.");
				const fallback = !files.length ? imagePrompt : images.length ? "(see attached images and files)" : files.length === 1 ? "(see attached file)" : "(see attached files)";
				const message = await this.withPromptContext(instructions || fallback);
				const task = {
					op: "add" as const, ...taskFields(message),
					...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
				};
				this.assertComposerContext(context);
				if (!client?.connected) {
					if (this.meta?.status !== "stopped") throw new Error("Resume the session before queuing this draft.");
					await this.sessions.editQueue(this.sessionId, [task]);
				} else {
					if (needsExtendedQueue(task) && this.snapshot?.queueAttachments !== true) throw new Error(QUEUE_INPUT_UPGRADE);
					// The host checks the conversation and policy, but a turn ending does not invalidate a task.
					const meta = this.snapshot?.meta;
					if (meta?.permissionState?.status !== "ready") throw new Error("Session permission policy is not ready; nothing was queued.");
					const result = await client.editQueue([task], { sessionId: meta.ompSessionId, sessionFile: meta.ompSessionFile });
					if (!result.success) throw new Error(String(result.error ?? "Task queue rejected the draft."));
				}
				this.commandContext().post({ type: "notice", level: "info", text: `Queued task: ${task.title}` });
			} else {
				if (command && attached && !snippet) throw new Error("Command drafts cannot carry attachments. Remove them or send a message; nothing was discarded.");
				if (/^\s*\/export(?:\s|$)/i.test(text)) throw new Error("Conversation export is not available in Pilot.");
				if (attached && COMMAND_PREFIX.test(text)) throw new Error("Expanded command drafts cannot carry attachments; nothing was discarded.");
				let commandError: string | undefined;
				let abandoned = false;
				const baseContext = this.commandContext(m.requestId);
				const commandContext: CommandContext = { ...baseContext, post: msg => {
					baseContext.post(msg);
					if (msg.type === "error") commandError = msg.message;
					if (msg.type === "notice" && (msg.level === "error" || msg.level === "warning")) commandError = msg.text;
				} };
				if (/^\/tasks\s*$/.test(text.trim())) await vscode.commands.executeCommand("ompPilot.tasks.focus");
				else if (!attached && await handleComposerInput(text, commandContext, async name => {
					if (name === "compact") abandoned = !await this.compactContext(commandContext);
					else await this.runCommand(name, commandContext);
				})) {
					if (abandoned) return;
					if (commandError) throw new Error(commandError);
				} else {
					if (this.stoppedMeta || this.meta?.status === "stopped") throw new Error("Session is stopped. Resume it first.");
					if (!client?.connected) throw new Error("Session is not connected. Wait for the chat to connect before trying again.");
					let message = await this.withPromptContext(text);
					if (isManualCompactionPrompt(message) && this.connection.mirror.contextActionGuards !== true) throw new Error(CONTEXT_HOST_UPGRADE);
					let { state, meta } = await this.deliveryState(context, client, m.delivery !== undefined);
					const type = m.delivery === "interrupt" ? "abort_and_prompt" : "prompt";
					if (meta.permissionMode === "plan") {
						const problem = planCommandProblem({ type, message });
						if (problem) throw new Error(problem);
					}
					if (files.length) message += `${message ? "\n\n" : ""}${this.storeAttachments(files)}`;
					if (!message.trim() && images.length) message = imagePrompt;
					if (type === "prompt" && isNativeSharePrompt(message)) {
						if (!(await confirmSessionShare("configured"))) throw new Error("Session sharing cancelled.");
						const current = await this.deliveryState(context, client, m.delivery !== undefined);
						if (current.meta.ompSessionId !== meta.ompSessionId || current.meta.ompSessionFile !== meta.ompSessionFile) throw new Error("The active OMP conversation changed. Choose again on the current conversation.");
						if (current.meta.permissionMode === "plan") throw new Error("Session sharing is unavailable in Plan mode.");
						({ state, meta } = current);
					}
					const behavior = m.delivery ?? (vscode.workspace.getConfiguration("ompPilot").get<string>("sendWhileBusy") === "followUp" ? "followUp" : "steer");
					const result = await client.rpc({ type, message, ...(images.length ? { images: images.map(image => ({ type: "image", data: image.data, mimeType: image.mimeType })) } : {}), ...(type === "prompt" && state.isStreaming ? { streamingBehavior: behavior } : {}) }, 60_000, { sessionId: meta.ompSessionId, sessionFile: meta.ompSessionFile, ...(m.delivery ? { busy: true } : {}) });
					if (!result.success) throw new Error(String(result.error ?? "OMP rejected the prompt."));
					this.checkpoints.clearRedo();
				}
			}
			// The tab may already be gone. Reconcile inline data before a text clear flushes it to disk.
			if (m.attachmentIds?.length) this.connection.draft.acknowledgeAttachments(m.attachmentIds);
			if (m.draftId) this.connection.draft.clearIf(m.draftId);
			if (m.requestId !== undefined && recipient === this.webviewInstance) this.post({ type: "promptResult", requestId: m.requestId, accepted: true });
		} catch (error) {
			if (recipient !== this.webviewInstance && m.requestId !== undefined) return;
			const message = error instanceof Error ? error.message : String(error);
			if (m.requestId !== undefined) this.post({ type: "promptResult", requestId: m.requestId, accepted: false, message });
			else if (reportFailure) reportFailure(message);
			else this.post({ type: "error", message });
		}
	}

	private async deliverySettings(context: ComposerContext): Promise<void> {
		const client = this.client;
		if (!client?.connected) throw new Error("Resume the session before changing Delivery settings.");
		let { state, meta } = await this.deliveryState(context, client, true);
		const definitions = [
			{ label: "Steering queue", key: "steeringMode", command: "set_steering_mode", values: ["all", "one-at-a-time"], detail: "all drains the queue; one-at-a-time drains one delivery group with its hidden companions." },
			{ label: "Follow-up queue", key: "followUpMode", command: "set_follow_up_mode", values: ["all", "one-at-a-time"], detail: "Delivered when the agent would otherwise stop; not when background jobs finish." },
			{ label: "Cooperative interruption", key: "interruptMode", command: "set_interrupt_mode", values: ["immediate", "wait"], detail: "immediate signals foreground tools; wait allows side-effecting work to finish. Neither hard-kills; both may cancel interruptible waits." },
		];
		if (meta.permissionMode === "plan") throw new Error("Delivery settings are unavailable in Plan mode: native policy denies session delivery setters. Draft and attachments are unchanged.");
		for (const definition of definitions) if (!definition.values.includes(String(state[definition.key]))) throw new Error(`OMP did not report ${definition.key}; Delivery settings are unavailable.`);
		const setting = await vscode.window.showQuickPick(definitions.map(definition => ({ ...definition, description: String(state[definition.key]) })), { title: "Session Delivery settings", placeHolder: "Session only; does not send the draft or change Enter delivery" });
		if (!setting) return;
		({ state, meta } = await this.deliveryState(context, client, true));
		if (meta.permissionMode === "plan") throw new Error("Permission mode changed to Plan; Delivery settings were not changed.");
		const current = state[setting.key];
		if (!setting.values.includes(String(current))) throw new Error("Current delivery policy is unavailable; nothing was changed.");
		const choice = await vscode.window.showQuickPick(setting.values.map(mode => ({ label: mode, description: mode === current ? "Current session value" : undefined, mode })), { title: `Session Delivery: ${setting.label}`, placeHolder: setting.detail });
		if (!choice) return;
		({ state, meta } = await this.deliveryState(context, client, true));
		if (state[setting.key] !== current) throw new Error("The session delivery setting changed while the picker was open. Open Delivery settings again.");
		const command = { type: setting.command, mode: choice.mode };
		if (meta.permissionMode === "plan") throw new Error("Permission mode changed to Plan; native policy denies Delivery setters.");
		const result = await client.rpc(command, 60_000, { sessionId: meta.ompSessionId, sessionFile: meta.ompSessionFile, busy: true });
		if (!result.success) throw new Error(String(result.error ?? "Delivery setting rejected."));
		this.post({ type: "notice", level: "info", text: `${setting.label}: ${choice.mode} (this session only). Draft and attachments are unchanged.` });
	}

	private cancelFilePicker(): void {
		if (ChatPanel.filePicker?.panel === this) ChatPanel.filePicker.source.cancel();
	}

	private async pickAttachments({ operationId, target }: Extract<FromWebview, { type: "pickFiles" }>): Promise<void> {
		const cwd = this.meta?.cwd;
		const generation = this.composerGeneration;
		const source = new vscode.CancellationTokenSource();
		ChatPanel.filePicker?.source.cancel();
		ChatPanel.filePicker = { panel: this, source };
		const current = () => ChatPanel.filePicker?.source === source && !source.token.isCancellationRequested && !this.disposed &&
			this.webviewReady && this.composerGeneration === generation && this.meta?.cwd === cwd;
		let result: { images: ImageAttachment[]; files: FileAttachment[] } | undefined;
		try {
			const picked = await pickSessionFiles(cwd, source.token, operationId !== undefined);
			if (!current() || !picked?.length || operationId !== undefined && picked.length !== 1) return;
			const images: ImageAttachment[] = [];
			const files: FileAttachment[] = [];
			let rejected: string[] | undefined;
			for (const uri of picked) {
				const filePath = uri.fsPath;
				const name = path.basename(filePath);
				const mimeType = IMAGE_MIME[path.extname(name).toLowerCase()];
				const stat = await vscode.workspace.fs.stat(uri);
				if (!current()) return;
				if (target !== "reference" && mimeType && stat.size < WEBVIEW_LIMITS.attachmentBytes) {
					const bytes = await vscode.workspace.fs.readFile(uri);
					if (!current()) return;
					images.push({ data: Buffer.from(bytes).toString("base64"), mimeType, name });
				} else if (target !== "reference" && stat.size <= WEBVIEW_LIMITS.attachmentBytes && isQueueAttachmentPath(filePath)) {
					const bytes = await vscode.workspace.fs.readFile(uri);
					if (!current()) return;
					files.push({ name, data: Buffer.from(bytes).toString("base64"), size: bytes.byteLength });
				} else {
					if (!boundedString(filePath, WEBVIEW_LIMITS.path, 1) || /[\r\n]/.test(filePath)) {
						if (operationId !== undefined) throw new Error("The selected path cannot be used in the composer.");
						(rejected ??= []).push(JSON.stringify(filePath));
						continue;
					}
					files.push({ name, path: filePath, size: stat.size });
				}
			}
			if (target !== "reference") for (const file of files) if (file.path) this.pickedAttachments.add(file.path);
			if (images.length || files.length) result = { images, files };
			if (rejected) this.post({ type: "notice", level: "warning", text: `Files not attached because their paths are unsupported: ${rejected.join(", ")}.` });
		} catch (error) {
			if (current()) throw error;
		} finally {
			if (current()) {
				if (operationId !== undefined) this.post({ type: "attachFiles", operationId, ...(result ?? { images: [], files: [] }) });
				else {
					if (result) this.post({ type: "attachFiles", ...result });
					this.focusComposer();
				}
			}
			if (ChatPanel.filePicker?.source === source) ChatPanel.filePicker = undefined;
			source.dispose();
		}
	}

	// ---------- webview -> host ----------
	private async onWebviewMessage(m: FromWebview): Promise<void> {
		if (this.disposed) return;
		const client = this.client;
		switch (m.type) {
			case "scaleSample":
				this.connection.scale?.webviewSample(this.scaleSurface, m);
				return;
			case "eventBatchStage": {
				const batch = this.pendingEventBatch;
				if (batch?.receipt !== m.receipt || batch.postedAt === undefined || !this.lifecycle.debugEnabled) return;
				if (m.stage === "received" && batch.receivedAt === undefined) {
					batch.receivedAt = m.at;
					this.connection.scale?.recordTiming("batchPostToReceive", m.at - batch.postedAt);
				} else if (m.stage === "applied" && batch.appliedAt === undefined) {
					batch.appliedAt = m.at;
					if (batch.receivedAt !== undefined) this.connection.scale?.recordTiming("batchReceiveToApply", m.at - batch.receivedAt);
				}
				return;
			}
			case "eventBatchApplied": {
				const batch = this.releaseEventBatch(m.receipt);
				if (!batch) return;
				if (batch.appliedAt !== undefined) this.connection.scale?.recordTiming("batchApplyToAck", Date.now() - batch.appliedAt);
				if (batch.logged) this.lifecycle.write(`applied batch=${m.receipt} handled=${m.handled}`);
				if (m.drops && this.lifecycle.debugEnabled) for (const [reason, count] of Object.entries(m.drops)) this.lifecycle.drop(`webview ${reason} batch=${m.receipt} count=${count}`);
				return;
			}
			case "eventDrop":
				if (this.lifecycle.debugEnabled) this.lifecycle.drop(`webview ${m.reason}`);
				return;
			case "ready": {
				this.webviewReady = true;
				this.chatFocused = false;
				this.composerBound = false;
				// A reloaded webview cannot acknowledge deliveries to the previous instance.
				this.webviewInstance = {};
				// Request IDs restart on reload. Keep the compact reservation, not the old draft's claim on its result.
				if (this.contextOperations?.compact) delete this.contextOperations.compact.promptId;
				this.pendingEventBatch = undefined;
				this.scheduleFlush(0);
				// A reload may have captured its state before the explicit open reached the webview.
				const followOutputId = this.followOutputId;
				if (followOutputId && followOutputId !== m.followOutputId) {
					this.transcriptAnchor = undefined;
					this.post({ type: "followOutput", id: followOutputId });
				} else this.transcriptAnchor = m.anchor;
				this.connection.scale?.surfaceReloaded(this.scaleSurface);
				if (this.lifecycle.debugEnabled) void this.postDiagnostic({ type: "eventDiagnostics", enabled: true });
				this.lifecycle.write("webview-ready");
				this.connection.dialogs.refresh();
				const current = this.meta;
				const meta = this.stoppedMeta ?? current;
				if (!meta) return;
				this.bootstrap(meta);
				const snap = this.snapshot;
				if (current?.status === "stopped") this.restoreStopped(current);
				else if (meta.status !== "stopped" && snap) {
					this.authoritativeTranscript = snap.meta.status !== "starting";
					this.sendSnapshot(snap, true);
				}
				return;
			}
			case "chatFocused":
				this.chatFocused = this.surface.visible;
				this.focusEmitter.fire();
				return;
			case "chatBlurred":
				this.chatFocused = false;
				return;
			case "requestTranscriptPage":
				this.relayTranscriptPage(m);
				return;
			case "saveDraftAttachments": {
				if (!this.composerBound || m.sessionId !== this.sessionId) return;
				this.assertPicked(m.attachments.files);
				const saved = this.connection.draft.saveAttachments(m.attachments, m.previousIds, this.surface.webview);
				if (saved !== m.attachments) this.post({ type: "draftAttachmentsChanged", sessionId: this.sessionId, previousIds: m.attachments.ids, attachments: saved });
				return;
			}
			case "saveDraft": {
				if (!this.composerBound || m.sessionId !== this.sessionId) return;
				const saved = this.connection.draft.save(m.draft, m.previousId, this.surface.webview);
				if (saved.id !== m.draft.id) this.post({ type: "draftChanged", sessionId: this.sessionId, previousId: m.draft.id, draft: saved });
				return;
			}
			case "prompt":
				await this.submitPrompt(m);
				return;
			case "deliverySettings":
				try { await this.deliverySettings(m.context); }
				catch (error) { this.post({ type: "error", message: error instanceof Error ? error.message : String(error) }); }
				return;
			case "abort": {
				try {
					this.assertComposerContext(m.context);
					if (!client?.connected) throw new Error("Session is disconnected; interruption outcome is unknown.");
					const result = await client.rpc({ type: "abort" });
					if (!result.success) throw new Error(String(result.error ?? "Interruption request rejected."));
					if (m.requestId !== undefined) this.post({ type: "abortResult", requestId: m.requestId, accepted: true });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (m.requestId !== undefined) this.post({ type: "abortResult", requestId: m.requestId, accepted: false, message });
					else this.post({ type: "error", message });
				}
				return;
			}
			case "uiResponse": {
				const error = this.connection.dialogs.answer(this.dialogSurface, m.res);
				if (error) this.post({ type: "uiRejected", id: m.res.id, message: error });
				return;
			}
			case "openFile": {
				await openFile(this.candidatePath(m.path), m.line, m.column, this.surface.viewColumn);
				return;
			}
			case "openLink":
				await openLink(m.url, this.meta, this.surface.viewColumn);
				return;
			case "openDiff":
				await this.openDiff(m.toolCallId, m.path);
				return;
			case "requestDiff":
				this.enqueueDiff(m);
				return;
			case "copy":
				await vscode.env.clipboard.writeText(m.text);
				void vscode.window.setStatusBarMessage("$(copy) Copied", 2000);
				return;
			case "expandSnippet": {
				const snippet = this.snippets.find(s => s.name === m.name);
				if (snippet) this.insertText(this.fillSnippet(snippet.prompt));
				return;
			}
			case "pickFiles":
				await this.pickAttachments(m);
				return;
			case "symbolInfo":
				this.post({ type: "symbolInfo", name: m.name, ...(await chatSymbolInfo(m.name, this.meta?.cwd)) });
				return;
			case "openSymbol":
				await openChatSymbol(m.name, this.meta?.cwd, this.surface.viewColumn);
				return;
			case "resolvePaths": {
				const resolved: Record<string, string> = {};
				for (const candidate of m.candidates) {
					const abs = this.candidatePath(candidate);
					if (fs.existsSync(abs)) resolved[candidate] = abs;
				}
				this.post({ type: "pathsResolved", reqId: m.reqId, resolved });
				return;
			}
			case "suggestFiles": {
				const cwd = this.meta?.cwd;
				if (!cwd) return;
				const q = m.query.replace(/[[\]{}*?!]/g, "");
				const found = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(cwd), `**/*${q}*`), "**/{node_modules,.git,dist,out,build,__pycache__,.venv}/**", 40);
				const files = found.map(u => path.relative(cwd, u.fsPath)).sort((a, b) => a.length - b.length);
				this.post({ type: "fileSuggestions", reqId: m.reqId, files });
				return;
			}
			case "getModels": {
				if (!client?.connected) {
					this.postModelsFailure();
					return;
				}
				const binding = this.resetGeneration;
				const change = this.modelChange;
				await change;
				if (this.disposed || this.client !== client || this.resetGeneration !== binding || this.modelChange !== change) return;
				await this.postModels();
				return;
			}
			case "setModel": {
				const generation = ++this.modelChangeGeneration;
				const binding = this.resetGeneration;
				++this.modelOptionsGeneration;
				this.post({ type: "modelsUnavailable", reason: "invalidated" });
				const currentBinding = () => !this.disposed && this.client === client && this.resetGeneration === binding;
				const change = async () => {
					if (!currentBinding()) return;
					if (!client?.connected) {
						if (this.modelChangeGeneration === generation) this.postModelsFailure();
						return;
					}
					const res = await client.rpc({ type: "set_model", provider: m.provider, modelId: m.id });
					if (!currentBinding() || this.modelChangeGeneration !== generation) return;
					if (!res.success) {
						this.postModelsFailure(String(res.error ?? "Could not change the model."));
						return;
					}
					const levels = await this.postModels(m, generation);
					if (!levels || this.modelChangeGeneration !== generation) return;
					const configured = this.state?.thinkingLevel;
					if (!configured || configured === "off" || configured === "auto" || levels.includes(configured)) return;
					const reset = await client.rpc({ type: "set_thinking_level", level: "auto" });
					if (!reset.success) { this.post({ type: "error", message: String(reset.error) }); return; }
					if (!currentBinding() || this.modelChangeGeneration !== generation || this.state?.model?.provider !== m.provider || this.state.model.id !== m.id) return;
					this.state = { ...this.state, thinkingLevel: "auto", effectiveThinkingLevel: undefined, resolvedThinkingLevel: undefined };
					this.post({ type: "state", state: this.state });
					await this.postModels(m, generation);
				};
				const pending = this.modelChange.then(change);
				this.modelChange = pending.catch(() => {});
				await pending;
				return;
			}
			case "setThinking": {
				const res = await client?.rpc({ type: "set_thinking_level", level: m.level });
				if (res && !res.success) this.post({ type: "error", message: String(res.error) });
				return;
			}
			case "prewalk":
			case "skillful":
			case "advisor": {
				if (!client?.connected) {
					this.post({ type: "error", message: "Session is not running. Resume it first." });
					return;
				}
				if (m.type === "prewalk" && !this.serverCommands.some(command => command.name === "prewalk" && command.source === "builtin")) {
					this.post({ type: "error", message: "This OMP session does not offer the built-in /prewalk command." });
					return;
				}
				const message = m.type === "prewalk" ? (m.action === "arm" ? "/prewalk" : "/prewalk off") : `/${m.type} ${m.action}`;
				const res = await client.rpc({ type: "prompt", message });
				if (!res.success) this.post({ type: "error", message: String(res.error) });
				return;
			}
			case "removeQueued": {
				const meta = this.meta;
				if (!client?.connected || this.stoppedMeta || meta?.status === "stopped") {
					this.post({ type: "notice", level: "warning", text: "Not connected to the session. No removal request was sent; the queued message may still be delivered." });
					return;
				}
				const conversation = this.transcriptConversation;
				const result = await client.rpc({ type: "remove_queued_message", message: m.text, queue: m.queue }, 60_000, { sessionId: meta?.ompSessionId, sessionFile: meta?.ompSessionFile });
				if (this.disposed || this.transcriptConversation !== conversation) return;
				const removed = result.success ? rec(result.data)?.removed : undefined;
				if (removed !== true) this.post({
					type: "notice", level: "warning",
					text: removed === false ? "The message was no longer pending and could not be removed. It may already have been delivered." : "Could not confirm removal of the queued message. It may still be delivered. The removal was not retried.",
				});
				return;
			}
			case "rewindTo":
			case "forkFrom": {
				const entryId = await this.findUserEntry(m.text);
				if (!client || !entryId) {
					this.post({ type: "notice", level: "warning", text: "Could not locate that message on the current branch." });
					return;
				}
				if (m.type === "rewindTo") {
					const res = await client.rpc({ type: "branch", entryId });
					const data = rec(res.data) ?? {};
					if (!res.success) this.post({ type: "error", message: String(res.error) });
					else if (!data.cancelled) this.insertText(String(data.text ?? m.text).replace(PLAN_PROMPT_PREFIX, ""));
				} else {
					const res = await client.rpc({ type: "fork", entryId });
					if (!res.success) this.post({ type: "error", message: String(res.error) });
					else this.afterReset.push({ type: "notice", level: "info", text: "Forked: continuing from that message in a new transcript." });
				}
				return;
			}
			case "command":
				if ((m.name === "compact" || m.name === "toggleAutoCompact") && m.contextGeneration !== this.composerGeneration) return;
				await this.runCommand(m.name);
				return;
			case "setMode":
				if (this.meta && !(await setSessionPermissionMode(this.meta, m.mode))) this.post({ type: "notice", level: "warning", text: "Could not switch the permission mode: the session host is unreachable." });
				return;
			case "restoreCheckpoint":
				await this.checkpoints.restore(m.text);
				return;
			case "starModel": {
				const key = `${m.provider}/${m.id}`;
				const starred = this.starredModels();
				await this.globalState.update(STARRED_MODELS_KEY, starred.includes(key) ? starred.filter(k => k !== key) : [...starred, key]);
				await this.postModels();
				return;
			}
		}
	}

	/** Returns false when the originating conversation no longer owns the outcome. */
	private async compactContext(context: CommandContext): Promise<boolean> {
		const request = context.reserveContextAction("compact");
		if (typeof request === "string") {
			context.post({ type: "error", message: request });
			return true;
		}
		try {
			const result = await request.client.rpc({ type: "compact" }, 15 * 60_000, request.guard);
			if (!request.current()) return false;
			if (!result.success) context.post({ type: "error", message: String(result.error ?? "OMP refused to compact context.") });
			return true;
		} finally {
			request.release();
		}
	}

	private async runCommand(name: PanelCommand, context = this.commandContext()): Promise<void> {
		if (this.disposed) return;
		if (name === "closeSession") {
			this.dispose();
			return;
		}
		if (name === "compact") {
			await this.compactContext(context);
			return;
		}
		if (name === "fork") {
			// The in-place fork RPC replaces the parent's transcript and invalidates pending drafts.
			const source = this.contextMeta();
			if (!source || !context.client) throw new Error("Connect to the running session before forking the conversation.");
			const binding = { sessionId: this.sessionId, generation: this.composerGeneration };
			const { state, meta } = await this.deliveryState(binding, context.client, false);
			if (meta.ompSessionId !== source.ompSessionId || state.sessionId !== source.ompSessionId || this.contextMeta() !== meta) {
				throw new Error("The active conversation changed. Choose Fork conversation again on the current chat.");
			}
			const actions = this.contextActions(meta);
			if (meta.status !== "idle" || state.isSettled !== true || state.isStreaming || state.hasPendingAsyncWork || state.isCompacting || actions.compacting || actions.compactPending) {
				throw new Error("Wait for the session to finish working before forking the conversation.");
			}
			await this.openFork(meta);
			return;
		}
		if (await runSessionAction(name, context)) return;
		const meta = this.meta;
		switch (name) {
			case "undoTurn":
				await this.checkpoints.restore();
				return;
			case "redoTurn":
				await this.checkpoints.redo();
				return;
			case "voiceStart":
				await this.startVoice();
				return;
			case "voiceStop": {
				const res = await this.client?.rpc({ type: "live_stop" });
				if (res && !res.success) this.post({ type: "error", message: String(res.error) });
				return;
			}
			case "voiceMute": {
				const res = await this.client?.rpc({ type: "live_mute" });
				if (res && !res.success) this.post({ type: "error", message: String(res.error) });
				return;
			}
			case "openDashboard":
				await vscode.commands.executeCommand("ompPilot.dashboard");
				return;
			case "openBoard":
				await vscode.commands.executeCommand("ompPilot.board");
				return;
			case "openTui":
				await vscode.commands.executeCommand("ompPilot.continueInTerminal", this.sessionId);
				return;
			case "newSession":
				await vscode.commands.executeCommand("ompPilot.newSession", meta?.cwd);
				return;
			case "stopSession":
				await vscode.commands.executeCommand("ompPilot.stopSession", this.sessionId);
				return;
			case "resumeSession":
				await vscode.commands.executeCommand("ompPilot.resumeSession", this.sessionId, true);
				return;
			case "rename":
				await vscode.commands.executeCommand("ompPilot.renameSession", this.sessionId);
				return;
			case "sessionChanges":
				await vscode.commands.executeCommand("ompPilot.showChanges", this.sessionId);
				return;
			case "reviewChanges":
				await vscode.commands.executeCommand("ompPilot.reviewChanges", this.sessionId);
				return;
		}
	}

	/** Snippet text with `{{selection}}` / `{{file}}` filled in from the editor the user last used. */
	private fillSnippet(prompt: string): string {
		const { text, missing } = expandPlaceholders(prompt, placeholderValues(this.meta?.cwd));
		if (missing.length) this.post({ type: "notice", level: "warning", text: `Snippet placeholder ${missing.map(k => `{{${k}}}`).join(", ")} left empty: ${missing.includes("selection") ? "nothing is selected" : "no editor is open"}.` });
		return text;
	}

	/** Read the current branch from OMP; the displayed transcript can be a partial page. */
	private async transcriptMessages(): Promise<unknown[]> {
		const client = this.client;
		if (!client?.connected) throw new Error("Reconnect to the session host to use checkpoints.");
		const response = await client.rpc({ type: "get_messages" });
		if (!response.success) throw new Error(String(response.error ?? "Could not read the current branch."));
		const messages = rec(response.data)?.messages;
		if (!Array.isArray(messages)) throw new Error("OMP did not return the current branch messages.");
		return messages;
	}

	private async findUserEntry(text: string): Promise<string | undefined> {
		const res = await this.client?.rpc({ type: "get_branch_messages" });
		const msgs = Array.isArray(rec(res?.data)?.messages) ? (rec(res?.data)?.messages as unknown[]).map(x => rec(x) ?? {}) : [];
		const want = text.trim();
		const hit = [...msgs].reverse().find(x => String(x.text ?? "").trim() === want) ?? [...msgs].reverse().find(x => String(x.text ?? "").trim().startsWith(want.slice(0, 200)));
		return hit ? String(hit.entryId) : undefined;
	}

	private async openDiff(toolCallId: string, file?: string): Promise<void> {
		const change = this.changesByTool.get(toolCallId);
		if (change) {
			const target = file ? path.resolve(this.meta?.cwd ?? "", file) : undefined;
			const entry = target ? change.files.find(entry => path.resolve(this.meta?.cwd ?? "", entry.path) === target) : change.files[0];
			if (!entry) return;
			await openToolDiff(this.snapshots, this.sessionId, change, entry.path, this.surface.viewColumn);
			return;
		}
		const texts = this.editTexts.get(toolCallId);
		const t = file ? texts?.find(entry => path.resolve(this.meta?.cwd ?? "", entry.path) === path.resolve(this.meta?.cwd ?? "", file)) : texts?.[0];
		if (t) {
			await openTextDiff(this.snapshots, t.path, t.oldText, t.newText, `${path.basename(t.path)} (omp edit)`, this.surface.viewColumn);
			return;
		}
	}

	dispose(releaseSurface = true): void {
		if (this.disposed) return;
		this.disposed = true;
		this.webviewReady = false;
		this.connection.draft.flush();
		this.deferredComposerActions = undefined;
		this.cancelFilePicker();
		this.stoppedRestore = undefined;
		this.pendingTranscriptHead = undefined;
		this.stoppedTranscript = undefined;
		this.diffQueue.clear();
		clearTimeout(this.flushTimer);
		if (this.lifecycle.debugEnabled) {
			let dropped = 0;
			for (const message of this.outbox) if (message?.type === "event") dropped++;
			if (dropped) this.lifecycle.drop(`panel-disposed count=${dropped}`);
		}
		this.outbox = [];
		this.pendingEventBatch = undefined;
		try {
			for (const subscription of this.subs) subscription.dispose();
		} finally {
			// Remove controller registries before any physical surface release can throw.
			this.disposeEmitter.fire();
			this.disposeEmitter.dispose();
			this.focusEmitter.dispose();
			if (releaseSurface) this.surface.release();
		}
	}
}
