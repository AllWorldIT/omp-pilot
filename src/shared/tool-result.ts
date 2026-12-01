// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { addScaleTiming, getScaleWork, type ScaleWork } from "./scale-stats";

type Data = Record<string, unknown>;

function record(value: unknown): Data | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
}

/** Compare received JSON structurally without serializing cumulative output strings. */
export function sameReceived(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
	// Ordered histories are immutable versions; only replay compares their contents.
	if (left instanceof OrderedDiagnostics || right instanceof OrderedDiagnostics) return false;
	if (Array.isArray(left) || Array.isArray(right)) {
		return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => sameReceived(value, right[index]));
	}
	const before = left as Data;
	const after = right as Data;
	const keys = Object.keys(before).filter(key => before[key] !== undefined);
	if (keys.length !== Object.keys(after).filter(key => after[key] !== undefined).length) return false;
	return keys.every(key => Object.hasOwn(after, key) && sameReceived(before[key], after[key]));
}

/** Structural key for received JSON: object order and undefined object fields are immaterial. */
export function receivedKey(value: unknown): string {
	if (typeof value === "string") return `s${value.length}:${value}`;
	if (value === null) return "null";
	if (typeof value !== "object") return `${typeof value}:${String(value)};`;
	if (Array.isArray(value)) return `[${value.map(receivedKey).join("")}]`;
	const fields = record(value)!;
	let result = "{";
	for (const key of Object.keys(fields).sort()) {
		const field = fields[key];
		if (field === undefined) continue;
		result += `s${key.length}:${key}${receivedKey(field)}`;
	}
	return `${result}}`;
}

export interface ToolResultState {
	result?: Data;
	priorOutputs?: unknown[];
	priorDiagnostics?: DiagnosticHistory;
	background?: Data;
	asyncUpdated?: boolean;
}

/** Prefixes must agree on every non-text field, including media and tool metadata. */
function contentPrefix(before: unknown, after: unknown): boolean {
	if (sameReceived(before, after)) return true;
	if (typeof before === "string" && typeof after === "string") return after.startsWith(before);
	if (!Array.isArray(before) || !Array.isArray(after) || before.length > after.length) return false;
	return before.every((value, index) => {
		if (sameReceived(value, after[index])) return true;
		const left = record(value);
		const right = record(after[index]);
		if (left?.type !== "text" || right?.type !== "text" || typeof left.text !== "string" || typeof right.text !== "string") return false;
		return sameReceived(Object.fromEntries(Object.entries(left).filter(([key]) => key !== "text")), Object.fromEntries(Object.entries(right).filter(([key]) => key !== "text"))) && right.text.startsWith(left.text);
	});
}

/** Merge invocation results independently of the lifecycle of their background job. */
export function mergeToolResult(current: ToolResultState, incoming: Data | undefined, source: "update" | "end" | "snapshot", completed = false, receivedHistory?: unknown[], receivedDiagnostics?: Data[], isStaleContentPrefix = contentPrefix): ToolResultState {
	const work = getScaleWork();
	const startedAt = work ? performance.now() : undefined;
	const result = mergeResult(current, incoming, source, completed, receivedHistory, receivedDiagnostics, isStaleContentPrefix, work);
	if (startedAt !== undefined) addScaleTiming("toolMerge", performance.now() - startedAt);
	return result;
}

export type DiagnosticHistory = Data[] | OrderedDiagnostics;
type DiagnosticLeaf = { value: Data };
type DiagnosticNode = DiagnosticLeaf | readonly [DiagnosticNode | undefined, DiagnosticNode | undefined];

function branch(left: DiagnosticNode | undefined, right: DiagnosticNode | undefined): DiagnosticNode | undefined {
	return left || right ? [left, right] : undefined;
}

