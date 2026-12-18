// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Compose the chat webview and route host state, live events and replay.
import "./controls";
import type { ChatTranscriptPage, FileChange, OmpFrame, SessionMeta, SessionPresentation, UiRequest } from "../shared/protocol";
import { retryStatus } from "../shared/assistant-retry";
import { ircEventMessage } from "../shared/irc";
import { addScaleTiming, finishScaleTiming, getScaleWork, resetScaleWork, setScaleWorkEnabled, startScaleTiming } from "../shared/scale-stats";
import { sameReceived as sameValue } from "../shared/tool-result";
import { projectRawVoiceHistory, type TranscriptOutputMessage } from "../shared/transcript-output";
import { compareTranscriptCursors, TRANSCRIPT_PAGE_SIZE } from "../shared/transcript-page";
import type { ChatSettingDefaults, DiffsByPath, EventDropReason, InlineDiffSource, SlashCommand, SlimState, ToWebview, WebviewEventBatch } from "../shared/webview";
import { Dialogs } from "./components/session/dialogs";
import { h, post, rec, str, vscode } from "./dom";
import { installLinkHandler, onPathsResolved, setPathResolutionScope } from "./links";
import { resolveToolPath } from "./path-resolution";
import { getSessionLifecycle, type SessionState } from "./session-state";
import { createAnnouncementRegion, mountChatShell } from "./components/chat/chat-shell";
import { createComposer } from "./components/composer/composer";
import { createActiveTasks } from "./components/queue/active-tasks";
import { createTaskSurfaces } from "./components/queue/task-surfaces";
import { createContextActions, createContextUsage } from "./components/session/context-usage";
import { createModelPicker } from "./components/session/model-picker";
import { createPanelMenu } from "./components/session/panel-menu";
import { createPermissionMenu } from "./components/session/permission-menu";
import { createSessionFooter } from "./components/session/session-footer";
import { createSessionHeader } from "./components/session/session-header";
import { bindImageInteractions } from "./components/transcript/content-blocks";
import { latestThinkingSummaryLine } from "./components/transcript/received-text";
import { createTranscript } from "./components/transcript/transcript";
import type { FindSearchEntry } from "./components/transcript/find";
import { createTranscriptViewport } from "./components/transcript/transcript-viewport";
import { createDictation } from "./components/voice/dictation";
import { createLiveVoice } from "./components/voice/live-voice";

let meta: SessionMeta | null = null;
let state: SlimState | null = null;
let commands: SlashCommand[] = [];
let connected = false;
let hasConnected = false;
let transcriptReady = false;
let activeTaskSnapshotReady = false;
let restoringTranscript = false;
let liveQueueSeen = false;
let home = "";
const changesByTool = new Map<string, FileChange>();
let rawVoiceEvents: OmpFrame[] = [];
let canonicalVoiceMessages: readonly unknown[] = [];
const rawVoiceMessages = new Map<string, TranscriptOutputMessage>();
const diffsByTool = new Map<string, DiffsByPath>();
const inlineDiffSources = new Map<string, InlineDiffSource>();
let diffGeneration = -1;
const statuses = new Map<string, string>();
let runtimeTitle: string | undefined;
let transcriptExcerpt = false;
let findOpener: HTMLElement | null = null;

let agentBusy = false;
let awaitingAsyncWork = false;
let tailTurn: "running" | "ready" | undefined;
/** Checkpoint restores this chat can redo. */
let redoCount = 0;

const runtimeStatuses = new Map<string, string>();
const inFlightTools = new Set<string>();
const receivedRuntimeFrames = new Map<string, OmpFrame>();
let snapshotConversation: string | undefined;
// Work counters follow conversation replacement, not transcript cursor invalidation.
let scaleGeneration = 0;

let settingDefaults: ChatSettingDefaults = {};

let turnStartedAt: number | undefined;
const awaitingBackgroundLabel = "Awaiting background work";
let workingSummary: string | undefined;

function updateWorkingSummary(value: unknown): boolean {
	const message = rec(value);
	const content = message?.content;
	if (message?.role !== "assistant" || !Array.isArray(content)) return false;
	for (let i = content.length - 1; i >= 0; i--) {
		const block = rec(content[i]);
		if (block?.type !== "thinking" || block.summary !== true) continue;
		const line = latestThinkingSummaryLine(str(block.thinking));
		if (!line) continue;
		if (line === workingSummary) return false;
		workingSummary = line;
		return true;
	}
	return false;
}

const session: SessionState = {
	get meta() { return meta; },
	get state() { return state; },
	get connected() { return connected; },
	get lifecycle() { return getSessionLifecycle(meta?.status, connected, hasConnected, transcriptReady && !restoringTranscript); },
	get hasPendingInput() { return dialogView.hasPending; },
	get transcriptReady() { return transcriptReady; },
	get restoringTranscript() { return restoringTranscript; },
	get home() { return home; },
	get agentBusy() { return agentBusy || awaitingAsyncWork; },
	get settingDefaults() { return settingDefaults; },
};

const app = document.getElementById("app") as HTMLElement;
const menus = createPanelMenu(app);
const modelPicker = createModelPicker(session, menus);
const permissions = createPermissionMenu(session, menus);
const viewport = createTranscriptViewport(document.body.dataset.emptyBanner ?? "", document.body.dataset.pilotVersion, text => composer.fillComposer(text), beginTranscriptNavigation);
const tasks = createTaskSurfaces(session, () => input.focus());
const voice = createLiveVoice(() => {
	if (meta?.status !== "stopped") input.focus();
	else queueMicrotask(() => {
		// Session-stop chrome is replaced after retiring the old control bar.
		if (meta?.status === "stopped" && document.activeElement === document.body) header.banner.querySelector<HTMLElement>("vscode-button")?.focus();
	});
});
const contextActions = createContextActions(session, () => { renderFooter(); menus.refill(); });
const usage = createContextUsage(session, contextActions);
const liveRegion = createAnnouncementRegion();

