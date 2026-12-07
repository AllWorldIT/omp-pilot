// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { assistantStreamAttempt, toolPreviewStream } from "./assistant-stream";
import { ircEventMessage, ircMessageKey } from "./irc";
import { mergeToolResult, receivedKey, sameReceived, type DiagnosticHistory } from "./tool-result";
import { thinkingSummaryText } from "./transcript-presentation";

type Data = Record<string, unknown>;

function record(value: unknown): Data | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
}

export interface EffectiveTool {
	toolName: string;
	args: unknown;
	details: unknown;
	transportToolName: string;
	dispatch?: Data;
	transportArgs: unknown;
}

/** Resolve native write-device metadata without losing the outer dispatch details. */
export function effectiveTool(toolName: string, args: unknown, rawDetails: unknown): EffectiveTool {
	const details = record(rawDetails);
	const dispatch = record(details?.xdev);
	if (toolName !== "write") return { toolName, args, details: rawDetails, transportToolName: toolName, transportArgs: args };
	const input = record(args);
	const devicePath = typeof input?.path === "string" && /^xd:\/\/[^/]+\/?$/.test(input.path) ? input.path : undefined;
	let decoded: unknown;
	if (devicePath) {
		try {
			decoded = typeof input?.content === "string" ? JSON.parse(input.content) : undefined;
		} catch {
			// Keep malformed/help payloads intact in transportArgs, not filesystem args.
		}
	}
	if (typeof dispatch?.tool === "string") {
		return { toolName: dispatch.tool, args: { ...record(decoded), ...record(dispatch.args) }, details: dispatch.inner ?? rawDetails, dispatch, transportToolName: toolName, transportArgs: args };
	}
	if (!dispatch && devicePath) {
		const name = devicePath.slice(5).replace(/\/$/, "");
		return { toolName: name, args: record(decoded) ?? {}, details: rawDetails, dispatch: { tool: name, mode: "pending", path: devicePath }, transportToolName: toolName, transportArgs: args };
	}
	return { toolName, args, details: rawDetails, transportToolName: toolName, transportArgs: args, ...(dispatch ? { dispatch } : {}) };
}

interface EditPreviewBatch {
	generation: number;
	streaming: boolean;
	files: unknown[];
}

/** A native edit preview is a complete, versioned batch, including an empty final pass. */
export function editPreviewBatch(name: unknown, value: unknown): EditPreviewBatch | undefined {
	if (name !== "edit") return;
	const batch = record(value);
	if (typeof batch?.generation === "number" && Number.isSafeInteger(batch.generation) && batch.generation >= 0 && typeof batch.streaming === "boolean" && Array.isArray(batch.files)) {
		return batch as Data & EditPreviewBatch;
	}
}

/** Do not let replay order (or an unversioned fallback) replace newer edit evidence. */
export function mergeEditPreview(name: unknown, current: unknown, incoming: unknown): unknown {
	const previous = editPreviewBatch(name, current);
	const next = editPreviewBatch(name, incoming);
	if (!next) return previous ? current : incoming;
	if (previous && (next.generation < previous.generation || next.generation === previous.generation && (!previous.streaming || next.streaming))) return current;
	return incoming;
}

/** Position proven by live receipt, not by recovery from per-owner history. */
export interface SubagentPlacement {
	transcriptIndex: number;
	receipt: number;
}

/** Translate a proven root boundary while keeping the original receipt and other evidence. */
export function rebasePlacement<T>(value: T, rebase: (index: number) => number): T {
	const placement = record(value);
	if (typeof placement?.transcriptIndex !== "number" || typeof placement.receipt !== "number") return value;
	const transcriptIndex = rebase(placement.transcriptIndex);
	return transcriptIndex === placement.transcriptIndex ? value : { ...value, transcriptIndex };
}

export interface SubagentEntry {
	id: string;
	kind: "message" | "tool" | "snapshot" | "delivery" | "structured-delivery";
	placement?: SubagentPlacement;
	segmentPlacements?: Record<number, SubagentPlacement>;
	/** Some call cards first appear as blocks before any tool lifecycle receipt. */
	toolPlacements?: Record<string, SubagentPlacement>;
	message?: Data;
	transportToolName?: string;
	toolName?: string;
	args?: unknown;
	transportArgs?: unknown;
	result?: Data;
	missingFinalResult?: boolean;
	dispatch?: Data;
	priorOutputs?: unknown[];
	priorDiagnostics?: DiagnosticHistory;
	background?: Data;
	asyncUpdated?: boolean;
	text?: string;
	deliveryRole?: "preview" | "diagnostic" | "raw";
	fullOutput?: string;
	/** Only complete output can make a structured payload redundant, not previews or diagnostics. */
	completeOutput?: true;
	structuredOutput?: unknown;
	preview?: unknown;
	previewOnly?: boolean;
	previewOwner?: { id: string; attempt: number };
	done: boolean;
	isError?: boolean;
}

export interface SubagentTranscript {
	entries: SubagentEntry[];
	raw?: boolean;
	activeMessage?: string;
	activity?: Record<string, Data>;
	/** Last observed loop is paused, even though the child task has not ended. */
	loopPaused?: boolean;
	goal?: unknown;
	goalState?: unknown;
	queue?: { steering: unknown[]; followUp: unknown[]; liveSteered?: unknown };
	todos?: unknown[];
	thinking?: { configured?: unknown; effective?: unknown; resolved?: unknown };
	activeSnapshot?: string;
	snapshotTime?: number;
	snapshotRequest?: number;
	lastSnapshotText?: string;
}

/** A root history merge is the only time retained child placement offsets move. */
export function rebaseSubagentTranscript(transcript: SubagentTranscript, rebase: (index: number) => number): SubagentTranscript {
	function rebaseMap<K extends string | number>(current: Record<K, SubagentPlacement> | undefined): typeof current {
		let next = current;
		if (current) for (const key in current) {
			const placement = rebasePlacement(current[key], rebase);
			if (placement === current[key]) continue;
			if (next === current) next = { ...current };
			next![key] = placement;
		}
		return next;
	}

	let entries = transcript.entries;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		const placement = rebasePlacement(entry.placement, rebase);
		const segmentPlacements = rebaseMap(entry.segmentPlacements);
		const toolPlacements = rebaseMap(entry.toolPlacements);
		if (placement === entry.placement && segmentPlacements === entry.segmentPlacements && toolPlacements === entry.toolPlacements) continue;
		if (entries === transcript.entries) entries = entries.slice();
		entries[index] = { ...entry, placement, segmentPlacements, toolPlacements };
	}
	return entries === transcript.entries ? transcript : { ...transcript, entries };
}

export function subagentTranscript(value: unknown): SubagentTranscript {
	const data = record(value);
	return data && Array.isArray(data.entries) ? data as unknown as SubagentTranscript : { entries: [] };
}

export type SubagentRowChange = { before?: SubagentEntry; after?: SubagentEntry };
type TranscriptMetadata = Omit<SubagentTranscript, "entries">;