function setDiagnostic(node: DiagnosticNode | undefined, span: number, slot: number, leaf: DiagnosticLeaf | undefined, work: ScaleWork | undefined): DiagnosticNode | undefined {
	if (work) work.diagnosticTreeVisited++;
	if (span === 1) return leaf;
	const children = node as readonly [DiagnosticNode | undefined, DiagnosticNode | undefined] | undefined;
	const half = span / 2;
	return slot < half ? branch(setDiagnostic(children?.[0], half, slot, leaf, work), children?.[1]) :
		branch(children?.[0], setDiagnostic(children?.[1], half, slot - half, leaf, work));
}

function* diagnosticEntries(node: DiagnosticNode | undefined, span: number, offset: number): IterableIterator<readonly [number, Data]> {
	if (!node) return;
	if ("value" in node) { yield [offset, node.value]; return; }
	const half = span / 2;
	yield* diagnosticEntries(node[0], half, offset);
	yield* diagnosticEntries(node[1], half, offset + half);
}

function buildDiagnostics(values: Data[], start: number, span: number): DiagnosticNode | undefined {
	if (start >= values.length) return;
	if (span === 1) return { value: values[start] };
	const half = span / 2;
	return branch(buildDiagnostics(values, start, half), buildDiagnostics(values, start + half, half));
}

// The hot version owns the key index. The persistent order tree owns evidence;
// older versions can rebuild the index without observing later edits.
const diagnosticIndexes = new WeakMap<OrderedDiagnostics, Map<string, number>>();

export class OrderedDiagnostics implements Iterable<Data> {
	private constructor(private readonly root: DiagnosticNode, private readonly span: number, private readonly nextSlot: number, readonly length: number) {}

	entries(): IterableIterator<readonly [number, Data]> { return diagnosticEntries(this.root, this.span, 0); }
	*[Symbol.iterator](): IterableIterator<Data> { for (const [, value] of this.entries()) yield value; }

	toJSON(): Data[] {
		const work = getScaleWork();
		if (work) work.diagnosticsMaterialized += this.length;
		return [...this];
	}

	/** Shared subtrees are unchanged. An older or unrelated version can require a rebuild. */
	updatesFrom(previous: OrderedDiagnostics): { removed: number[]; appended: (readonly [number, Data])[] } | undefined {
		if (this.nextSlot < previous.nextSlot) return;
		const removed: number[] = [];
		const appended: (readonly [number, Data])[] = [];
		const work = getScaleWork();
		const visit = (before: DiagnosticNode | undefined, beforeSpan: number, after: DiagnosticNode | undefined, span: number, offset: number): boolean => {
			if (work) work.diagnosticTreeVisited++;
			if (before === after) return true;
			if (!before || !after) {
				if (after && offset + span <= previous.nextSlot) return false;
				for (const [slot, value] of diagnosticEntries(after ?? before, after ? span : beforeSpan, offset)) {
					if (work) work.diagnosticTreeVisited++;
					if (!after) removed.push(slot);
					else if (slot >= previous.nextSlot) appended.push([slot, value]);
					else return false;
				}
				return true;
			}
			if ("value" in after) return false;
			const half = span / 2;
			if (beforeSpan < span) return visit(before, beforeSpan, after[0], half, offset) && visit(undefined, half, after[1], half, offset + half);
			if ("value" in before) return false;
			return visit(before[0], half, after[0], half, offset) && visit(before[1], half, after[1], half, offset + half);
		};
		return visit(previous.root, previous.span, this.root, this.span, 0) ? { removed, appended } : undefined;
	}

