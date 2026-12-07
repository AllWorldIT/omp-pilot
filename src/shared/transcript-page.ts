// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { ChatTranscriptPage, OmpFrame, TranscriptPageDirection } from "./protocol";
import type { SubagentEntry, SubagentPlacement, SubagentRowChange, SubagentTranscript } from "./subagent-transcript";
import { runtimeBackgroundJob } from "./host-events";

export const TRANSCRIPT_PAGE_SIZE = 100;

// A legacy header with a known root boundary starts that slot in insertion order.
// This cursor order is not a recorded receipt and must never become headerPlacement.
const legacyHeaderOrder = -1;
const unplacedReceipt = Number.MAX_SAFE_INTEGER;
type Position = readonly [boundary: number, order: number, serial: number];
type Evidence = { kind: "root"; index: number; value: unknown }
	| { kind: "child"; owner: Owner; entry?: SubagentEntry }
	| { kind: "child-header"; owner: Owner }
	| { kind: "runtime"; frame: OmpFrame; order: number };
type Node = { position: Position; priority: number; value: Evidence; left?: Node; right?: Node };
type Payload = Record<string, unknown>;
type Owner = {
	frame: OmpFrame;
	payload: Payload;
	transcript: SubagentTranscript;
	boundary: number;
	entries: Map<SubagentEntry, Node>;
	unfinished: Set<SubagentEntry>;
	header?: Node;
	marker: Node | undefined;
};
type ChildPage = { entries: SubagentEntry[]; result: boolean; header: boolean; active?: true };

function record(value: unknown): Payload | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : undefined;
}

