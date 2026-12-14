// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { matchesAssistantRetry, retryStatus } from "../../../shared/assistant-retry";
import { assistantStreamAttempt } from "../../../shared/assistant-stream";
import { treeMessageId } from "../../../shared/host-events";
import { ircCustomType, ircEventMessage, ircMessageKey, parentIrcRecord } from "../../../shared/irc";
import type { ChatTranscriptPage, FileChange, OmpFrame, SessionMeta, UiRequest } from "../../../shared/protocol";
import { finishScaleTiming, getScaleWork, startScaleTiming } from "../../../shared/scale-stats";
import { sameReceived as sameValue } from "../../../shared/tool-result";
import { subagentTranscript, type SubagentPlacement } from "../../../shared/subagent-transcript";
import { compareTranscriptCursors } from "../../../shared/transcript-page";
import { replayInlineSubagentSteps, retainedPlacement, type ScheduleRetainedSubagentRow } from "../../subagent-placement";
import { h, rec, str } from "../../dom";
import { FindBar, messageSearchText, type FindSearchEntry } from "./find";
import { linkify } from "../../links";
import { dayKey, dayLabel, messageTime, nextMidnight } from "../../time";
import type { SessionState } from "../../session-state";
import type { DiffsByPath, InlineDiffSource } from "../../../shared/webview";
import { supportedLinkKind } from "../../../shared/link-kind";
import { prepareEvidenceSearch } from "./content-blocks";
import { contentText } from "./received-text";
import { authoredPrompt, isAuthoredPrompt, clearLiveFormQuestions, createOwnedTranscript, retainLiveFormQuestions, updateOwnedTranscript, createMessageRenderer, ownedTranscriptType, renderUser, renderIrcMessage, timeTitle, noticeEl, bashCard } from "./message-content";
import { createTranscriptViewport } from "./transcript-viewport";
import { createToolCards } from "./tool-cards";
import { createSubagentView } from "./subagent-view";
import { createSideQuestions, sideQuestionKey, sideQuestionSearchText } from "./side-questions";
import type { RowRender, TranscriptRowOptions, TranscriptRowSink } from "./transcript-rows";

const TOOL_RUNTIME_TYPES: Record<string, true> = {
	tool_execution_start: true, tool_execution_update: true, tool_stream_update: true, tool_execution_end: true,
};

function runtimeToolId(event: OmpFrame): string {
	return Object.hasOwn(TOOL_RUNTIME_TYPES, event.type) ? str(event.toolCallId) : "";
}

function forEachRootTool(value: unknown, visit: (id: string, evidence: Record<string, unknown>, call: boolean) => void): void {
	const message = rec(value);
	if (message?.role === "toolResult") {
		const id = str(message.toolCallId);
		if (id) visit(id, message, false);
	} else if (message?.role === "assistant" && message.display !== false) {
		for (const raw of Array.isArray(message.content) ? message.content : [message.content]) {
			const block = rec(raw);
			if (block?.type !== "toolCall") continue;
			const id = str(block.id);
			if (id) visit(id, block, true);
		}
	}
}

type InflightMessage = { messageId: string; message: unknown };
type PagePosition = Pick<ChatTranscriptPage, "offset" | "messageIndices" | "runtimePlacements" | "activeSubagents"> & { anchor?: string | null; after?: string | null };
type ReplayAnchor = { key: string; index: number; receipt: number; boundaryAnchor?: string };
type ToolAnchor = { key: string; placement: SubagentPlacement };
type RowPosition = Pick<TranscriptRowOptions, "placement" | "index" | "atBoundaryStart" | "pageAnchor">;
type PositionedSearch = FindSearchEntry & RowPosition;
type PendingRow = { render: RowRender; options: TranscriptRowOptions };
type SearchOlder = (signal: AbortSignal, query: string) => AsyncIterable<FindSearchEntry>;
type HistoryDirection = "earlier" | "later";
type RevealOlder = (key: string, signal: AbortSignal, direction?: HistoryDirection) => Promise<void>;
type LoadOlder = () => Promise<"loaded" | "unavailable" | "cancelled">;
type PageInsertion = "start" | "startNewer" | "older" | "newer" | "tail" | "tailOlder";
type DayBoundary = { key: string; day: string };
type DayRange = { first?: DayBoundary; last?: DayBoundary };
type DatedPrompt = DayBoundary & Pick<TranscriptRowOptions, "index" | "pageAnchor"> & { timestamp: number };
type PagedPrompt = { key: string; message: Record<string, unknown>; index: number; anchor: string | null };

function isReadablePrompt(message: Record<string, unknown>): boolean {
	return message.display !== false && message.customType !== "async-result" && isAuthoredPrompt(message) && !ownedTranscriptType(message);
}

function receiptOrder(placement?: SubagentPlacement, atBoundaryStart?: boolean): number {
	return placement?.receipt ?? (atBoundaryStart ? -Infinity : Infinity);
}

function compareBoundaryAnchors(left?: string, right?: string): number {
	return left && right ? compareTranscriptCursors(left, right) ?? 0 : 0;
}

/** Task progress creates inline subagents; wait delivers results to already-running agents. */
function projectsSubagents(name: unknown, args: unknown, details: unknown): boolean {
	if (name === "task" || name === "wait") return true;
	if (name && name !== "write" && name !== "tool") return false;
	const dispatch = rec(rec(details)?.xdev)?.tool;
	return dispatch === "task" || dispatch === "wait" || /^xd:\/\/(?:task|wait)\/?$/.test(str(rec(args)?.path));
}

type DeferredToolFrame = { event: OmpFrame; order: number };
type MessageProjection = "accepted" | "ignored" | "restarted";
type MessageSource = "irc" | "live";

