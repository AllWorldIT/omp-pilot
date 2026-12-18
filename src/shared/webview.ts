// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Extension <-> webview postMessage contract.
import type { FileDiff } from "./diff";
import type { PermissionMode } from "./permissions";
import type { ChatTranscriptPage, FileChange, OmpFrame, RunningTool, SessionMeta, SessionPresentation, TaskQueue, TranscriptPageDirection, TranscriptReceipt, UiRequest } from "./protocol";
import type { SessionUsage } from "./response-usage";
import type { ScaleStats } from "./scale-stats";

export interface SlimState extends SessionUsage {
	model?: { provider: string; id: string; name?: string; contextWindow?: number; reasoning?: boolean; thinkingDefaultLevel?: string };
	/** Configured selector retained from OMP events or successful set_thinking_level responses. */
	thinkingLevel?: string;
	effectiveThinkingLevel?: string;
	resolvedThinkingLevel?: string;
	isStreaming?: boolean;
	isCompacting?: boolean;
	sessionName?: string;
	fastModeEnabled?: boolean;
	autoCompactionEnabled?: boolean;
	/** A native compaction receipt is active even when the work does not block prompts. */
	contextCompacting?: boolean;
	manualCompactionPending?: boolean;
	autoCompactionPending?: boolean;
	queuedMessages?: { steering: string[]; followUp: string[]; liveSteered?: number };
	todoPhases?: Array<{ name: string; tasks: Array<{ content: string; status: string }> }>;
	goal?: { objective?: string; status?: string; [key: string]: unknown } | null;
	/** Last canonical subagent lookup failed; retained progress may be incomplete. */
	subagentsUnavailable?: string;
	[key: string]: unknown;
}

export const CONTEXT_HOST_UPGRADE = "Use Upgrade Session Host before changing context.";

/** Host-confirmed values and admission state for both Context action placements. */
export interface ContextActionsState {
	generation: number;
	writable: boolean;
	hostUpgradeRequired?: true;
	compacting: boolean;
	compactPending: boolean;
	autoCompactionPending: boolean;
	autoCompactionEnabled?: boolean;
}

export interface SlashCommand {
	name: string;
	description?: string;
	input?: { hint?: string };
	aliases?: string[];
	subcommands?: Array<{ name: string; description?: string; usage?: string }>;
	source?: "builtin" | "skill" | "extension" | "custom" | "mcp_prompt" | "file";
	/** Implemented by the VS Code extension rather than omp's RPC command table. */
	local?: boolean;
}

/** Per-file structured diffs keyed by absolute path. */
export type DiffsByPath = Record<string, FileDiff>;

/** Captured inputs available for optional inline rendering, not transcript evidence. */
export interface InlineDiffSource {
	toolCallId: string;
	revision: number;
	paths: string[];
}

export interface ImageAttachment {
	data: string;
	mimeType: string;
	name?: string;
}

/**
 * Non-image attachment (PDF, docs, archives, code…). Pasted/dropped files carry `data` and are
 * written next to the session on the remote; files picked from the remote disk carry `path`.
 */
export interface FileAttachment {
	name: string;
	mimeType?: string;
	size?: number;
	data?: string;
	path?: string;
}

/** Session defaults while working. Queuing a task applies to one draft only. */
export const BUSY_SEND_ACTIONS = ["steer", "followUp", "interrupt"] as const;
export type BusySendAction = typeof BUSY_SEND_ACTIONS[number];

/** Invalidated when the host replaces the active conversation. */
export interface ComposerContext { sessionId: string; generation: number }

/** A native edit uses its request revision as the ID; subsequent edits get fresh IDs and retain the revision. */
export interface StoredDraft { id: string; text: string; revision?: string }

/** IDs follow images then files and survive tray edits, including duplicate names and bytes. */
export interface DraftAttachments { images: ImageAttachment[]; files: FileAttachment[]; ids: string[] }

/** Folder/launcher defaults, never the active session's flags or resolved thinking. */
export interface ChatSettingDefaults {
	/** Exact configured model identity; absent when discovery cannot resolve it. */
	model?: { provider: string; id: string };
	/** OMP's defaultThinkingLevel setting, used when no model/launch default is concrete. */
	thinkingLevel?: string;
	/** Explicit project/launcher --thinking, independent of the selected model. */
	launchThinkingLevel?: string;
	/** Selector suffix for `model` only (explicit launch model or OMP's default role). */
	modelThinkingLevel?: string;
	permissionMode?: PermissionMode;
}

/** Opt-in disclosures for retained read-tool evidence. */
export interface ReadEvidenceSettings {
	showOriginalOutput: boolean;
	showCompleteArguments: boolean;
	showRawResultEvidence: boolean;
}

/** Optional disclosures keyed by the effective tool name, not the transport wrapper. */
export type ToolEvidenceSettings = Readonly<Record<string, {
	showCompleteArguments?: boolean;
	showRawResultEvidence?: boolean;
}>>;