/** Match the owned assistant renderer's visibility rules for an ordinary content block. */
export function assistantBlockHasOutput(raw: unknown, taskOwned = false): boolean {
	const block = record(raw);
	if (block?.type === "redactedThinking" || block?.type === "fallback") return false;
	if (block?.type === "thinking") return typeof block.thinking === "string"
		&& (taskOwned && block.summary === true ? thinkingSummaryText(block.thinking) : block.thinking).length > 0;
	if (block?.type === "text") return typeof block.text === "string" && block.text.length > 0;
	return true;
}

/** Duplicate snapshot keys keep their first slot; a replacement never changes order. */
class RowIndex {
	private readonly slots = new Map<string, number | Set<number>>();

	add(key: string, slot: number): void {
		const existing = this.slots.get(key);
		if (existing === undefined) this.slots.set(key, slot);
		else if (typeof existing !== "number") existing.add(slot);
		else if (existing !== slot) this.slots.set(key, new Set([existing, slot]));
	}

	delete(key: string, slot: number): void {
		const existing = this.slots.get(key);
		if (existing === slot) this.slots.delete(key);
		else if (existing !== undefined && typeof existing !== "number") {
			existing.delete(slot);
			if (existing.size === 1) this.slots.set(key, existing.values().next().value!);
		}
	}

	update(key: string, slot: number, add: boolean): void {
		if (add) this.add(key, slot);
		else this.delete(key, slot);
	}

	first(key: string, match?: (slot: number) => boolean): number | undefined {
		const existing = this.slots.get(key);
		if (existing === undefined) return;
		if (typeof existing === "number") return !match || match(existing) ? existing : undefined;
		let first: number | undefined;
		for (const slot of existing) if ((first === undefined || slot < first) && (!match || match(slot))) first = slot;
		return first;
	}
}

/** The slot map keeps receipt order even when retries retract rows from the middle. */
class TranscriptRows {
	private readonly slots = new Map<number, SubagentEntry>();
	private readonly ids = new RowIndex();
	private readonly evidence = new RowIndex();
	private readonly assistantTools = new RowIndex();
	private readonly snapshots = new Set<number>();
	private readonly activePreviews = new Set<number>();
	private readonly previews = new Map<string, Map<number, Set<number>>>();
	private nextSlot = 0;
	changed = false;
	private changes: SubagentRowChange[] = [];
	private view?: { entries: SubagentEntry[]; positions?: Map<number, number> };

	constructor(entries: SubagentEntry[], private readonly trackChanges: boolean) {
		for (const entry of entries) this.write(undefined, entry, undefined, false);
	}

	get size(): number { return this.slots.size; }
	at(slot: number | undefined): SubagentEntry | undefined { return slot === undefined ? undefined : this.slots.get(slot); }
	byId(id: string | undefined): number | undefined { return id === undefined ? undefined : this.ids.first(id); }
	byIrc(key: string): number | undefined { return this.evidence.first(`irc:${key}`); }
	bySnapshotEntry(entry: SubagentEntry, ircKey: string | undefined): number | undefined {
		return ircKey ? this.byIrc(ircKey) : this.ids.first(entry.id, slot => {
			const message = this.slots.get(slot)?.message;
			return !message || !ircMessageKey(message);
		});
	}
	availableId(prefix: string): string {
		let counter = this.nextSlot;
		while (this.byId(`${prefix}:${counter}`) !== undefined) counter++;
		return `${prefix}:${counter}`;
	}
	byLegacyMessage(message: Data): number | undefined {
		return this.evidence.first(`message:${receivedKey(message)}`, slot => sameReceived(this.slots.get(slot)?.message, message));
	}
	byDiagnostic(type: string, value: Data): number | undefined {
		return this.evidence.first(`diagnostic:${receivedKey([type, value])}`, slot => sameReceived(this.slots.get(slot)?.message?.details, value));
	}
	byOutput(text: string, role?: SubagentEntry["deliveryRole"]): number | undefined { return this.evidence.first(`${role === "diagnostic" || role === "raw" ? role : "output"}:${text}`); }
	mergeDelivery(entry: SubagentEntry, prefix = "delivery"): boolean {
		const slot = this.byOutput(entry.text!, entry.deliveryRole);
		const previous = this.at(slot);
		if (previous) {
			const completeOutput = previous.completeOutput ?? entry.completeOutput;
			const deliveryRole = completeOutput ? undefined : previous.deliveryRole ?? entry.deliveryRole;
			const fullOutput = previous.fullOutput ?? entry.fullOutput;
			const placement = previous.placement ?? entry.placement;
			if (completeOutput === previous.completeOutput && deliveryRole === previous.deliveryRole && fullOutput === previous.fullOutput && placement === previous.placement) return false;
			this.write(slot, { ...previous, completeOutput, deliveryRole, fullOutput, placement });
		} else {
			const id = !entry.id || this.byId(entry.id) !== undefined ? this.availableId(prefix) : entry.id;
			this.write(undefined, id === entry.id ? entry : { ...entry, id });
		}
		return true;
	}
	hasStructuredOutput(value: unknown): boolean {
		return this.evidence.first(`structured:${receivedKey(value)}`, slot => sameReceived(this.slots.get(slot)?.structuredOutput, value)) !== undefined;
	}
	hasSnapshotText(text: string): boolean {
		for (const slot of this.snapshots) if (this.slots.get(slot)?.text?.includes(text)) return true;
		return false;
	}
	lastThinking(): SubagentEntry | undefined {
		let last: SubagentEntry | undefined;
		for (const entry of this.slots.values()) if (entry.message?.customType === "thinking_level_changed") last = entry;
		return last;
	}

	toolPlacement(id: string): SubagentPlacement | undefined {
		return this.at(this.assistantTools.first(id))?.toolPlacements?.[id];
	}