function coordinate(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function placement(value: unknown): SubagentPlacement | undefined {
	const fields = record(value);
	const boundary = coordinate(fields?.transcriptIndex);
	const receipt = coordinate(fields?.receipt);
	return boundary !== undefined && receipt !== undefined ? { transcriptIndex: boundary, receipt } : undefined;
}

function compare(a: Position, b: Position): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function cursorParts(token: string): string[] | undefined {
	if (typeof token !== "string" || token.length > 240) return;
	const parts = token.split("/");
	if (parts.length === 5) return parts;
}

function cursorPosition(parts: string[]): Position | undefined {
	const [, , boundary, order, serial] = parts;
	if (!boundary || !order || !serial) return;
	const rawOrder = Number(order);
	const a = coordinate(Number(boundary)), b = rawOrder === legacyHeaderOrder ? legacyHeaderOrder : coordinate(rawOrder), c = coordinate(Number(serial));
	if (a !== undefined && b !== undefined && c !== undefined) return [a, b, c];
}

/** Order two opaque cursors, or return undefined if they do not share an index generation. */
export function compareTranscriptCursors(left: string, right: string): number | undefined {
	const a = cursorParts(left), b = cursorParts(right);
	if (!a || !b || a[0] !== b[0] || a[1] !== b[1]) return;
	const epoch = coordinate(Number(a[1]));
	if (epoch === undefined || a[1] !== String(epoch)) return;
	const leftPosition = cursorPosition(a), rightPosition = cursorPosition(b);
	if (leftPosition && rightPosition) return compare(leftPosition, rightPosition);
}

function insert(root: Node | undefined, node: Node): Node {
	if (!root) return node;
	if (compare(node.position, root.position) < 0) {
		root.left = insert(root.left, node);
		if (root.left.priority < root.priority) {
			const next = root.left;
			root.left = next.right;
			next.right = root;
			return next;
		}
	} else {
		root.right = insert(root.right, node);
		if (root.right.priority < root.priority) {
			const next = root.right;
			root.right = next.left;
			next.left = root;
			return next;
		}
	}
	return root;
}

function join(left: Node | undefined, right: Node | undefined): Node | undefined {
	if (!left || !right) return left ?? right;
	if (left.priority < right.priority) {
		left.right = join(left.right, right);
		return left;
	}
	right.left = join(left, right.left);
	return right;
}

function remove(root: Node | undefined, position: Position): Node | undefined {
	if (!root) return;
	const delta = compare(position, root.position);
	if (!delta) return join(root.left, root.right);
	if (delta < 0) root.left = remove(root.left, position);
	else root.right = remove(root.right, position);
	return root;
}

/** Walk at most the requested interval, even at a boundary shared by many child receipts. */
function* scan(root: Node | undefined, bound: Position | undefined, newer: boolean): IterableIterator<Node> {
	const path: Node[] = [];
	while (root) {
		const delta = bound ? compare(root.position, bound) : 0;
		if (!bound || (newer ? delta > 0 : delta < 0)) {
			path.push(root);
			root = newer ? root.left : root.right;
		} else root = newer ? root.right : root.left;
	}
	while (path.length) {
		const row = path.pop()!;
		yield row;
		root = newer ? row.right : row.left;
		while (root) {
			path.push(root);
			root = newer ? root.left : root.right;
		}
	}
}

function childPlacement(entry: SubagentEntry): SubagentPlacement | undefined {
	let first: SubagentPlacement | undefined;
	for (const positions of [entry.segmentPlacements, entry.toolPlacements]) for (const next of Object.values(positions ?? {})) {
		if (!first || next.transcriptIndex < first.transcriptIndex || next.transcriptIndex === first.transcriptIndex && next.receipt < first.receipt) first = next;
	}
	return first ?? entry.placement;
}

export interface TranscriptIndexCounts {
	childRows: number;
	childInvocations: number;
	jobEntries: number;
	previewEntries: number;
	priorOutputs: number;
	priorDiagnostics: number;
}

function emptyCounts(): TranscriptIndexCounts {
	return { childRows: 0, childInvocations: 0, jobEntries: 0, previewEntries: 0, priorOutputs: 0, priorDiagnostics: 0 };
}

/** An ordered index of retained evidence, populated on ingress rather than chat attach. */
export class TranscriptPageIndex {
	private root?: Node;
	// Maintain sizes as rows change so enabling Debug never needs to scan existing evidence.
	private nodeCount = 0;
	private counts = emptyCounts();
	private serial = 0;
	private runtimeOrder = 0;
	private readonly roots: Node[] = [];
	private readonly runtime = new Map<OmpFrame, Node>();
	private readonly owners = new Map<string, Owner>();
	private readonly active = new Set<Owner>();
	private epoch: number;
	private readonly namespace: string;

	constructor(namespace: string, generation = 1) {
		this.namespace = encodeURIComponent(namespace);
		this.epoch = generation;
	}

	get generation(): number { return this.epoch; }
	get rootCount(): number { return this.roots.length; }
	get rowCount(): number { return this.nodeCount; }
	get scaleCounts(): Readonly<TranscriptIndexCounts> { return this.counts; }

	/** A reset discards old cursor coordinates even when the conversation stays bound. */
	invalidate(): void { this.epoch++; }

	clear(): void {
		this.invalidate();
		this.root = undefined;
		this.nodeCount = 0;
		this.counts = emptyCounts();
		this.roots.length = 0;
		this.runtime.clear();
		this.owners.clear();
		this.active.clear();
	}

	private put(previous: Node | undefined, value: Evidence, position: SubagentPlacement | undefined, boundary: number, fallbackOrder = unplacedReceipt): Node {
		const index = position?.transcriptIndex ?? boundary;
		const order = position?.receipt ?? fallbackOrder;
		if (previous && previous.position[0] === index && previous.position[1] === order) {
			previous.value = value;
			return previous;
		}
		if (previous) this.drop(previous);
		const serial = previous?.position[2] ?? ++this.serial;
		// A deterministic hash distributes priorities independently of transcript order.
		let seed = Math.imul(serial ^ serial >>> 16, 0x21f0aaad);
		seed = Math.imul(seed ^ seed >>> 15, 0x735a2d97);
		const node: Node = { position: [index, order, serial], value, priority: (seed ^ seed >>> 15) >>> 0 };
		this.root = insert(this.root, node);
		this.nodeCount++;
		return node;
	}

	private drop(node: Node): void {
		this.root = remove(this.root, node.position);
		this.nodeCount--;
	}

	updateRoot(index: number, value: unknown): void {
		this.roots[index] = this.put(this.roots[index], { kind: "root", index, value }, placement(record(value)?.pilotPlacement), index);
	}

	rebuildRoot(messages: readonly unknown[]): void {
		for (let index = messages.length; index < this.roots.length; index++) this.drop(this.roots[index]);
		this.roots.length = Math.min(this.roots.length, messages.length);
		for (let index = 0; index < messages.length; index++) {
			const node = this.roots[index];
			if (node?.value.kind !== "root" || node.value.value !== messages[index]) this.updateRoot(index, messages[index]);
		}
	}

	private countRuntimeEvidence(frame: OmpFrame, delta: number): void {
		if (frame.type === "tool_stream_update") this.counts.previewEntries += delta;
		else if ((frame.type === "tool_execution_update" || frame.type === "tool_execution_end") && runtimeBackgroundJob(frame)) this.counts.jobEntries += delta;
	}

	/** `before` is the frame replaced by the runtime reducer, if it coalesced a slot. */
	updateRuntime(frame: OmpFrame | undefined, boundary: number, receipt: number, before?: OmpFrame): void {
		const previous = before ? this.runtime.get(before) : undefined;
		if (before && this.runtime.delete(before)) this.countRuntimeEvidence(before, -1);
		if (!frame) {
			if (previous) this.drop(previous);
			return;
		}
		const where = placement(frame.pilotPlacement);
		const value: Evidence = { kind: "runtime", frame, order: ++this.runtimeOrder };
		const node = this.put(previous, value, where, previous?.position[0] ?? boundary, previous?.position[1] ?? receipt);
		if (!this.runtime.has(frame)) this.countRuntimeEvidence(frame, 1);
		this.runtime.set(frame, node);
	}

	replaceRuntime(events: readonly OmpFrame[]): void {
		for (const [frame, node] of this.runtime) {
			this.countRuntimeEvidence(frame, -1);
			this.drop(node);
		}
		this.runtime.clear();
		for (const frame of events) this.updateRuntime(frame, this.rootCount, unplacedReceipt);
	}

	rebaseRuntime(before: readonly OmpFrame[], after: readonly OmpFrame[], rebase: (index: number) => number): void {
		for (let i = 0; i < before.length; i++) {
			const previous = this.runtime.get(before[i]);
			if (!previous || previous.value.kind !== "runtime") continue;
			const frame = after[i];
			const boundary = rebase(previous.position[0]);
			if (frame === before[i] && boundary === previous.position[0]) continue;
			this.runtime.delete(before[i]);
			this.runtime.set(frame, this.put(previous, { kind: "runtime", frame, order: previous.value.order }, placement(frame.pilotPlacement), boundary, previous.position[1]));
		}
	}

	private childOwner(frame: OmpFrame): Owner | undefined {
		const payload = record(frame.payload);
		if (typeof payload?.id !== "string") return;
		const transcript = (record(payload.transcript) ?? { entries: [] }) as unknown as SubagentTranscript;
		const owner: Owner = this.owners.get(payload.id) ?? { frame, payload, transcript, boundary: this.rootCount, entries: new Map(), unfinished: new Set(), marker: undefined };
		const reportedBoundary = coordinate(payload.transcriptIndex);
		const headerChanged = !owner.header || payload.headerPlacement !== owner.payload.headerPlacement ||
			owner.header.position[1] === legacyHeaderOrder && reportedBoundary !== owner.header.position[0];
		const header = headerChanged ? placement(payload.headerPlacement) : undefined;
		const boundary = reportedBoundary ?? header?.transcriptIndex ?? owner.header?.position[0] ?? owner.boundary;
		if (boundary !== owner.boundary) for (const [entry, node] of owner.entries) {
			if (!childPlacement(entry)) owner.entries.set(entry, this.put(node, node.value, undefined, boundary, 0));
		}
		owner.frame = frame;
		owner.payload = payload;
		owner.transcript = transcript;
		owner.boundary = boundary;
		// Index the header before entries so a first event sharing its receipt follows it.
		if (headerChanged) {
			if (header || reportedBoundary !== undefined) owner.header = this.put(owner.header, { kind: "child-header", owner }, header, boundary, legacyHeaderOrder);
			else if (owner.header) {
				this.drop(owner.header);
				owner.header = undefined;
			}
		}
		this.owners.set(payload.id, owner);
		const status = record(payload.progress)?.status ?? payload.status;
		if (payload.registryInactive !== true && (status === "pending" || status === "running")) this.active.add(owner);
		else this.active.delete(owner);
		return owner;
	}

	private updateChildMarker(owner: Owner): void {
		if (owner.payload.result === undefined && (owner.entries.size || owner.header)) {
			if (owner.marker) this.drop(owner.marker);
			owner.marker = undefined;
			return;
		}
		owner.marker = this.put(owner.marker, { kind: "child", owner }, placement(owner.payload.resultPlacement), owner.boundary, 0);
	}

	private countChildEvidence(entry: SubagentEntry, delta: number): void {
		const counts = this.counts;
		counts.childRows += delta;
		if (Array.isArray(entry.priorOutputs)) counts.priorOutputs += delta * entry.priorOutputs.length;
		counts.priorDiagnostics += delta * (entry.priorDiagnostics?.length ?? 0);
		if (entry.kind !== "tool") return;
		counts.childInvocations += delta;
		if (entry.preview !== undefined) counts.previewEntries += delta;
		const job = entry.background?.jobId ?? record(record(entry.result?.details)?.async)?.jobId;
		if (typeof job === "string" && job) counts.jobEntries += delta;
	}

	private updateChildEntry(owner: Owner, before?: SubagentEntry, entry?: SubagentEntry): void {
		const previous = before ? owner.entries.get(before) : undefined;
		if (before) {
			if (owner.entries.delete(before)) this.countChildEvidence(before, -1);
			owner.unfinished.delete(before);
		}
		if (!entry) {
			if (previous) this.drop(previous);
			return;
		}
		const node = this.put(previous, { kind: "child", owner, entry }, childPlacement(entry), owner.boundary, 0);
		if (!owner.entries.has(entry)) this.countChildEvidence(entry, 1);
		owner.entries.set(entry, node);
		if (!entry.done) owner.unfinished.add(entry);
	}

	/** The frame contains transcript metadata only; incremental changes supply its rows. */
	updateSubagent(frame: OmpFrame, changes: readonly SubagentRowChange[]): void {
		const owner = this.childOwner(frame);
		if (!owner) return;
		for (const { before, after } of changes) this.updateChildEntry(owner, before, after);
		this.updateChildMarker(owner);
	}

	/** Cold recording imports and coordinate rebases may replace one complete owner. */
	replaceSubagent(frame: OmpFrame): void {
		const owner = this.childOwner(frame);
		if (!owner) return;
		for (const [entry, node] of owner.entries) {
			this.countChildEvidence(entry, -1);
			this.drop(node);
		}
		owner.entries.clear();
		owner.unfinished.clear();
		const { entries, ...metadata } = owner.transcript;
		owner.transcript = { ...metadata, entries: [] };
		owner.payload = { ...owner.payload, transcript: owner.transcript };
		owner.frame = { ...owner.frame, payload: owner.payload };
		for (const entry of entries ?? []) this.updateChildEntry(owner, undefined, entry);
		this.updateChildMarker(owner);
	}

	private childFrame(owner: Owner, { entries, result, header, active }: ChildPage): OmpFrame {
		const { result: final, resultPlacement, transcript: _transcript, ...payload } = owner.payload;
		const { entries: _entries, activity: _activity, ...metadata } = owner.transcript;
		// A title retains its own reader anchor even when a different page supplies its result.
		return {
			...owner.frame,
			payload: {
				...payload,
				...(owner.header ? { headerInPage: header, headerAnchor: this.token(owner.header) } : {}),
				...(result && final !== undefined ? { result: final, resultPlacement } : {}),
				transcript: { ...metadata, ...(active ? {} : { activeMessage: undefined }), entries },
			},
		};
	}

	private token(node: Node | undefined): string | null {
		return node ? `${this.namespace}/${this.epoch}/${node.position.join("/")}` : null;
	}

	private position(token: string): Position | undefined {
		const parts = cursorParts(token);
		if (parts && parts[0] === this.namespace && parts[1] === String(this.epoch)) return cursorPosition(parts);
	}

	page(watermark: number, before: null, anchor?: string, direction?: "newer", includeActive?: boolean): ChatTranscriptPage;
	page(watermark: number, before: null, anchor: undefined, direction: "oldest", includeActive?: boolean): ChatTranscriptPage;
	page(watermark: number, before: string | null, anchor?: string, direction?: TranscriptPageDirection, includeActive?: boolean): ChatTranscriptPage | null;
	page(watermark: number, before: string | null, anchor?: string, direction?: TranscriptPageDirection, includeActive = before === null): ChatTranscriptPage | null {
		const oldest = direction === "oldest";
		if (oldest && (before !== null || anchor !== undefined)) return null;
		const bound = before === null ? undefined : this.position(before);
		if (before !== null && !bound) return null;
		const start = before === null && anchor ? this.position(anchor) : undefined;
		const newer = oldest || (direction === "newer" && !!bound) || !!start;
		const point = start ? [start[0], start[1], start[2] - 1] as const : bound;
		const rows: Node[] = [];
		for (const row of scan(this.root, point, newer)) {
			rows.push(row);
			if (rows.length === TRANSCRIPT_PAGE_SIZE) break;
		}
		if (start && !rows.length) return this.page(watermark, null, undefined, undefined, includeActive);
		if (!newer) rows.reverse();
		const first = rows[0];
		const last = rows.at(-1);
		const roots: Array<Extract<Evidence, { kind: "root" }>> = [];
		const runtime: Array<{ position: Position; frame: OmpFrame; order: number }> = [];
		const children = new Map<Owner, ChildPage>();
		for (const { position, value } of rows) {
			if (value.kind === "root") roots.push(value);
			else if (value.kind === "runtime") runtime.push({ position, frame: value.frame, order: value.order });
			else {
				let child = children.get(value.owner);
				if (!child) children.set(value.owner, child = { entries: [], result: false, header: false });
				if (value.kind === "child-header") child.header = true;
				else if (value.entry) child.entries.push(value.entry);
				else child.result = true;
			}
		}
		roots.sort((a, b) => a.index - b.index);
		runtime.sort((a, b) => a.order - b.order);
		const offset = roots[0]?.index ?? Math.min(this.rootCount, first?.position[0] ?? this.rootCount);
		return {
			generation: this.epoch, watermark, rootCount: this.rootCount, offset,
			supportsOldest: true,
			before: !oldest && first && !scan(this.root, first.position, false).next().done ? this.token(first) : null,
			after: last && !scan(this.root, last.position, true).next().done ? this.token(last) : null,
			anchor: this.token(first),
			...(roots.some((row, index) => row.index !== offset + index) ? { messageIndices: roots.map(row => row.index) } : {}),
			messages: roots.map(row => row.value),
			subagents: Array.from(children, ([owner, child]) => this.childFrame(owner, child)),
			runtimeEvents: runtime.map(row => row.frame),
			...(runtime.length ? { runtimePlacements: runtime.map(({ position }) => ({ transcriptIndex: position[0], receipt: position[1] })) } : {}),
			...(!oldest && includeActive && this.active.size ? { activeSubagents: Array.from(this.active, owner => this.childFrame(owner, { entries: [...owner.unfinished], result: false, header: false, active: true })) } : {}),
		};
	}
}
