// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { OmpFrame, SessionMeta } from "./protocol";
import { ircEventMessage, ircMessageKey } from "./irc";
import { mergeToolResult, sameReceived, type ToolResultState } from "./tool-result";
import { effectiveTool, rebasePlacement } from "./subagent-transcript";
import { isHostTranscriptType } from "./transcript-output";
import { getScaleWork } from "./scale-stats";

const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Job identity carried by a retained root runtime result, including remote dispatch wrappers. */
export function runtimeBackgroundJob(event: OmpFrame): string | undefined {
	const result = record(event.partialResult ?? event.result);
	const details = record(result?.details);
	const job = record(details?.async)?.jobId ?? record(record(record(details?.xdev)?.inner)?.async)?.jobId;
	return typeof job === "string" && job ? job : undefined;
}

/** Merge topic snapshots per turn; an empty new turn never inherits another turn's answer. */
export function mergeBtwHistory(previous: Record<string, unknown> | undefined, incoming: Record<string, unknown>, preserveLive = false): Record<string, unknown> {
	if (!previous) return { ...incoming };
	const mergeTurn = (old: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> => {
		const merged = preserveLive ? { ...next, ...old } : { ...old, ...next };
		if (next.answer === "" && next.status !== "running" && typeof old.answer === "string" && old.answer) merged.answer = old.answer;
		return merged;
	};
	const oldTurns = Array.isArray(previous.followUps) ? previous.followUps.map(value => record(value) ?? {}) : [];
	const newTurns = Array.isArray(incoming.followUps) ? incoming.followUps.map(value => record(value) ?? {}) : [];
	const used = new Set<number>();
	const followUps = newTurns.map((turn, position) => {
		const index = oldTurns.findIndex((old, index) => !used.has(index) && (typeof turn.id === "string" ? old.id === turn.id : typeof turn.createdAt === "number" ? old.createdAt === turn.createdAt : index === position && old.createdAt === undefined && old.question === turn.question));
		if (index < 0) return turn;
		used.add(index);
		return mergeTurn(oldTurns[index], turn);
	});
	for (let index = 0; index < oldTurns.length; index++) if (!used.has(index)) followUps.push(oldTurns[index]);
	return { ...mergeTurn(previous, incoming), ...(oldTurns.length || newTurns.length ? { followUps } : {}) };
}

/** Reduce only established active turns. Unowned deltas remain visible without invented attribution. */
export function reduceBtwRecord(previous: Record<string, unknown> | undefined, frame: OmpFrame): Record<string, unknown> | undefined {
	const incoming = record(frame.record);
	const id = incoming?.id ?? frame.recordId;
	if (typeof id !== "string") return;
	if (frame.type === "btw_record" && incoming) return mergeBtwHistory(previous, incoming);
	if (frame.type !== "btw_delta" || typeof frame.delta !== "string") return;
	const followUps = Array.isArray(previous?.followUps) ? previous.followUps : [];
	const latest = followUps.length ? record(followUps[followUps.length - 1]) : previous;
	if (!latest || latest.status !== "running") return { ...previous, id, orphanDeltas: [...(Array.isArray(previous?.orphanDeltas) ? previous.orphanDeltas : []), frame.delta] };
	const turn = { ...latest, answer: `${typeof latest.answer === "string" ? latest.answer : ""}${frame.delta}` };
	return followUps.length ? { ...previous, id, followUps: [...followUps.slice(0, -1), turn] } : { ...turn, id };
}

/** Rows owned by the host, not present in OMP's ordinary message history. */
export function retainHostRow(messages: unknown[], frame: OmpFrame, changed?: (index: number, value: unknown) => void): boolean {
	function write(index: number, value: unknown): void {
		messages[index] = value;
		changed?.(index, value);
	}
	if (frame.type === "message_end") {
		const message = record(frame.message);
		if (message?.role !== "custom" || !isHostTranscriptType(message.customType) || typeof frame.messageId !== "string") return false;
		const index = messages.findIndex(value => record(value)?.messageId === frame.messageId);
		write(index < 0 ? messages.length : index, message);
		return true;
	}
	if (frame.type === "notice") {
		const { type: _type, ...fields } = frame;
		write(messages.length, { ...fields, role: "notice", timestamp: fields.timestamp ?? Date.now() });
		return true;
	}
	if (frame.type === "command_output") {
		write(messages.length, { role: "commandOutput", text: frame.text, ...(typeof frame.messageId === "string" ? { messageId: frame.messageId } : {}), timestamp: frame.timestamp ?? Date.now() });
		return true;
	}
	if (frame.type !== "btw_record" && frame.type !== "btw_delta") return false;
	const incoming = record(frame.record);
	const id = incoming?.id ?? frame.recordId;
	if (typeof id !== "string") return false;
	const index = messages.findIndex(value => record(value)?.role === "sideQuestion" && record(record(value)?.record)?.id === id);
	const previous = index < 0 ? undefined : record(messages[index]);
	const oldRecord = record(previous?.record);
	const next = reduceBtwRecord(oldRecord, frame);
	if (!next) return false;
	const entry = { role: "sideQuestion", record: next, timestamp: previous?.timestamp ?? frame.timestamp ?? Date.now() };
	write(index < 0 ? messages.length : index, entry);
	return true;
}

const runtimeTypes: Record<string, true> = Object.fromEntries([
	"tool_execution_start", "tool_execution_update", "tool_stream_update", "tool_execution_end",
	"auto_compaction_start", "auto_compaction_end", "manual_compaction_start", "manual_compaction_end",
	"auto_retry_start", "auto_retry_end", "retry_fallback_applied", "retry_fallback_succeeded",
	"cache_warming_start", "cache_warming_end", "config_warnings_changed", "thinking_level_changed", "config_update",
	"ttsr_triggered", "todo_reminder", "todo_auto_clear", "irc_message", "extension_error",
].map(type => [type, true as const]));

type RuntimeTool = {
	frames: Set<OmpFrame>;
	start?: OmpFrame;
	update?: OmpFrame;
	preview?: OmpFrame;
	completed?: boolean;
	result?: ToolResultState;
	terminalBase?: ToolResultState;
};

/** Ordered reconnect evidence, with independently reduced state for each tool call. */
export class RuntimeEventStore {
	private readonly events = new Set<OmpFrame>();
	private readonly tools = new Map<string, RuntimeTool>();

	constructor(seed: readonly OmpFrame[] = []) {
		for (const frame of seed) {
			this.events.add(frame);
			if (frame.type.startsWith("tool_")) this.recordTool(this.tool(frame), frame);
		}
	}

	get size(): number { return this.events.size; }
	capture(): OmpFrame[] { return [...this.events]; }

	private tool(frame: OmpFrame): RuntimeTool {
		const id = String(frame.toolCallId);
		let tool = this.tools.get(id);
		if (!tool) { tool = { frames: new Set() }; this.tools.set(id, tool); }
		return tool;
	}

	private recordTool(tool: RuntimeTool, frame: OmpFrame, before?: OmpFrame): void {
		if (before) tool.frames.delete(before);
		tool.frames.add(frame);
		switch (frame.type) {
			case "tool_execution_start": tool.start = frame; tool.result = undefined; break;
			case "tool_execution_update": tool.update = frame; break;
			case "tool_stream_update": tool.preview = frame; break;
			case "tool_execution_end": tool.completed = true; tool.result = undefined; break;
		}
	}

	retractPreview(id: string): OmpFrame | undefined {
		const tool = this.tools.get(id);
		const frame = tool?.preview;
		if (!tool || !frame) return;
		tool.preview = undefined;
		tool.frames.delete(frame);
		this.events.delete(frame);
		if (!tool.frames.size) this.tools.delete(id);
		return frame;
	}

	/** A retained invocation's background identity cannot be replaced by a different job's message. */
	wrongBackgroundResult(message: unknown): boolean {
		const incoming = record(message);
		const job = record(record(incoming?.details)?.async)?.jobId;
		if (incoming?.role !== "toolResult" || typeof incoming.toolCallId !== "string" || typeof job !== "string") return false;
		const tool = this.tools.get(incoming.toolCallId);
		if (tool) for (const frame of tool.frames) {
			const established = runtimeBackgroundJob(frame);
			if (established) return job !== established;
		}
		return false;
	}

	private normalize(tool: RuntimeTool, event: OmpFrame, result: unknown): Record<string, unknown> | undefined {
		const data = record(result);
		if (!data) return;
		const effective = effectiveTool(String(tool.start?.toolName ?? event.toolName ?? "tool"), tool.start?.args ?? event.args, data.details);
		return { ...data, ...(effective.details === undefined ? {} : { details: effective.details }), ...(effective.dispatch && effective.dispatch.mode !== "pending" ? { dispatch: effective.dispatch, dispatchEvidence: data.details } : {}) };
	}

	private toolResult(tool: RuntimeTool): ToolResultState {
		if (tool.result) return tool.result;
		let result: ToolResultState = {};
		let terminalBase = result;
		let completed = false;
		const work = getScaleWork();
		// Seeds and lifecycle changes only invalidate this invocation, never the session.
		for (const event of tool.frames) {
			if (work) work.runtimeVisited++;
			if (event.type !== "tool_execution_update" && event.type !== "tool_execution_end") continue;
			const normalized = this.normalize(tool, event, event.partialResult ?? event.result);
			if (event.type === "tool_execution_end") {
				const next = mergeToolResult(result, normalized, "end", completed);
				terminalBase = terminalBase === result ? next : mergeToolResult(terminalBase, normalized, "end", completed);
				result = next;
				completed = true;
			} else result = mergeToolResult(result, normalized, "update", completed);
		}
		tool.terminalBase = completed ? terminalBase : undefined;
		return tool.result = result;
	}

	retain(frame: OmpFrame, changed?: (after: OmpFrame, before?: OmpFrame) => void): void {
		if (!Object.hasOwn(runtimeTypes, frame.type)) return;
		let before: OmpFrame | undefined;
		if (frame.type.startsWith("tool_")) {
			const tool = this.tool(frame);
			switch (frame.type) {
				case "tool_execution_start": before = tool.start; break;
				case "tool_stream_update": before = tool.preview; break;
				case "tool_execution_end":
					for (const event of tool.frames) if (event.type === frame.type && sameReceived(event, frame)) return;
					break;
				case "tool_execution_update": {
					before = tool.update;
					const incoming = this.normalize(tool, frame, frame.partialResult);
					if (!incoming) {
						if (tool.completed) return;
						tool.result = undefined;
						break;
					}
					const current = this.toolResult(tool);
					const merged = mergeToolResult(current, incoming, "update", tool.completed);
					if (merged === current) return;
					frame = { ...frame, partialResult: merged.result };
					if (before && sameReceived(before, frame)) return;
					// A replacement follows terminal evidence in replay. Cache that projection,
					// not an accumulation of superseded update snapshots.
					tool.result = tool.terminalBase ? mergeToolResult(tool.terminalBase, this.normalize(tool, frame, frame.partialResult), "update", true) : merged;
					break;
				}
			}
			if (before && sameReceived(before, frame)) return;
			this.recordTool(tool, frame, before);
		} else {
			const message = frame.type === "irc_message" ? ircEventMessage(frame.message) : undefined;
			if (frame.type === "irc_message" && !message) return;
			const key = message && ircMessageKey(message);
			const distinct = (event: OmpFrame) => event.type === "extension_error" || event.type === "ttsr_triggered" || !!(event.error || event.errorMessage || event.finalError || event.type.endsWith("_end"));
			const work = getScaleWork();
			for (const event of this.events) {
				if (work) work.runtimeVisited++;
				if (event.type !== frame.type) continue;
				if (message) {
					const previous = ircEventMessage(event.message);
					if (previous && (key === undefined || ircMessageKey(previous) === key) && sameReceived(event, frame)) return;
				} else if (distinct(frame)) {
					if (sameReceived(event, frame)) return;
				} else if (!distinct(event)) {
					if (sameReceived(event, frame)) return;
					before = event;
					break;
				}
			}
		}
		// Move a replacement to its receipt order for legacy replay. The page index
		// separately preserves its first-visible placement through `before`.
		if (before) this.events.delete(before);
		this.events.add(frame);
		changed?.(frame, before);
	}
}

/** Keep one canonical lifecycle/history row for a native IRC record in this conversation. */
export function retainIrcHistoryMessage(messages: unknown[], value: unknown): number | undefined {
	const incoming = record(value);
	const key = incoming && ircMessageKey(incoming);
	if (!incoming || !key) return;
	const index = messages.findIndex(value => {
		const message = record(value);
		return message && ircMessageKey(message) === key;
	});
	if (index < 0) return messages.push(incoming) - 1;
	messages[index] = mergeIrcHistoryRecord(incoming, record(messages[index])!);
	return index;
}

function mergeIrcHistoryRecord(historical: Record<string, unknown>, received: Record<string, unknown>): Record<string, unknown> {
	const details = record(historical.details);
	const oldDetails = record(received.details);
	return { ...historical, ...received, ...(details && oldDetails ? { details: { ...details, ...oldDetails } } : {}), ...(received.display === false || historical.display === false ? { display: false } : {}) };
}

function treeEntryMessage(entry: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	if (entry?.type === "message") return record(entry.message);
	if (typeof entry?.timestamp !== "string") return;
	const timestamp = Date.parse(entry.timestamp);
	if (!Number.isFinite(timestamp)) return;
	switch (entry.type) {
		case "branch_summary": return { role: "branchSummary", timestamp, summary: entry.summary, fromId: entry.fromId };
		case "compaction": return { role: "compactionSummary", timestamp, summary: entry.summary, tokensBefore: entry.tokensBefore };
		case "custom_message": return { role: "custom", timestamp, customType: entry.customType, content: entry.content, display: entry.display };
	}
}

export function treeMessageId(message: Record<string, unknown> | undefined): string | undefined {
	if (typeof message?.role !== "string") return;
	const timestamp = message.timestamp;
	if ((typeof timestamp === "number" && Number.isFinite(timestamp)) || (typeof timestamp === "string" && timestamp.length > 0)) return `${message.role}:${String(timestamp)}`;
	return;
}
/** Prove the active leaf from OMP's journal, independently of any composer draft. */
export function recordedTreeLeaf(data: unknown): { entryId: string | null; messageId?: string } | undefined {
	const result = record(data);
	if (!Array.isArray(result?.entries)) return;
	const { entries, leafId } = result;
	if (leafId === null) return { entryId: null };
	if (typeof leafId !== "string" || !leafId) return;
	const entry = record(entries.find(value => record(value)?.id === leafId));
	if (!entry) return;
	const messageId = treeMessageId(treeEntryMessage(entry));
	// The transcript's canonical root key is role:timestamp. Never resolve a duplicate journal identity.
	if (!messageId || entries.some(value => value !== entry && treeMessageId(treeEntryMessage(record(value))) === messageId)) return { entryId: leafId };
	return { entryId: leafId, messageId };
}

export interface TreeLeafPlacement {
	index?: number;
	activeTreeEntry: NonNullable<SessionMeta["activeTreeEntry"]>;
}

/** Stamp a uniquely resolved host row and return its current verified tree metadata. */
export function markTreeLeaf(messages: unknown[], activeTreeEntry: NonNullable<SessionMeta["activeTreeEntry"]>, messageId: string): TreeLeafPlacement {
	const entryId = activeTreeEntry.entryId;
	if (entryId === null) return { activeTreeEntry: { entryId } };
	let matches = 0;
	let verifiedIndex: number | undefined;
	let unmarkedIndex: number | undefined;
	for (let i = 0; i < messages.length; i++) {
		const candidate = record(messages[i]);
		if (treeMessageId(candidate) !== messageId) continue;
		matches++;
		if (candidate?.pilotTreeEntryId === entryId) verifiedIndex ??= i;
		else if (candidate?.pilotTreeEntryId === undefined) unmarkedIndex ??= i;
	}
	if (verifiedIndex !== undefined) return { index: verifiedIndex, activeTreeEntry: { entryId, ...(matches === 1 ? { messageId } : {}) } };
	if (matches !== 1 || unmarkedIndex === undefined) return { activeTreeEntry: { entryId } };
	messages[unmarkedIndex] = { ...record(messages[unmarkedIndex]), pilotTreeEntryId: entryId };
	return { index: unmarkedIndex, activeTreeEntry: { entryId, messageId } };
}

/** Scan retained rows only when a newly appended root message collides with the active temporal ID. */
export function revalidateTreeLeafAfterAppend(messages: unknown[], activeTreeEntry: SessionMeta["activeTreeEntry"], activeMessageId: string | undefined, appended: unknown): TreeLeafPlacement | undefined {
	if (!activeTreeEntry || activeTreeEntry.entryId === null || !activeMessageId || treeMessageId(record(appended)) !== activeMessageId) return;
	return markTreeLeaf(messages, activeTreeEntry, activeMessageId);
}

/** Rebase a retained root message or detached tool frame without changing its receipt. */
export function rebasePilotPlacement<T>(value: T, rebase: (index: number) => number): T {
	const position = record(value)?.pilotPlacement;
	const rebased = rebasePlacement(position, rebase);
	return rebased === position ? value : { ...value, pilotPlacement: rebased };
}

/** Upstream history replacement (including compaction) must not evict output already received by Pilot. */
export function mergeRetainedHistory(history: unknown[], retained: unknown[], indexRecovered?: (message: unknown) => void): { messages: unknown[]; rebase?: (index: number) => number } {
	const identity = (value: unknown): string => {
		const item = record(value);
		const ircKey = item && ircMessageKey(item);
		if (ircKey) return ircKey;
		if (item?.role === "sideQuestion") return `btw:${String(record(item.record)?.id)}`;
		if (item?.role === "custom" && isHostTranscriptType(item.customType) && typeof item.messageId === "string") return `message:${item.messageId}`;
		if (item?.timestamp !== undefined) return `${String(item.role)}:${String(item.timestamp)}:${String(item.toolCallId ?? "")}`;
		if (typeof item?.messageId === "string") return `message:${item.messageId}`;
		return JSON.stringify(value);
	};
	const positions = new Map<string, { indices: number[]; next: number }>();
	const retainedIds = new Set<string>();
	for (let index = 0; index < retained.length; index++) {
		const row = retained[index];
		const key = identity(row);
		const match = positions.get(key);
		if (match) match.indices.push(index);
		else positions.set(key, { indices: [index], next: 0 });
		const id = record(row)?.messageId;
		if (typeof id === "string") retainedIds.add(id);
	}
	const messages: unknown[] = [];
	const ircPositions = new Map<string, number>();
	function append(value: unknown): number {
		const message = record(value);
		const key = message && ircMessageKey(message);
		if (key) {
			const previous = ircPositions.get(key);
			if (previous !== undefined) {
				messages[previous] = mergeIrcHistoryRecord(message, record(messages[previous])!);
				return previous;
			}
			ircPositions.set(key, messages.length);
		}
		return messages.push(value) - 1;
	}
	const boundaries: number[] = [];
	const unmatched: unknown[] = [];
	function appendUnmatched(): void {
		for (const value of unmatched) {
			const index = append(value);
			indexRecovered?.(messages[index]);
		}
		unmatched.length = 0;
	}
	let cursor = 0;
	for (const value of history) {
		const key = identity(value);
		const match = positions.get(key);
		if (!match || match.next === match.indices.length) { unmatched.push(value); continue; }
		const index = match.indices[match.next++];
		if (index >= cursor) {
			appendUnmatched();
			for (; cursor <= index; cursor++) boundaries[cursor] = append(retained[cursor]);
		}
		const slot = boundaries[index];
		const received = record(messages[slot]);
		const historical = record(value);
		if (!received || !historical || received.role === "sideQuestion") continue;
		// Live terminal output is authoritative; history snapshots may be partial.
		if (ircMessageKey(received)) { messages[slot] = mergeIrcHistoryRecord(historical, received); continue; }
		messages[slot] = { ...historical, ...received };
		const priorOutput = received.content ?? received.output;
		const nextOutput = historical.content ?? historical.output;
		if (nextOutput === undefined || JSON.stringify(nextOutput) === JSON.stringify(priorOutput)) continue;
		const priorText = typeof priorOutput === "string" ? priorOutput : JSON.stringify(priorOutput);
		const nextText = typeof nextOutput === "string" ? nextOutput : JSON.stringify(nextOutput);
		if (priorText && nextText && priorText.includes(nextText)) continue;
		let hash = 2166136261;
		for (const char of JSON.stringify(nextOutput)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
		const revision = { ...historical, messageId: `history:${String(received.messageId ?? key)}:${hash >>> 0}`, historyRevision: true };
		if (!retainedIds.has(revision.messageId)) {
			append(revision);
			indexRecovered?.(revision);
		}
	}
	// Without a shared row, recovered history precedes the live suffix (even when
	// only child/inflight receipts exist). After a shared row, new tail stays new.
	if (cursor === 0) appendUnmatched();
	for (; cursor < retained.length; cursor++) boundaries[cursor] = append(retained[cursor]);
	boundaries.push(messages.length);
	appendUnmatched();
	if (boundaries.every((position, index) => position === index)) return { messages };
	const rebase = (index: number) => boundaries[index] ?? index;
	for (let index = 0; index < retained.length; index++) {
		if (record(retained[index])?.pilotPlacement === undefined) continue;
		const slot = boundaries[index];
		messages[slot] = rebasePilotPlacement(messages[slot], rebase);
	}
	return { messages, rebase };
}

/** Decline host capabilities that Pilot does not implement; cancellation never claims to run anything. */
export function unsupportedHostResponse(frame: OmpFrame): OmpFrame | undefined {
	if (frame.type === "host_tool_call" || frame.type === "host_tool_cancel") return {
		type: "host_tool_result", id: frame.type === "host_tool_cancel" ? frame.targetId : frame.id, isError: true,
		result: { content: [{ type: "text", text: "Pilot does not support host-owned tools; no tool was executed." }], isError: true },
	};
	if (frame.type === "host_uri_request" || frame.type === "host_uri_cancel") return {
		type: "host_uri_result", id: frame.type === "host_uri_cancel" ? frame.targetId : frame.id, isError: true,
		error: "Pilot does not support host-owned URI operations; no content was read or written.",
	};
	return undefined;
}