	placeAssistantTools(message: Data | undefined, owner: string, attempt: number, previous: SubagentEntry | undefined, placement: SubagentPlacement | undefined): SubagentEntry["toolPlacements"] {
		const known = previous?.toolPlacements;
		if (!placement || message?.role !== "assistant" || !Array.isArray(message.content)) return known;
		let next: SubagentEntry["toolPlacements"];
		for (const value of message.content) {
			const block = record(value);
			const positions = next ?? known;
			if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id || positions && Object.hasOwn(positions, block.id)) continue;
			const tool = this.at(this.byId(`tool:${block.id}`));
			const abandoned = tool?.previewOnly && tool.previewOwner?.id === owner && tool.previewOwner.attempt < attempt;
			const additions = next ??= Object.assign(Object.create(null) as Record<string, SubagentPlacement>, known);
			additions[block.id] = (abandoned ? undefined : tool?.placement) ?? placement;
		}
		return next ?? known;
	}

	placeAssistantSegments(message: Data | undefined, known: SubagentEntry["segmentPlacements"], placement: SubagentPlacement | undefined, hasPrior: boolean): SubagentEntry["segmentPlacements"] {
		if (!placement || message?.role !== "assistant" || message.display === false || message.customType === "async-result") return known;
		let segments = known;
		let segment = 0;
		let visible = hasPrior;
		const place = () => {
			if (segments?.[segment]) return;
			if (segments === known) segments = { ...known };
			segments![segment] = placement;
		};
		const content = message.content;
		if (Array.isArray(content)) {
			for (const raw of content) {
				const block = record(raw);
				if (block?.type === "toolCall" && typeof block.id === "string" && block.id) {
					if (visible) place();
					visible = false;
					segment++;
				} else if (!visible) visible = assistantBlockHasOutput(raw, true);
			}
		} else visible ||= content !== undefined && content !== "";
		if (visible || message.stopReason === "error" || message.stopReason === "aborted") place();
		return segments;
	}

	private indexEvidence(slot: number, entry: SubagentEntry, add: boolean): void {
		const { message } = entry;
		if (message) {
			const ircKey = ircMessageKey(message);
			if (ircKey) this.evidence.update(`irc:${ircKey}`, slot, add);
			// A genuinely anonymous receipt cannot equal a snapshot with an intrinsic identity.
			if (entry.kind === "message" && entry.done && message.id == null && message.timestamp === undefined) this.evidence.update(`message:${receivedKey(message)}`, slot, add);
			if (typeof message.customType === "string" && message.details !== undefined) this.evidence.update(`diagnostic:${receivedKey([message.customType, message.details])}`, slot, add);
		}
		if (entry.toolPlacements) {
			for (const id of Object.keys(entry.toolPlacements)) this.assistantTools.update(id, slot, add);
		}
		if (entry.kind === "delivery" && entry.text !== undefined) this.evidence.update(`${entry.deliveryRole === "diagnostic" || entry.deliveryRole === "raw" ? entry.deliveryRole : "output"}:${entry.text}`, slot, add);
		if (entry.kind === "structured-delivery") this.evidence.update(`structured:${receivedKey(entry.structuredOutput)}`, slot, add);
		if (entry.kind === "snapshot") add ? this.snapshots.add(slot) : this.snapshots.delete(slot);
		if (entry.previewOnly) {
			if (entry.kind === "tool" && !entry.done) add ? this.activePreviews.add(slot) : this.activePreviews.delete(slot);
			const owner = entry.previewOwner;
			if (!owner) return;
			let attempts = this.previews.get(owner.id);
			let slots = attempts?.get(owner.attempt);
			if (add) {
				if (!attempts) this.previews.set(owner.id, attempts = new Map());
				if (!slots) attempts.set(owner.attempt, slots = new Set());
				slots.add(slot);
			} else if (slots?.delete(slot) && !slots.size) {
				attempts!.delete(owner.attempt);
				if (!attempts!.size) this.previews.delete(owner.id);
			}
		}
	}

	write(slot: number | undefined, entry: SubagentEntry, placement?: SubagentPlacement, notify = true): void {
		const before = this.at(slot);
		if (before?.placement && entry.placement !== before.placement) entry = { ...entry, placement: before.placement };
		else if (!before && placement && !entry.placement) entry = { ...entry, placement };
		const position = slot ?? this.nextSlot++;
		if (before) this.indexEvidence(position, before, false);
		if (before?.id !== entry.id) {
			if (before) this.ids.delete(before.id, position);
			this.ids.add(entry.id, position);
		}
		this.slots.set(position, entry);
		this.indexEvidence(position, entry, true);
		if (this.view) {
			if (before) this.view.entries[this.view.positions?.get(position) ?? position] = entry;
			else {
				this.view.positions?.set(position, this.view.entries.length);
				this.view.entries.push(entry);
			}
		}
		if (notify) this.changed = true;
		if (notify && this.trackChanges) this.changes.push(before ? { before, after: entry } : { after: entry });
	}

	discardAbandonedPreviews(id: string, attempt: number): void {
		const attempts = this.previews.get(id);
		if (!attempts) return;
		const abandoned: number[] = [];
		for (const [previous, slots] of attempts) if (previous < attempt) for (const slot of slots) abandoned.push(slot);
		for (const slot of abandoned.sort((a, b) => a - b)) {
			const before = this.slots.get(slot)!;
			this.ids.delete(before.id, slot);
			this.indexEvidence(slot, before, false);
			this.slots.delete(slot);
			this.view = undefined;
			this.changed = true;
			if (this.trackChanges) this.changes.push({ before });
		}
	}

	finishPreviews(): void {
		if (!this.activePreviews.size) return;
		for (const slot of [...this.activePreviews].sort((a, b) => a - b)) this.write(slot, { ...this.slots.get(slot)!, done: true });
	}

	capture(): SubagentEntry[] { return [...this.slots.values()]; }

	entries(): SubagentEntry[] {
		if (!this.view) {
			const entries = this.capture();
			const positions = this.slots.size === this.nextSlot ? undefined : new Map<number, number>();
			if (positions) for (const slot of this.slots.keys()) positions.set(slot, positions.size);
			this.view = { entries, positions };
		}
		return this.view.entries;
	}

	takeChanges(): SubagentRowChange[] {
		const changes = this.changes;
		this.changes = [];
		return changes;
	}
}

type Rows = () => TranscriptRows;

/** Non-live callers still get immutable data and no indexing on quiet reductions. */
function reducePure(current: SubagentTranscript, reduce: (state: TranscriptMetadata, rows: Rows) => TranscriptMetadata): SubagentTranscript {
	const { entries, ...state } = current;
	let rows: TranscriptRows | undefined;
	const next = reduce(state, () => rows ??= new TranscriptRows(entries, false));
	return next === state ? current : { ...next, entries: rows?.changed ? rows.capture() : entries };
}

/** Reconnect snapshots enrich retained history instead of replacing newer entries. */
export function mergeSubagentTranscript(current: SubagentTranscript, incoming: unknown): SubagentTranscript {
	if (incoming === undefined || incoming === current) return current;
	const snapshot = subagentTranscript(incoming);
	if (!current.entries.length && !current.activity) return snapshot;
	return reducePure(current, (state, rows) => mergeTranscript(state, snapshot, rows()));
}

/** Adopt a matched live receipt even if the recovered row already has the better content. */
function mergeEntryPlacements(previous: SubagentEntry, incoming: SubagentEntry): Pick<SubagentEntry, "placement" | "segmentPlacements" | "toolPlacements"> {
	const { segmentPlacements: segments, toolPlacements: tools } = previous;
	const placement = previous.placement ?? incoming.placement;
	const segmentPlacements = segments && incoming.segmentPlacements ? { ...incoming.segmentPlacements, ...segments } : segments ?? incoming.segmentPlacements;
	const toolPlacements = tools && incoming.toolPlacements ? { ...incoming.toolPlacements, ...tools } : tools ?? incoming.toolPlacements;
	return { ...(placement ? { placement } : {}), ...(segmentPlacements ? { segmentPlacements } : {}), ...(toolPlacements ? { toolPlacements } : {}) };
}

