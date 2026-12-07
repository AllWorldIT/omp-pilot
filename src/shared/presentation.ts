// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { OmpFrame, SessionPresentation } from "./protocol";
import { mergeSubagentTranscript, rebasePlacement, rebaseSubagentTranscript, reduceSubagentEvent, reduceSubagentSnapshot, restartSubagentTranscript, SubagentTranscriptStore, subagentTranscript, type SubagentPlacement, type SubagentRowChange, type SubagentTranscript } from "./subagent-transcript";

export { restartSubagentTranscript } from "./subagent-transcript";

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function emptyPresentation(): SessionPresentation {
	return { statuses: {}, widgets: {}, voicePhase: null };
}

/** Apply native runtime UI mutations without retaining dialog answers or secrets. */
export function reducePresentation(current: SessionPresentation, frame: OmpFrame): SessionPresentation {
	if (frame.type === "live_end" || frame.type === "live_phase") {
		const phase = frame.type === "live_end" || frame.phase === "error" ? null : typeof frame.phase === "string" && frame.phase ? frame.phase : "listening";
		return current.voicePhase === phase ? current : { ...current, voicePhase: phase };
	}
	if (frame.type !== "extension_ui_request") return current;
	switch (frame.method) {
		case "setStatus": {
			if (typeof frame.statusKey !== "string") return current;
			const statuses = { ...current.statuses };
			if (typeof frame.statusText === "string" && frame.statusText) statuses[frame.statusKey] = frame.statusText;
			else delete statuses[frame.statusKey];
			return { ...current, statuses };
		}
		case "setWidget": {
			if (typeof frame.widgetKey !== "string") return current;
			const widgets = { ...current.widgets };
			if (Array.isArray(frame.widgetLines) && frame.widgetLines.every((line): line is string => typeof line === "string")) {
				widgets[frame.widgetKey] = { lines: frame.widgetLines, placement: frame.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor" };
			} else if (frame.widgetLines === undefined) delete widgets[frame.widgetKey];
			else return current;
			return { ...current, widgets };
		}
		case "setTitle":
			return typeof frame.title === "string" ? { ...current, title: frame.title } : current;
		case "set_editor_text":
			return typeof frame.text === "string" ? { ...current, composerText: frame.text, composerRevision: typeof frame.id === "string" ? frame.id : current.composerRevision } : current;
		default:
			return current;
	}
}

/** Normalize lifecycle, progress and canonical snapshots to one stable-id replay shape. */
function normalizedSubagent(frame: OmpFrame): OmpFrame | undefined {
	const payload = record(frame.payload);
	if (!payload || !["subagent_progress", "subagent_lifecycle", "subagent_event"].includes(frame.type)) return undefined;
	const progress = record(payload.progress);
	const id = typeof progress?.id === "string" ? progress.id : payload.id;
	if (typeof id !== "string" || !id) return undefined;
	const status = progress?.status ?? payload.status;
	return { type: "subagent_progress", payload: { ...payload, id, progress: { ...progress, id, ...(status !== undefined ? { status: status === "started" ? "running" : status } : {}) } } };
}

function reduceOwner(previous: Record<string, unknown> | undefined, payload: Record<string, unknown>, type: string, store?: SubagentTranscriptStore): OmpFrame | undefined {
	const previousProgress = record(previous?.progress);
	const previousStatus = previousProgress?.status;
	const started = type === "subagent_lifecycle" && payload.status === "started";
	const restarted = started && (previousStatus === "completed" || previousStatus === "failed" || previousStatus === "aborted");
	const incomingProgress = record(payload.progress);
	const event = type === "subagent_event";
	const { event: nested, placement: rawPlacement, ...retained } = payload;
	const position = record(rawPlacement);
	const placement: SubagentPlacement | undefined = typeof position?.transcriptIndex === "number" && typeof position.receipt === "number" ? { transcriptIndex: position.transcriptIndex, receipt: position.receipt } : undefined;
	let transcript: SubagentTranscript;
	if (store) {
		if (restarted) store.restart();
		if (previous || !event) store.merge(payload.transcript);
		if (event) store.event(record(nested) ?? {}, placement);
		else store.snapshot(incomingProgress ?? {}, placement);
		transcript = store.current;
	} else {
		const history = subagentTranscript(previous?.transcript);
		const incoming = previous ? mergeSubagentTranscript(restarted ? restartSubagentTranscript(history) : history, payload.transcript) : event ? history : subagentTranscript(payload.transcript);
		transcript = event ? reduceSubagentEvent(incoming, record(nested) ?? {}, placement) : reduceSubagentSnapshot(incoming, incomingProgress ?? {}, placement);
	}
	// An entry receipt alone does not establish a header in older evidence.
	if (previous?.headerPlacement !== undefined) retained.headerPlacement = previous.headerPlacement;
	if (payload.result && placement && (restarted || previous?.resultPlacement === undefined)) retained.resultPlacement = placement;
	if (!previous) return { type: "subagent_progress", payload: { ...retained, transcript } };
	const progress: Record<string, unknown> = restarted ? { ...incomingProgress, status: "running" } : { ...previousProgress, ...incomingProgress };
	if (!restarted && (previousStatus === "failed" || previousStatus === "aborted" || (previousStatus === "completed" && progress.status !== "failed" && progress.status !== "aborted"))) {
		if (progress.status !== previousProgress?.status && !["completed", "failed", "aborted"].includes(String(progress.status))) progress.durationMs = previousProgress?.durationMs;
		progress.status = previousProgress?.status;
	}
	// A new native run supersedes an earlier observation that the task was absent.
	if (started && previous.registryInactive === true) retained.registryInactive = false;
	const merged: Record<string, unknown> = { ...previous, ...retained, transcript, progress };
	if (payload.result) merged.result = { ...(restarted ? undefined : record(previous.result)), ...record(payload.result) };
	else if (restarted) {
		delete merged.result;
		delete merged.resultPlacement;
	}
	if (transcript === previous.transcript && Object.keys(merged).every(key => key === "progress" ? Object.keys(progress).every(field => progress[field] === previousProgress?.[field]) : merged[key] === previous[key])) return undefined;
	return { type: "subagent_progress", payload: merged };
}

export function reduceSubagents(current: OmpFrame[], frame: OmpFrame): OmpFrame[] {
	const next = normalizedSubagent(frame);
	if (!next) return current;
	const payload = record(next.payload)!;
	const index = current.findIndex(entry => record(entry.payload)?.id === payload.id);
	const merged = reduceOwner(record(current[index]?.payload), payload, frame.type);
	if (!merged) return current;
	const result = current.slice();
	result[index < 0 ? result.length : index] = merged;
	return result;
}

/** Indexed conversation roster. Only snapshots/restore explicitly walk owner histories. */
export class SubagentPresentationStore {
	private readonly owners = new Map<string, { frame: OmpFrame; transcript: SubagentTranscriptStore }>();

	constructor(frames: OmpFrame[] = [], private readonly changed?: (frame: OmpFrame, rows?: SubagentRowChange[]) => void) {
		for (const frame of frames) {
			const payload = record(frame.payload);
			if (typeof payload?.id !== "string" || this.owners.has(payload.id)) continue;
			const transcript = new SubagentTranscriptStore(subagentTranscript(payload.transcript), !!changed);
			this.owners.set(payload.id, { transcript, frame: { ...frame, payload: { ...payload, transcript: transcript.current } } });
			changed?.({ ...frame, payload: { ...payload, transcript: transcript.current } });
		}
	}

	get(id: string): OmpFrame | undefined { return this.owners.get(id)?.frame; }

	*values(): IterableIterator<OmpFrame> {
		for (const owner of this.owners.values()) yield owner.frame;
	}

	apply(frame: OmpFrame): OmpFrame | undefined {
		const next = normalizedSubagent(frame);
		if (!next) return;
		const payload = record(next.payload)!;
		const id = payload.id as string;
		const owner = this.owners.get(id);
		const transcript = owner?.transcript ?? new SubagentTranscriptStore(undefined, !!this.changed);
		const merged = reduceOwner(record(owner?.frame.payload), payload, frame.type, transcript);
		if (merged) {
			if (owner) owner.frame = merged;
			else this.owners.set(id, { frame: merged, transcript });
		}
		if (this.changed) {
			const rows = transcript.takeChanges();
			const current = merged ?? owner?.frame;
			if (current && (merged || rows.length)) {
				this.changed({ ...current, payload: { ...record(current.payload), transcript: transcript.captureEntries([]) } }, rows);
			}
		}
		return merged;
	}

	/** Recorded rows precede newer live evidence, but only a live receipt proves placement. */
	prependRecorded(frame: OmpFrame, registryAvailable: boolean): void {
		const payload = record(frame.payload);
		if (typeof payload?.id !== "string") return;
		const owner = this.owners.get(payload.id);
		if (!owner) {
			this.apply(registryAvailable ? { ...frame, payload: { ...payload, registryInactive: true } } : frame);
			return;
		}
		const previous = record(owner.frame.payload)!;
		if (typeof previous.sessionFile === "string" && previous.sessionFile !== payload.sessionFile) return;
		const live = owner.transcript.current;
		const merged = mergeSubagentTranscript(subagentTranscript(payload.transcript), live);
		const activeMessage = live.activeMessage && merged.entries.some(entry => entry.id === live.activeMessage && !entry.done) ? live.activeMessage : undefined;
		owner.transcript = new SubagentTranscriptStore({ ...merged, activeMessage }, !!this.changed);
		owner.frame = { ...owner.frame, payload: { ...payload, ...previous, transcript: owner.transcript.current } };
		this.changed?.(owner.frame);
	}

	/** Move live anchors with retained root rows, leaving unplaced history unplaced. */
	rebasePlacements(rebase: (index: number) => number): void {
		for (const owner of this.owners.values()) {
			const payload = record(owner.frame.payload)!;
			const transcriptIndex = typeof payload.transcriptIndex === "number" ? rebase(payload.transcriptIndex) : payload.transcriptIndex;
			const headerPlacement = rebasePlacement(payload.headerPlacement, rebase);
			const resultPlacement = rebasePlacement(payload.resultPlacement, rebase);
			const current = owner.transcript.current;
			const transcript = rebaseSubagentTranscript(current, rebase);
			if (transcript === current && transcriptIndex === payload.transcriptIndex && headerPlacement === payload.headerPlacement && resultPlacement === payload.resultPlacement) continue;
			if (transcript !== current) owner.transcript = new SubagentTranscriptStore(transcript, !!this.changed);
			owner.frame = { ...owner.frame, payload: { ...payload, ...(transcriptIndex !== payload.transcriptIndex ? { transcriptIndex } : {}), ...(headerPlacement !== payload.headerPlacement ? { headerPlacement } : {}), ...(resultPlacement !== payload.resultPlacement ? { resultPlacement } : {}), transcript: owner.transcript.current } };
			this.changed?.(owner.frame);
		}
	}

	capture(): OmpFrame[] {
		return Array.from(this.owners.values(), ({ frame, transcript }) => ({ ...frame, payload: { ...record(frame.payload), transcript: transcript.capture() } }));
	}
}

/** Undefined signals an unavailable/malformed snapshot, not an invented empty registry. */
export function subagentSnapshotFrames(data: unknown): OmpFrame[] | undefined {
	const entries = record(data)?.subagents;
	if (!Array.isArray(entries)) return undefined;
	const frames = new SubagentPresentationStore();
	const ids = new Set<string>();
	for (const entry of entries) {
		const snapshot = record(entry);
		if (!snapshot || typeof snapshot.id !== "string" || !snapshot.id || ids.has(snapshot.id)) return undefined;
		const status = snapshot.status;
		if (status !== "pending" && status !== "running" && status !== "completed" && status !== "failed" && status !== "aborted") return undefined;
		ids.add(snapshot.id);
		const progress = record(snapshot.progress);
		frames.apply({ type: "subagent_progress", payload: { ...snapshot, progress: { ...progress, id: snapshot.id, status } } });
	}
	return frames.capture();
}