	static merge(history: DiagnosticHistory | undefined, previousEvidence: Data | undefined, result: Data, work: ScaleWork | undefined): OrderedDiagnostics | undefined {
		if (!history?.length && !previousEvidence) return;
		const { content: _content, ...currentEvidence } = result;
		const currentKey = receivedKey(currentEvidence);
		const previousKey = previousEvidence && receivedKey(previousEvidence);
		const ordered = history instanceof OrderedDiagnostics ? history : undefined;
		let root = ordered?.root;
		let span = ordered?.span ?? 1;
		let nextSlot = ordered?.nextSlot ?? 0;
		let index = ordered && diagnosticIndexes.get(ordered);
		if (!index) {
			index = new Map();
			if (ordered) {
				for (const [slot, value] of ordered.entries()) {
					if (work) work.diagnosticsCompared++;
					index.set(receivedKey(value), slot);
				}
				diagnosticIndexes.set(ordered, index);
			} else if (history?.length) {
				const values: Data[] = [];
				for (const value of history) {
					if (work) work.diagnosticsCompared++;
					const key = receivedKey(value);
					if (index.has(key)) continue;
					index.set(key, values.length);
					values.push(value);
				}
				nextSlot = values.length;
				while (span < nextSlot) span *= 2;
				root = buildDiagnostics(values, 0, span);
			}
		}
		if (work) work.diagnosticsCompared += previousKey === undefined ? 1 : 2;
		const remove = index.get(currentKey);
		const append = previousEvidence && previousKey !== undefined && previousKey !== currentKey && !index.has(previousKey) ? previousEvidence : undefined;
		if (ordered && remove === undefined && !append) return ordered;
		if (ordered) diagnosticIndexes.delete(ordered);
		if (remove !== undefined) {
			index.delete(currentKey);
			root = setDiagnostic(root, span, remove, undefined, work);
		}
		if (append && previousKey !== undefined) {
			if (nextSlot === span) { root = branch(root, undefined); span *= 2; }
			root = setDiagnostic(root, span, nextSlot, { value: append }, work);
			index.set(previousKey, nextSlot++);
		}
		if (!root) return;
		const next = new OrderedDiagnostics(root, span, nextSlot, index.size);
		diagnosticIndexes.set(next, index);
		return next;
	}
}

function sameDiagnosticHistory(before: DiagnosticHistory | undefined, after: DiagnosticHistory | undefined, compare: (left: unknown, right: unknown) => boolean): boolean {
	if (before === after) return true;
	if (!before || !after || before.length !== after.length) return false;
	const right = after[Symbol.iterator]();
	for (const value of before) if (!compare(value, right.next().value)) return false;
	return true;
}