function mergeTranscript(current: TranscriptMetadata, snapshot: SubagentTranscript, rows: TranscriptRows): TranscriptMetadata {
	const { entries, ...metadata } = snapshot;
	if (!rows.size && !current.activity) {
		for (const entry of entries) {
			if (entry.kind === "delivery" && entry.text !== undefined) rows.mergeDelivery(entry);
			else rows.write(undefined, entry);
		}
		return metadata;
	}
	const activity = { ...snapshot.activity, ...current.activity };
	const latestThinking = rows.lastThinking();
	const snapshotThinking = snapshot.entries.findLast(entry => entry.message?.customType === "thinking_level_changed");
	// Only a history extension past the known last change proves newer configuration.
	const knownThinkingIndex = latestThinking ? snapshot.entries.findIndex(entry => entry.id === latestThinking.id && sameReceived(entry.message, latestThinking.message)) : -1;
	const newerThinking = snapshotThinking && (!latestThinking || knownThinkingIndex >= 0 && snapshot.entries.indexOf(snapshotThinking) > knownThinkingIndex);
	if (newerThinking && snapshot.activity?.thinking_level_changed) activity.thinking_level_changed = snapshot.activity.thinking_level_changed;
	const loopPaused = current.loopPaused ?? snapshot.loopPaused;
	let changed = loopPaused !== current.loopPaused || Object.keys(activity).length !== Object.keys(current.activity ?? {}).length || !!newerThinking && !sameReceived(current.thinking, snapshot.thinking);
	let restartedActiveCompleted = false;
	for (const entry of entries) {
		if (entry.kind === "delivery" && entry.text !== undefined) {
			if (rows.mergeDelivery(entry)) changed = true;
			continue;
		}
		const owner = entry.previewOnly ? entry.previewOwner : undefined;
		if (owner && assistantStreamAttempt(rows.at(rows.byId(owner.id))?.message) > owner.attempt) continue;
		const ircKey = entry.message && ircMessageKey(entry.message);
		const index = rows.bySnapshotEntry(entry, ircKey);
		const previous = rows.at(index);
		if (!previous) {
			rows.write(undefined, entry);
			changed = true;
		} else {
			if (previous.done && !entry.done && entry.kind !== "tool") {
				const placements = mergeEntryPlacements(previous, entry);
				if (!sameReceived(previous.placement, placements.placement) || !sameReceived(previous.segmentPlacements, placements.segmentPlacements) || !sameReceived(previous.toolPlacements, placements.toolPlacements)) {
					rows.write(index, { ...previous, ...placements });
					changed = true;
				}
				continue;
			}
			if (entry.message?.role === "assistant") {
				const attempt = assistantStreamAttempt(entry.message);
				const previousAttempt = assistantStreamAttempt(previous.message);
				if (attempt < previousAttempt || attempt > previousAttempt && previous.done) continue;
				if (attempt > previousAttempt) {
					// A restarted stream replaces the abandoned snapshot, including its diagnostics.
					rows.write(index, entry);
					rows.discardAbandonedPreviews(entry.id, attempt);
					if (entry.done && current.activeMessage === entry.id) restartedActiveCompleted = true;
					changed = true;
					continue;
				}
			}
			if (previous.message?.customType === "thinking_level_changed" && !sameReceived(previous.message, entry.message)) continue;
			const evolving = entry.message?.customType === "pilot-question" || entry.message?.customType === "pilot-voice";
			const history = [...previous.priorOutputs ?? [], ...entry.priorOutputs ?? []];
			const diagnostics = entry.priorDiagnostics?.length ? [...previous.priorDiagnostics ?? [], ...entry.priorDiagnostics] : undefined;
			let incomingMessage = entry.message;
			if (incomingMessage?.role === "assistant") {
				const previousContent = previous.message?.content;
				const content = incomingMessage.content;
				const prefix = messagePrefix(previousContent, content);
				if (prefix === "stale") incomingMessage = { ...incomingMessage, content: previousContent };
				else if (!previous.done && previousContent !== undefined && (prefix === "revised" || history.length > 0 && (entry.done || history.some(output => sameReceived(output, content))))) history.push(previousContent);
			}
			const state = entry.kind === "tool"
				? mergeToolResult(previous, entry.result, entry.done ? "snapshot" : "update", previous.done, history, diagnostics)
				: evolving ? undefined : mergeToolResult({ result: previous.message, priorOutputs: previous.priorOutputs, priorDiagnostics: previous.priorDiagnostics }, incomingMessage, "snapshot", previous.done, history, diagnostics, incomingMessage?.role === "assistant" ? messageContentPrefix : undefined);
			const previewName = previous.toolName === "edit" ? previous.toolName : entry.toolName;
			const versionedPreview = entry.kind === "tool" && !!(editPreviewBatch(previewName, previous.preview) || editPreviewBatch(previewName, entry.preview));
			const preview = versionedPreview ? mergeEditPreview(previewName, previous.preview, entry.preview) : entry.preview;
			const placement = previous.placement ?? entry.placement;
			const positioned = placement !== previous.placement ? { ...previous, placement } : previous;
			const enriched = versionedPreview && preview !== previous.preview ? { ...positioned, preview } : positioned;
			if (entry.kind === "tool" && state === previous && record(record(entry.result?.details)?.async)) {
				const background = previous.background ?? record(record(previous.result?.details)?.async);
				const incomingAsync = record(record(entry.result?.details)?.async);
				const next = background?.jobId === incomingAsync?.jobId && entry.done && !previous.done ? { ...enriched, done: true } : enriched;
				if (next !== previous) { rows.write(index, next); changed = true; }
				continue;
			}
			if (entry.kind === "tool" && state === previous && (!entry.done || previous.done && entry.result && !sameReceived(entry.result, previous.result))) {
				if (enriched !== previous) { rows.write(index, enriched); changed = true; }
				continue;
			}
			let message = evolving ? mergeResult(previous.message, entry.message) : state?.result;
			if (ircKey && message && previous.message?.display === false && message.display !== false) message = { ...message, display: false };
			const merged: SubagentEntry = {
				...previous, ...Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)),
				id: previous.id, kind: previous.kind, done: previous.done || entry.done,
				...(entry.kind === "tool" ? { ...state, priorOutputs: state?.priorOutputs, priorDiagnostics: state?.priorDiagnostics } : { message, priorOutputs: state?.priorOutputs, priorDiagnostics: state?.priorDiagnostics }),
				...(previous.isError || entry.isError ? { isError: true } : {}),
				...(versionedPreview ? { preview, previewOnly: previous.done || previous.previewOnly === false ? previous.previewOnly : entry.previewOnly ?? previous.previewOnly } : {}),
			};
			Object.assign(merged, mergeEntryPlacements(previous, entry));
			if (previous.text && entry.text && previous.text.length > entry.text.length && previous.text.startsWith(entry.text)) merged.text = previous.text;
			if (sameReceived(merged, previous)) continue;
			rows.write(index, merged);
			changed = true;
		}
	}
	return changed ? { ...metadata, ...current, raw: current.raw || snapshot.raw, ...(restartedActiveCompleted ? { activeMessage: snapshot.activeMessage } : {}), ...(loopPaused !== undefined ? { loopPaused } : {}), ...(newerThinking ? { thinking: snapshot.thinking } : {}), ...(Object.keys(activity).length ? { activity } : {}) } : current;
}