/** Model metadata retained from OMP's `get_available_models` descriptors. */
export interface ModelOption {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
	/** Only OMP model.thinking.defaultLevel; absent metadata is not a global default. */
	thinkingDefaultLevel?: string;
	input?: string[];
	/** OMP reports null when the provider does not report a context limit. */
	contextWindow?: number | null;
}

export type { TranscriptReceipt } from "./protocol";

/** Ordered live events from one panel flush; control messages are separate boundaries. */
export interface WebviewEventBatch { type: "events"; events: OmpFrame[]; receipt?: number; transcriptReceipts?: (TranscriptReceipt | null)[]; scalePostedAt?: number }

/** Stable, payload-free reasons returned by the live event dispatcher. */
export const EVENT_DROP_REASONS = ["invalid-irc", "message-not-projected", "duplicate-replay", "draft-protected-on-replay", "retained-side-question", "unsupported-event", "unsupported-ui-method", "handler-failed"] as const;
export type EventDropReason = typeof EVENT_DROP_REASONS[number];

export type ToWebview =
	| { type: "eventDiagnostics"; enabled: boolean }
	| { type: "scaleSample"; id: number }
	| { type: "bootstrap"; meta: SessionMeta; connected: boolean; home: string; commands: SlashCommand[]; draft?: StoredDraft | null; draftAttachments?: DraftAttachments }
	| {
			type: "init";
			meta: SessionMeta;
			draft?: StoredDraft | null;
			draftAttachments?: DraftAttachments;
			messages: unknown[];
			inflight: { messageId: string; message: unknown } | null;
			runningTools: RunningTool[];
			pendingUi: UiRequest[];
			presentation: SessionPresentation;
			subagents: OmpFrame[];
			runtimeEvents?: OmpFrame[];
			transcriptPage?: ChatTranscriptPage;
			/** The retained rows are an excerpt; there is no source for further history. */
			transcriptExcerpt?: true;
			conversationId?: string;
			state: SlimState | null;
			commands: SlashCommand[];
			changes: FileChange[];
			diffGeneration: number;
			inlineDiffSources: InlineDiffSource[];
			connected: boolean;
			home: string;
			queue: TaskQueue | null;
	  }
	| { type: "event"; ev: OmpFrame; transcriptReceipt?: TranscriptReceipt }
	| { type: "state"; state: SlimState | null }
	| { type: "contextActions"; state: ContextActionsState }
	| { type: "meta"; meta: SessionMeta }
	| { type: "change"; change: FileChange; source: InlineDiffSource }
	| { type: "diffSource"; source: InlineDiffSource }
	| { type: "diffs"; generation: number; toolCallId: string; revision: number; diffs: DiffsByPath }
	| { type: "uiResolved"; id: string }
	| { type: "dialogs"; requests: UiRequest[] }
	| { type: "uiRejected"; id: string; message: string }
	| { type: "reset"; messages: unknown[]; state: SlimState | null; changes: FileChange[]; diffGeneration: number; inlineDiffSources: InlineDiffSource[]; inflight: { messageId: string; message: unknown } | null; runningTools: RunningTool[]; presentation: SessionPresentation; subagents: OmpFrame[]; runtimeEvents?: OmpFrame[]; transcriptPage?: ChatTranscriptPage; conversationId?: string }
	| { type: "transcriptPage"; generation: number; requestId: number; page: ChatTranscriptPage; error?: never }
	| { type: "transcriptPage"; generation: number; requestId: number; page?: never; error: string }
	| { type: "connection"; connected: boolean }
	| { type: "pathsResolved"; reqId: number; resolved: Record<string, string> }
	/** Lazy chat symbol link resolution (inline code like `FooBar`, `foo.bar()`). */
	| { type: "symbolInfo"; name: string; found: boolean; location?: string; kind?: string; hover?: string }
	| { type: "fileSuggestions"; reqId: number; files: string[] }
	/** `starred`: `provider/id` keys the person pinned to the top of the picker. */
	| { type: "models"; models: ModelOption[]; levels: string[]; starred: string[]; model?: SlimState["model"] }
	| { type: "modelsUnavailable"; reason: "failed" | "invalidated" }
	/** Deferred host actions must not activate a chat the person has since left. */
	| { type: "insertText"; text: string; requireFocus?: true }
	| { type: "focusComposer"; requireFocus?: true }
	| { type: "followOutput"; id: string }
	| { type: "bashResult"; command: string; output: string; exitCode?: number; cancelled?: boolean }
	| { type: "notice"; level: "info" | "warning" | "error"; text: string; markdown?: boolean }
	| { type: "attachFiles"; images: ImageAttachment[]; files: FileAttachment[]; operationId?: number }
	| { type: "commands"; commands: SlashCommand[] }
	| { type: "queue"; queue: TaskQueue | null }
	/** Chat presentation, busy Enter delivery and known configured defaults (sent on init/change). */
	| { type: "chatConfig"; toolCardsCollapsed: boolean; sendWhileBusy: "steer" | "followUp"; settingDefaults: ChatSettingDefaults; readEvidence?: ReadEvidenceSettings; toolEvidence?: ToolEvidenceSettings }
	/** Only the named pending prompt still owns its outcome across this history refresh. */
	| { type: "composerContext"; context: ComposerContext; retainPromptId?: number }
	| { type: "draftChanged"; sessionId: string; previousId?: string; draft: StoredDraft }
	| { type: "draftAttachmentsChanged"; sessionId: string; previousIds: string[]; attachments: DraftAttachments }
	/** Admission only, not completion of the requested work. */
	| { type: "promptResult"; requestId: number; accepted: boolean; message?: string }
	| { type: "abortResult"; requestId: number; accepted: boolean; message?: string }
	/** Checkpoint redo stack of this chat (non-empty after restoring a checkpoint). */
	| { type: "checkpoints"; redo: number }
	/** Empty the composer when it still holds exactly `text` (a redo makes the restored prompt stale). */
	| { type: "clearComposerIf"; text: string }
	| { type: "error"; message: string };