function mergeResult(current: ToolResultState, incoming: Data | undefined, source: "update" | "end" | "snapshot", completed: boolean, receivedHistory: unknown[] | undefined, receivedDiagnostics: Data[] | undefined, isStaleContentPrefix: typeof contentPrefix, work: ScaleWork | undefined): ToolResultState {
	if (!incoming) return current;
	const previous = current.result;
	const beforeDetails = record(previous?.details);
	const afterDetails = record(incoming.details);
	const background = current.background ?? record(beforeDetails?.async);
	const receivedBackground = record(afterDetails?.async);
	const asyncUpdate = !!receivedBackground && typeof receivedBackground.jobId === "string" && !!receivedBackground.jobId;
	if (completed && source === "update" && (!asyncUpdate || !background)) return current;
	let staleBackground = false;
	if (asyncUpdate && receivedBackground && background) {
		if (background.jobId !== receivedBackground.jobId) return current;
		const beforeTerminal = typeof background.state === "string" && !["pending", "queued", "running", "starting"].includes(background.state);
		const afterTerminal = typeof receivedBackground.state === "string" && !["pending", "queued", "running", "starting"].includes(receivedBackground.state);
		staleBackground = beforeTerminal && !afterTerminal;
		if (staleBackground && source === "update") return current;
	}
	// Coalesced updates can retain an earlier journal position than the invocation return.
	const ordinaryReplay = !!background && (!asyncUpdate || source !== "update" && (current.asyncUpdated === true || staleBackground) && receivedBackground && typeof receivedBackground.state === "string" && ["pending", "queued", "running", "starting"].includes(receivedBackground.state));
	const details = ordinaryReplay ? { ...afterDetails, ...beforeDetails } : { ...beforeDetails, ...afterDetails };
	const nextBackground = asyncUpdate ? ordinaryReplay ? { ...receivedBackground, ...background } : { ...background, ...receivedBackground } : background;
	const asyncUpdated = current.asyncUpdated || source === "update" && asyncUpdate;
	if (nextBackground) details.async = nextBackground;
	let content = ordinaryReplay && previous?.content !== undefined ? previous.content : incoming.content ?? previous?.content;
	if (previous?.content !== undefined && (content === "" || Array.isArray(content) && !content.length)) content = previous.content;
	let priorOutputs = receivedHistory ?? current.priorOutputs;
	if (previous?.content !== undefined && content !== undefined && !sameReceived(previous.content, content)) {
		if (isStaleContentPrefix(content, previous.content)) content = previous.content;
		else if (completed && !contentPrefix(previous.content, content)) {
			priorOutputs = [...priorOutputs ?? [], previous.content];
		}
	}
	if (priorOutputs?.length) {
		// A -> B -> A and cumulative growth retain only distinct non-prefix evidence.
		const compact = priorOutputs.filter((value, index, values) => !contentPrefix(value, content) && !values.some((other, otherIndex) => otherIndex !== index && contentPrefix(value, other) && (!contentPrefix(other, value) || otherIndex < index)));
		if (!sameReceived(compact, priorOutputs)) priorOutputs = compact.length ? compact : undefined;
	}
	const sameDiagnostic = work ? (left: unknown, right: unknown) => {
		work.diagnosticsCompared++;
		return sameReceived(left, right);
	} : sameReceived;
	let previousEvidence: Data | undefined;
	if (completed && previous && !ordinaryReplay) {
		const beforeFields = Object.fromEntries(Object.entries(previous).filter(([key]) => key !== "content" && key !== "details"));
		const conflicts = Object.keys(beforeFields).some(key => incoming[key] !== undefined && !sameDiagnostic(beforeFields[key], incoming[key])) || Object.keys(beforeDetails ?? {}).some(key => afterDetails?.[key] !== undefined && !sameDiagnostic(beforeDetails?.[key], afterDetails[key]));
		if (conflicts) previousEvidence = { ...beforeFields, ...(beforeDetails ? { details: beforeDetails } : {}) };
	}
	const result: Data = {
		...(ordinaryReplay ? incoming : previous), ...(ordinaryReplay ? previous : incoming),
		...(content !== undefined ? { content } : {}),
		...(beforeDetails || afterDetails || nextBackground ? { details } : {}),
	};
	const previousDispatch = record(previous?.dispatch);
	const receivedDispatch = record(incoming.dispatch);
	if (ordinaryReplay && previousDispatch?.mode === "pending" && receivedDispatch && receivedDispatch.mode !== "pending") result.dispatch = receivedDispatch;
	if (previous?.isError === true || incoming.isError === true) result.isError = true;
	let priorDiagnostics: DiagnosticHistory | undefined = OrderedDiagnostics.merge(receivedDiagnostics ?? current.priorDiagnostics, previousEvidence, result, work);
	// Explicit replay can reconstruct the same ordered evidence with new objects.
	if (receivedDiagnostics && sameDiagnosticHistory(priorDiagnostics, current.priorDiagnostics, sameDiagnostic)) priorDiagnostics = current.priorDiagnostics;
	const next: ToolResultState = { result: sameReceived(result, previous) ? previous : result, ...(priorOutputs?.length ? { priorOutputs } : {}), ...(priorDiagnostics?.length ? { priorDiagnostics } : {}), ...(nextBackground ? { background: nextBackground } : {}), ...(asyncUpdated ? { asyncUpdated } : {}) };
	return next.result === current.result && sameReceived(next.priorOutputs, current.priorOutputs) &&
		priorDiagnostics === current.priorDiagnostics && sameReceived(next.background, current.background) &&
		next.asyncUpdated === current.asyncUpdated ? current : next;
}