const composer = createComposer({
	session, getCommands: () => commands, voiceBtn: voice.button, renderFooter,
	getSessionMenu: (): HTMLDetailsElement | null => header.disclosure(), setMode: permissions.setMode,
	appendNotice, shortPath, queueScroll: viewport.queueScroll,
	onPromptSent: clearReadyDivider,
	onDraftChange: (previous, next, change) => dictation.onDraftChange(previous, next, change),
});
const { input } = composer;
const activeTasks = createActiveTasks(() => input.focus());
const dialogView = new Dialogs(input);
const transcript = createTranscript({
	viewport, session, changesByTool, diffsByTool, shortPath, absPath, renderFooter,
	inlineDiffSources, requestDiff: source => post({ type: "requestDiff", generation: diffGeneration, toolCallId: source.toolCallId, revision: source.revision }),
	rememberPrompt: composer.rememberPrompt, focusComposer: opener => {
		if (meta?.status !== "stopped") { input.focus(); return; }
		if (!document.hasFocus()) return;
		const target = opener ?? findOpener;
		findOpener = null;
		if (target && target !== document.body && target.isConnected && !("disabled" in target && target.disabled)) {
			const rect = target.getBoundingClientRect();
			let left = Math.max(0, rect.left);
			let top = Math.max(0, rect.top);
			let right = Math.min(window.innerWidth, rect.right);
			let bottom = Math.min(window.innerHeight, rect.bottom);
			if (viewport.el.contains(target)) {
				for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
					const style = getComputedStyle(ancestor);
					const clipX = style.overflowX !== "visible";
					const clipY = style.overflowY !== "visible";
					if (clipX || clipY) {
						const clip = ancestor.getBoundingClientRect();
						if (clipX) { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
						if (clipY) { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
					}
					if (ancestor === viewport.el) break;
				}
			}
			const usable = rect.width > 0 && rect.height > 0 && right - left >= Math.min(24, rect.width) && bottom - top >= Math.min(24, rect.height);
			if (usable) {
				target.focus({ preventScroll: true });
				if (document.activeElement === target) return;
			}
		}
		viewport.el.focus({ preventScroll: true });
	},

	replayToolFrame: (event, retainedSnapshot) => reportEventDrop(handleEvent(event, true, retainedSnapshot)),
	onFindIntent: () => { promptJump?.abort(); },
	onFindNavigate: beginTranscriptNavigation,
});
const { tools, subagentIngestion, sideQuestions, addMessage } = transcript;
subagentIngestion.liveTasks = activeTasks;
const { renderQueue, renderWidgets, renderTodos, widgets } = tasks;
const dictation = createDictation({ input, setComposer: composer.setComposer, runtimeStatuses, renderFooter });
const header = createSessionHeader({
	session, contextActions, dialogs: dialogView, menus, permissions, getRedoCount: () => redoCount, getTitle: () => runtimeTitle,
	hasNativePrewalk: () => commands.some(command => command.name === "prewalk" && command.source === "builtin"),
	openFind: opener => { beginTranscriptNavigation(); findOpener = opener; transcript.findBar.open(opener); }, transcriptExcerpt: () => transcriptExcerpt,
	jumpLastPrompt: () => { void jumpLastPrompt(); },
	toggleAllCards: tools.toggleAllCards, openComposerHelp: composer.help.open,
	followButton: viewport.followButton,
	jumpButtons: [viewport.jumpStart, viewport.jumpLatest],
	setInputDisabled: disabled => { input.disabled = disabled; }, setStartersHidden: viewport.setStartersHidden,
	updateSendState: composer.updateSendState, persistSessionId: () => {
		if (meta) vscode.setState({ ...(rec(vscode.getState()) ?? {}), sessionId: meta.id });
	},
});
const footer = createSessionFooter({
	session, usage, modelPicker, permissions, statuses, runtimeStatuses,
	getComposerActivity: () => composer,
	updateBusySend: composer.updateBusySend, renderWarnings: composer.renderWarnings, renderActivity: composer.renderActivity,
	announce: liveRegion.announce, updateSendState: composer.updateSendState,
});

composer.mount(tasks.queueBox, voice.el, tasks.widgetBox, tasks.belowWidgetBox, footer.el);
mountChatShell(app, {
	header: header.el, banner: header.banner, activeTasks: activeTasks.el, find: transcript.findBar.el, transcript: viewport.el,
	dialogs: dialogView.el, todos: tasks.todoBox, questions: dialogView.questions, composer: composer.el, help: composer.help.el, liveRegion: liveRegion.el,
});

composer.connectInput();
installLinkHandler();
composer.bindDeliveryDismissal();
bindImageInteractions();
viewport.bindScrolling(onTranscriptScroll, edge => { void jumpTranscript(edge); }, queuePrefetch);
menus.bindDismissal();
composer.bindInput({ transcript: viewport.el, closeOpenMenu: menus.closeOnEscape, openFind: () => { beginTranscriptNavigation(); findOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null; transcript.findBar.open(findOpener ?? undefined); }, toggleAllCards: tools.toggleAllCards });

function renderHeader(): void {
	header.render();
	viewport.setNavigationReady(transcriptReady && !restoringTranscript);
	updatePromptNavigation();
}

function isCompacting(): boolean {
	return state?.isCompacting === true || !!runtimeStatuses.get("compaction")?.includes("…");
}

function isBusy(): boolean {
	return isCompacting() || !awaitingAsyncWork && (agentBusy || state?.isStreaming === true);
}

function setAwaitingAsyncWork(awaiting: boolean): void {
	awaitingAsyncWork = awaiting;
	if (awaiting) {
		turnStartedAt = undefined;
		runtimeStatuses.delete("agent");
	}
}

function restoreActivityPhase(meta: SessionMeta): void {
	setAwaitingAsyncWork(meta.awaitingAsyncWork === true && (meta.status === "working" || meta.status === "waiting"));
}

function clearReadyDivider(): void {
	if (tailTurn === "ready") tailTurn = undefined;
	viewport.renderReady(false);
}

function settleTailTurn(): void {
	if (tailTurn === "running") tailTurn = composer.interruptRequested || composer.providerFailed ? undefined : "ready";
}

function renderWorkingActivity(busy: boolean): void {
	const show = connected && !composer.interruptRequested && !composer.providerFailed && busy;
	const compacting = isCompacting();
	viewport.renderActivity(show ? (compacting ? "Compacting..." : workingSummary ?? "Working...") : undefined, show && compacting);
	const phase = compacting ? "Compacting…" : awaitingAsyncWork ? awaitingBackgroundLabel :
		runtimeStatuses.get("retry") || runtimeStatuses.get("agent") || "";
	activeTasks.setRootActivity(phase);
}

function renderFooter(): void {
	if (restoringTranscript) return;
	footer.setToolCount(connected ? inFlightTools.size : undefined);
	const busy = isBusy();
	if (!busy) workingSummary = undefined;
	const ready = footer.render(busy || awaitingAsyncWork, busy ? turnStartedAt : undefined, awaitingAsyncWork && !busy ? awaitingBackgroundLabel : undefined);
	activeTasks.setAvailable(connected && activeTaskSnapshotReady && meta?.status !== "stopped");
	renderWorkingActivity(busy);
	viewport.renderReady(tailTurn === "ready" && ready);
}
function appendNotice(text: string, level?: "info" | "warning" | "error", markdown?: boolean): void { transcript.appendNotice(text, level, markdown); }

function shortPath(p: string): string {
	const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(p);
	const normalized = windows ? p.replaceAll("\\", "/") : p;
	const fromSession = relativeDisplayPath(normalized, meta?.cwd, windows);
	if (fromSession !== undefined) return fromSession;
	const fromHome = relativeDisplayPath(normalized, home, windows);
	return fromHome === undefined ? p : `~/${fromHome}`;
}

function relativeDisplayPath(path: string, root: string | undefined, windows: boolean): string | undefined {
	if (!root) return;
	const prefix = `${(windows ? root.replaceAll("\\", "/") : root).replace(/\/+$/, "")}/`;
	if (path.length <= prefix.length) return;
	const head = path.slice(0, prefix.length);
	if (windows ? head.toLowerCase() === prefix.toLowerCase() : head === prefix) return path.slice(prefix.length);
}

function absPath(p: string): string {
	return resolveToolPath(p, meta?.cwd ?? "", home);
}

function applyPresentation(presentation: SessionPresentation): void {
	statuses.clear();
	for (const [key, value] of Object.entries(presentation.statuses)) statuses.set(key, value);
	widgets.clear();
	for (const [key, value] of Object.entries(presentation.widgets)) widgets.set(key, value);
	runtimeTitle = presentation.title;
	composer.restoreSnapshotEditorText(presentation.composerRevision, presentation.composerText);
	renderWidgets();
}

// ---------- events from omp ----------
function resetTranscript(): void {
	workingSummary = undefined;
	tailTurn = undefined;
	setAwaitingAsyncWork(false);
	activeTasks.resetRootActivity();
	usage.close();
	transcript.reset();
	resetScaleWork();
	scaleGeneration++;
	receivedRuntimeFrames.clear();
	inFlightTools.clear();
	dialogView.clearAskPreviews();
	runtimeStatuses.clear();
	voice.clear(connected && meta?.status !== "stopped");
	dictation.reset();
	composer.clearPromptHistory();
}

/** A refresh enriches stable views; only a true conversation boundary discards them. */
function* reconcileSnapshot(msg: SnapshotMessage, messages: unknown[], events: readonly OmpFrame[]): Generator<void, [sameConversation: boolean, assistantRestarted: boolean]> {
	const identity = msg.conversationId || str(state?.sessionId) || meta?.ompSessionId || meta?.id || "unbound";
	const same = snapshotConversation !== undefined && snapshotConversation === identity;
	if (!same) {
		resetTranscript();
		// A reset has no pending-request snapshot; an init reconciles its own assignments by ID.
		if (msg.type === "reset") dialogView.replace([]);
	}
	snapshotConversation = identity;
	// Retained frames are history; only the connected host's current presentation can restore controls.
	if (connected && meta?.status !== "stopped") voice.restore(msg.presentation.voicePhase);
	if (same) {
		yield* tools.preserveSnapshotExecutions(msg.runningTools, events, messages);
		const separatedTail = !!edges.newer.cursor && !msg.transcriptPage?.after && !!snapshotPageAnchor && !!msg.transcriptPage?.anchor && compareTranscriptCursors(snapshotPageAnchor, msg.transcriptPage.anchor) !== undefined;
		return [true, yield* transcript.refreshMessages(messages, msg.transcriptPage?.subagents ?? msg.subagents, msg.inflight, events, msg.transcriptPage, separatedTail ? gapKey : undefined)];
	}
	yield* transcript.loadMessages(messages, msg.transcriptPage?.subagents ?? msg.subagents, msg.inflight, events, msg.transcriptPage);
	return [false, false];
}

function recoverVoiceHistory(events: OmpFrame[], messages: readonly unknown[]): TranscriptOutputMessage[] {
	rawVoiceEvents = events.filter(event => ["live_phase", "live_transcript", "live_end"].includes(event.type) || event.type === "message_end" && rec(event.message)?.customType === "pilot-voice");
	canonicalVoiceMessages = messages;
	const recovered = projectRawVoiceHistory(rawVoiceEvents, messages);
	const canonicalSegments = new Set(messages.flatMap(value => { const message = rec(value); const segment = rec(message?.record)?.voiceSegment; return message?.customType === "pilot-voice" && typeof segment === "string" ? [segment] : []; }));
	for (const [id, message] of rawVoiceMessages) if (canonicalSegments.has(str(rec(message.record)?.voiceSegment))) transcript.removeMessage(id, true);
	rawVoiceMessages.clear();
	for (const message of recovered) rawVoiceMessages.set(message.messageId, message);
	return recovered;
}

let debugEvents = false;

function reportEventDrop(reason: EventDropReason | void): void {
	if (debugEvents && reason) post({ type: "eventDrop", reason });
}

function* replayRuntime(events: readonly OmpFrame[], messages: readonly unknown[], paged = false): Generator<void> {
	yield* transcript.prepareToolReplay(events);
	const retainedTopics = new Set<string>();
	for (const value of messages) {
		const message = rec(value);
		if (message?.role !== "sideQuestion") continue;
		const id = str(rec(message.record)?.id);
		if (id) retainedTopics.add(id);
	}
	for (const event of events) {
		const work = getScaleWork();
		if (work) work.runtimeVisited++;
		if (paged && transcript.isPageRuntimeRow(event)) continue;
		if (event.type === "extension_ui_request" || event.type === "live_phase" || event.type === "live_levels" || event.type === "live_transcript" || event.type === "live_end") continue; // Restored by presentation or voice history.
		if (event.type === "dictation_state" || event.type === "dictation_transcript" || event.type === "dictation_end") {
			reportEventDrop("draft-protected-on-replay");
			continue;
		}
		if ((event.type === "btw_record" || event.type === "btw_delta") && retainedTopics.has(str(rec(event.record)?.id) || str(event.recordId))) {
			reportEventDrop("retained-side-question");
			continue;
		}
		if (!transcript.isDeferredToolFrame(event)) reportEventDrop(handleEvent(event, true, true));
		yield;
	}
}

/** Explicit browser boundary policy. Control frames do not create conversation records. */
export const EVENT_POLICIES: Readonly<Record<string, "surface" | "control" | "internal" | "unsupported">> = {
	agent_start: "control", agent_end: "control", turn_start: "internal", turn_end: "internal",
	message_start: "surface", message_update: "surface", message_end: "surface",
	tool_execution_start: "surface", tool_execution_update: "surface", tool_stream_update: "surface", tool_execution_end: "surface",
	subagent_lifecycle: "surface", subagent_progress: "surface", subagent_event: "surface",
	auto_compaction_start: "surface", auto_compaction_end: "surface", manual_compaction_start: "surface", manual_compaction_end: "surface",
	auto_retry_start: "surface", auto_retry_end: "surface", retry_fallback_applied: "surface", retry_fallback_succeeded: "control",
	cache_warming_start: "control", cache_warming_end: "control", model_changed: "control", thinking_level_changed: "control",
	config_warnings_changed: "surface", goal_updated: "surface", queue_update: "surface", advisor_cost_changed: "control", advisor_yielded: "internal",
	ttsr_triggered: "surface", todo_reminder: "surface", todo_auto_clear: "control", irc_message: "surface", notice: "surface",
	btw_delta: "surface", btw_record: "surface", extension_ui_request: "surface",
	host_tool_call: "unsupported", host_tool_cancel: "unsupported", host_uri_request: "unsupported", host_uri_cancel: "unsupported",
	ready: "control", response: "control", prompt_result: "control", session_settled: "control", extension_error: "surface",
	available_commands_update: "control", command_output: "surface", session_info_update: "control", config_update: "control", rpc_frame_error: "control",
	live_phase: "surface", live_levels: "surface", live_transcript: "surface", live_end: "surface",
	dictation_state: "surface", dictation_transcript: "surface", dictation_end: "surface",
};

// Live clocks: turn, tool and background-task durations.
setInterval(() => { footer.tickElapsed(turnStartedAt); tools.tick(); activeTasks.tick(); }, 1000);

function announceAssistantAsks(message: Record<string, unknown>, completed?: ReadonlySet<string>): void {
	if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error" || !Array.isArray(message.content)) return;
	for (const raw of message.content) {
		const call = rec(raw);
		if (call?.type !== "toolCall" || call.name !== "ask") continue;
		const id = str(call.id);
		if (!completed?.has(id) && !receivedRuntimeFrames.has(`tool_execution_end:${id}`)) dialogView.announceAsk(id, call.arguments);
	}
}

function restoreAskPreviews(running: SnapshotMessage["runningTools"], messages: readonly unknown[], events: readonly OmpFrame[]): void {
	dialogView.clearAskPreviews();
	const started = new Set<string>();
	for (const call of running) if (!call.previewOnly) started.add(call.toolCallId);
	if (!started.size && !dialogView.hasPending) return;
	const completed = new Set<string>();
	for (const event of events) if (event.type === "tool_execution_end") completed.add(str(event.toolCallId));
	// Recover the latest assistant's unfinished calls only if the snapshot can anchor them
	// to a running tool or an exact assigned form whose tool-start event has not arrived yet.
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = rec(messages[i]);
		if (message?.role === "toolResult") completed.add(str(message.toolCallId));
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		if (message.content.some(raw => {
			const call = rec(raw);
			if (call?.type !== "toolCall") return false;
			const id = str(call.id);
			return started.has(id) || (call.name === "ask" && !completed.has(id) && dialogView.matchesAssignedAskForm(call.arguments));
		})) announceAssistantAsks(message, completed);
		break;
	}
	for (const call of running) {
		if (!call.previewOnly && call.toolName === "ask" && !completed.has(call.toolCallId)) dialogView.announceAsk(call.toolCallId, call.args, true);
	}
}