/** Older pages may add evidence, never overwrite the current receipt for the same row. */
function mergeOlderEntries(entries: readonly SubagentEntry[], rows: TranscriptRows): void {
	for (const entry of entries) {
		if (entry.kind === "delivery" && entry.text !== undefined) {
			rows.mergeDelivery(entry);
			continue;
		}
		const owner = entry.previewOnly ? entry.previewOwner : undefined;
		if (owner && assistantStreamAttempt(rows.at(rows.byId(owner.id))?.message) > owner.attempt) continue;
		const ircKey = entry.message && ircMessageKey(entry.message);
		if (entry.kind === "structured-delivery" && rows.hasStructuredOutput(entry.structuredOutput)) continue;
		const output = entry.kind === "delivery" && entry.text !== undefined ? rows.byOutput(entry.text) : undefined;
		const index = output ?? rows.bySnapshotEntry(entry, ircKey);
		const previous = rows.at(index);
		if (!previous) { rows.write(undefined, entry); continue; }
		if (entry.kind === "delivery" && previous.kind === "delivery" && entry.text !== previous.text || entry.kind === "structured-delivery" && previous.kind === "structured-delivery") {
			rows.write(undefined, { ...entry, id: rows.availableId(entry.kind) });
			continue;
		}
		if (entry.message?.role === "assistant" && assistantStreamAttempt(entry.message) !== assistantStreamAttempt(previous.message)) continue;
		const placements = mergeEntryPlacements(previous, entry);
		const completeOutput = entry.completeOutput || previous.completeOutput;
		let priorOutputs = previous.priorOutputs;
		let priorDiagnostics = previous.priorDiagnostics;
		if (previous.kind === "tool" && entry.kind === "tool") {
			const content = entry.result?.content;
			const diagnostics = Object.fromEntries(Object.entries(entry.result ?? {}).filter(([key]) => key !== "content"));
			const distinctDiagnostics = Object.entries(diagnostics).some(([key, value]) => !sameReceived(value, previous.result?.[key]));
			const olderOutputs = [...entry.priorOutputs ?? [], ...(content !== undefined && content !== "" && (!Array.isArray(content) || content.length) ? [content] : []), ...priorOutputs ?? []];
			const olderDiagnostics = entry.priorDiagnostics?.length || distinctDiagnostics
				? [...entry.priorDiagnostics ?? [], ...(distinctDiagnostics ? [diagnostics] : []), ...priorDiagnostics ?? []] : undefined;
			const evidence = mergeToolResult(previous, previous.result ?? {}, "snapshot", false, olderOutputs, olderDiagnostics);
			priorOutputs = evidence.priorOutputs;
			priorDiagnostics = evidence.priorDiagnostics;
		}
		if (sameReceived(previous.placement, placements.placement) && sameReceived(previous.segmentPlacements, placements.segmentPlacements) &&
			sameReceived(previous.toolPlacements, placements.toolPlacements) && completeOutput === previous.completeOutput &&
			sameReceived(priorOutputs, previous.priorOutputs) && sameReceived(priorDiagnostics, previous.priorDiagnostics)) continue;
		rows.write(index, { ...previous, ...placements, completeOutput, priorOutputs, priorDiagnostics });
	}
}

function sameBlockEvidence(before: Data, after: Data, textKey: string): boolean {
	let count = 0;
	for (const key in before) {
		if (key === textKey || !Object.hasOwn(before, key) || before[key] === undefined) continue;
		if (!Object.hasOwn(after, key) || !sameReceived(before[key], after[key])) return false;
		count++;
	}
	for (const key in after) if (key !== textKey && Object.hasOwn(after, key) && after[key] !== undefined) count--;
	return count === 0;
}

/** A buffered prefix can end inside its last block, never before another incoming block. */
function messageContentPrefix(prefix: unknown, content: unknown): boolean {
	if (prefix === content) return true;
	if (typeof prefix === "string") return typeof content === "string" && content.startsWith(prefix);
	if (!Array.isArray(prefix) || !Array.isArray(content)) return sameReceived(prefix, content);
	if (prefix.length > content.length) return false;
	for (let index = 0; index < prefix.length; index++) {
		const left = prefix[index];
		const right = content[index];
		if (left === right) continue;
		if (index === prefix.length - 1) {
			const before = record(left);
			const after = record(right);
			const key = before?.type;
			if (before && after && after.type === key && (key === "text" || key === "thinking")) {
				const shorter = before[key];
				const longer = after[key];
				if (typeof shorter === "string" && typeof longer === "string" && shorter !== longer) {
					return longer.startsWith(shorter) && sameBlockEvidence(before, after, key);
				}
			}
		}
		if (!sameReceived(left, right)) return false;
	}
	return true;
}

/** Only a structural prefix can identify a shorter snapshot as buffered. */
function messagePrefix(previous: unknown, incoming: unknown): "stale" | "revised" | undefined {
	if (typeof previous === "string" && typeof incoming === "string") {
		return previous.length > incoming.length ? previous.startsWith(incoming) ? "stale" : "revised" : undefined;
	}
	if (!Array.isArray(previous) || !Array.isArray(incoming)) return;
	// Check lengths first; cumulative growth does not need to compare the evidence blocks.
	for (let index = 0; index < previous.length; index++) {
		const before = record(previous[index]);
		const key = before?.type;
		if (!before || (key !== "text" && key !== "thinking")) continue;
		const longer = before[key];
		if (typeof longer !== "string") continue;
		const after = record(incoming[index]);
		const next = after?.type === key ? after[key] : index >= incoming.length ? "" : undefined;
		if (typeof next === "string" && next.length < longer.length) {
			return messageContentPrefix(incoming, previous) ? "stale" : "revised";
		}
	}
}

function priorMessageOutputs(previous: SubagentEntry, content: unknown, retainsPrevious: boolean): unknown[] | undefined {
	const history = previous.priorOutputs;
	const before = previous.message?.content;
	if (before === content || !retainsPrevious && !history?.length) return history;
	const retain = retainsPrevious || history?.some(output => sameReceived(output, content));
	return mergeToolResult({ result: { content: before }, priorOutputs: history }, { content }, "snapshot", retain, undefined, undefined, messageContentPrefix).priorOutputs;
}

/** Merge evolving synthetic records without letting stale snapshots reopen them. */
function mergeResult(previous: Data | undefined, incoming: Data | undefined): Data | undefined {
	if (!incoming) return previous;
	if (previous) {
		const before = record(previous.record)?.status;
		const after = record(incoming.record)?.status;
		if (typeof before === "string" && !["pending", "running"].includes(before) && typeof after === "string" && ["pending", "running"].includes(after)) return previous;
	}
	const next = { ...previous, ...Object.fromEntries(Object.entries(incoming).filter(([, value]) => value !== undefined)) };
	if (previous?.details && incoming.details) next.details = { ...record(previous.details), ...record(incoming.details) };
	if (previous && sameReceived(next, previous)) return previous;
	return next;
}

/** Retain native full-message snapshots, not message deltas or the lossy progress tail. */
export function reduceSubagentEvent(current: SubagentTranscript, event: Data, placement?: SubagentPlacement): SubagentTranscript {
	return reducePure(current, (state, rows) => reduceEvent(state, event, rows, placement));
}