export function createTranscript({ viewport, changesByTool, diffsByTool, inlineDiffSources, requestDiff, session, rememberPrompt, renderFooter, focusComposer, shortPath, absPath, replayToolFrame, onFindIntent, onFindNavigate }: {
	viewport: ReturnType<typeof createTranscriptViewport>;
	changesByTool: ReadonlyMap<string, FileChange>;
	diffsByTool: ReadonlyMap<string, DiffsByPath>;
	inlineDiffSources: ReadonlyMap<string, InlineDiffSource>;
	requestDiff: (source: InlineDiffSource) => void;
	session: SessionState;
	rememberPrompt: (text: string) => void;
	renderFooter: () => void;
	focusComposer: (opener?: HTMLElement | null) => void;
	shortPath: (path: string) => string;
	absPath: (path: string) => string;
	replayToolFrame: (event: OmpFrame, retainedSnapshot?: boolean) => void;
	onFindIntent?: () => void;
	onFindNavigate?: () => void;
}) {
	const { el: transcript, rows, updateEmpty, queueScroll } = viewport;
	const getSink = () => sink;
	const sideQuestions = createSideQuestions({ getSink, updateEmpty, queueScroll, refreshFind: scheduleFindRefresh });
	let findRefreshFrame: number | undefined;
	function scheduleFindRefresh(): void {
		if (!accounting || session.restoringTranscript || !findBar.isOpen || findRefreshFrame !== undefined) return;
		findRefreshFrame = requestAnimationFrame(() => {
			findRefreshFrame = undefined;
			if (accounting && !session.restoringTranscript) findBar.refresh({ reveal: false });
		});
	}
	viewport.onRowPromotion(scheduleFindRefresh);
	const tools = createToolCards({ session, changesByTool, diffsByTool, inlineDiffSources, requestDiff, getSubagents: () => subagents, getSink, queueScroll, shortPath, absPath, onDiffRowsChanged: scheduleFindRefresh });
	const { getCard, scheduleCard, applyToolResult, unmountWithin } = tools;
	const { renderAssistantInto, renderOther } = createMessageRenderer({ mountAssistantCall: tools.mountAssistantCall, unmountWithin, ownsAssistantCall: tools.ownsAssistantCall });
	const subagents = createSubagentView({
		getCard: (id, name) => getCard(id, name, true), mountCardView: tools.mountCardView, scheduleCard, unmountWithin, visibleSearchText: tools.visibleSearchText,
		renderAssistantInto, renderOther, getSink, updateEmpty, queueScroll,
		retractToolPreview: id => tools.retractAssistantPreview(id),
		refreshFind: scheduleFindRefresh,
		refreshTaskLaunch: id => { tools.refreshTaskLaunch(id); tools.afterCardRenders(scheduleFindRefresh); },
		refreshWaitAgentLinks: tools.refreshWaitAgentLinks,
	});
	const { ingestion: subagentIngestion, replaySnapshot: replaySubagentSnapshot } = subagents;

	const messageVersions = new Map<string, { message: Record<string, unknown>; done: boolean; attempt: number; text: string; content: unknown }>();
	const messageAliases = new Map<string, string>();
	// Usually the temporal alias is unique. Keep every user key only when timestamps collide.
	const userTimestampCollisions = new Map<string, Set<string>>();
	const promptKeys = new Set<string>();
	// An isolated prompt in an unloaded interval rejoins its canonical page when that page is read.
	const promptLandmarks = new Map<string, number>();
	let lastLivePrompt: string | undefined;
	let activeTreeEntry: SessionMeta["activeTreeEntry"];
	let treeStopped = false;
	const treeMarker = h("div", { class: "tree-context-marker", role: "note" });
	const treeStatus = h("div", { class: "tree-context-status", role: "status", hidden: true });
	function markTreeRow(row: HTMLElement): void {
		const entry = activeTreeEntry;
		const key = row.dataset.rowKey;
		if (!entry?.entryId || !key?.startsWith("root:") || treeMarker.parentElement === row) return;
		const rootKey = key.slice(5);
		const message = messageVersions.get(rootKey)?.message;
		const verifiedKey = entry.messageId && (messageAliases.get(entry.messageId) ?? entry.messageId);
		if (message?.pilotTreeEntryId === entry.entryId || verifiedKey === rootKey) {
			row.prepend(treeMarker);
			return;
		}
		// Earlier pages retain their own explicit IDs without rewriting live aliases.
		if (!verifiedKey || messageVersions.has(verifiedKey) || message?.historyRevision || treeMessageId(message) !== entry.messageId) return;
		for (const [otherKey, version] of messageVersions) {
			if (otherKey !== rootKey && !version.message.historyRevision && treeMessageId(version.message) === entry.messageId) return;
		}
		row.prepend(treeMarker);
	}
	function setActiveTreeEntry(active: SessionMeta["activeTreeEntry"], stopped: boolean): void {
		if (active?.entryId === activeTreeEntry?.entryId && active?.messageId === activeTreeEntry?.messageId && stopped === treeStopped) return;
		activeTreeEntry = active;
		treeStopped = stopped;
		treeMarker.remove();
		queueScroll();
		treeStatus.hidden = !active;
		if (!active) return;
		treeStatus.textContent = active.entryId === null
			? `${stopped ? "Context was reset" : "Context reset"} to the beginning. Retained history remains visible.`
			: `${stopped ? "Context was selected" : "Context selected"} in the conversation tree. Retained history remains visible.`;
		if (!treeStatus.isConnected) transcript.before(treeStatus);
		if (active.entryId === null) return;
		const label = stopped ? "Last active context selected here" : "Active context selected here";
		treeMarker.setAttribute("aria-label", label);
		treeMarker.textContent = label;
		for (const row of transcript.children) {
			if (row instanceof HTMLElement) markTreeRow(row);
			if (treeMarker.isConnected) break;
		}
	}

	function recordedUserKey(message: Record<string, unknown>): string | undefined {
		const id = message.role === "user" && str(message.pilotTreeEntryId);
		return id ? `tree-user:${id}` : undefined;
	}

	function userSnapshotCounterpart(message: Record<string, unknown>, temporal: string, index: number | undefined, canonical: boolean, recorded: boolean): string | undefined {
		const primary = messageAliases.get(temporal) ?? temporal;
		const matches = (key: string) => {
			const prior = messageVersions.get(key)?.message;
			return prior && !!recordedUserKey(prior) !== recorded && prior.attribution === message.attribution &&
				!parentIrcRecord(prior) && sameValue(prior.content, message.content);
		};
		const collisions = userTimestampCollisions.get(temporal);
		if (!collisions) {
			const position = rows.messageIndex(`root:${primary}`);
			return (position === undefined ? recorded && canonical : position === index) && matches(primary) ? primary : undefined;
		}
		// A partial page can start on the second of two identically worded messages.
		// Prefer its logical position. Unindexed live receipts can bind once, in replay order.
		let unindexed: string | undefined;
		for (const key of collisions) {
			const position = rows.messageIndex(`root:${key}`);
			if (index !== undefined && position === index && matches(key)) return key;
			if (!unindexed && recorded && canonical && position === undefined && matches(key)) unindexed = key;
		}
		return unindexed;
	}

	function stableMessageKey(message: Record<string, unknown>, supplied?: string, index?: number, rememberAlias = true): string {
		const ircKey = ircMessageKey(message);
		if (ircKey) return ircKey;
		const explicit = str(message.messageId) || supplied || str(message.id);
		const timestamp = message.timestamp;
		const temporal = timestamp !== undefined ? `${str(message.role)}:${String(timestamp)}` : undefined;
		// A disk row and a live row can carry the same verified tree entry ID.
		const recorded = recordedUserKey(message);
		if (recorded) {
			const alias = messageAliases.get(recorded);
			if (alias) return alias;
			if (rows.has(`root:${recorded}`)) return recorded;
			if (!explicit) return (temporal && userSnapshotCounterpart(message, temporal, index, rememberAlias, true)) || recorded;
		} else if (message.role === "user" && temporal && !message.historyRevision) {
			const alias = explicit && messageAliases.get(explicit);
			if (alias) return alias;
			// Resumed history may omit the journal entry ID carried by the stopped view.
			if (index !== undefined) {
				const counterpart = userSnapshotCounterpart(message, temporal, index, rememberAlias, false);
				if (counterpart) {
					if (explicit && rememberAlias) messageAliases.set(explicit, counterpart);
					return counterpart;
				}
			}
			const primary = messageAliases.get(temporal);
			const prior = primary && messageVersions.get(primary)?.message;
			if (prior && recordedUserKey(prior)) return explicit || temporal;
		}
		if (explicit && (ownedTranscriptType(message) || message.role === "notice")) return explicit;
		if (explicit) {
			if (temporal && !message.historyRevision) {
				const existing = messageAliases.get(temporal) ?? (messageVersions.has(temporal) ? temporal : explicit);
				if (message.role === "user" && existing !== explicit) {
					const known = messageVersions.get(existing)?.message;
					const knownId = str(known?.messageId) || str(known?.id);
					const id = str(message.messageId) || str(message.id);
					// An explicit root ID is stronger evidence than a colliding timestamp.
					const knownRecorded = known && recordedUserKey(known);
					if ((knownId && id && knownId !== id) || (recorded && knownRecorded && knownRecorded !== recorded)) return explicit;
				}
				if (rememberAlias) {
					messageAliases.set(temporal, existing);
					if (existing !== explicit) messageAliases.set(explicit, existing);
				}
				return existing;
			}
			return explicit;
		}
		if (temporal) return messageAliases.get(temporal) ?? temporal;
		if (message.role === "custom" || message.role === "notice" || message.role === "commandOutput") return `${str(message.role)}:${JSON.stringify(message)}`;
		return index === undefined ? `anon-${++anonSeq}` : `snapshot:${index}`;
	}
	let anonSeq = 0;
	const toolAnchors = new Map<string, ToolAnchor>();
	const unresolvedTools = new Set<string>();
	const pageRuntimeRows = new WeakSet<OmpFrame>();
	let replayAnchors: { offset: number; rows: ReplayAnchor[] } | undefined;
	let prependBefore: string | undefined;
	let stagedRows: Map<string, PendingRow> | undefined;
	let stagePlacement: SubagentPlacement | undefined;
	let stageIndex: number | undefined;
	let stageAnchor: string | undefined;
	function beforeKey({ placement, index, atBoundaryStart, pageAnchor }: RowPosition): string | undefined {
		const position = placement?.transcriptIndex ?? index;
		if (position !== undefined && replayAnchors) {
			const { offset, rows } = replayAnchors;
			const slot = Math.max(offset, position);
			const receipt = receiptOrder(placement, atBoundaryStart);
			const boundaryAnchor = atBoundaryStart ? pageAnchor : undefined;
			let low = 0;
			let high = rows.length;
			while (low < high) {
				const middle = (low + high) >>> 1;
				const next = rows[middle];
				if (next.index < slot || next.index === slot && (next.receipt < receipt ||
					next.receipt === receipt && compareBoundaryAnchors(next.boundaryAnchor, boundaryAnchor) <= 0)) low = middle + 1;
				else high = middle;
			}
			for (; low < rows.length; low++) {
				const next = rows[low].key;
				if (viewport.rows.has(next)) return next;
			}
		}
		return prependBefore;
	}
	function setRow(key: string, render: RowRender, options: TranscriptRowOptions = {}): void {
		rows.set(key, render, options, rows.has(key) ? undefined : beforeKey(options));
	}
	const sink: TranscriptRowSink = {
		set(key, render, options = {}) {
			if (stageAnchor && options.pageAnchor === undefined) options = { ...options, pageAnchor: stageAnchor };
			unresolvedTools.delete(key);
			if (stagedRows && !rows.has(key)) {
				const previous = stagedRows.get(key)?.options;
				if (options.placement === undefined && options.index === undefined) {
					const placement = previous?.placement ?? stagePlacement;
					const index = previous?.index ?? stageIndex;
					options = placement ? { ...options, placement } : { ...options, index };
				}
				stagedRows.set(key, { render, options });
			} else setRow(key, render, options);
		},
		has: key => !unresolvedTools.has(key) && (rows.has(key) || stagedRows?.has(key) === true),
		mounted: rows.mounted,
		remove(key) { stagedRows?.delete(key); unresolvedTools.delete(key); rows.remove(key); },
		reveal: rows.reveal,
		promote: key => { if (!session.restoringTranscript) rows.promote(key); },
	};
	/** Off while rendering earlier turns: their prompts were already counted when they were hidden. */
	let accounting = true;

	/** Long transcripts render their last turns first; older turns load on demand so attaching stays fast. */
	const TAIL_MESSAGES = 160;
	let hiddenMessages: unknown[] = [];
	let hiddenPromptIndex = -1;
	const hiddenIrcKeys = new Set<string>();
	const hiddenTools = new Map<string, boolean>();
	const deferredToolFrames = new Map<string, DeferredToolFrame[]>();
	let deferredRuntimeSlots = 0;
	let toolFrameOrder = 0;
	let pageNavigation: { loadOlder: LoadOlder; hasEarlier: boolean; showButton: boolean; searchOlder?: SearchOlder; revealOlder?: RevealOlder } | undefined;
	let earlierDisabled = false;
	let loadingEarlier = false;
	const earlierBtn = h("button", { type: "button", class: "earlier-btn", onclick: () => { void loadEarlier(); } });
	const earlierStatus = h("div", { class: "earlier-status small dim", role: "status", "aria-live": "polite" });

	/** Index of the human prompt starting the turn containing `from`. */
	function turnStart(list: unknown[], from: number): number {
		let i = Math.max(0, from);
		while (i > 0) {
			const message = rec(list[i]);
			if (message?.role === "user" && !parentIrcRecord(message)) break;
			i--;
		}
		return i;
	}

	function* setHiddenMessages(messages: unknown[], reindexTools = true): Generator<void, void> {
		hiddenMessages = messages;
		hiddenIrcKeys.clear();
		if (reindexTools) hiddenTools.clear();
		hiddenPromptIndex = -1;
		for (let i = 0; i < messages.length; i++) {
			const message = rec(messages[i]);
			if (message && isReadablePrompt(message)) hiddenPromptIndex = i;
			const key = message && message.display !== false && ircMessageKey(message);
			if (key) hiddenIrcKeys.add(key);
			if (reindexTools) forEachRootTool(message, (id, evidence, call) => {
				if (!hiddenTools.get(id)) hiddenTools.set(id, projectsSubagents(call ? evidence.name : evidence.toolName, call ? evidence.arguments : undefined, evidence.details));
			});
			yield;
		}
	}

	/** Reserve slots without running tool-result ingestion before the authoritative child snapshot. */
	function* prepareInlineTools(events: readonly OmpFrame[], newerTools?: ReadonlySet<string>): Generator<void, void> {
		for (const event of events) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			const placement = retainedPlacement(event.pilotPlacement);
			const id = runtimeToolId(event);
			if (placement && id && !hiddenTools.has(id) && !newerTools?.has(id)) {
				const key = `root-tool:${id}`;
				tools.markDetached(id, placement, newerTools !== undefined);
				if (!tools.hasAttachedCard(id) && !toolAnchors.has(key)) toolAnchors.set(key, { key, placement });
			}
			yield;
		}
	}

	function reserveInlineTool({ key, placement }: ToolAnchor): void {
		if (sink.has(key) || unresolvedTools.has(key)) return;
		sink.set(key, () => undefined, { placement, hidden: true });
		unresolvedTools.add(key);
	}

	function* inlineToolRows(): Generator<readonly [SubagentPlacement, () => void], void> {
		for (const slot of toolAnchors.values()) yield [slot.placement, () => reserveInlineTool(slot)];
	}

	function finishToolReplay(): void {
		for (const key of unresolvedTools) sink.remove(key);
		toolAnchors.clear();
	}

	/** Keep replay work beside the hidden rows that own it, not in the root transcript. */
	function* prepareToolReplay(events: readonly OmpFrame[]): Generator<void, void> {
		if (!hiddenTools.size && !deferredToolFrames.size) return;
		const current = new Map<string, DeferredToolFrame[]>();
		const eager = new Set<string>();
		for (const event of events) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			const id = runtimeToolId(event);
			if (id && (hiddenTools.has(id) || deferredToolFrames.has(id))) {
				const frames = current.get(id) ?? [];
				frames.push({ event, order: toolFrameOrder++ });
				current.set(id, frames);
				if (projectsSubagents(event.toolName, event.args, rec(event.partialResult ?? event.result)?.details)) eager.add(id);
			}
			yield;
		}
		for (const [id, frames] of current) {
			// Retention coalesces start/update/preview per type; distinct terminal diagnostics survive.
			const deferred = deferredToolFrames.get(id);
			const work = getScaleWork();
			const earlier = deferred?.filter(({ event }) => {
				if (work) work.runtimeVisited++;
				return !frames.some(({ event: next }) => {
					if (work) work.runtimeVisited++;
					return next.type === event.type && (event.type !== "tool_execution_end" || sameValue(event, next));
				});
			});
			const keepIncoming = hiddenTools.get(id) === false && !eager.has(id) && !tools.hasAttachedCard(id);
			const next = keepIncoming ? earlier?.length ? [...earlier, ...frames] : frames : earlier;
			if (next?.length) deferredToolFrames.set(id, next);
			else deferredToolFrames.delete(id);
			deferredRuntimeSlots += (next?.length ?? 0) - (deferred?.length ?? 0);
			yield;
		}
		const visible: DeferredToolFrame[] = [];
		for (const id of deferredToolFrames.keys()) {
			if (hiddenTools.get(id) !== false || eager.has(id) || tools.hasAttachedCard(id)) takeToolFrames(id, visible);
			yield;
		}
		yield* replayToolFrameSteps(visible, true);
	}

	/** Keep snapshot-only tool owners detached unless a visible or running row already owns the card. */
	function shouldMountReplayToolFrame(event: OmpFrame): boolean {
		const id = runtimeToolId(event);
		return !hiddenTools.has(id) || tools.hasAttachedCard(id);
	}

	function removeToolFrames(id: string): DeferredToolFrame[] | undefined {
		const frames = deferredToolFrames.get(id);
		if (!frames) return;
		deferredToolFrames.delete(id);
		deferredRuntimeSlots -= frames.length;
		return frames;
	}

	function takeToolFrames(id: string, target: DeferredToolFrame[]): void {
		const frames = removeToolFrames(id);
		if (!frames) return;
		for (const frame of frames) target.push(frame);
	}

	function* replayToolFrameSteps(frames: DeferredToolFrame[], retainedSnapshot = false): Generator<void, void> {
		frames.sort((left, right) => left.order - right.order);
		for (const { event } of frames) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			replayToolFrame(event, retainedSnapshot);
			yield;
		}
		if (frames.length) scheduleFindRefresh();
	}

	function replayToolFrames(frames: DeferredToolFrame[]): void {
		for (const _ of replayToolFrameSteps(frames)) { /* Drain synchronously for interactive replay. */ }
	}

	function replayBeforeLiveToolFrame(event: OmpFrame): void {
		const id = runtimeToolId(event);
		const frames = removeToolFrames(id);
		if (!frames) return;
		replayToolFrames(frames);
	}

	function replayForVisibleMessage(message: unknown): void {
		if (!deferredToolFrames.size) return;
		const visible: DeferredToolFrame[] = [];
		forEachRootTool(message, id => { if (tools.hasAttachedCard(id)) takeToolFrames(id, visible); });
		replayToolFrames(visible);
	}

	function* loadMessages(list: unknown[], subagents: OmpFrame[], inflight: InflightMessage | null, events: readonly OmpFrame[], page?: PagePosition): Generator<void, void> {
		const start = page ? 0 : turnStart(list, list.length - TAIL_MESSAGES);
		yield* setHiddenMessages(list.slice(0, start));
		for (const m of hiddenMessages) {
			const r = rec(m);
			if (r?.role !== "toolResult") subagentIngestion.message(r);
			if (r?.role === "user") {
				const prompt = authoredPrompt(r);
				if (prompt) rememberPrompt(prompt);
			}
			yield;
		}
		yield* prepareInlineTools(events);
		if (page) {
			tailDays = page.after ? {} : undefined;
			yield* replayPageRows(list, subagents, events, page, inflight, undefined, centerDays);
		}
		else yield* replayInlineSubagentSteps(list.slice(start), subagents, start, function* (message, index) {
			yield* addMessageSteps(message, undefined, false, undefined, index);
		}, replaySubagentSnapshot, inflightReplay(inflight), inlineToolRows());
		renderFooter();
		updateEarlier();
	}

	function updateEarlierStatus(message: string): void {
		if (earlierStatus.textContent === message) return;
		earlierStatus.textContent = message;
		queueScroll();
	}

	function updateEarlier(): void {
		if (!(pageNavigation ? pageNavigation.hasEarlier && pageNavigation.showButton : hiddenMessages.length)) {
			earlierBtn.remove();
			earlierStatus.remove();
			earlierStatus.textContent = "";
			return;
		}
		earlierBtn.textContent = loadingEarlier ? "Loading earlier messages…" : pageNavigation ? "Show earlier messages" : `Show ${hiddenMessages.length} earlier messages`;
		if (!earlierBtn.isConnected) transcript.prepend(earlierBtn, earlierStatus);
	}

	function setEarlierDisabled(disabled: boolean): void {
		earlierDisabled = disabled;
		if (disabled) updateEarlierStatus("");
		earlierBtn.disabled = disabled || loadingEarlier;
	}

	function nextEarlierPageStart(): number {
		return turnStart(hiddenMessages, hiddenMessages.length - TAIL_MESSAGES);
	}

	function setPageNavigation(loadOlder: LoadOlder, hasEarlier: boolean, searchOlder?: SearchOlder, revealOlder?: RevealOlder, showButton = true): void {
		pageNavigation = { loadOlder, hasEarlier, showButton, searchOlder, revealOlder };
		updateEarlier();
	}

	async function loadEarlier(manual = true, signal?: AbortSignal): Promise<boolean> {
		if (session.restoringTranscript || earlierDisabled || loadingEarlier || signal?.aborted) return false;
		const navigation = pageNavigation;
		if (!navigation) {
			const loaded = showEarlier();
			if (loaded && manual) tools.afterCardRenders(() => findBar.refresh({ reveal: false }));
			return loaded;
		}
		if (!navigation.hasEarlier) return false;
		if (manual) updateEarlierStatus("");
		loadingEarlier = true;
		setEarlierDisabled(earlierDisabled);
		updateEarlier();
		try {
			const result = await navigation.loadOlder();
			if (manual && result === "unavailable" && !session.restoringTranscript && earlierStatus.isConnected) {
				updateEarlierStatus("Earlier messages are unavailable. Try again.");
			}
			return result === "loaded";
		} finally {
			loadingEarlier = false;
			setEarlierDisabled(earlierDisabled);
			updateEarlier();
		}
	}

	function beginPrepend(before?: string): () => void {
		prependBefore = before ?? rows.entries().next().value?.key;
		accounting = false;
		return () => {
			prependBefore = undefined;
			accounting = true;
			updateEarlier();
			updateEmpty();
			queueScroll();
		};
	}

	function showEarlier(all = false, through = Infinity): boolean {
		if (session.restoringTranscript || !hiddenMessages.length) return false;
		const startedAt = startScaleTiming();
		const start = all ? 0 : Math.min(nextEarlierPageStart(), through);
		const chunk = hiddenMessages.slice(start);
		for (const _ of setHiddenMessages(hiddenMessages.slice(0, start), false)) { /* Drain synchronously. */ }
		const days: DayRange = {};
		const finish = beginPrepend();
		try {
			for (let i = 0; i < chunk.length; i++) {
				for (const _ of addMessageSteps(chunk[i], undefined, false, undefined, start + i, undefined, days)) { /* Drain one retained row. */ }
			}
			const revealed: DeferredToolFrame[] = [];
			for (const m of chunk) forEachRootTool(m, id => {
				hiddenTools.delete(id);
				takeToolFrames(id, revealed);
			});
			replayToolFrames(revealed);
		} finally {
			centerDays = joinDays(days, centerDays);
			finish();
		}
		finishScaleTiming("transcriptEarlierReplay", startedAt);
		return true;
	}

	let centerDays: DayRange = {};
	let headDays: DayRange | undefined;
	let retainedHeadKeys: Set<string> | undefined;
	let tailDays: DayRange | undefined;
	const joinedDayKeys = new Map<string, string>();
	const mountedDayTimes = new WeakMap<HTMLElement, number>();
	let calendarDay = "";
	let calendarTimer: number | undefined;
	function syncCalendar(wake = false): void {
		const now = Date.now();
		const day = dayKey(now);
		const changed = day !== calendarDay;
		if (!changed && !wake && calendarTimer !== undefined) return;
		calendarDay = day;
		window.clearTimeout(calendarTimer);
		calendarTimer = window.setTimeout(() => { calendarTimer = undefined; syncCalendar(); }, nextMidnight(now) - now);
		if (!changed) return;
		for (const row of transcript.querySelectorAll<HTMLElement>(".day-sep")) {
			const timestamp = mountedDayTimes.get(row);
			if (timestamp === undefined) continue;
			const label = dayLabel(timestamp, now);
			if (row.getAttribute("aria-label") === label) continue;
			row.setAttribute("aria-label", label);
			row.textContent = label;
		}
		scheduleFindRefresh();
	}

	/** The caller already proved these parts of history touch. Retain the earlier divider. */
	function joinDays(earlier: DayRange, later: DayRange): DayRange {
		if (!earlier.last) return later;
		if (!later.first) return earlier;
		const sameDay = earlier.last.day === later.first.day;
		if (sameDay) {
			joinedDayKeys.set(later.first.key, earlier.last.key);
			sink.remove(later.first.key);
		}
		return { first: earlier.first, last: sameDay && later.last === later.first ? earlier.last : later.last };
	}

	/** A paged Find target can have merged with a real divider during reveal. */
	function searchRowKey(key: string): string {
		for (let retained = joinedDayKeys.get(key); retained !== undefined; retained = joinedDayKeys.get(key)) key = retained;
		return key;
	}

	function joinDayRanges(gap: "head" | "tail"): void {
		if (gap === "head" && headDays) {
			centerDays = joinDays(headDays, centerDays);
			headDays = undefined;
		} else if (gap === "tail" && tailDays) {
			centerDays = joinDays(centerDays, tailDays);
			tailDays = undefined;
		}
	}

	/** Replacement cursors cannot be compared to the old head; retain its actual row identities instead. */
	function* retainHeadPageSeam(gap: string): Generator<void, void> {
		if (retainedHeadKeys) return;
		const stable = new Set<string>();
		const synthetic = /^root:(?:snapshot:\d+|anon-\d+)$/;
		for (const { key } of rows.entries()) {
			if (key === gap) break;
			if (key.startsWith("root:") && !synthetic.test(key)) stable.add(key);
			yield;
		}
		retainedHeadKeys = stable;
	}

	function addDaySeparator(message: Record<string, unknown>, messageKey: string, index: number | undefined, days: DayRange): void {
		const ts = messageTime(message.timestamp);
		if (ts === undefined) return;
		syncCalendar();
		const day = dayKey(ts);
		if (day === days.last?.day) return;
		const key = `day:${messageKey}`;
		days.last = { key, day };
		days.first ??= days.last;
		const { render, options } = dayRow(ts, day, index);
		sink.set(key, render, options);
	}

	function dayRow(timestamp: number, day: string, index?: number, pageAnchor?: string): PendingRow {
		return {
			render(current) {
				if (current) return current;
				const label = dayLabel(timestamp);
				const row = h("div", { class: "divider day-sep", "data-day": day, role: "separator", "aria-label": label }, label);
				mountedDayTimes.set(row, timestamp);
				return row;
			},
			options: { index, pageAnchor, text: () => dayLabel(timestamp) },
		};
	}

	/** Reconnect can fill earlier tail rows before previously retained live prompts. */
	function* reconcileTailDays(gap: string): Generator<void, DayRange> {
		syncCalendar();
		const boundaries: DatedPrompt[] = [];
		const previous = new Set<string>();
		let current: DatedPrompt | undefined;
		for (const { key, index, pageAnchor } of rows.entries(true)) {
			if (key === gap) break;
			if (key.startsWith("day:")) previous.add(key);
			else if (key.startsWith("root:")) {
				const message = messageVersions.get(key.slice(5))?.message;
				const timestamp = message?.role === "user" ? messageTime(message.timestamp) : undefined;
				if (timestamp !== undefined) {
					const day = dayKey(timestamp);
					if (current?.day !== day) {
						if (current) boundaries.push(current);
						current = { key: `day:${key}`, day, timestamp, index, pageAnchor };
					} else {
						current.key = `day:${key}`;
						current.timestamp = timestamp;
						current.index = index;
						current.pageAnchor = pageAnchor;
					}
				}
			}
			yield;
		}
		if (current) boundaries.push(current);
		for (const { key, day, timestamp, index, pageAnchor } of boundaries) {
			if (!previous.delete(key)) {
				joinedDayKeys.delete(key);
				const { render, options } = dayRow(timestamp, day, index, pageAnchor);
				rows.set(key, render, options, key.slice(4));
			}
			yield;
		}
		for (const key of previous) { sink.remove(key); yield; }
		return { first: boundaries.at(-1), last: boundaries[0] };
	}

	function addMessage(message: unknown, messageId?: string, live = false, source?: MessageSource): MessageProjection {
		const steps = addMessageSteps(message, messageId, live, source);
		let step = steps.next();
		while (!step.done) step = steps.next();
		return step.value;
	}

	function* addMessageSteps(message: unknown, messageId?: string, live = false, source?: MessageSource, index?: number, newerTools?: ReadonlySet<string>, days: DayRange | null = tailDays ?? centerDays): Generator<void, MessageProjection> {
		let m = rec(message);
		if (!m) return "ignored";
		const role = str(m.role);
		const older = newerTools !== undefined;
		if (role === "toolResult") {
			if (!newerTools?.has(str(m.toolCallId))) applyToolResult(m, source === "live", older);
			return "accepted";
		}
		if (!older && source !== "irc") subagentIngestion.message(m, undefined, source === "live");
		if (m.display === false || m.customType === "async-result") return "accepted";
		if (role === "sideQuestion") {
			const record = rec(m.record);
			if (record) sideQuestions.onBtwRecord(record, index, older);
			return "accepted";
		}
		const key = stableMessageKey(m, messageId, index, !older);
		const rowKey = `root:${key}`;
		if (hiddenIrcKeys.has(key)) return "ignored";
		const previous = messageVersions.get(key);
		if (older && previous) return "ignored";
		const evolvingRecord = ownedTranscriptType(m) !== undefined;
		if (evolvingRecord && previous) {
			const before = str(rec(previous.message.record)?.status);
			const after = str(rec(m.record)?.status);
			if (before && !["running", "pending"].includes(before) && ["running", "pending"].includes(after)) return "ignored";
		}
		const attempt = role === "assistant" ? assistantStreamAttempt(m) : 0;
		const attemptChange = attempt - (previous?.attempt ?? 0);
		if (attemptChange < 0 || previous?.done && (live || attemptChange > 0)) return "ignored";
		const restarted = attemptChange > 0 && (live || previous !== undefined);
		let text = contentText(m.content);
		if (!restarted && !evolvingRecord && previous && previous.text.length > text.length && previous.text.startsWith(text)) {
			if (live) return "ignored";
			m = { ...m, content: previous.content };
			text = previous.text;
		}
		if (role === "user" && previous?.message.pilotTreeEntryId !== undefined && m.pilotTreeEntryId === undefined) {
			m = { ...m, pilotTreeEntryId: previous.message.pilotTreeEntryId };
		}
		if (previous?.done === !live && sameValue(previous.message, m)) return "accepted";
		messageVersions.set(key, { message: m, done: !live, attempt, text, content: m.content });
		if (role === "user") {
			const recorded = recordedUserKey(m);
			if (recorded) messageAliases.set(recorded, key);
			if (m.timestamp !== undefined) {
				const temporal = `user:${String(m.timestamp)}`;
				const primary = messageAliases.get(temporal) ?? temporal;
				if (!messageVersions.has(primary)) messageAliases.set(temporal, key);
				else if (primary !== key) {
					let keys = userTimestampCollisions.get(temporal);
					if (!keys) userTimestampCollisions.set(temporal, keys = new Set([primary]));
					keys.add(key);
				}
			}
			if (isReadablePrompt(m)) {
				if (!promptKeys.has(rowKey) && index === undefined && accounting && !session.restoringTranscript) lastLivePrompt = rowKey;
				promptKeys.add(rowKey);
			} else {
				promptKeys.delete(rowKey);
				if (lastLivePrompt === rowKey) lastLivePrompt = undefined;
			}
		}
		const placement = retainedPlacement(m.pilotPlacement);
		if (restarted) {
			const blocks = rows.mounted(rowKey)?.querySelector<HTMLElement>(":scope > .blocks");
			forEachRootTool(previous?.message, id => tools.retractAssistantPreview(id, blocks, placement, rowKey));
			if (Array.isArray(m.pilotAbandonedToolPreviews)) {
				for (const id of m.pilotAbandonedToolPreviews) if (typeof id === "string") tools.retractAssistantPreview(id, blocks, placement, rowKey);
			}
			scheduleFindRefresh();
		}
		const retained = m;
		const options: TranscriptRowOptions = { placement, index, citationRevision: role === "assistant" ? attempt : undefined, text: () => rootSearchText(retained, rowKey) };
		if (evolvingRecord) {
			sink.set(rowKey, current => {
				if (!current) return createOwnedTranscript(retained);
				updateOwnedTranscript(current as HTMLDetailsElement, retained);
				return current;
			}, options);
		} else if (role === "user") {
			const firstProjection = !sink.has(rowKey) || promptLandmarks.has(rowKey);
			if (firstProjection) {
				if (accounting) {
					const prompt = authoredPrompt(retained);
					if (prompt) rememberPrompt(prompt);
				}
				if (days) addDaySeparator(retained, rowKey, index, days);
			}
			if (firstProjection || index !== undefined) {
				sink.set(rowKey, current => current ?? renderIrcMessage(retained) ?? renderUser(retained), options);
			}
		} else if (role === "assistant") {
			const calls = Array.isArray(m.content) && newerTools?.size ? m.content.filter(raw => {
				const block = rec(raw);
				return block?.type !== "toolCall" || !newerTools.has(str(block.id));
			}) : m.content;
			tools.retainAssistantCalls(calls === m.content ? m : { ...m, content: calls }, rowKey, older);
			const { pilotPlacement: _placement, ...rendered } = retained;
			const visible = !live || sink.has(rowKey) || !!text || assistantHasVisibleBlocks(retained, rowKey);
			options.unmount = unmountWithin;
			if (visible) sink.set(rowKey, current => {
				const el = current ?? h("div", { class: "msg assistant" });
				const title = timeTitle(retained);
				if (title) el.title = title;
				renderAssistantInto(el, rendered, live, "", rowKey);
				if (retained.historyRevision && !el.querySelector(":scope > .history-revision")) el.prepend(h("div", { class: "history-revision dim small" }, "Historical alternate output"));
				if (!live) linkify(el);
				return el;
			}, options);
			if (!live && accounting) renderFooter();
		} else if (!sink.has(rowKey) && rendersOther(retained)) {
			sink.set(rowKey, current => {
				if (current) return current;
				const el = renderOther(retained) ?? undefined;
				if (el) linkify(el);
				return el;
			}, options);
			if (role === "compactionSummary" && accounting) viewport.reconcileCompaction(retained.summary, retained.tokensBefore);
		}
		if (activeTreeEntry?.entryId) {
			const row = rows.mounted(rowKey);
			if (row) markTreeRow(row);
		}
		updateEmpty();
		queueScroll();
		scheduleFindRefresh();
		return restarted ? "restarted" : "accepted";
	}

	/** The host links retries to one failed attempt, even if its row is on an older page. */
	function showRetry(event: OmpFrame, status: string): void {
		const id = str(event.pilotRetryMessageId);
		if (id) {
			const key = messageAliases.get(id) ?? id;
			const version = messageVersions.get(key);
			if (!version) return; // Its retained message carries the warning when that page is loaded.
			if (version.done && matchesAssistantRetry(version.message, event)) {
				if (version.message.pilotRetryStatus !== status) addMessage({ ...version.message, pilotRetryStatus: status }, key);
				return;
			}
		}
		appendNotice(`${status}: ${str(event.errorMessage)}`, "warning");
	}

	function appendNotice(text: string, level: "info" | "warning" | "error" = "info", markdown = false): void {
		sink.set(`root:notice:${++anonSeq}`, () => noticeEl(text, level, markdown), { text: () => text });
		updateEmpty();
		queueScroll();
		scheduleFindRefresh();
	}

	function rendersOther(message: Record<string, unknown>): boolean {
		return !!(ircCustomType(message) || parentIrcRecord(message) || message.role === "notice" || message.role === "bashExecution" || message.role === "commandOutput" ||
			message.customType === "advisor" || message.customType === "async-notify" || message.content !== undefined || str(message.summary).trim() || str(message.output).trim());
	}

	function assistantHasVisibleBlocks(message: Record<string, unknown>, rowKey: string): boolean {
		for (const raw of Array.isArray(message.content) ? message.content : [message.content]) {
			const block = rec(raw);
			if (!block) continue;
			if (block.type === "toolCall") {
				if (tools.ownsAssistantCall(str(block.id), rowKey)) return true;
			} else if (block.type === "thinking") {
				if (str(block.thinking)) return true;
			} else if (block.type !== "text" && block.type !== "redactedThinking" && block.type !== "fallback") return true;
		}
		return false;
	}

	function rootSearchText(value: Record<string, unknown>, key: string): string {
		const parts = [messageSearchText(value)];
		if (value.role === "assistant") forEachRootTool(value, id => {
			if (tools.ownsAssistantCall(id, key)) parts.push(...tools.visibleSearchText(id));
		});
		return parts.join("\n");
	}

	function messageRowKey(value: Record<string, unknown>, index?: number, supplied?: string): string | undefined {
		if (value.display === false || value.customType === "async-result" || value.role === "toolResult") return;
		if (value.role === "sideQuestion") {
			const id = str(rec(value.record)?.id);
			return id ? sideQuestionKey(id) : undefined;
		}
		return `root:${stableMessageKey(value, supplied, index, false)}`;
	}
	function latestLoadedPrompt(stopAt?: string): string | undefined {
		let best: string | undefined;
		let lastIndex = -1;
		for (const { key, index, hidden } of rows.entries(true)) {
			if (key === stopAt) break;
			if (hidden || !promptKeys.has(key)) continue;
			if (index === undefined) {
				if (!best) return key;
				continue;
			}
			if (index > lastIndex) { best = key; lastIndex = index; }
		}
		return best;
	}

	function latestPromptOnPage(page: ChatTranscriptPage): PagedPrompt | undefined {
		let message: Record<string, unknown> | undefined;
		let index = -1;
		for (let i = page.messages.length - 1; i >= 0; i--) {
			const candidateIndex = page.messageIndices?.[i] ?? page.offset + i;
			if (candidateIndex <= index) continue;
			const candidate = rec(page.messages[i]);
			if (!candidate || !isReadablePrompt(candidate)) continue;
			message = candidate;
			index = candidateIndex;
			if (!page.messageIndices) break;
		}
		const key = message && messageRowKey(message, index);
		if (key && message) return { key, message, index, anchor: page.anchor };
	}

	function beforePrompt(index: number, exclude: string): string | undefined {
		let end: string | undefined;
		for (const row of rows.entries()) {
			if (row.key === exclude) continue;
			const position = row.placement?.transcriptIndex ?? row.index;
			if (position !== undefined) {
				if (position > index) return row.key;
				end = undefined;
			} else end ??= row.key;
		}
		return end;
	}

	function installPrompt(prompt: PagedPrompt): void {
		const { key, message, index, anchor } = prompt;
		if (rows.has(key)) return;
		promptKeys.add(key);
		promptLandmarks.set(key, index);
		rows.set(key, current => current ?? renderUser(message), { index, pageAnchor: anchor ?? undefined, text: () => rootSearchText(message, key) }, beforePrompt(index, key));
		updateEmpty();
	}

	function revealRetainedPrompt(): string | undefined {
		const loaded = latestLoadedPrompt();
		if (loaded || hiddenPromptIndex < 0) return loaded;
		const message = rec(hiddenMessages[hiddenPromptIndex]);
		const key = message && messageRowKey(message, hiddenPromptIndex);
		if (key) showEarlier(false, hiddenPromptIndex);
		return key;
	}

	function comparePosition(left: RowPosition, right: RowPosition): number {
		return (left.placement?.transcriptIndex ?? left.index ?? Infinity) - (right.placement?.transcriptIndex ?? right.index ?? Infinity) ||
			receiptOrder(left.placement, left.atBoundaryStart) - receiptOrder(right.placement, right.atBoundaryStart) ||
			(left.atBoundaryStart && right.atBoundaryStart ? compareBoundaryAnchors(left.pageAnchor, right.pageAnchor) : 0);
	}

	function searchMessages(messages: readonly unknown[], page: PagePosition, events: readonly OmpFrame[], legacy = false): PositionedSearch[] {
		const result: PositionedSearch[] = [];
		const roots = new Map<string, { row: PositionedSearch; tools: Array<() => string> }>();
		const toolEvidence = new Map<string, { owner?: string; index?: number; placement?: SubagentPlacement; runtimePlacement?: SubagentPlacement; evidence: Array<{ evidence: Record<string, unknown>; call: boolean }>; frames: OmpFrame[] }>();
		let searchDay = "";
		for (let i = 0; i < messages.length; i++) {
			const value = rec(messages[i]);
			if (!value) continue;
			const index = page.messageIndices?.[i] ?? page.offset + i;
			const key = messageRowKey(value, index);
			const placement = retainedPlacement(value.pilotPlacement);
			if (key && !sink.has(key) && (value.role === "assistant" || value.role === "user" || value.role === "sideQuestion" || ownedTranscriptType(value) || rendersOther(value))) {
				if (value.role === "user") {
					const ts = messageTime(value.timestamp);
					const dayKeyAtMessage = ts === undefined ? undefined : dayKey(ts);
					if (ts !== undefined && dayKeyAtMessage !== undefined && dayKeyAtMessage !== searchDay) {
						searchDay = dayKeyAtMessage;
						const day = `day:${key}`;
						if (!sink.has(day)) result.push({ key: day, index, text: () => dayLabel(ts) });
					}
				}
				const topic = value.role === "sideQuestion" ? rec(value.record) : undefined;
				const evidence: Array<() => string> = [];
				const row = { key, index, placement, text: () => [topic ? sideQuestionSearchText(topic) : messageSearchText(value), ...evidence.map(text => text())].join("\n") };
				roots.set(key, { row, tools: evidence });
			}
			forEachRootTool(value, (id, evidence, call) => {
				if (tools.hasAttachedCard(id)) return;
				let entry = toolEvidence.get(id);
				if (!entry) toolEvidence.set(id, entry = { evidence: [], frames: [] });
				entry.index = index;
				if (call) entry.owner = key;
				entry.evidence.push({ evidence, call });
			});
		}
		for (let i = 0; i < events.length; i++) {
			const event = events[i];
			const id = runtimeToolId(event);
			if (!id || tools.hasAttachedCard(id)) continue;
			let entry = toolEvidence.get(id);
			if (!entry) toolEvidence.set(id, entry = { evidence: [], frames: [] });
			entry.frames.push(event);
			entry.placement ??= retainedPlacement(event.pilotPlacement);
			const where = page.runtimePlacements?.[i];
			if (where && (!entry.runtimePlacement || comparePosition({ placement: where }, { placement: entry.runtimePlacement }) < 0)) entry.runtimePlacement = where;
		}
		for (const [id, { owner, index, placement, runtimePlacement, evidence, frames }] of toolEvidence) {
			const text = () => tools.earlierSearchText(id, evidence, legacy ? deferredToolFrames.get(id)?.map(frame => frame.event) ?? frames : frames).join("\n");
			const root = owner && roots.get(owner);
			if (root && !placement) root.tools.push(text);
			else result.push({ key: `root-tool:${id}`, index, placement: placement ?? runtimePlacement, text });
		}
		for (const { row } of roots.values()) result.push(row);
		return result;
	}

	function* searchPage(page: ChatTranscriptPage): Generator<FindSearchEntry> {
		const result = searchMessages(page.messages, page, page.runtimeEvents);
		for (let i = 0; i < page.runtimeEvents.length; i++) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			const event = page.runtimeEvents[i];
			const message = runtimePageMessage(event);
			const key = message && messageRowKey(message);
			if (key && !sink.has(key)) result.push({ key, text: () => messageSearchText(message), placement: page.runtimePlacements?.[i] ?? retainedPlacement(event.pilotPlacement), index: page.offset });
		}
		for (const frame of page.subagents) for (const entry of subagents.searchSnapshot(frame)) {
			if (!sink.has(entry.key)) result.push(entry);
		}
		result.sort(comparePosition);
		const seen = new Set<string>();
		for (const entry of result) if (!seen.has(entry.key)) {
			seen.add(entry.key);
			yield entry;
		}
	}

	function* loadedSearch(signal: AbortSignal): Generator<FindSearchEntry> {
		for (const { key, hidden, text } of rows.entries(true)) {
			if (signal.aborted) return;
			if (!hidden && text) yield { key, text };
		}
		if (pageNavigation || !hiddenMessages.length) return;
		const start = nextEarlierPageStart();
		const earlier = searchMessages(hiddenMessages, { offset: 0 }, [], true);
		earlier.sort((left, right) => comparePosition(right, left));
		for (const entry of earlier) {
			if (signal.aborted) return;
			yield { ...entry, unloaded: { direction: "earlier", kind: (entry.placement?.transcriptIndex ?? entry.index ?? 0) >= start ? "target" : "page" } };
		}
	}

	function searchSource(signal: AbortSignal, query: string): Iterable<FindSearchEntry> | AsyncIterable<FindSearchEntry> {
		const searchOlder = pageNavigation?.searchOlder;
		if (!searchOlder) return loadedSearch(signal);
		return (async function* () {
			yield* loadedSearch(signal);
			if (!signal.aborted) yield* searchOlder(signal, query);
		})();
	}

	const findBar = new FindBar(transcript, {
		source: searchSource,
		async reveal(key, signal, direction) {
			if (signal.aborted) return;
			if (!sink.has(searchRowKey(key))) {
				if (pageNavigation) await pageNavigation.revealOlder?.(key, signal, direction);
				else showEarlier();
			}
			if (signal.aborted) return;
			const row = rows.reveal(searchRowKey(key));
			if (row) {
				const { promise, resolve } = Promise.withResolvers<void>();
				const abort = () => resolve();
				signal.addEventListener("abort", abort, { once: true });
				tools.afterCardRenders(resolve);
				await promise;
				signal.removeEventListener("abort", abort);
			}
			if (!signal.aborted) return row;
		},
		showEarlier: signal => loadEarlier(false, signal),
		prepareSearch: (query, row, filter) => prepareEvidenceSearch(row ?? transcript, query, filter),
		onClose: focusComposer,
		onIntent: onFindIntent,
		onNavigate: () => { onFindNavigate?.(); viewport.noteNavigation(); },
	});
	viewport.onRowMount(row => {
		markTreeRow(row);
		if (!findBar.isOpen) return;
		// A virtualized tool card may mount its shell before the scheduled body.
		if (row.matches(".tool") || row.querySelector(".tool")) {
			tools.afterCardRenders(() => findBar.decorateMountedRow(row, { recheck: true }));
		} else findBar.decorateMountedRow(row);
	});
	syncCalendar();
	window.addEventListener("focus", () => syncCalendar(true));
	window.addEventListener("pageshow", () => syncCalendar(true));
	document.addEventListener("visibilitychange", () => { if (!document.hidden) syncCalendar(true); });

	function appendBashResult(command: string, output: string, exitCode?: number, cancelled?: boolean): void {
		sink.set(`root:bash:${++anonSeq}`, () => bashCard(command, output, exitCode, cancelled), { text: () => `${command}\n${output}` });
		updateEmpty();
		queueScroll();
		scheduleFindRefresh();
	}

	function appendUrlNotice(url: string, instructions: string): void {
		if (supportedLinkKind(url) !== "web") { appendNotice(`Blocked unsafe URL: ${url}`, "warning"); return; }
		const prompt = instructions || "Open this link in your browser:";
		sink.set(`root:url:${++anonSeq}`, () => {
			const notice = noticeEl(prompt);
			notice.append(" ", h("a", { class: "ext-link", role: "link", tabindex: "0", "data-url": url }, url));
			return notice;
		}, { text: () => `${prompt} ${url}` });
		updateEmpty();
		queueScroll();
		scheduleFindRefresh();
	}

	function inflightReplay(inflight: InflightMessage | null | undefined, onRestart?: () => void) {
		if (!inflight) return;
		return { message: inflight.message, render: function* () {
			if ((yield* addMessageSteps(inflight.message, inflight.messageId, true)) === "restarted") onRestart?.();
		} };
	}

	/** Historical runtime contributes evidence, never activity, readiness or configuration changes. */
	function runtimePageMessage(event: OmpFrame): Record<string, unknown> | undefined {
		let message: string;
		let level: "warning" | "error" = "warning";
		switch (event.type) {
			case "irc_message": return ircEventMessage(event.message);
			case "extension_error":
				message = `Extension error: ${str(event.message) || str(event.error) || JSON.stringify(event)}`;
				level = "error";
				break;
			case "auto_compaction_end":
			case "manual_compaction_end": {
				if (!event.errorMessage) return;
				const outcome = event.aborted ? "Compaction cancelled" : event.skipped ? "Compaction skipped" : "Compaction failed";
				message = `${outcome}: ${str(event.errorMessage)}`;
				break;
			}
			case "auto_retry_start":
				if (str(event.pilotRetryMessageId)) return; // Already rendered and indexed on the retained assistant.
				message = `${retryStatus(event)}: ${str(event.errorMessage)}`;
				break;
			case "auto_retry_end":
				if (event.success) return;
				message = `Retries exhausted: ${str(event.finalError)}${event.retryErrors ? `\n${JSON.stringify(event.retryErrors, null, 2)}` : ""}`;
				level = "error";
				break;
			case "retry_fallback_applied": message = `Switched ${str(event.role)} model ${str(event.from)} → ${str(event.to)}${event.reason ? ` (${str(event.reason)})` : ""}`; break;
			case "cache_warming_end":
				if (event.outcome !== "error" && !event.error && !event.errorMessage) return;
				message = `Cache warming failed: ${str(event.warmingStopReason) || str(event.error) || str(event.errorMessage) || "Runtime reported an error without further diagnostics"}`;
				break;
			case "ttsr_triggered": return { role: "custom", customType: "Injected rules", content: JSON.stringify(event.rules, null, 2), messageId: `rules:${JSON.stringify(event.rules)}` };
			default: return;
		}
		return { role: "notice", message, level, ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {}) };
	}

	/** A bounded page can be sparse in canonical root indices. Order only its actual rows. */
	function* replayPageRows(messages: unknown[], frames: OmpFrame[], events: readonly OmpFrame[], page: PagePosition, inflight: InflightMessage | null | undefined, newerTools: ReadonlySet<string> | undefined, days: DayRange | null): Generator<void, boolean> {
		const pending = new Map<string, PendingRow>();
		stagedRows = pending;
		stageAnchor = page.anchor ?? undefined;
		stageIndex = page.offset;
		let restarted = false;
		try {
			const scheduled: Array<readonly [SubagentPlacement, () => void]> = [];
			const schedule: ScheduleRetainedSubagentRow = (placement, render) => { scheduled.push([placement, render]); };
			const owners = page.activeSubagents?.length && !newerTools ? [...frames, ...page.activeSubagents] : frames;
			for (const frame of owners) {
				const payload = rec(frame.payload);
				stagePlacement = retainedPlacement(payload?.placement);
				stageIndex = typeof payload?.transcriptIndex === "number" ? payload.transcriptIndex : page.offset;
				replaySubagentSnapshot(frame, schedule, newerTools !== undefined);
				yield;
			}
			for (const [placement, render] of scheduled) {
				stagePlacement = placement;
				render();
				yield;
			}
			stagePlacement = undefined;
			for (const tool of toolAnchors.values()) { reserveInlineTool(tool); yield; }
			for (let i = 0; i < events.length; i++) {
				const work = getScaleWork();
				if (work) work.runtimeVisited++;
				const id = runtimeToolId(events[i]);
				const placement = page.runtimePlacements?.[i];
				if (id && placement && !newerTools?.has(id) && !tools.hasAttachedCard(id)) reserveInlineTool({ key: `root-tool:${id}`, placement });
				yield;
			}
			for (let i = 0; i < messages.length; i++) {
				stageIndex = page.messageIndices?.[i] ?? page.offset + i;
				if ((yield* addMessageSteps(messages[i], undefined, false, undefined, stageIndex, newerTools, days)) === "restarted") restarted = true;
				yield;
			}
			stageIndex = page.offset;
			for (let i = 0; i < events.length; i++) {
				const work = getScaleWork();
				if (work) work.runtimeVisited++;
				const event = events[i];
				stagePlacement = page.runtimePlacements?.[i] ?? retainedPlacement(event.pilotPlacement);
				const id = runtimeToolId(event);
				if (id) {
					if (newerTools && !newerTools.has(id)) tools.onToolEvent(event, true, true, true);
				} else {
					const message = runtimePageMessage(event);
					if (message) {
						pageRuntimeRows.add(event);
						yield* addMessageSteps(message, undefined, false, "irc", undefined, newerTools, days);
					}
				}
				yield;
			}
			if (newerTools) finishToolReplay();
			stagePlacement = undefined;
			if (inflight) {
				stageIndex = messages.length ? (page.messageIndices?.at(-1) ?? page.offset + messages.length - 1) + 1 : page.offset;
				if ((yield* addMessageSteps(inflight.message, inflight.messageId, true, undefined, undefined, undefined, days)) === "restarted") restarted = true;
			}
		} finally {
			stagedRows = undefined;
			stagePlacement = undefined;
			stageIndex = undefined;
			stageAnchor = undefined;
		}
		const ordered = [...pending].sort((left, right) => comparePosition(left[1].options, right[1].options));
		if (prependBefore) rows.insertBatchBefore(prependBefore, ordered);
		else for (const [key, { render, options }] of ordered) {
			setRow(key, render, options);
			yield;
		}
		for (const [key, index] of promptLandmarks) {
			rows.moveBefore(key, beforePrompt(index, key));
			if (messageVersions.has(key.slice(5))) promptLandmarks.delete(key);
		}
		return restarted;
	}

	function* prependPage(page: ChatTranscriptPage, before: string | undefined, insertion: PageInsertion): Generator<void, boolean> {
		const newerTools = new Set<string>();
		const seam = insertion === "older" ? retainedHeadKeys : undefined;
		let overlap = false;
		for (let i = 0; i < page.messages.length; i++) {
			const message = page.messages[i];
			if (seam && !overlap) {
				const value = rec(message);
				const key = value && messageRowKey(value, page.messageIndices?.[i] ?? page.offset + i);
				overlap = !!key && seam.has(key) && rows.has(key);
			}
			forEachRootTool(message, id => { if (tools.hasCard(id)) newerTools.add(id); });
			yield;
		}
		for (const event of page.runtimeEvents) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			const id = runtimeToolId(event);
			if (id && tools.hasCard(id)) newerTools.add(id);
			yield;
		}
		const days: DayRange = {};
		const finish = beginPrepend(before);
		try {
			yield* prepareInlineTools(page.runtimeEvents, newerTools);
			yield* replayPageRows(page.messages, page.subagents, page.runtimeEvents, page, undefined, newerTools, days);
			if (insertion === "older") updateEarlierStatus("");
		} finally {
			switch (insertion) {
				case "start": headDays = days; break;
				case "startNewer": headDays = headDays ? joinDays(headDays, days) : days; break;
				case "older": centerDays = joinDays(days, centerDays); break;
				case "newer": centerDays = joinDays(centerDays, days); break;
				case "tail":
				case "tailOlder": tailDays = tailDays ? joinDays(days, tailDays) : days; break;
			}
			finish();
		}
		if (overlap) {
			joinDayRanges("head");
			retainedHeadKeys = undefined;
		}
		return overlap;
	}

	function* refreshMessages(messages: unknown[], frames: OmpFrame[], inflight: InflightMessage | null, events: readonly OmpFrame[], page?: PagePosition, tailAfter?: string): Generator<void, boolean> {
		const visible = page ? 0 : hiddenMessages.length;
		yield* setHiddenMessages(messages.slice(0, visible));
		yield* prepareInlineTools(events);
		let restarted = false;
		// Rebase existing anchors against incoming evidence before inserting missed rows.
		const placements = new Map<number, number>();
		const canonical = new Map<string, number>();
		let headerAnchors: Map<string, string> | undefined;
		function remember(raw: unknown): void {
			const position = retainedPlacement(raw);
			if (position) placements.set(position.receipt, position.transcriptIndex);
		}
		function rememberHeader(payload: Record<string, unknown> | undefined): void {
			remember(payload?.headerPlacement);
			const index = payload?.transcriptIndex;
			if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return;
			const id = str(rec(payload?.progress)?.id) || str(payload?.id);
			const key = id && subagents.retainedHeaderKey(id);
			if (!key) return;
			// Legacy headers have no receipt to map, but their owner's root boundary can move.
			canonical.set(key, index);
			const anchor = str(payload?.headerAnchor);
			if (anchor) (headerAnchors ??= new Map()).set(key, anchor);
		}
		for (const frame of frames) {
			const payload = rec(frame.payload);
			remember(payload?.placement);
			rememberHeader(payload);
			remember(payload?.resultPlacement);
			for (const entry of subagentTranscript(payload?.transcript).entries) {
				remember(entry.placement);
				if (entry.segmentPlacements) for (const position of Object.values(entry.segmentPlacements)) remember(position);
				if (entry.toolPlacements) for (const position of Object.values(entry.toolPlacements)) remember(position);
				yield;
			}
			yield;
		}
		// Active-only owners can have a mounted header but no evidence in this page.
		for (const frame of page?.activeSubagents ?? []) {
			rememberHeader(rec(frame.payload));
			yield;
		}
		for (const event of events) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			remember(event.pilotPlacement);
			yield;
		}
		remember(rec(inflight?.message)?.pilotPlacement);
		for (let i = visible; i < messages.length; i++) {
			const message = rec(messages[i]);
			if (message) {
				const index = page ? page.messageIndices?.[i] ?? page.offset + i : i;
				remember(message.pilotPlacement);
				const key = messageRowKey(message, index);
				if (key && rows.has(key)) canonical.set(key, index);
			}
			yield;
		}
		const anchors: ReplayAnchor[] = [];
		for (const { key, placement, index: retainedIndex, atBoundaryStart, pageAnchor, promoted } of rows.entries()) {
			const index = placement ? placements.get(placement.receipt) ?? placement.transcriptIndex : canonical.get(key.startsWith("day:") ? key.slice(4) : key) ?? retainedIndex;
			if (!promoted && index !== undefined) anchors.push({ key, index: Math.max(visible, index), receipt: receiptOrder(placement, atBoundaryStart),
				boundaryAnchor: atBoundaryStart ? headerAnchors?.get(key) ?? pageAnchor : undefined });
			yield;
		}
		anchors.sort((left, right) => left.index - right.index || left.receipt - right.receipt || compareBoundaryAnchors(left.boundaryAnchor, right.boundaryAnchor));
		replayAnchors = { offset: visible, rows: anchors };
		try {
			if (page) {
				const gap = tailAfter && rows.has(tailAfter) ? tailAfter : undefined;
				restarted = yield* replayPageRows(messages, frames, events, page, inflight, undefined, gap ? null : centerDays);
				if (gap) tailDays = yield* reconcileTailDays(gap);
			}
			else yield* replayInlineSubagentSteps(messages.slice(visible), frames, visible, function* (message, index) {
				if ((yield* addMessageSteps(message, undefined, false, undefined, index)) === "restarted") restarted = true;
			}, replaySubagentSnapshot, inflightReplay(inflight, () => { restarted = true; }), inlineToolRows());
		} finally { replayAnchors = undefined; }
		// A late compaction summary still precedes its logical successor, mounted or not.
		let firstCompaction = visible;
		while (firstCompaction < messages.length && rec(messages[firstCompaction])?.role !== "compactionSummary") {
			firstCompaction++;
			yield;
		}
		if (firstCompaction < messages.length) {
			const logicalOrder = new Map<string, number>();
			for (const { key } of rows.entries()) { logicalOrder.set(key, logicalOrder.size); yield; }
			const liveMessage = rec(inflight?.message);
			let next = liveMessage && messageRowKey(liveMessage, undefined, inflight?.messageId);
			if (next && !logicalOrder.has(next)) next = undefined;
			for (let i = messages.length - 1; i >= firstCompaction; i--) {
				const message = rec(messages[i]);
				if (message) {
					const key = messageRowKey(message, page ? page.messageIndices?.[i] ?? page.offset + i : i);
					const index = key && logicalOrder.get(key);
					if (key && typeof index === "number") {
						if (message.role === "compactionSummary" && next && index > logicalOrder.get(next)!) {
							rows.moveBefore(key, next);
							logicalOrder.set(key, logicalOrder.get(next)!);
						}
						next = key;
					}
				}
				yield;
			}
		}
		updateEarlier();
		return restarted;
	}

	function removeMessage(id: string, forgetVersion = false): void {
		sink.remove(`root:${id}`);
		promptKeys.delete(`root:${id}`);
		promptLandmarks.delete(`root:${id}`);
		if (lastLivePrompt === `root:${id}`) lastLivePrompt = undefined;
		if (forgetVersion) messageVersions.delete(id);
	}

	function finalizeMessage(id: string): void {
		rows.withMountedCitationScope(`root:${id}`, linkify);
	}

	function* refreshSnapshotRows(): Generator<void> {
		rows.refresh();
		for (const row of transcript.children) {
			if (!(row instanceof HTMLElement) || !row.dataset.rowKey) continue;
			// Side-question rows scan only their settled answer bodies as they render.
			if (!row.classList.contains("side-q")) {
				rows.withMountedCitationScope(row.dataset.rowKey, el => linkify(el, ".tool-output-history > .prior-diagnostics"));
			}
			yield;
		}
		findBar.refresh();
		updateEmpty();
	}

	function reset(): void {
		clearLiveFormQuestions();
		pageNavigation = undefined;
		earlierStatus.textContent = "";
		setActiveTreeEntry(undefined, false);
		viewport.resetRows();
		tools.clear();
		finishToolReplay();
		if (findRefreshFrame !== undefined) cancelAnimationFrame(findRefreshFrame);
		findRefreshFrame = undefined;
		hiddenMessages = [];
		hiddenPromptIndex = -1;
		hiddenIrcKeys.clear();
		hiddenTools.clear();
		deferredToolFrames.clear();
		deferredRuntimeSlots = 0;
		toolFrameOrder = 0;
		subagents.clear();
		messageVersions.clear();
		promptKeys.clear();
		promptLandmarks.clear();
		lastLivePrompt = undefined;
		messageAliases.clear();
		userTimestampCollisions.clear();
		sideQuestions.clear();
		centerDays = {};
		headDays = tailDays = undefined;
		retainedHeadKeys = undefined;
		joinedDayKeys.clear();
		anonSeq = 0;
	}
	function replaceLiveFormQuestions(requests: readonly UiRequest[]): void {
		const changed = retainLiveFormQuestions(requests);
		if (!changed.size) return;
		for (const [key, version] of messageVersions) {
			const record = rec(version.message.record);
			if (ownedTranscriptType(version.message) !== "pilot-question" || record?.method !== "form" || !changed.has(str(record.id))) continue;
			const row = rows.mounted(`root:${key}`);
			if (row instanceof HTMLDetailsElement) updateOwnedTranscript(row, version.message);
		}
		scheduleFindRefresh();
	}

	function scaleStats() {
		const cardStats = tools.scaleStats();
		const childStats = subagentIngestion.scaleStats();
		return {
			...cardStats,
			...childStats,
			...subagents.scaleStats(),
			rootRows: messageVersions.size + hiddenMessages.length,
			loadedRows: rows.loadedCount,
			mountedRows: rows.mountedCount,
			rowGaps: rows.gapCount,
			messageVersions: messageVersions.size,
			messageAliases: messageAliases.size,
			hiddenIrcKeys: hiddenIrcKeys.size,
			hiddenToolOwners: hiddenTools.size,
			deferredToolOwners: deferredToolFrames.size,
			deferredToolFrames: deferredRuntimeSlots,
			toolReplayAnchors: toolAnchors.size,
			unresolvedToolRows: unresolvedTools.size,
			stagedRows: stagedRows?.size ?? 0,
			replayAnchorRows: replayAnchors?.rows.length ?? 0,
			transcriptCache: hiddenMessages.length,
			runtimeSlots: deferredRuntimeSlots,
			priorOutputs: cardStats.priorOutputs + childStats.priorOutputs,
			priorDiagnostics: cardStats.priorDiagnostics + childStats.priorDiagnostics,
			previewIndex: cardStats.previewIndex + childStats.previewIndex,
			backgroundJobs: cardStats.backgroundJobs + childStats.backgroundJobs,
		};
	}

	return { findBar, tools, subagentIngestion, sideQuestions, addMessage, addMessageSteps, appendNotice, showRetry, appendBashResult, appendUrlNotice, replaceLiveFormQuestions,
		scaleStats,
		latestLoadedPrompt, latestPromptOnPage, installPrompt, revealRetainedPrompt,
		get lastLivePrompt() { return lastLivePrompt; },
		clearLivePrompt() { lastLivePrompt = undefined; },
		hasRetainedPrompt: () => promptKeys.size > 0 || hiddenPromptIndex >= 0,
		prepareToolReplay, isDeferredToolFrame: (event: OmpFrame) => deferredToolFrames.has(runtimeToolId(event)), shouldMountReplayToolFrame,
		isPageRuntimeRow: (event: OmpFrame) => pageRuntimeRows.has(event) || event.type === "auto_retry_start" && !!str(event.pilotRetryMessageId),
		replayBeforeLiveToolFrame, replayForVisibleMessage, finishToolReplay,
		showAllEarlier: () => showEarlier(true),
		loadMessages, refreshMessages, prependPage, joinDayRanges, retainHeadPageSeam, searchPage, hasSearchRow: (key: string) => sink.has(searchRowKey(key)),
		setPageNavigation, setEarlierDisabled, setActiveTreeEntry, removeMessage, finalizeMessage, refreshSnapshotRows, reset };
}