function handleEvent(ev: OmpFrame, replayingRuntime = false, snapshotFrame = false): EventDropReason | void {
	snapshotConversation ??= str(state?.sessionId) || meta?.ompSessionId || meta?.id || "unbound";
	if (ev.type === "irc_message") {
		const message = ircEventMessage(ev.message);
		if (!message) return "invalid-irc";
		addMessage(message, undefined, false, "irc");
		return;
	}
	if (!replayingRuntime) transcript.replayBeforeLiveToolFrame(ev);
	const runtimeKey = `${ev.type}:${str(ev.toolCallId) || str(ev.captureId) || str(ev.role) || ""}`;
	if (!["message_start", "message_update", "message_end", "subagent_event", "subagent_lifecycle", "subagent_progress"].includes(ev.type)) {
		if (replayingRuntime && sameValue(receivedRuntimeFrames.get(runtimeKey), ev)) return "duplicate-replay";
		receivedRuntimeFrames.set(runtimeKey, ev);
	}
	switch (ev.type) {
		case "message_start":
		case "message_update": {
			if (!replayingRuntime && ev.type === "message_start" && rec(ev.message)?.role === "user") clearReadyDivider();
			const previousPrompt = transcript.lastLivePrompt;
			const projected = addMessage(ev.message, str(ev.messageId), true);
			if (previousPrompt !== transcript.lastLivePrompt) onNewLivePrompt();
			if (!replayingRuntime && projected !== "ignored") {
				const restarted = projected === "restarted";
				activeTasks.rootEvent(ev, restarted);
				transcript.replayForVisibleMessage(ev.message);
				if (restarted) workingSummary = undefined;
				if (isBusy() && (updateWorkingSummary(ev.message) || restarted)) renderWorkingActivity(true);
			}
			return projected === "ignored" ? "message-not-projected" : undefined;
		}
		case "message_end": {
			const canonical = rec(ev.message);
			if (!replayingRuntime && canonical?.role === "toolResult") dialogView.finishAsk(str(canonical.toolCallId));
			if (!replayingRuntime && canonical?.role === "user") clearReadyDivider();
			const segment = str(rec(canonical?.record)?.voiceSegment);
			if (canonical?.customType === "pilot-voice" && segment) {
				canonicalVoiceMessages = [...canonicalVoiceMessages, canonical];
				for (const [id, message] of rawVoiceMessages) if (rec(message.record)?.voiceSegment === segment) { transcript.removeMessage(id); rawVoiceMessages.delete(id); }
			}
			const previousPrompt = transcript.lastLivePrompt;
			const projected = addMessage(ev.message, str(ev.messageId), false, replayingRuntime ? undefined : "live");
			if (previousPrompt !== transcript.lastLivePrompt) onNewLivePrompt();
			if (projected === "ignored") return "message-not-projected";
			const restarted = projected === "restarted";
			if (!replayingRuntime) {
				activeTasks.rootEvent(ev, restarted);
				if (restarted) workingSummary = undefined;
			}
			if (!replayingRuntime && canonical?.role === "assistant") {
				if (canonical.stopReason === "error" || canonical.stopReason === "aborted") {
					dialogView.clearAskPreviews();
					workingSummary = undefined;
					tailTurn = undefined;
					agentBusy = false; state = { ...state, isStreaming: false };
					composer.onProviderStopped(canonical.stopReason);
					renderFooter(); composer.updateSendState();
				} else if (isBusy() && (updateWorkingSummary(canonical) || restarted)) {
					renderWorkingActivity(true);
				}
				if (connected) announceAssistantAsks(canonical);
			}
			if (!replayingRuntime) transcript.replayForVisibleMessage(ev.message);
			transcript.finalizeMessage(str(ev.messageId));
			return;
		}
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_stream_update":
		case "tool_execution_end":
			if (!replayingRuntime) {
				activeTasks.rootEvent(ev);
				const id = str(ev.toolCallId);
				if (ev.type === "tool_execution_end") dialogView.finishAsk(id);
				else if (connected && ev.type === "tool_execution_start" && ev.toolName === "ask" && !receivedRuntimeFrames.has(`tool_execution_end:${id}`)) dialogView.announceAsk(id, ev.args, true);
				if (id && ev.type !== "tool_stream_update") {
					const previousCount = inFlightTools.size;
					if (ev.type === "tool_execution_end") inFlightTools.delete(id);
					else if (!receivedRuntimeFrames.has(`tool_execution_end:${id}`)) inFlightTools.add(id);
					if (inFlightTools.size !== previousCount && connected) footer.setToolCount(inFlightTools.size);
				}
			}
			tools.onToolEvent(ev, replayingRuntime, !snapshotFrame || transcript.shouldMountReplayToolFrame(ev));
			return;
		case "subagent_lifecycle":
		case "subagent_progress":
		case "subagent_event":
			subagentIngestion.event(ev, undefined, !replayingRuntime);
			if (!replayingRuntime) activeTasks.subagentEvent(ev);
			return;
		case "btw_record":
			sideQuestions.onBtwRecord(rec(ev.record) ?? {});
			return;
		case "btw_delta":
			sideQuestions.onBtwDelta(str(ev.recordId), str(ev.delta));
			return;
		case "agent_start":
			if (!replayingRuntime) {
				clearReadyDivider();
				tailTurn = "running";
				composer.onTurnStarted();
				if (Array.isArray(ev.resumedToolCallIds)) {
					for (const id of ev.resumedToolCallIds) {
						if (typeof id === "string" && id && !receivedRuntimeFrames.has(`tool_execution_end:${id}`)) inFlightTools.add(id);
					}
				}
			}
			agentBusy = true;
			setAwaitingAsyncWork(false);
			runtimeStatuses.delete("agent");
			turnStartedAt ??= Date.now();
			renderFooter();
			return;
		case "session_settled":
			if (!replayingRuntime) {
				dialogView.clearAskPreviews();
				workingSummary = undefined;
				settleTailTurn();
			}
			agentBusy = false;
			setAwaitingAsyncWork(false);
			state = { ...state, isStreaming: false };
			turnStartedAt = undefined;
			renderFooter();
			return;
		case "prompt_result": {
			if (!replayingRuntime && (ev.sessionSettled || ev.status === "aborted")) workingSummary = undefined;
			if (!replayingRuntime) {
				if (ev.sessionSettled || ev.status === "aborted" || ev.status === "error") dialogView.clearAskPreviews();
				if (ev.status === "aborted" || ev.status === "error") tailTurn = undefined;
				else if (ev.sessionSettled && ev.status === "completed") settleTailTurn();
			}
			if (ev.sessionSettled) {
				agentBusy = false;
				setAwaitingAsyncWork(false);
				state = { ...state, isStreaming: false };
				turnStartedAt = undefined;
			}
			const err = rec(ev.error);
			if (!replayingRuntime && ev.status === "aborted") composer.reportInterruption("Runtime reported this prompt interrupted. This is not successful completion or proof every subprocess stopped.");
			if (ev.status === "error" && err) appendNotice(`⚠ ${str(err.message)}`, "error");
			if (ev.status === "aborted") appendNotice("Prompt interrupted", "warning");
			else if (ev.agentInvoked === false && !ev.sessionSettled && !awaitingAsyncWork) runtimeStatuses.set("agent", "Prompt completed without invoking an agent; pending work remains");
			renderFooter();
			composer.updateSendState();
			return;
		}
		case "auto_compaction_start":
		case "manual_compaction_start":
			if (!replayingRuntime && tailTurn === "ready") tailTurn = undefined;
			runtimeStatuses.set("compaction", `${ev.type === "manual_compaction_start" ? "Manual compaction" : "Compacting context"}… ${[str(ev.mode), str(ev.reason), str(ev.action)].filter(Boolean).join(" · ")}`);
			renderFooter();
			return;
		case "auto_compaction_end":
		case "manual_compaction_end": {
			const outcome = ev.aborted ? "Compaction cancelled" : ev.skipped ? "Compaction skipped" : ev.errorMessage ? "Compaction failed" : undefined;
			if (!replayingRuntime) {
				const result = rec(ev.result);
				if (!outcome && result) viewport.finishCompaction(result);
				if (state?.isCompacting) state = { ...state, isCompacting: false };
			}
			if (outcome) runtimeStatuses.set("compaction", `${outcome}${ev.willRetry ? "; retrying" : ""}`);
			else if (ev.willRetry) runtimeStatuses.set("compaction", "Retrying after compaction");
			else runtimeStatuses.delete("compaction");
			if (ev.errorMessage) appendNotice(`${outcome}: ${str(ev.errorMessage)}`, "warning");
			renderFooter();
			return;
		}
		case "auto_retry_start": {
			const status = retryStatus(ev);
			runtimeStatuses.set("retry", status);
			transcript.showRetry(ev, status);
			renderFooter();
			return;
		}
		case "auto_retry_end":
			runtimeStatuses.delete("retry");
			if (!ev.success) appendNotice(`Retries exhausted: ${str(ev.finalError)}${ev.retryErrors ? `\n${JSON.stringify(ev.retryErrors, null, 2)}` : ""}`, "error");
			renderFooter();
			return;
		case "retry_fallback_applied":
			runtimeStatuses.set("fallback", `Fallback ${str(ev.role)}: ${str(ev.to)}`);
			appendNotice(`Switched ${str(ev.role)} model ${str(ev.from)} → ${str(ev.to)}${ev.reason ? ` (${str(ev.reason)})` : ""}`, "warning");
			renderFooter();
			return;
		case "retry_fallback_succeeded":
			runtimeStatuses.delete("fallback");
			renderFooter();
			return;
		case "cache_warming_start":
			runtimeStatuses.set("cache", "Warming cache");
			renderFooter();
			return;
		case "cache_warming_end":
			runtimeStatuses.delete("cache");
			if (ev.outcome === "error" || ev.error || ev.errorMessage) appendNotice(`Cache warming failed: ${str(ev.warmingStopReason) || str(ev.error) || str(ev.errorMessage) || "Runtime reported an error without further diagnostics"}`, "warning");
			renderFooter();
			return;
		case "agent_end":
			if (!replayingRuntime && ev.isTerminal !== false) {
				dialogView.clearAskPreviews();
				settleTailTurn();
			}
			if (ev.isTerminal !== false || ev.yielded) {
				agentBusy = false;
				state = { ...state, isStreaming: false };
				if (!replayingRuntime) composer.reportInterruption("Runtime reported that this turn ended after the interruption request. This does not prove successful completion or termination of every subprocess.", true);
			}
			tools.settlePreviewCards();
			setAwaitingAsyncWork(ev.isTerminal === false && ev.yielded === true && ev.awaitingAsyncWork === true);
			runtimeStatuses.delete("agent");
			renderFooter();
			return;
		case "turn_start":
		case "turn_end":
		case "advisor_yielded":
		case "ready":
		case "available_commands_update":
		case "session_info_update":
		case "model_changed":
		case "config_update":
		case "advisor_cost_changed":
			// Host owns refreshed state/catalog/transport; these never duplicate transcript rows.
			return;
		case "thinking_level_changed":
			state = { ...state, thinkingLevel: str(ev.configured) || str(ev.thinkingLevel), effectiveThinkingLevel: str(ev.thinkingLevel) || undefined, resolvedThinkingLevel: str(ev.resolved) || undefined };
			renderFooter();
			menus.refill();
			return;
		case "config_warnings_changed":
			state = { ...state, configWarnings: ev.warnings ?? "Configuration warnings changed; details unavailable from runtime RPC." };
			renderFooter();
			return;
		case "goal_updated":
			state = { ...state, goal: rec(ev.goal) ?? null };
			renderFooter();
			return;
		case "ttsr_triggered":
			addMessage({ role: "custom", customType: "Injected rules", content: JSON.stringify(ev.rules, null, 2) }, `rules:${JSON.stringify(ev.rules)}`);
			return;
		case "todo_reminder":
			// Reminders list only unfinished tasks; state refresh supplies the full plan.
			runtimeStatuses.set("todo", `Reminders: ${String(ev.attempt)}/${String(ev.maxAttempts)}`);
			renderFooter();
			return;
		case "todo_auto_clear":
			if (!replayingRuntime) state = { ...state, todoPhases: [] };
			runtimeStatuses.delete("todo");
			renderTodos();
			renderFooter();
			return;
		case "extension_error":
		case "rpc_frame_error":
			appendNotice(`${ev.type === "extension_error" ? "Extension error" : "Transport error"}: ${str(ev.message) || str(ev.error) || JSON.stringify(ev)}`, "error");
			return;
		case "response":
			if (ev.success === false) appendNotice(`Command failed: ${str(ev.error) || JSON.stringify(ev.error)}`, "error");
			return;
		case "dictation_state":
		case "dictation_transcript":
		case "dictation_end":
			if (!replayingRuntime && connected && meta?.status !== "stopped") dictation.onEvent(ev);
			return;
		case "notice":
			addMessage({ ...ev, role: "notice" }, str(ev.messageId) || undefined);
			return;
		case "command_output":
			addMessage({ ...ev, role: "commandOutput" }, str(ev.messageId) || undefined);
			return;
		case "queue_update":
			if (replayingRuntime) return;
			liveQueueSeen = true;
			renderQueue(Array.isArray(ev.steering) ? ev.steering.map(String) : [], Array.isArray(ev.followUp) ? ev.followUp.map(String) : [], Number(ev.liveSteered ?? 0));
			return;
		case "extension_ui_request":
			return handleUiRequest(ev as unknown as UiRequest);
		case "live_phase":
		case "live_levels":
		case "live_transcript":
		case "live_end":
			if (ev.type !== "live_levels" && rawVoiceMessages.size && (ev.type === "live_phase" || rawVoiceEvents.at(-1)?.type !== "live_end")) {
				rawVoiceEvents.push(ev);
				for (const message of projectRawVoiceHistory(rawVoiceEvents, canonicalVoiceMessages)) { rawVoiceMessages.set(message.messageId, message); addMessage(message, message.messageId, false); }
			}
			if (!replayingRuntime && connected && meta?.status !== "stopped") voice.onEvent(ev);
			return;
		default: return "unsupported-event";
	}
}

