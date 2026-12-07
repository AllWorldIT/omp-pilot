// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { OmpFrame } from "../shared/protocol";
import type { SubagentPlacement } from "../shared/subagent-transcript";
import { rec } from "./dom";

type RetainedRow = { receipt: number; sequence: number; render: () => Generator<void, void> | void };
type InflightReplay = { message: unknown; render: () => Generator<void, void> };
type PlacedReplay = readonly [placement: SubagentPlacement, render: () => void];
export type ScheduleRetainedSubagentRow = (placement: SubagentPlacement, render: () => void) => void;

export function retainedPlacement(value: unknown): SubagentPlacement | undefined {
	const data = rec(value);
	const { transcriptIndex, receipt } = data ?? {};
	if (typeof transcriptIndex === "number" && Number.isSafeInteger(transcriptIndex) && transcriptIndex >= 0 && typeof receipt === "number" && Number.isSafeInteger(receipt) && receipt >= 0) return { transcriptIndex, receipt };
}

function before(left: RetainedRow, right: RetainedRow): boolean {
	return left.receipt < right.receipt || left.receipt === right.receipt && left.sequence < right.sequence;
}

function pushRow(heap: RetainedRow[], row: RetainedRow): void {
	let index = heap.length;
	while (index > 0) {
		const parent = (index - 1) >>> 1;
		if (!before(row, heap[parent])) break;
		heap[index] = heap[parent];
		index = parent;
	}
	heap[index] = row;
}

function shiftRow(heap: RetainedRow[]): RetainedRow {
	const row = heap[0];
	const last = heap.pop()!;
	if (!heap.length) return row;
	let index = 0;
	for (let child = 1; child < heap.length; child = index * 2 + 1) {
		if (child + 1 < heap.length && before(heap[child + 1], heap[child])) child++;
		if (!before(heap[child], last)) break;
		heap[index] = heap[child];
		index = child;
	}
	heap[index] = last;
	return row;
}

/** Restore retained first-event offsets, with a checkpoint after indexing or replaying each record. */
export function* replayInlineSubagentSteps(messages: unknown[], frames: OmpFrame[], offset: number, message: (value: unknown, index: number) => Generator<void, void>, subagent: (frame: OmpFrame, schedule: ScheduleRetainedSubagentRow) => void, inflight?: InflightReplay, placedRows?: Iterable<PlacedReplay>): Generator<void, void> {
	const positions = new Map<number, OmpFrame[]>();
	const rows = new Map<number, RetainedRow[]>();
	let current = 0;
	let sequence = 0;
	function schedule(position: SubagentPlacement, render: RetainedRow["render"]): void {
		const index = Math.max(current, Math.min(messages.length, position.transcriptIndex - offset));
		let heap = rows.get(index);
		if (!heap) rows.set(index, heap = []);
		pushRow(heap, { receipt: position.receipt, sequence: sequence++, render });
	}
	const placedRoot = new Set<number>();
	for (let index = 0; index < messages.length; index++) {
		const value = messages[index];
		const position = retainedPlacement(rec(value)?.pilotPlacement);
		if (position) {
			placedRoot.add(index);
			schedule(position, () => message(value, offset + index));
		}
		yield;
	}
	const inflightPlacement = retainedPlacement(rec(inflight?.message)?.pilotPlacement);
	if (inflight && inflightPlacement) schedule(inflightPlacement, inflight.render);
	if (placedRows) for (const [placement, render] of placedRows) {
		schedule(placement, render);
		yield;
	}
	for (const frame of frames) {
		const payload = rec(frame.payload);
		const header = retainedPlacement(payload?.headerPlacement);
		if (header) {
			// Register at the observed receipt so same-boundary rows from other owners can precede this header.
			schedule(header, () => subagent(frame, schedule));
			yield;
			continue;
		}
		const position = typeof payload?.transcriptIndex === "number" ? payload.transcriptIndex : offset + messages.length;
		const index = Math.min(messages.length, Math.max(0, Math.ceil(position - offset)));
		const entries = positions.get(index);
		if (entries) entries.push(frame);
		else positions.set(index, [frame]);
		yield;
	}
	for (; current <= messages.length; current++) {
		const entries = positions.get(current);
		if (entries) for (const frame of entries) {
			subagent(frame, schedule);
			yield;
		}
		const heap = rows.get(current);
		while (heap?.length) {
			const render = shiftRow(heap).render();
			if (render) yield* render;
			yield;
		}
		rows.delete(current);
		if (current < messages.length && !placedRoot.has(current)) {
			yield* message(messages[current], offset + current);
			yield;
		}
	}
	if (inflight && !inflightPlacement) yield* inflight.render();
}

/** Synchronously replay retained frames at their first-event positions. */
export function replayInlineSubagents(messages: unknown[], frames: OmpFrame[], offset: number, message: (value: unknown) => void, subagent: (frame: OmpFrame, schedule: ScheduleRetainedSubagentRow) => void): void {
	function* replayMessage(value: unknown): Generator<void, void> {
		message(value);
	}
	for (const _ of replayInlineSubagentSteps(messages, frames, offset, replayMessage, subagent)) { /* Drain synchronously. */ }
}