function reduceEvent(current: TranscriptMetadata, event: Data, getRows: Rows, placement?: SubagentPlacement): TranscriptMetadata {
	const type = event.type;
	if (type === "irc_message") {
		const message = ircEventMessage(event.message);
		if (!message) return current;
		const messageId = !ircMessageKey(message) && message.id === undefined && message.timestamp === undefined ? `irc:legacy:${JSON.stringify(message)}` : undefined;
		const next = reduceEvent(current, { type: "message_end", message, messageId }, getRows, placement);
		if (next === current) return current;
		return { ...next, activeMessage: current.activeMessage, activity: { ...current.activity, irc_message: event } };
	}
	// Raw child pauses are control evidence; message events own the existing rows.
	if (type === "agent_pause") {
		if (!Array.isArray(event.messages) || typeof event.yielded !== "boolean" || typeof event.awaiting !== "boolean") return current;
		if (current.loopPaused && sameReceived(current.activity?.agent_pause, event)) return current;
		return { ...current, loopPaused: true, activity: { ...current.activity, agent_pause: event } };
	}
	if (type === "message_start" || type === "message_update" || type === "message_end") {
		const message = record(event.message);
		if (!message || message.role === "toolResult") return message?.role === "toolResult" ? reduceEvent(current, { type: "tool_execution_end", toolCallId: message.toolCallId, toolName: message.toolName, result: { content: message.content, details: message.details }, isError: message.isError }, getRows, placement) : current;
		if (typeof message.role !== "string") return current;
		const rows = getRows();
		const ircKey = ircMessageKey(message);
		const identity = event.messageId ?? message.id ?? message.timestamp;
		let id = ircKey ?? (identity !== undefined ? `message:${String(message.role)}:${String(identity)}` : current.activeMessage);
		if (!id || (identity === undefined && type === "message_start" && rows.at(rows.byId(id))?.done)) {
			if (rows.byLegacyMessage(message) !== undefined) return current;
			id = `message:${rows.size}`;
		}
		const index = ircKey ? rows.byIrc(ircKey) : rows.byId(id);
		const previous = rows.at(index);
		const attemptChange = message.role === "assistant" ? assistantStreamAttempt(message) - assistantStreamAttempt(previous?.message) : 0;
		if (attemptChange < 0 || previous?.done && attemptChange > 0) return current;
		if (ircKey && previous?.done && sameReceived(previous.message, message)) return current;
		if (previous?.done) {
			if (type !== "message_end") return current;
			const evolving = message.customType === "pilot-question" || message.customType === "pilot-voice";
			const merged = evolving ? undefined : mergeToolResult({ result: previous.message, priorOutputs: previous.priorOutputs, priorDiagnostics: previous.priorDiagnostics }, message, "end", true, undefined, undefined, message.role === "assistant" ? messageContentPrefix : undefined);
			let nextMessage = evolving ? mergeResult(previous.message, message) : merged?.result;
			if (ircKey && nextMessage && (message.display === false || previous.message?.display === false) && nextMessage.display !== false) nextMessage = { ...nextMessage, display: false };
			const toolPlacements = rows.placeAssistantTools(nextMessage, previous.id, assistantStreamAttempt(nextMessage), previous, placement);
			const segmentPlacements = rows.placeAssistantSegments(nextMessage, previous.segmentPlacements, placement, !!(merged?.priorOutputs?.length || merged?.priorDiagnostics?.length));
			if (toolPlacements === previous.toolPlacements && segmentPlacements === previous.segmentPlacements && sameReceived(nextMessage, previous.message) && sameReceived(merged?.priorOutputs, previous.priorOutputs) && sameReceived(merged?.priorDiagnostics, previous.priorDiagnostics)) return current;
			rows.write(index, { ...previous, message: nextMessage, ...(toolPlacements ? { toolPlacements } : {}), ...(segmentPlacements ? { segmentPlacements, placement: previous.placement ?? placement } : {}), ...(merged ? { priorOutputs: merged.priorOutputs, priorDiagnostics: merged.priorDiagnostics } : {}) });
			return { ...current, raw: true };
		}
		const prefix = attemptChange === 0 ? messagePrefix(previous?.message?.content, message.content) : undefined;
		if (prefix === "stale" && type !== "message_end") return current;
		const priorOutputs = previous && message.role === "assistant" && attemptChange === 0
			? priorMessageOutputs(previous, message.content, prefix === "revised" || type === "message_end" && !!previous.priorOutputs?.length)
			: undefined;
		const attempt = assistantStreamAttempt(message);
		const toolPlacements = rows.placeAssistantTools(message, id, attempt, attemptChange === 0 ? previous : undefined, placement);
		const segmentPlacements = rows.placeAssistantSegments(message, previous?.segmentPlacements, placement, !!priorOutputs?.length);
		const entry: SubagentEntry = { id, kind: "message", message, done: type === "message_end", ...(priorOutputs?.length ? { priorOutputs } : {}), ...(toolPlacements ? { toolPlacements } : {}), ...(segmentPlacements ? { segmentPlacements, placement: previous?.placement ?? placement } : {}) };
		rows.write(index, entry, message.role === "assistant" || message.display === false ? undefined : placement);
		if (attemptChange > 0) rows.discardAbandonedPreviews(id, attempt);
		return { ...current, raw: true, activeMessage: ircKey ? current.activeMessage : entry.done ? undefined : id };
	}
	if (!["tool_execution_start", "tool_execution_update", "tool_execution_end", "tool_stream_update"].includes(String(type))) {
		if (typeof type !== "string") return current;
		if (/^(?:live_|dictation_|host_|extension_ui_|rpc_|subagent_|btw_)/.test(type) || ["ready", "response", "prompt_result", "session_settled", "available_commands_update", "command_output", "session_info_update", "config_update", "extension_error"].includes(type)) return current;
		const closesPause = type === "agent_start" || type === "agent_end";
		const previous = current.activity?.[type];
		if (previous && sameReceived(previous, event) && (!closesPause || current.loopPaused === false)) return current;
		const activity = { ...current.activity, [type]: event };
		if (type === "agent_start") return { ...current, activity, loopPaused: false };
		if (type === "thinking_level_changed") {
			const thinking = {
				...(event.configured !== undefined ? { configured: event.configured } : {}),
				...(event.thinkingLevel !== undefined ? { effective: event.thinkingLevel } : {}),
				...(event.resolved !== undefined ? { resolved: event.resolved } : {}),
			};
			if (!Object.keys(thinking).length) return { ...current, activity };
			if (sameReceived(current.thinking, thinking)) return current;
			const message = { role: "custom", customType: "thinking_level_changed", display: true, content: Object.entries(thinking).map(([key, value]) => `${key}: ${String(value)}`).join("\n"), details: thinking };
			const rows = getRows();
			rows.write(undefined, { id: `thinking:${rows.size}`, kind: "message", message, done: true }, placement);
			return { ...current, activity, thinking };
		}
		if (type === "goal_updated") return { ...current, activity, goal: event.goal, goalState: event.state };
		if (type === "queue_update") return { ...current, activity, queue: { steering: Array.isArray(event.steering) ? event.steering : [], followUp: Array.isArray(event.followUp) ? event.followUp : [], liveSteered: event.liveSteered } };
		if (type === "todo_auto_clear") return { ...current, activity, todos: [] };
		if (type === "todo_reminder" && Array.isArray(event.todos)) current = { ...current, todos: event.todos };
		if (type === "agent_end") {
			getRows().finishPreviews();
			return { ...current, activity, loopPaused: false };
		}
		const visible = type === "notice" || type === "ttsr_triggered" || type === "todo_reminder" || type === "config_warnings_changed" || type.startsWith("auto_compaction_") || type.startsWith("manual_compaction_") || type.startsWith("auto_retry_") || (type.includes("fallback") && type !== "retry_fallback_succeeded") || (type === "cache_warming_end" && (event.outcome === "error" || event.error || event.success === false));
		if (!visible) return { ...current, activity };
		const rows = getRows();
		const id = `event:${type}:${String(event.id ?? event.timestamp ?? rows.size)}`;
		if (rows.byId(id) !== undefined || rows.byDiagnostic(type, event) !== undefined) return { ...current, activity };
		const serialized = JSON.stringify(event);
		const message = type === "notice" ? { ...event, role: "notice", content: event.message } : { role: "custom", customType: type, display: true, content: serialized, details: event };
		rows.write(undefined, { id, kind: "message", message, done: true }, placement);
		return { ...current, activity };
	}
	if (typeof event.toolCallId !== "string" || !event.toolCallId) return current;
	const id = `tool:${event.toolCallId}`;
	const rows = getRows();
	const index = rows.byId(id);
	const previous = rows.at(index);
	const result = record(type === "tool_execution_update" ? event.partialResult : event.result);
	if (type === "tool_stream_update" && sameReceived(previous?.preview, event.update) && typeof record(event.update)?.delta !== "string") return current;
	const transportToolName = previous?.transportToolName && previous.transportToolName !== "tool" ? previous.transportToolName : typeof event.toolName === "string" ? event.toolName : previous?.toolName ?? "tool";
	const resolved = effectiveTool(transportToolName, event.args ?? previous?.transportArgs ?? previous?.args, result?.details);
	if (previous?.dispatch && !record(record(result?.details)?.xdev)) {
		resolved.toolName = previous.toolName ?? resolved.toolName;
		if (event.args === undefined) resolved.args = previous.args;
		resolved.dispatch = previous.dispatch;
	}
	const nativePreview = type === "tool_stream_update" && !!editPreviewBatch(resolved.toolName, event.update);
	if (type === "tool_stream_update") {
		if (!nativePreview && (previous?.done || editPreviewBatch(resolved.toolName, previous?.preview))) return current;
		if (nativePreview) {
			const preview = mergeEditPreview(resolved.toolName, previous?.preview, event.update);
			if (previous) {
				if (preview === previous.preview) return current;
				rows.write(index, { ...previous, toolName: resolved.toolName, transportToolName, preview });
				return { ...current, raw: true };
			}
		}
	} else if (previous?.done && type === "tool_execution_start") return current;
	const effectiveResult: Data | undefined = result ? { ...result, ...(record(record(result.details)?.xdev) ? { details: resolved.details, dispatchEvidence: result.details } : {}), ...(resolved.dispatch ? { dispatch: resolved.dispatch } : {}) } : undefined;
	const state = previous ?? {};
	const mergedResult = mergeToolResult(state, effectiveResult, type === "tool_execution_update" ? "update" : "end", previous?.done);
	if (previous && mergedResult === state) {
		const incomingAsync = record(record(effectiveResult?.details)?.async);
		if (incomingAsync) {
			const background = previous.background ?? record(record(previous.result?.details)?.async);
			if (background?.jobId !== incomingAsync.jobId || type === "tool_execution_update" || previous.done) return current;
			// A buffered original end settles only the invocation, never its stale evidence.
			rows.write(index, { ...previous, done: true, missingFinalResult: false });
			return { ...current, raw: true };
		}
		if (previous.done && type === "tool_execution_update") return current;
	}
	const update = record(event.update);
	const beforePreview = record(previous?.preview);
	const preview = typeof update?.delta === "string" ? { ...update, delta: String(beforePreview?.delta ?? "") + update.delta } : event.update;
	const previewOnly = type === "tool_stream_update" && (previous?.previewOnly ?? !previous);
	let previewOwner = previous?.previewOwner;
	if (previewOnly && !previewOwner) {
		const stream = toolPreviewStream(event);
		if (stream) previewOwner = { id: `message:assistant:${stream.messageId}`, attempt: stream.attempt };
		else if (current.activeMessage) {
			const owner = rows.at(rows.byId(current.activeMessage));
			if (owner && !owner.done && owner.message?.role === "assistant") previewOwner = { id: owner.id, attempt: assistantStreamAttempt(owner.message) };
		}
	}
	const entry: SubagentEntry = {
		...previous, ...mergedResult, priorOutputs: mergedResult.priorOutputs, priorDiagnostics: mergedResult.priorDiagnostics, id, kind: "tool", toolName: resolved.toolName, args: resolved.args,
		transportToolName,
		...(resolved.transportArgs !== undefined ? { transportArgs: resolved.transportArgs } : {}),
		...(resolved.dispatch ? { dispatch: resolved.dispatch } : {}),
		done: previous?.done || type === "tool_execution_end",
		...(type === "tool_execution_end" && (result || !previous?.done) ? { missingFinalResult: !result } : {}),
		isError: event.isError === true || result?.isError === true || previous?.isError,
		previewOnly,
		...(type === "tool_stream_update" ? { preview } : {}),
		...(previewOwner ? { previewOwner } : {}),
	};
	if (previous && sameReceived(entry, previous)) return current;
	rows.write(index, entry, previous ? undefined : rows.toolPlacement(event.toolCallId) ?? placement);
	return { ...current, raw: true };
}