function handleUiRequest(req: UiRequest): EventDropReason | void {
	switch (req.method) {
		case "select":
		case "confirm":
		case "input":
		case "editor":
		case "ask":
		case "form":
			return;
		case "cancel":
			resolveDialog(str(req.targetId));
			return;
		case "notify":
			appendNotice(str(req.message), (str(req.notifyType) as "info" | "warning" | "error") || "info");
			return;
		case "setStatus":
			if (req.statusText) statuses.set(str(req.statusKey), str(req.statusText));
			else statuses.delete(str(req.statusKey));
			renderFooter();
			return;
		case "setWidget":
			if (Array.isArray(req.widgetLines) && req.widgetLines.length) widgets.set(str(req.widgetKey), { lines: req.widgetLines.map(String), placement: req.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor" });
			else widgets.delete(str(req.widgetKey));
			renderWidgets();
			return;
		case "setTitle":
			runtimeTitle = str(req.title);
			renderHeader();
			return;
		case "set_editor_text":
			composer.applyEditorText(req.id, str(req.text));
			return;
		case "open_url": {
			const url = str(req.launchUrl) || str(req.url);
			transcript.appendUrlNotice(url, str(req.instructions));
			return;
		}
		default: return "unsupported-ui-method";
	}
}

function replaceDiffSources(generation: number, changes: FileChange[], sources: InlineDiffSource[]): void {
	const previous = new Set(inlineDiffSources.keys());
	diffGeneration = generation;
	changesByTool.clear();
	for (const change of changes) changesByTool.set(change.toolCallId, change);
	inlineDiffSources.clear();
	for (const source of sources) inlineDiffSources.set(source.toolCallId, source);
	diffsByTool.clear();
	for (const id of inlineDiffSources.keys()) previous.add(id);
	for (const id of previous) tools.updateDiff(id);
}

function updateDiffSource(source: InlineDiffSource): void {
	inlineDiffSources.set(source.toolCallId, source);
	diffsByTool.delete(source.toolCallId);
	tools.updateDiff(source.toolCallId);
}

function setConnected(value: boolean): void {
	if (value) {
		// Offline history remains readable, but a new live connection is not ready until its snapshot arrives.
		if (!connected) transcriptReady = false;
		hasConnected = true;
	}
	connected = value;
	if (!connected) {
		voice.clear(false);
		dictation.reset();
	}
	updateQueueAvailability();
}

function updateQueueAvailability(): void {
	tasks.setQueueAvailable(connected && transcriptReady && !restoringTranscript && meta?.status !== "stopped");
}

function resolveDialog(id: string): void {
	dialogView.remove(id);
	if (restoringTranscript) return;
	renderHeader();
	renderFooter();
}

/** Set connection chrome before any transcript replay, without touching existing rows. */
function bindSession(msg: Extract<ToWebview, { type: "bootstrap" | "init" }>): void {
	if (meta?.id !== msg.meta.id) {
		workingSummary = undefined;
		tailTurn = undefined;
		usage.close();
		contextActions.update();
		cancelTranscriptPages();
		hasConnected = false;
		transcriptReady = false;
		activeTaskSnapshotReady = false;
		activeTasks.queue(null);
		// A newly loaded surface can receive its own assignments before its first bootstrap.
		if (meta) {
			voice.clear(msg.connected && msg.meta.status !== "stopped");
			dictation.reset();
			dialogView.clearAskPreviews();
			dialogView.replace([]);
		}
	}
	composer.beginSession(msg.meta.id);
	meta = msg.meta;
	transcriptExcerpt = msg.type === "init" && msg.transcriptExcerpt === true;
	transcript.setActiveTreeEntry(msg.meta.activeTreeEntry, msg.meta.status === "stopped");
	setPathResolutionScope(meta.id, meta.cwd);
	if (meta.status === "stopped") hasConnected = false;
	if (meta.status === "starting") transcriptReady = false;
	commands = msg.commands;
	composer.restoreDraft(meta.id, msg.draft, msg.draftAttachments);
	setConnected(msg.connected);
	home = msg.home;
}

type SnapshotMessage = Extract<ToWebview, { type: "init" | "reset" }>;

type PageReply = Extract<ToWebview, { type: "transcriptPage" }>;
type PageEdge = "older" | "newer" | "startNewer" | "tailOlder";
type PageLoadResult = "loaded" | "unavailable" | "cancelled";
type PageMode = "read" | "start" | "tail" | PageEdge;
type PendingPage = { mode: PageMode; cursor: string | null; finish: (page?: ChatTranscriptPage) => void };
const pendingPages = new Map<number, PendingPage>();
let pageGeneration: number | undefined;
let pageWatermark = -1;
const edges: Record<PageEdge, { cursor: string | null; work?: Promise<PageLoadResult>; failed?: string; manualFailed?: string; latency?: number }> = {
	older: { cursor: null }, newer: { cursor: null }, startNewer: { cursor: null }, tailOlder: { cursor: null },
};
const headGapKey = "transcript:earlier-gap";
const gapKey = "transcript:later-gap";
const tailKey = "transcript:later-tail";
let supportsOldest = false;
let snapshotPageAnchor: string | null = null;
let retainedHeadPageSeam = false;
let scrollSample: { at: number; speed: number } | undefined;
let pageRequest = 0;
let loadingStart: Promise<boolean> | undefined;
let loadingTail: Promise<ChatTranscriptPage | undefined> | undefined;
let navigationId = 0;
let promptJump: AbortController | undefined;
let lastPromptLookup: string | null | undefined;
let prefetchFrame: number | undefined;
let prefetched: Promise<PageLoadResult> | undefined;

type SavedTranscriptReader = { key: string; offset: number; pageAnchor: string; conversation: string };
const savedTranscriptReader = (() => {
	const saved = rec(rec(vscode.getState())?.transcriptReader);
	if (typeof saved?.key === "string" && typeof saved.offset === "number" && Number.isFinite(saved.offset) && typeof saved.pageAnchor === "string" && typeof saved.conversation === "string") {
		return { key: saved.key, offset: saved.offset, pageAnchor: saved.pageAnchor, conversation: saved.conversation };
	}
})();
// null means an explicit open already set the viewport before the first snapshot.
let initialTranscriptReader: SavedTranscriptReader | null | undefined = savedTranscriptReader;
let initialSnapshotPending = true;
let readerSaveTimer: number | undefined;

function saveTranscriptReader(): void {
	if (readerSaveTimer !== undefined) window.clearTimeout(readerSaveTimer);
	readerSaveTimer = undefined;
	if (!snapshotConversation || restoringTranscript || !transcriptReady || transcriptExcerpt) return;
	const anchor = viewport.rows.readerAnchor();
	const storage = rec(vscode.getState()) ?? {};
	const previous = rec(storage.transcriptReader);
	if (anchor?.pageAnchor) {
		if (previous?.key === anchor.key && previous.offset === anchor.offset && previous.pageAnchor === anchor.pageAnchor && previous.conversation === snapshotConversation) return;
		const reader: SavedTranscriptReader = { key: anchor.key, offset: anchor.offset, pageAnchor: anchor.pageAnchor, conversation: snapshotConversation };
		vscode.setState({ ...storage, transcriptReader: reader });
	} else if (previous) {
		const { transcriptReader: _previous, ...remaining } = storage;
		vscode.setState(remaining);
	}
}

function queueReaderSave(): void {
	if (readerSaveTimer === undefined) readerSaveTimer = window.setTimeout(saveTranscriptReader, 120);
}

function requestTranscriptPage(before: string | null, mode: PageMode, signal?: AbortSignal, direction?: "newer" | "oldest"): Promise<ChatTranscriptPage | undefined> {
	const generation = pageGeneration;
	if (generation === undefined || signal?.aborted) return Promise.resolve(undefined);
	const requestId = ++pageRequest;
	const { promise, resolve } = Promise.withResolvers<ChatTranscriptPage | undefined>();
	const abort = () => finish();
	function finish(page?: ChatTranscriptPage): void {
		pendingPages.delete(requestId);
		signal?.removeEventListener("abort", abort);
		resolve(page);
	}
	pendingPages.set(requestId, { mode, cursor: before, finish });
	signal?.addEventListener("abort", abort, { once: true });
	post({ type: "requestTranscriptPage", generation, before, requestId, ...(direction ? { direction } : {}) });
	return promise;
}

function cancelTranscriptPages(): void {
	for (const pending of pendingPages.values()) pending.finish(undefined);
	transcript.findBar.interrupt();
	for (const edge of Object.values(edges)) {
		edge.work = undefined;
		edge.failed = undefined;
		edge.manualFailed = undefined;
		edge.latency = undefined;
	}
	loadingStart = undefined;
	loadingTail = undefined;
	prefetched = undefined;
	if (prefetchFrame !== undefined) cancelAnimationFrame(prefetchFrame);
	prefetchFrame = undefined;
	lastPromptLookup = undefined;
	beginTranscriptNavigation();
	scrollSample = undefined;
}

function updatePageNavigation(): void {
	if (pageGeneration !== undefined) transcript.setPageNavigation(() => loadAdjacentPage("older", "navigation"), edges.older.cursor !== null, searchEarlierPages, revealEarlierMatch, !edges.startNewer.cursor);
}

type PageLoadSource = "manual" | "find" | "navigation" | "prefetch";

function loadAdjacentPage(edge: PageEdge, source: PageLoadSource = "prefetch"): Promise<PageLoadResult> {
	const state = edges[edge];
	const reportManualFailure = (work: Promise<PageLoadResult>) => work.then(result => {
		if (result === "unavailable" && state.cursor !== null) {
			state.manualFailed = state.cursor;
			updateGaps();
		}
		return result;
	});
	if (state.work) return source === "manual" ? reportManualFailure(state.work) : state.work;
	const cursor = state.cursor;
	if (cursor === null || restoringTranscript) return Promise.resolve("cancelled");
	const started = performance.now();
	const direction = edge === "newer" || edge === "startNewer" ? "newer" : undefined;
	const work = requestTranscriptPage(cursor, edge, undefined, direction).then(page => {
		if (state.work !== work) return "cancelled";
		state.work = undefined;
		const advanced = !!page && state.cursor !== cursor;
		if (!advanced && state.cursor === cursor) state.failed = cursor;
		if (advanced) {
			state.failed = undefined;
			state.manualFailed = undefined;
			const elapsed = performance.now() - started;
			state.latency = state.latency === undefined ? elapsed : state.latency * 0.75 + elapsed * 0.25;
			if (transcript.findBar.isOpen) transcript.findBar.refresh({ reveal: false });
			queuePrefetch();
		}
		updateGaps();
		return advanced ? "loaded" : "unavailable";
	});
	state.work = work;
	updateGaps();
	return source === "manual" ? reportManualFailure(work) : work;
}

function closeCoveredGap(olderSide: PageEdge, newerSide: PageEdge): void {
	const after = edges[olderSide].cursor;
	const before = edges[newerSide].cursor;
	if (after !== null && before !== null && (compareTranscriptCursors(after, before) ?? -1) < 0) return;
	edges[olderSide].cursor = edges[newerSide].cursor = null;
	if (olderSide === "startNewer") transcript.joinDayRanges("head");
	else if (olderSide === "newer") transcript.joinDayRanges("tail");
}

function gapDirection(key: string, fromAbove: PageEdge, fromBelow: PageEdge): PageEdge {
	const geometry = viewport.rows.pagingViewport();
	const boundary = geometry.position(key);
	if (boundary === undefined || !edges[fromBelow].cursor) return fromAbove;
	if (!edges[fromAbove].cursor) return fromBelow;
	return geometry.top + geometry.height / 2 < boundary ? fromAbove : fromBelow;
}

function renderHistoryGap(key: string, fromAbove: PageEdge, fromBelow: PageEdge, before?: string): void {
	if (!edges[fromAbove].cursor && !edges[fromBelow].cursor) {
		const active = viewport.rows.mounted(key) === document.activeElement;
		viewport.rows.remove(key);
		if (active) viewport.el.focus({ preventScroll: true });
		return;
	}
	const busy = !!(edges[fromAbove].work || edges[fromBelow].work);
	viewport.rows.set(key, current => {
		const button = current ?? h("button", { class: "earlier-btn", type: "button", onclick: () => {
			void loadAdjacentPage(gapDirection(key, fromAbove, fromBelow), "manual").then(result => {
				if (result === "unavailable") liveRegion.announce("Transcript history is unavailable. Try again.");
				else if (result === "loaded") queuePrefetch();
			});
		} });
		button.setAttribute("aria-live", "polite");
		const failed = edges[fromAbove].manualFailed === edges[fromAbove].cursor || edges[fromBelow].manualFailed === edges[fromBelow].cursor;
		const label = busy ? "Loading transcript history…" : failed ? "Transcript history unavailable. Try again." : key === gapKey && !edges.tailOlder.cursor ? "Show later page" : "Show more history";
		if (button.textContent !== label) button.textContent = label;
		return button;
	}, undefined, before);
}

function updateGaps(): void {
	if (retainedHeadPageSeam && !edges.older.cursor && !edges.startNewer.cursor) viewport.rows.set(headGapKey, () => undefined, { hidden: true });
	else if (viewport.rows.has(headGapKey)) renderHistoryGap(headGapKey, "startNewer", "older");
	renderHistoryGap(gapKey, "newer", "tailOlder");
	if (edges.newer.cursor || edges.tailOlder.cursor) viewport.rows.set(tailKey, () => undefined, { hidden: true });
	else viewport.rows.remove(tailKey);
	updatePageNavigation();
	updatePromptNavigation();
}

function fillCurrentTail(): Promise<ChatTranscriptPage | undefined> | undefined {
	if (loadingTail) return loadingTail;
	if (edges.newer.cursor === null || edges.tailOlder.cursor !== null) return;
	const work = requestTranscriptPage(null, "tail");
	loadingTail = work;
	void work.finally(() => { if (loadingTail === work) loadingTail = undefined; });
	return work;
}

function loadStartPage(): Promise<boolean> {
	if (loadingStart) return loadingStart;
	const generation = pageGeneration;
	const cursor = edges.older.cursor;
	const work = (async () => {
		if (supportsOldest) return (await requestTranscriptPage(null, "start", undefined, "oldest"))?.before === null;
		// A running v7 host may predate explicit endpoint requests. Do not render its intermediate pages.
		for (let before = cursor; before !== null && generation === pageGeneration;) {
			const page = await requestTranscriptPage(before, "start");
			if (!page || page.before === before) return false;
			before = page.before;
		}
		return generation === pageGeneration;
	})();
	loadingStart = work;
	void work.finally(() => {
		if (loadingStart !== work) return;
		loadingStart = undefined;
		queuePrefetch();
	});
	return work;
}

function beginTranscriptNavigation(): number {
	promptJump?.abort();
	return ++navigationId;
}

function onNewLivePrompt(): void {
	promptJump?.abort();
	lastPromptLookup = undefined;
	updatePromptNavigation();
}

function hasPromptHistoryGap(): boolean {
	return pageGeneration !== undefined && !transcriptExcerpt && !!(edges.older.cursor || edges.newer.cursor || edges.startNewer.cursor || edges.tailOlder.cursor);
}

function updatePromptNavigation(): void {
	header.setPromptNavigationEnabled(transcriptReady && !restoringTranscript && meta?.status !== "starting" && lastPromptLookup !== null &&
		(transcript.hasRetainedPrompt() || hasPromptHistoryGap()));
}

async function jumpLastPrompt(): Promise<void> {
	if (!transcriptReady || restoringTranscript || meta?.status === "starting") return;
	beginTranscriptNavigation();
	transcript.findBar.interrupt();
	if (pageGeneration === undefined || transcriptExcerpt) {
		finishPromptJump(transcript.revealRetainedPrompt());
		return;
	}

	const tailUnknown = edges.newer.cursor !== null && edges.tailOlder.cursor === null;
	const gap = edges.tailOlder.cursor ? gapKey : viewport.rows.has(headGapKey) ? headGapKey : undefined;
	if (lastPromptLookup === null) return;
	const known = transcript.lastLivePrompt ?? lastPromptLookup ?? (!tailUnknown ? transcript.latestLoadedPrompt(gap) : undefined);
	if (known) { finishPromptJump(known); return; }
	if (!hasPromptHistoryGap()) { finishPromptJump(transcript.latestLoadedPrompt()); return; }

	const work = new AbortController();
	promptJump = work;
	try {
		let before = tailUnknown ? null : edges.tailOlder.cursor ?? edges.older.cursor;
		let watermark = pageWatermark;
		const seen = new Set<string>();
		do {
			if (before !== null) seen.add(before);
			const page = await requestTranscriptPage(before, "read", work.signal);
			if (work.signal.aborted) return;
			if (!page || page.watermark < watermark || (before === null ? page.after !== null :
				page.before !== null && (seen.has(page.before) || (compareTranscriptCursors(page.before, before) ?? -1) >= 0))) {
				liveRegion.announce("Transcript history is unavailable. Try again.");
				return;
			}
			watermark = page.watermark;
			const target = transcript.latestPromptOnPage(page);
			if (target) {
				transcript.installPrompt(target);
				lastPromptLookup = target.key;
				finishPromptJump(target.key);
				return;
			}
			before = page.before;
		} while (before !== null);
		lastPromptLookup = null;
		updatePromptNavigation();
		finishPromptJump(undefined);
	} finally {
		if (promptJump === work) {
			promptJump = undefined;
			queuePrefetch();
		}
	}
}

function finishPromptJump(key: string | undefined): void {
	if (!key) { liveRegion.announce("No user prompt in the available transcript."); return; }
	if (!viewport.rows.reveal(key, 0)) { liveRegion.announce("Transcript history is unavailable. Try again."); return; }
	scrollSample = undefined;
	queueReaderSave();
	queuePrefetch();
}

async function jumpTranscript(edge: "start" | "latest"): Promise<void> {
	if (!transcriptReady || restoringTranscript || !viewport.rows.size) return;
	const navigation = beginTranscriptNavigation();
	if (edge === "start") {
		if (pageGeneration === undefined) transcript.showAllEarlier();
		else {
			while (retainedHeadPageSeam && edges.older.cursor) {
				const result = await loadAdjacentPage("older", "manual");
				if (navigation !== navigationId) return;
				if (result !== "loaded") {
					if (result === "unavailable") liveRegion.announce("The start of the transcript is unavailable. Try again.");
					return;
				}
			}
			if (!retainedHeadPageSeam && edges.older.cursor && !edges.startNewer.cursor && !await loadStartPage()) {
				if (navigation === navigationId) liveRegion.announce("The start of the transcript is unavailable. Try again.");
				return;
			}
		}
	} else {
		const work = fillCurrentTail();
		if (work && !await work) {
			if (navigation === navigationId) liveRegion.announce("The latest transcript history is unavailable. Try again.");
			return;
		}
	}
	if (navigation !== navigationId) return;
	scrollSample = undefined;
	viewport.rows.jumpToEdge(edge);
	queueReaderSave();
	queuePrefetch();
}

function onTranscriptScroll(delta: number): void {
	promptJump?.abort();
	const at = performance.now();
	const elapsed = scrollSample ? Math.max(8, Math.min(80, at - scrollSample.at)) : 16;
	scrollSample = { at, speed: delta / elapsed };
	queuePrefetch();
}

function queuePrefetch(): void {
	if (prefetchFrame !== undefined || prefetched || promptJump && !promptJump.signal.aborted || document.hidden || !transcriptReady || restoringTranscript || pageGeneration === undefined) return;
	prefetchFrame = requestAnimationFrame(() => {
		// Let the initial viewport and each merged page paint before issuing more work.
		prefetchFrame = requestAnimationFrame(prefetchTranscript);
	});
}

function prefetchTranscript(): void {
	prefetchFrame = undefined;
	if (document.hidden || restoringTranscript || loadingStart || promptJump && !promptJump.signal.aborted) return;
	const { top, height, position } = viewport.rows.pagingViewport();
	if (!height) return;
	const bottom = top + height;
	const middle = top + height / 2;
	const head = position(headGapKey);
	const tail = position(gapKey);
	const speed = scrollSample && performance.now() - scrollSample.at < 180 ? scrollSample.speed : 0;
	// Most unmeasured rows are estimated at 48px; use distance, not an item count, to refill.
	const warmDistance = Math.max(4 * TRANSCRIPT_PAGE_SIZE * 48, height * 5);
	let best: PageEdge | undefined;
	let bestRatio = 1;
	function consider(edge: PageEdge, distance: number, direction: number): void {
		const state = edges[edge];
		if (!state.cursor || state.failed === state.cursor || state.work) return;
		const ahead = Math.max(0, speed * direction) * (state.latency ?? 120) * 2;
		const ratio = Math.max(0, distance) / Math.max(warmDistance, Math.min(warmDistance * 4, ahead));
		if (ratio < bestRatio) { best = edge; bestRatio = ratio; }
	}
	if (head === undefined || middle >= head) consider("older", top - (head ?? 0), -1);
	else consider("startNewer", head - bottom, 1);
	if (tail !== undefined) {
		if (middle <= tail || !edges.tailOlder.cursor) consider("newer", tail - bottom, 1);
		else consider("tailOlder", top - tail, -1);
	}
	if (!best) return;
	const work = loadAdjacentPage(best);
	prefetched = work;
	void work.then(() => {
		if (prefetched !== work) return;
		prefetched = undefined;
		queuePrefetch();
	});
}

async function* searchEarlierPages(signal: AbortSignal, _query: string): AsyncGenerator<FindSearchEntry> {
	let earlier: "next-page" | "older-page" = "next-page";
	for (let cursor = edges.older.cursor; cursor !== null && !signal.aborted;) {
		const page = await requestTranscriptPage(cursor, "read", signal);
		if (signal.aborted) return;
		if (!page) throw new Error("Earlier transcript page unavailable");
		for (const entry of Array.from(transcript.searchPage(page)).reverse()) if (!transcript.hasSearchRow(entry.key)) yield { ...entry, unloaded: { direction: "earlier", kind: earlier === "next-page" ? "target" : "page" } };
		earlier = "older-page";
		if (page.before === cursor || page.before && edges.startNewer.cursor && (compareTranscriptCursors(page.before, edges.startNewer.cursor) ?? 1) <= 0) break;
		cursor = page.before;
	}
	for (let cursor = edges.newer.cursor; cursor !== null && !signal.aborted;) {
		const page = await requestTranscriptPage(cursor, "read", signal, "newer");
		if (signal.aborted) return;
		if (!page) throw new Error("Later transcript page unavailable");
		for (const entry of Array.from(transcript.searchPage(page)).reverse()) {
			if (transcript.hasSearchRow(entry.key)) continue;
			const text = typeof entry.text === "function" ? entry.text() : entry.text;
			yield { key: entry.key, text, unloaded: { direction: "later", kind: "target" } };
		}
		if (page.after === cursor || page.after && edges.tailOlder.cursor && (compareTranscriptCursors(page.after, edges.tailOlder.cursor) ?? -1) >= 0) return;
		cursor = page.after;
	}
}

async function revealEarlierMatch(key: string, signal: AbortSignal, direction: "earlier" | "later" = "earlier"): Promise<void> {
	const edge = direction === "later" ? "newer" : "older";
	while (!transcript.hasSearchRow(key) && !signal.aborted) {
		const result = await loadAdjacentPage(edge, "find");
		if (result === "unavailable") throw new Error("Transcript history is unavailable. Try again.");
		if (result !== "loaded") return;
	}
}

function* acceptTranscriptPage(msg: PageReply): Generator<void> {
	const pending = pendingPages.get(msg.requestId);
	if (!pending) return;
	let accepted: ChatTranscriptPage | undefined;
	try {
		const page = msg.page;
		if (msg.generation !== pageGeneration || !page || page.generation !== pageGeneration) return;
		const { mode, cursor } = pending;
		if (mode === "start" && !page.before && edges.older.cursor && !edges.startNewer.cursor) {
			edges.startNewer.cursor = page.after;
			renderHistoryGap(headGapKey, "startNewer", "older", viewport.rows.entries().next().value?.key);
			yield* transcript.prependPage(page, headGapKey, "start");
			closeCoveredGap("startNewer", "older");
		} else if (mode === "tail" && edges.newer.cursor !== null) {
			yield* transcript.prependPage(page, tailKey, "tail");
			edges.tailOlder.cursor = page.before;
			closeCoveredGap("newer", "tailOlder");
		} else if (mode !== "start" && mode !== "tail" && mode !== "read" && edges[mode].cursor === cursor) {
			const insertBefore = mode === "older" ? viewport.rows.nextKey(headGapKey) : mode === "newer" ? gapKey : mode === "startNewer" ? headGapKey : viewport.rows.nextKey(gapKey);
			let overlapsSeam = false;
			if (mode === "older") overlapsSeam = yield* transcript.prependPage(page, insertBefore, mode);
			else yield* transcript.prependPage(page, insertBefore, mode);
			edges[mode].cursor = mode === "older" || mode === "tailOlder" ? page.before : page.after;
			if (mode === "older" && retainedHeadPageSeam && overlapsSeam) {
				retainedHeadPageSeam = false;
				viewport.rows.remove(headGapKey);
			}
			if (mode === "newer" && !edges.newer.cursor && !edges.tailOlder.cursor) transcript.joinDayRanges("tail");
			if (viewport.rows.has(headGapKey) && !retainedHeadPageSeam) closeCoveredGap("startNewer", "older");
			if (edges.tailOlder.cursor !== null || mode === "tailOlder") closeCoveredGap("newer", "tailOlder");
		}
		if (mode !== "read") updateGaps();
		accepted = page;
	} finally { pending.finish(accepted); }
}

function acceptsTranscriptReceipt(receipt?: { generation: number; watermark: number } | null): boolean {
	if (!receipt || pageGeneration === undefined) return true;
	if (receipt.generation !== pageGeneration || receipt.watermark <= pageWatermark) return false;
	pageWatermark = receipt.watermark;
	return true;
}

function* restoreSnapshot(msg: SnapshotMessage): Generator<void> {
	const start = performance.now();
	transcriptExcerpt = msg.type === "init" && msg.transcriptExcerpt === true;
	if (msg.type === "init") {
		bindSession(msg);
		dialogView.replace(msg.pendingUi);
	} else {
		usage.close();
		contextActions.update();
	}
	cancelTranscriptPages();
	transcript.clearLivePrompt();
	const page = msg.transcriptPage;
	const previousAnchor = snapshotPageAnchor;
	pageGeneration = page?.generation;
	pageWatermark = page?.watermark ?? -1;
	supportsOldest = page?.supportsOldest === true;
	snapshotPageAnchor = page?.anchor ?? null;
	state = msg.state;
	restoringTranscript = true;
	updateQueueAvailability();
	activeTasks.setAvailable(false);
	transcript.setEarlierDisabled(true);
	let sameConversation: boolean;
	let assistantRestarted: boolean;
	let staleInflight = false;
	const events = msg.transcriptPage?.runtimeEvents ?? msg.runtimeEvents ?? [];
	const root = msg.transcriptPage?.messages ?? msg.messages;
	try {
		renderHeader();
		footer.renderStatus(false);
		viewport.renderReady(false);
		replaceDiffSources(msg.diffGeneration, msg.changes, msg.inlineDiffSources);
		const children = msg.transcriptPage?.subagents ?? msg.subagents;
		const identity = msg.conversationId || str(msg.state?.sessionId) || meta?.ompSessionId || meta?.id || "unbound";
		const sameConversationHint = snapshotConversation !== undefined && snapshotConversation === identity;
		const sameIndexHint = sameConversationHint && previousAnchor && snapshotPageAnchor && compareTranscriptCursors(previousAnchor, snapshotPageAnchor) !== undefined;
		const replacementHeadSeam = sameConversationHint && !sameIndexHint && !!page?.before && viewport.rows.has(headGapKey);
		if (replacementHeadSeam && !retainedHeadPageSeam) yield* transcript.retainHeadPageSeam(headGapKey);
		const messages = [...root, ...recoverVoiceHistory(events, root)];
		[sameConversation, assistantRestarted] = yield* reconcileSnapshot(msg, messages, events);
		transcript.setActiveTreeEntry(meta?.activeTreeEntry, meta?.status === "stopped");
		const sameIndex = sameConversation && previousAnchor && snapshotPageAnchor && compareTranscriptCursors(previousAnchor, snapshotPageAnchor) !== undefined;
		if (!sameConversation) retainedHeadPageSeam = false;
		else if (replacementHeadSeam) retainedHeadPageSeam = true;
		if (!sameIndex) {
			if (!retainedHeadPageSeam) viewport.rows.remove(headGapKey);
			edges.older.cursor = page?.before ?? null;
			edges.newer.cursor = page?.after ?? null;
			edges.startNewer.cursor = edges.tailOlder.cursor = null;
		} else if (edges.newer.cursor && !page?.after) {
			// A reconnect can supply a tail page while a historical interval stays visible.
			edges.tailOlder.cursor ??= page?.before ?? null;
			closeCoveredGap("newer", "tailOlder");
		}

		if (msg.inflight) {
			const projected = yield* transcript.addMessageSteps(msg.inflight.message, msg.inflight.messageId, true);
			assistantRestarted ||= projected === "restarted";
			staleInflight = projected === "ignored";
		}
		tools.restoreRunning(msg.runningTools);
		inFlightTools.clear();
		for (const call of msg.runningTools) if (!call.previewOnly) inFlightTools.add(call.toolCallId);
		updateGaps();
		// Restore the authoritative subagent snapshot after projecting running tools.
		for (const frame of children) { subagentIngestion.snapshot(frame); yield; }
		applyPresentation(msg.presentation);
		yield* replayRuntime(events, root, !!msg.transcriptPage);
		yield* transcript.refreshSnapshotRows();
	} finally {
		transcript.finishToolReplay();
		restoringTranscript = false;
		transcript.setEarlierDisabled(false);
	}
	transcriptReady = true;
	if (msg.type === "init") {
		activeTaskSnapshotReady = msg.connected && msg.meta.status !== "stopped";
		transcript.replaceLiveFormQuestions(msg.pendingUi);
		agentBusy = msg.meta.status === "working";
		if (tailTurn === undefined && agentBusy) tailTurn = "running";
		restoreActivityPhase(msg.meta);
		if (!staleInflight) workingSummary = undefined;
		turnStartedAt = agentBusy && !awaitingAsyncWork ? (turnStartedAt ?? Date.now()) : undefined;
	}
	if (connected && meta?.status !== "stopped") restoreAskPreviews(msg.runningTools, root, events);
	activeTasks.restoreSubagents(msg.transcriptPage?.activeSubagents ?? msg.subagents, sameConversation);
	if (msg.type === "init") activeTasks.queue(msg.queue);
	activeTasks.restoreRootActivity(msg.inflight?.message, msg.runningTools, msg.transcriptPage?.messages ?? msg.messages, staleInflight ? "stale" : assistantRestarted ? "restarted" : undefined);
	if (assistantRestarted) workingSummary = undefined;
	if (!staleInflight && isBusy()) updateWorkingSummary(msg.inflight?.message);
	renderHeader();
	renderFooter();
	renderTodos();
	updateQueueAvailability();
	const queued = msg.state?.queuedMessages;
	const restoreQueue = sameConversation ? renderQueue : tasks.resetQueue;
	restoreQueue(queued?.steering ?? [], queued?.followUp ?? [], queued?.liveSteered ?? 0);
	liveQueueSeen = false;
	modelPicker.resetModels();
	menus.refill();
	if (transcriptExcerpt) {
		initialTranscriptReader = null;
		const storage = rec(vscode.getState());
		if (storage?.transcriptReader) {
			const { transcriptReader: _reader, ...remaining } = storage;
			vscode.setState(remaining);
		}
	}
	const reader = initialTranscriptReader;
	initialTranscriptReader = undefined;
	initialSnapshotPending = false;
	if (!sameConversation && reader !== null && (!reader || reader.conversation !== snapshotConversation || !viewport.rows.reveal(reader.key, reader.offset))) viewport.followNewConversation();
	if (viewport.followButton.getAttribute("aria-pressed") === "true") fillCurrentTail();
	queuePrefetch();
	if (msg.type === "init") {
		if (!sameConversation) focusEmptyChat();
		performance.clearMeasures("omp-pilot:webview:init");
		performance.measure("omp-pilot:webview:init", { start });
	}
}
const LIVE_MESSAGE_BUDGET_MS = 4;
const SNAPSHOT_STEPS_PER_SLICE = 64;
type MessageWork = { steps: Generator<void> } & (
	| { snapshot: true; page: boolean; elapsedStartedAt: number | undefined }
	| { snapshot: false; batchSlots: number }
);
let messageWork: MessageWork | undefined;
type IncomingMessage = ToWebview | WebviewEventBatch;
type OrderedMessage = Exclude<IncomingMessage, { type: "eventDiagnostics" | "scaleSample" }>;
let queuedMessages: Array<OrderedMessage | undefined> = [];
let queuedMessageIndex = 0;
let queuedEvents = 0;
let batchReceivedAt: WeakMap<WebviewEventBatch, number> | undefined;
let drainFrame: number | undefined;
let drainTimer: number | undefined;

declare const __PILOT_DESKTOP_TEST__: boolean;

function* applyEvents(batch: WebviewEventBatch): Generator<void> {
	const { events, receipt, transcriptReceipts } = batch;
	const receivedAt = batchReceivedAt?.get(batch);
	const work = receivedAt === undefined ? undefined : getScaleWork();
	batchReceivedAt?.delete(batch);
	let handled = 0;
	let drops: Partial<Record<EventDropReason, number>> | undefined;
	for (let i = 0; i < events.length; i++) {
		queuedEvents--;
		let reason: EventDropReason | void;
		try { reason = acceptsTranscriptReceipt(transcriptReceipts?.[i]) ? handleEvent(events[i]) : undefined; }
		catch (error) { reportError(error); reason = "handler-failed"; }
		if (receipt !== undefined) {
			if (reason) {
				drops ??= {};
				drops[reason] = (drops[reason] ?? 0) + 1;
			} else handled++;
		}
		yield;
	}
	if (receipt === undefined) return;
	if (receivedAt !== undefined && getScaleWork()) {
		addScaleTiming("receiveToApply", performance.now() - receivedAt);
		post({ type: "eventBatchStage", receipt, stage: "applied", at: Date.now() });
	}
	const ack = { type: "eventBatchApplied", receipt, handled, drops } as const;
	if (typeof __PILOT_DESKTOP_TEST__ !== "undefined" && __PILOT_DESKTOP_TEST__) {
		const hold = (window as Window & { __pilotHoldEventAck?: (receipt: number, events: WebviewEventBatch["events"], send: () => void) => boolean }).__pilotHoldEventAck;
		if (hold?.(receipt, events, () => {
			if (receivedAt !== undefined && work === getScaleWork()) addScaleTiming("receiveToAck", performance.now() - receivedAt);
			post(ack);
		})) return;
	}
	if (receivedAt !== undefined && work === getScaleWork()) addScaleTiming("receiveToAck", performance.now() - receivedAt);
	post(ack);
}

/** Return whether the ordered message starts a replay generator. */
function startMessage(msg: OrderedMessage): boolean {
	if (msg.type === "init" || msg.type === "reset" || msg.type === "transcriptPage") {
		const steps = msg.type === "transcriptPage" ? acceptTranscriptPage(msg) : restoreSnapshot(msg);
		messageWork = { steps, snapshot: true, page: msg.type === "transcriptPage", elapsedStartedAt: startScaleTiming() };
		return true;
	}
	if (msg.type === "events") messageWork = { steps: applyEvents(msg), snapshot: false, batchSlots: msg.events.length };
	else {
		const startedAt = startScaleTiming();
		try { handleMessage(msg); }
		finally { finishScaleTiming("orderedMessage", startedAt); }
	}
	return false;
}

function scheduleMessageDrain(): void {
	// A hidden webview may not receive animation frames. Keep consuming its
	// ordered stream instead of replaying a tab's entire backlog when revealed.
	if (document.hidden) drainTimer = window.setTimeout(() => { drainTimer = undefined; drainMessages(); }, 0);
	else drainFrame = requestAnimationFrame(() => { drainFrame = undefined; drainMessages(); });
}

document.addEventListener("visibilitychange", () => {
	if (drainFrame !== undefined) { cancelAnimationFrame(drainFrame); drainFrame = undefined; }
	else if (drainTimer !== undefined) { clearTimeout(drainTimer); drainTimer = undefined; }
	else return;
	scheduleMessageDrain();
});

/** Apply live batches and snapshots in order, letting Chromium paint and handle input between slices. */
function drainMessages(): void {
	const startedAt = startScaleTiming();
	const deadline = (startedAt ?? performance.now()) + LIVE_MESSAGE_BUDGET_MS;
	// Time contiguous replay work in this drain, not each generator step or the gaps between drains.
	let replaySliceStartedAt = messageWork?.snapshot ? startScaleTiming() : undefined;
	let snapshotSteps = 0;
	try {
		do {
			if (messageWork) {
				try {
					if (!messageWork.steps.next().done) {
						if (messageWork.snapshot && (++snapshotSteps === SNAPSHOT_STEPS_PER_SLICE || messageWork.page && performance.now() >= deadline)) break;
						continue;
					}
				} catch (error) {
					messageWork = undefined;
					throw error;
				}
				if (messageWork.snapshot) {
					finishScaleTiming("transcriptReplaySlice", replaySliceStartedAt);
					replaySliceStartedAt = undefined;
					finishScaleTiming("transcriptReplayElapsed", messageWork.elapsedStartedAt);
				}
				messageWork = undefined;
			}
			if (queuedMessageIndex === queuedMessages.length) break;
			const msg = queuedMessages[queuedMessageIndex]!;
			queuedMessages[queuedMessageIndex++] = undefined;
			if (startMessage(msg)) replaySliceStartedAt = startScaleTiming();
		} while (messageWork?.snapshot || performance.now() < deadline);
	} finally {
		finishScaleTiming("transcriptReplaySlice", replaySliceStartedAt);
		if (queuedMessageIndex === queuedMessages.length) { queuedMessages = []; queuedMessageIndex = 0; }
		else if (queuedMessageIndex > 256 && queuedMessageIndex * 2 >= queuedMessages.length) {
			queuedMessages = queuedMessages.slice(queuedMessageIndex);
			queuedMessageIndex = 0;
		}
		if (messageWork || queuedMessages.length) scheduleMessageDrain();
		finishScaleTiming("orderedDrain", startedAt);
	}
}

window.addEventListener("message", (event: MessageEvent<IncomingMessage>) => {
	const msg = event.data;
	if (msg.type === "init" || msg.type === "reset" || (msg.type === "meta" || msg.type === "bootstrap") &&
		(meta?.id !== msg.meta.id || msg.meta.status === "stopped") || msg.type === "connection" && !msg.connected) promptJump?.abort();
	// Diagnostics must be observable even while the ordered transcript stream is backlogged.
	if (msg.type === "eventDiagnostics") {
		debugEvents = msg.enabled;
		if (!msg.enabled && messageWork?.snapshot) messageWork.elapsedStartedAt = undefined;
		setScaleWorkEnabled(msg.enabled);
		batchReceivedAt = msg.enabled ? batchReceivedAt ?? new WeakMap() : undefined;
		return;
	}
	if (msg.type === "scaleSample") {
		const work = getScaleWork();
		if (work) {
			const transcriptStats = transcript.scaleStats();
			post({ type: "scaleSample", id: msg.id, generation: scaleGeneration, stats: {
				...transcriptStats,
				...work,
				runtimeSlots: transcriptStats.runtimeSlots + receivedRuntimeFrames.size + rawVoiceEvents.length,
				receivedRuntimeFrames: receivedRuntimeFrames.size,
				rawVoiceEvents: rawVoiceEvents.length,
				rawVoiceRows: rawVoiceMessages.size,
				canonicalVoiceMessages: canonicalVoiceMessages.length,
				changedToolEntries: changesByTool.size,
				inlineDiffSources: inlineDiffSources.size,
				diffCache: diffsByTool.size,
				pendingPages: pendingPages.size,
				// Include the active ordered message, but only its remaining events.
				queueDepth: queuedMessages.length - queuedMessageIndex + Number(!!messageWork),
				queuedEvents,
				queuedMessageSlots: queuedMessages.length,
				activeReplay: Number(messageWork?.snapshot === true),
				activeBatchSlots: messageWork && !messageWork.snapshot ? messageWork.batchSlots : 0,
			} });
		}
		return;
	}
	if (msg.type === "events") {
		queuedEvents += msg.events.length;
		if (batchReceivedAt && msg.receipt !== undefined && msg.scalePostedAt !== undefined) {
			const at = Date.now();
			batchReceivedAt.set(msg, performance.now());
			addScaleTiming("postToReceive", at - msg.scalePostedAt);
			post({ type: "eventBatchStage", receipt: msg.receipt, stage: "received", at });
		}
	}
	if (messageWork || queuedMessages.length) queuedMessages.push(msg);
	else {
		startMessage(msg);
		if (messageWork) drainMessages();
	}
});

function handleMessage(msg: Exclude<OrderedMessage, SnapshotMessage | WebviewEventBatch>): void {
	switch (msg.type) {
		case "bootstrap":
			bindSession(msg);
			restoreActivityPhase(msg.meta);
			renderHeader();
			renderFooter();
			menus.refill();
			return;
		case "event":
			if (acceptsTranscriptReceipt(msg.transcriptReceipt)) reportEventDrop(handleEvent(msg.ev));
			return;
		case "state":
			if (state?.sessionId !== msg.state?.sessionId) {
				usage.close();
				contextActions.update();
				lastPromptLookup = undefined;
				beginTranscriptNavigation();
				updatePromptNavigation();
				workingSummary = undefined;
				tailTurn = undefined;
			}
			state = msg.state;
			if (state?.isStreaming === false && meta?.status !== "working") agentBusy = false;
			renderFooter();
			menus.refill();
			renderTodos();
			// Unrelated state broadcasts can still carry the queue from before the live update.
			if (connected && transcriptReady && !liveQueueSeen && state?.queuedMessages) {
				const { steering, followUp, liveSteered } = state.queuedMessages;
				renderQueue(steering, followUp, liveSteered ?? 0);
			}
			return;
		case "meta": {
			const sessionChanged = meta !== null && meta.id !== msg.meta.id;
			if (sessionChanged) {
				cancelTranscriptPages();
				transcriptReady = false;
				contextActions.update();
			}
			if (meta?.id !== msg.meta.id || msg.meta.status === "stopped") workingSummary = undefined;
			if (meta?.id !== msg.meta.id) usage.close();
			meta = msg.meta;
			setPathResolutionScope(meta.id, meta.cwd);
			agentBusy = meta.status === "working" || (agentBusy && meta.status !== "idle" && meta.status !== "stopped");
			restoreActivityPhase(meta);
			transcript.setActiveTreeEntry(meta.activeTreeEntry, meta.status === "stopped");
			if (sessionChanged && meta.status !== "stopped") {
				voice.clear(connected);
				dictation.reset();
			}
			if (sessionChanged || meta.status === "stopped") {
				dialogView.clearAskPreviews();
				dialogView.replace([]);
				transcript.replaceLiveFormQuestions([]);
			}
			if (meta.status === "stopped") {
				contextActions.update();
				setConnected(false);
				hasConnected = false;
				activeTaskSnapshotReady = false;
				inFlightTools.clear();
			}
			renderHeader();
			renderFooter();
			menus.refill();
			return;
		}
		case "contextActions":
			contextActions.update(msg.state);
			return;
		case "change": {
			changesByTool.set(msg.change.toolCallId, msg.change);
			updateDiffSource(msg.source);
			if (meta) {
				const files = new Set<string>();
				for (const c of changesByTool.values()) for (const f of c.files) files.add(f.path);
				meta = { ...meta, changedFiles: Math.max(meta.changedFiles, files.size) };
				renderHeader();
			}
			return;
		}
		case "diffSource":
			updateDiffSource(msg.source);
			return;
		case "diffs": {
			if (msg.generation !== diffGeneration || inlineDiffSources.get(msg.toolCallId)?.revision !== msg.revision) return;
			diffsByTool.set(msg.toolCallId, msg.diffs);
			tools.updateDiff(msg.toolCallId);
			return;
		}
		case "dialogs":
			dialogView.replace(msg.requests);
			transcript.replaceLiveFormQuestions(msg.requests);
			renderHeader();
			renderFooter();
			return;
		case "uiRejected":
			dialogView.reject(msg.id, msg.message);
			return;
		case "uiResolved":
			resolveDialog(msg.id);
			return;
		case "connection":
			if (!msg.connected) {
				contextActions.update();
				dialogView.clearAskPreviews();
				dialogView.replace([]);
				transcript.replaceLiveFormQuestions([]);
				cancelTranscriptPages();
				workingSummary = undefined;
				tailTurn = undefined;
				activeTaskSnapshotReady = false;
			}
			setConnected(msg.connected);
			renderHeader();
			renderFooter();
			menus.refill();
			return;
		case "pathsResolved":
			onPathsResolved(msg.reqId, msg.resolved);
			return;
		case "fileSuggestions":
			composer.showFileSuggestions(msg.reqId, msg.files);
			return;
		case "models":
			modelPicker.applyModels(msg);
			return;
		case "modelsUnavailable":
			modelPicker.applyModelsUnavailable(msg);
			return;
		case "commands":
			commands = msg.commands;
			menus.refill();
			return;
		case "composerContext":
			composer.onContext(msg);
			return;
		case "draftChanged":
			composer.onDraftChanged(msg);
			return;
		case "draftAttachmentsChanged":
			composer.onDraftAttachmentsChanged(msg);
			return;
		case "promptResult":
			composer.onPromptResult(msg);
			return;
		case "abortResult":
			composer.onAbortResult(msg);
			return;
		case "chatConfig":
			settingDefaults = msg.settingDefaults;
			composer.setDefaultDelivery(msg.sendWhileBusy);
			if (tools.configure(msg.toolCardsCollapsed, msg.readEvidence, msg.toolEvidence) && transcript.findBar.isOpen) {
				// Reindex after the affected cards have applied the new visibility.
				requestAnimationFrame(() => transcript.findBar.refresh({ reveal: false }));
			}
			menus.refill();
			renderFooter();
			return;
		case "checkpoints":
			redoCount = msg.redo;
			renderHeader();
			menus.refill();
			return;
		case "clearComposerIf":
			if (input.value.trim() === msg.text.trim()) {
				composer.setComposer("");
			}
			return;
		case "queue":
			activeTasks.queue(msg.queue);
			return;
		case "insertText":
			composer.insertText(msg.text, !msg.requireFocus || document.hasFocus());
			return;
		case "attachFiles":
			composer.attachFiles(msg);
			return;
		case "focusComposer":
			if (msg.requireFocus && !document.hasFocus()) return;
			if (input.disabled) viewport.el.focus({ preventScroll: true });
			else input.focus();
			return;
		case "followOutput": {
			const storage = rec(vscode.getState()) ?? {};
			if (storage.followOutputId === msg.id) return;
			const { transcriptReader: _previous, ...remaining } = storage;
			vscode.setState({ ...remaining, followOutputId: msg.id });
			beginTranscriptNavigation();
			if (initialSnapshotPending) initialTranscriptReader = null;
			viewport.followNewConversation();
			fillCurrentTail();
			return;
		}
		case "bashResult":
			transcript.appendBashResult(msg.command, msg.output, msg.exitCode, msg.cancelled);
			return;
		case "notice":
			appendNotice(msg.text, msg.level, msg.markdown);
			return;
		case "error":
			appendNotice(`⚠ ${msg.message}`, "error");
			return;
	}
}

function focusEmptyChat(): void {
	if (meta?.status !== "stopped" && document.hasFocus() && document.activeElement === document.body) input.focus();
}

let reportedChatFocus = false;
function reportChatFocus(event: Event): void {
	if (!event.isTrusted || reportedChatFocus || !document.hasFocus()) return;
	reportedChatFocus = true;
	post({ type: "chatFocused" });
}

window.addEventListener("focus", event => {
	if (!event.isTrusted) return;
	reportChatFocus(event);
	queueMicrotask(focusEmptyChat);
});
window.addEventListener("blur", event => {
	if (!event.isTrusted || !reportedChatFocus) return;
	reportedChatFocus = false;
	post({ type: "chatBlurred" });
});
document.addEventListener("focusin", reportChatFocus);
document.addEventListener("pointerdown", reportChatFocus, { capture: true, passive: true });
document.addEventListener("keydown", reportChatFocus, { capture: true });

viewport.mount();
renderHeader();
renderFooter();
document.addEventListener("visibilitychange", queuePrefetch);
viewport.el.addEventListener("scroll", queueReaderSave);
viewport.followButton.addEventListener("click", () => {
	beginTranscriptNavigation();
	queueReaderSave();
	if (viewport.followButton.getAttribute("aria-pressed") === "true") fillCurrentTail();
	queuePrefetch();
});
window.addEventListener("pagehide", saveTranscriptReader);
const followOutputId = rec(vscode.getState())?.followOutputId;
post({ type: "ready", anchor: savedTranscriptReader?.pageAnchor, followOutputId: typeof followOutputId === "string" ? followOutputId : undefined });