export type PanelCommand =
	| "compact"
	| "newSession"
	| "newInPlace"
	| "stopSession"
	| "closeSession"
	| "resumeSession"
	| "resumeTranscript"
	| "rename"
	| "sessionChanges"
	| "reviewChanges"
	| "fork"
	| "rewind"
	| "stats"
	| "copyLast"
	| "toggleFast"
	| "toggleAutoCompact"
	| "goal"
	| "login"
	| "logout"
	| "agents"
	| "help"
	| "settings"
	| "undoTurn"
	| "redoTurn"
	| "voiceStart"
	| "voiceStop"
	| "voiceMute"
	| "openDashboard"
	| "openBoard"
	| "openTui";

export type FromWebview =
	| { type: "ready"; anchor?: string; followOutputId?: string }
	| { type: "chatFocused" }
	| { type: "chatBlurred" }
	| { type: "scaleSample"; id: number; generation?: number; stats: ScaleStats }
	| { type: "requestTranscriptPage"; generation: number; requestId: number; before: string | null; anchor?: string; direction?: TranscriptPageDirection }
	| { type: "eventBatchStage"; receipt: number; stage: "received" | "applied"; at: number }
	| { type: "eventBatchApplied"; receipt: number; handled: number; drops?: Partial<Record<EventDropReason, number>> }
	| { type: "eventDrop"; reason: EventDropReason }
	| { type: "saveDraft"; sessionId: string; previousId?: string; draft: StoredDraft }
	| { type: "saveDraftAttachments"; sessionId: string; previousIds: string[]; attachments: DraftAttachments }
	| { type: "prompt"; text: string; images?: ImageAttachment[]; files?: FileAttachment[]; requestId?: number; context?: ComposerContext; delivery?: BusySendAction; draftId?: string; attachmentIds?: string[] }
	| { type: "abort"; requestId?: number; context?: ComposerContext }
	| { type: "deliverySettings"; context: ComposerContext }
	| { type: "uiResponse"; res: { id: string; [k: string]: unknown } }
	| { type: "openFile"; path: string; line?: number; column?: number }
	| { type: "openDiff"; toolCallId: string; path?: string }
	| { type: "requestDiff"; generation: number; toolCallId: string; revision: number }
	| { type: "openLink"; url: string }
	| { type: "resolvePaths"; reqId: number; candidates: string[] }
	| { type: "symbolInfo"; name: string }
	| { type: "openSymbol"; name: string }
	| { type: "suggestFiles"; reqId: number; query: string }
	| { type: "getModels" }
	| { type: "setModel"; provider: string; id: string }
	| { type: "setThinking"; level: string }
	| { type: "advisor"; action: "on" | "off" | "status" }
	| { type: "skillful"; action: "on" | "off" | "status" }
	| { type: "prewalk"; action: "arm" | "disarm" }
	| { type: "removeQueued"; text: string; queue: "steering" | "followUp" }
	| { type: "command"; name: PanelCommand; contextGeneration?: number }
	| { type: "copy"; text: string }
	| ({ type: "pickFiles" } & ({ operationId?: never; target?: never } | { operationId: number; target: "attachment" | "reference" }))
	/** Insert prompt snippet `name` (without the `p:` prefix) with its placeholders expanded. */
	| { type: "expandSnippet"; name: string }
	/** Rewind / fork the conversation at the user message with this text. */
	| { type: "rewindTo"; text: string }
	| { type: "forkFrom"; text: string }
	| { type: "setMode"; mode: PermissionMode }
	/** Restore the checkpoint before the prompt with this text: files and conversation. */
	| { type: "restoreCheckpoint"; text: string }
	| { type: "starModel"; provider: string; id: string };