/** Best-effort fallback for pre-subscription history; snapshots omit blank lines and older output. */
export function reduceSubagentSnapshot(current: SubagentTranscript, progress: Data, placement?: SubagentPlacement): SubagentTranscript {
	return reducePure(current, (state, rows) => reduceSnapshot(state, progress, rows, placement));
}

function reduceSnapshot(current: TranscriptMetadata, progress: Data, getRows: Rows, placement?: SubagentPlacement): TranscriptMetadata {
	if (current.raw || !Array.isArray(progress.recentOutput)) return current;
	const time = typeof progress.durationMs === "number" ? progress.durationMs : undefined;
	if (time !== undefined && current.snapshotTime !== undefined && time < current.snapshotTime) return current;
	const text = progress.recentOutput.filter((line): line is string => typeof line === "string").slice().reverse().join("\n");
	const request = typeof progress.requests === "number" ? progress.requests : undefined;
	const snapshotTime = time ?? current.snapshotTime;
	if (!text) return { ...current, activeSnapshot: undefined, lastSnapshotText: undefined, snapshotTime, snapshotRequest: request ?? current.snapshotRequest };
	// Consecutive progress frames can resend the same tail with a newer clock.
	if (text === current.lastSnapshotText) return snapshotTime === current.snapshotTime ? current : { ...current, snapshotTime };
	const rows = getRows();
	if (rows.hasSnapshotText(text)) return { ...current, lastSnapshotText: text, snapshotTime };
	const index = rows.byId(current.activeSnapshot);
	const previous = rows.at(index);
	if (previous?.text && (request === undefined || current.snapshotRequest === undefined || request === current.snapshotRequest)) {
		const before = previous.text;
		let overlap = Math.min(before.length, text.length);
		while (overlap > 0 && before.slice(-overlap) !== text.slice(0, overlap)) overlap--;
		rows.write(index, { ...previous, text: before + (overlap ? text.slice(overlap) : `\n${text}`) });
		return { ...current, lastSnapshotText: text, snapshotTime, snapshotRequest: request ?? current.snapshotRequest };
	}
	const id = `snapshot:${rows.size}`;
	rows.write(undefined, { id, kind: "snapshot", text, done: true }, placement);
	return { ...current, activeSnapshot: id, lastSnapshotText: text, snapshotTime, snapshotRequest: request ?? current.snapshotRequest };
}

/** Preserve distinct final deliveries while replaying an identical wait/notice only once. */
	export function appendSubagentOutput(current: SubagentTranscript, text: string, completeOutput = false): SubagentTranscript {
	return reducePure(current, (state, rows) => appendOutput(state, { text, ...(completeOutput ? { completeOutput: true } : {}) }, rows));
}

function appendOutput(state: TranscriptMetadata, evidence: Pick<SubagentEntry, "text" | "completeOutput" | "deliveryRole" | "fullOutput">, getRows: Rows, placement?: SubagentPlacement, idPrefix = ""): TranscriptMetadata {
	if (!evidence.text) return state;
	return getRows().mergeDelivery({ id: "", kind: "delivery", ...evidence, placement, done: true }, `${idPrefix}delivery`) ? { ...state } : state;
}

/** Keep exact structured wrappers independently of which payload is projected. */
export function appendSubagentStructuredOutput(current: SubagentTranscript, structuredOutput: unknown): SubagentTranscript {
	return reducePure(current, (state, rows) => appendStructuredOutput(state, structuredOutput, rows));
}

function appendStructuredOutput(state: TranscriptMetadata, value: unknown, getRows: Rows, placement?: SubagentPlacement, idPrefix = ""): TranscriptMetadata {
	if (value === undefined) return state;
	const rows = getRows();
	if (rows.hasStructuredOutput(value)) return state;
	rows.write(undefined, { id: rows.availableId(`${idPrefix}structured-delivery`), kind: "structured-delivery", structuredOutput: value, done: true }, placement);
	return { ...state };
}

function restartTranscript<T extends TranscriptMetadata>(state: T): T {
	if (state.raw || state.lastSnapshotText === undefined && state.snapshotTime === undefined && state.snapshotRequest === undefined) return state;
	return { ...state, activeSnapshot: undefined, lastSnapshotText: undefined, snapshotTime: undefined, snapshotRequest: undefined };
}

/** A new run has its own progress clock and output tail; keep earlier transcript entries. */
export function restartSubagentTranscript(transcript: SubagentTranscript): SubagentTranscript {
	return restartTranscript(transcript);
}

/** One owner's live history. Keep `current` only for immediate reads; use `capture()` to retain it. */
/** Snapshot-only host/mirror owners can omit the row change queue. */
export class SubagentTranscriptStore {
	private readonly rows: TranscriptRows;
	private readonly getRows = () => this.rows;
	private state: TranscriptMetadata;
	private view?: SubagentTranscript;

	constructor(initial: SubagentTranscript = { entries: [] }, trackChanges = true, private readonly outputIdPrefix = "") {
		const { entries, ...state } = initial;
		this.rows = new TranscriptRows(entries, trackChanges);
		this.state = state;
	}

	get current(): SubagentTranscript {
		const { rows } = this;
		return this.view ??= { ...this.state, get entries() { return rows.entries(); } };
	}

	capture(): SubagentTranscript { return { ...this.state, entries: this.rows.capture() }; }

	/** Project selected entries without materializing the lazy full transcript view. */
	captureEntries(entries: SubagentEntry[]): SubagentTranscript { return { ...this.state, entries }; }

	private apply(state: TranscriptMetadata): void {
		if (state === this.state) return;
		this.state = state;
		this.view = undefined;
	}

	event(event: Data, placement?: SubagentPlacement): void { this.apply(reduceEvent(this.state, event, this.getRows, placement)); }
	snapshot(progress: Data, placement?: SubagentPlacement): void { this.apply(reduceSnapshot(this.state, progress, this.getRows, placement)); }
	merge(incoming: unknown): void {
		if (incoming === undefined || incoming === this.view) return;
		this.apply(mergeTranscript(this.state, subagentTranscript(incoming), this.rows));
	}
	mergeOlder(entries: readonly SubagentEntry[]): void { mergeOlderEntries(entries, this.rows); }
	restart(): void { this.apply(restartTranscript(this.state)); }
	appendOutput(evidence: Pick<SubagentEntry, "text" | "completeOutput" | "deliveryRole" | "fullOutput">, placement?: SubagentPlacement): void {
		this.apply(appendOutput(this.state, evidence, this.getRows, placement, this.outputIdPrefix));
	}
	appendStructuredOutput(value: unknown, placement?: SubagentPlacement): void {
		this.apply(appendStructuredOutput(this.state, value, this.getRows, placement, this.outputIdPrefix));
	}
	takeChanges(): SubagentRowChange[] { return this.rows.takeChanges(); }
}

const emptyStructuredDeliveryTexts: ReadonlyMap<SubagentEntry, string> = new Map();

/** Project payloads not already represented by a complete delivery of the same value. */
export function subagentStructuredDeliveryTexts(current: SubagentTranscript): ReadonlyMap<SubagentEntry, string> {
	if (!current.entries.some(entry => entry.kind === "structured-delivery")) return emptyStructuredDeliveryTexts;
	const texts = new Map<SubagentEntry, string>();
	const outputs = current.entries.flatMap(entry => entry.kind === "delivery" && entry.completeOutput && entry.text ? [entry.text] : []);
	const decoded = new Map<string, unknown>();
	const shown: unknown[] = [];
	function matches(text: string, data: unknown): boolean {
		if (text === data) return true;
		if (!decoded.has(text)) {
			let value: unknown;
			try { value = JSON.parse(text); } catch { /* Prose is not evidence of a matching JSON value. */ }
			decoded.set(text, value);
		}
		return sameReceived(decoded.get(text), data);
	}
	for (const entry of current.entries) {
		if (entry.kind !== "structured-delivery") continue;
		const data = record(entry.structuredOutput)?.data;
		if (data === undefined || shown.some(value => sameReceived(value, data)) || outputs.some(text => matches(text, data))) continue;
		texts.set(entry, JSON.stringify(data, null, 2));
		shown.push(data);
	}
	return texts;
}
