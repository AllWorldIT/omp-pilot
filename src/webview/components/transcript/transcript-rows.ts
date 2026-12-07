// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { finishScaleTiming, startScaleTiming } from "../../../shared/scale-stats";
import type { SubagentPlacement } from "../../../shared/subagent-transcript";
import { withCitationScope } from "../../links";
import { captureRowUiState, restoreRowUiState, type RowUiState } from "./row-ui-state";
import { TranscriptWindowIndex } from "./window-index";

// Ad hoc browser test bundles do not define the desktop test flag.
declare const __PILOT_DESKTOP_TEST__: boolean;

export type RowRender = (current?: HTMLElement) => HTMLElement | undefined;
export interface TranscriptRowOptions {
	placement?: SubagentPlacement;
	index?: number;
	atBoundaryStart?: boolean;
	citationRevision?: number;
	text?: () => string;
	unmount?: (row: HTMLElement) => void;
	pageAnchor?: string;
	hidden?: boolean;
}
export interface TranscriptRowSink {
	set(key: string, render: RowRender, options?: TranscriptRowOptions): void;
	has(key: string): boolean;
	mounted(key: string): HTMLElement | undefined;
	remove(key: string): void;
	reveal(key: string): HTMLElement | undefined;
	/** Promote an existing row on accepted live output, without changing retained placement. */
	promote(key: string): void;
}

type Row = { key: string; render: RowRender; options: TranscriptRowOptions; index: number; height: number; element?: HTMLElement; ui?: RowUiState; promoted?: boolean; citationOwner?: object };
const ESTIMATED_HEIGHT = 48;
const FOCUSABLE = 'a[href], button:not([disabled]), summary, input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]), vscode-button:not([disabled]), vscode-textfield:not([disabled]), vscode-textarea:not([disabled])';
const FOLLOW_OVERSCAN = 160;

/** Owns row order and presentation lifetimes; only the mounted range has DOM references. */
export function createTranscriptRows(host: HTMLElement, startMarker: HTMLElement, end: HTMLElement, queue: () => void, following: () => boolean, pause: () => void, onPromotion: () => void, onMount: (row: HTMLElement) => void, onNavigate?: () => void) {
	const index = new TranscriptWindowIndex();
	const rows: Row[] = [];
	const keys = new Map<string, Row>();
	const mountedRows = new Set<Row>();
	const gaps = new Map<string, HTMLDivElement>();
	// Include intervening appends so output received after a promotion still follows it.
	const tail = new Map<Row, "promote" | "append">();
	let base = 0;
	let appliedLimit = 0;
	let visibleRows = 0;
	let appliedTop = 0;
	let extentChanged = false;
	let pointerId: number | undefined;
	let scrollIntentUntil = 0;
	let dirty = false;
	let selectionPinned = false;
	let anchor: { row: Row; offset: number } | undefined;
	const observer = new ResizeObserver(entries => {
		let changed = false;
		for (const { target } of entries) {
			const row = keys.get((target as HTMLElement).dataset.rowKey ?? "");
			if (row?.element !== target) continue;
			const height = measure(row.element);
			if (height === row.height) continue;
			row.height = height;
			if (!dirty) index.setHeight(row.index, height);
			changed = true;
		}
		if (changed) queue();
	});

	// Layout can clamp the scroll offset even when the extent returns to its
	// previous value before scroll fires. Only reader input may pause Follow.
	const noteScrollIntent = () => { if (visibleRows) scrollIntentUntil = performance.now() + 150; };
	host.addEventListener("wheel", noteScrollIntent, { passive: true });
	// Focusing a row can scroll it into view without a keydown in the transcript.
	host.addEventListener("focusin", event => {
		if (event.target !== host) noteScrollIntent();
	});
	host.addEventListener("pointerdown", event => { pointerId = event.pointerId; });
	const releasePointer = (event: PointerEvent) => {
		if (pointerId !== event.pointerId) return;
		pointerId = undefined;
		noteScrollIntent();
	};
	window.addEventListener("pointerup", releasePointer);
	window.addEventListener("pointercancel", releasePointer);
	window.addEventListener("blur", () => { pointerId = undefined; });
	const resumePromotion = () => { if (tail.size) queue(); };
	host.addEventListener("focusout", resumePromotion);
	document.addEventListener("selectionchange", () => { if (selectionPinned || tail.size) queue(); });

	function origin(): number {
		return startMarker.getBoundingClientRect().top - host.getBoundingClientRect().top - host.clientTop + host.scrollTop;
	}

	function measure(el: HTMLElement): number {
		if (!el.getClientRects().length) return 1;
		const css = getComputedStyle(el);
		return Math.max(1, el.getBoundingClientRect().height + (Number.parseFloat(css.marginTop) || 0) + (Number.parseFloat(css.marginBottom) || 0));
	}

	function rowBounds(element: HTMLElement): { top: number; bottom: number } {
		const rect = element.getBoundingClientRect();
		const style = getComputedStyle(element);
		return { top: rect.top - (Number.parseFloat(style.marginTop) || 0), bottom: rect.bottom + (Number.parseFloat(style.marginBottom) || 0) };
	}

	function rebuild(): void {
		if (!dirty) return;
		const startedAt = startScaleTiming();
		function* heights(): Generator<number> {
			for (let i = 0; i < rows.length; i++) {
				rows[i].index = i;
				yield rows[i].height;
			}
		}
		index.reset(heights());
		dirty = false;
		finishScaleTiming("rowIndexRebuild", startedAt);
	}
	function set(key: string, render: RowRender, options: TranscriptRowOptions = {}, before?: string, batch?: Row[]): void {
		const old = keys.get(key);
		if (old) {
			const hidden = old.options.hidden;
			if (options.citationRevision !== undefined && options.citationRevision !== old.options.citationRevision) old.citationOwner = {};
			old.render = render;
			old.options = {
				...options,
				pageAnchor: options.pageAnchor ?? old.options.pageAnchor,
				placement: options.placement ?? old.options.placement,
				index: options.index ?? old.options.index,
				citationRevision: options.citationRevision ?? old.options.citationRevision,
			};
			if (old.element && !options.hidden) {
				const element = old.element;
				const next = element.nextSibling;
				const replacement = draw(old);
				if (replacement && replacement !== element) insertRow(old, replacement, next, true);
			}
			if (!!hidden !== !!options.hidden) {
				visibleRows += options.hidden ? -1 : 1;
				old.height = options.hidden ? 1 : ESTIMATED_HEIGHT;
				if (!dirty) index.setHeight(old.index, old.height);
				queue();
			}
			return;
		}
		const row = { key, render, options, index: rows.length, height: options.hidden ? 1 : ESTIMATED_HEIGHT };
		keys.set(key, row);
		if (!options.hidden) visibleRows++;
		const next = before && keys.get(before);
		if (batch) batch.push(row);
		else if (next) {
			rows.splice(dirty ? rows.indexOf(next) : next.index, 0, row);
			dirty = true;
		} else {
			rows.push(row);
			if (tail.size) tail.set(row, "append");
			if (!dirty) index.append(row.height);
		}
		queue();
		if (typeof __PILOT_DESKTOP_TEST__ !== "undefined" && __PILOT_DESKTOP_TEST__) {
			(window as Window & { __pilotTranscriptRowApplied?: (key: string) => void }).__pilotTranscriptRowApplied?.(key);
		}
	}

	function insertBatchBefore(before: string, entries: Iterable<[string, { render: RowRender; options: TranscriptRowOptions }]>): void {
		const next = keys.get(before);
		if (!next) {
			for (const [key, { render, options }] of entries) set(key, render, options);
			return;
		}
		const slot = dirty ? rows.indexOf(next) : next.index;
		const added: Row[] = [];
		for (const [key, { render, options }] of entries) set(key, render, options, undefined, added);
		if (!added.length) return;
		const end = rows.length;
		rows.length += added.length;
		rows.copyWithin(slot + added.length, slot, end);
		for (let i = 0; i < added.length; i++) rows[slot + i] = added[i];
		dirty = true;
	}

	function unmount(row: Row): void {
		const el = row.element;
		if (!el) return;
		row.ui = captureRowUiState(el, row.ui);
		observer.unobserve(el);
		row.options.unmount?.(el);
		el.remove();
		row.element = undefined;
		mountedRows.delete(row);
	}

	function draw(row: Row): HTMLElement | undefined {
		const old = row.element;
		const el = withCitationScope(row.citationOwner ?? row, () => row.render(old));
		if (el === old) return el;
		unmount(row);
		if (!el) return;
		row.element = el;
		el.dataset.rowKey = row.key;
		mountedRows.add(row);
		observer.observe(el);
		return el;
	}

	function insertRow(row: Row, el: HTMLElement, before: Node | null, newlyMounted: boolean): void {
		if (!newlyMounted) row.ui = captureRowUiState(el, row.ui);
		host.insertBefore(el, before);
		restoreRowUiState(el, row.ui);
		if (newlyMounted) onMount(el);
	}

	function remove(key: string): void {
		const row = keys.get(key);
		if (!row) return;
		if (!row.options.hidden) visibleRows--;
		if (anchor?.row === row) {
			const next = rows[(dirty ? rows.indexOf(row) : row.index) + 1];
			anchor = next ? { row: next, offset: anchor.offset - row.height } : undefined;
		}
		keys.delete(key);
		tail.delete(row);
		unmount(row);
		rows.splice(dirty ? rows.indexOf(row) : row.index, 1);
		dirty = true;
		queue();
	}

	function moveBefore(key: string, before?: string): void {
		const row = keys.get(key);
		const next = before === undefined ? undefined : keys.get(before);
		if (!row || before !== undefined && !next || row === next) return;
		const from = rows.indexOf(row);
		const to = next ? rows.indexOf(next) : rows.length;
		if (from + 1 === to) return;
		rows.splice(from, 1);
		rows.splice(from < to ? to - 1 : to, 0, row);
		dirty = true;
		queue();
	}

	function promote(key: string): void {
		const row = keys.get(key);
		if (!row || row.options.hidden) return;
		if (!tail.size && rows.at(-1) === row) return;
		tail.delete(row);
		tail.set(row, "promote");
		queue();
	}

	function applyPromotions(range: Range | undefined): boolean {
		if (!tail.size) return false;
		let ready: Map<Row, "promote" | "append"> | undefined;
		let first = rows.length;
		for (const [row, kind] of tail) {
			if (kind === "promote" && row.element && (row.element.contains(document.activeElement) || range?.intersectsNode(row.element))) continue;
			tail.delete(row);
			(ready ??= new Map()).set(row, kind);
			first = Math.min(first, dirty ? rows.indexOf(row) : row.index);
		}
		if (!ready) return false;
		if (first === rows.length - ready.size) {
			let slot = first;
			let unchanged = true;
			for (const row of ready.keys()) if (rows[slot++] !== row) { unchanged = false; break; }
			if (unchanged) return false;
		}
		// If the paused anchor itself moves, keep the surrounding content on screen.
		if (!following() && anchor && ready.get(anchor.row) === "promote") {
			const from = dirty ? rows.indexOf(anchor.row) : anchor.row.index;
			let offset = anchor.offset;
			for (let i = from + 1; i < rows.length; i++) {
				offset -= rows[i - 1].height;
				const row = rows[i];
				if (!row.options.hidden && ready.get(row) !== "promote") { anchor = { row, offset }; break; }
			}
			if (anchor.row === rows[from]) {
				offset = anchor.offset;
				for (let i = from - 1; i >= 0; i--) {
					const row = rows[i];
					offset += row.height;
					if (!row.options.hidden && ready.get(row) !== "promote") { anchor = { row, offset }; break; }
				}
			}
		}
		let slot = first;
		for (let i = first; i < rows.length; i++) if (!ready.has(rows[i])) rows[slot++] = rows[i];
		for (const [row, kind] of ready) {
			if (kind === "promote") row.promoted = true;
			rows[slot++] = row;
		}
		// Hot streams usually swap a handful of tail rows. Leave the history index intact.
		if (!dirty && rows.length - first <= 64) {
			for (let i = first; i < rows.length; i++) {
				const row = rows[i];
				row.index = i;
				index.setHeight(i, row.height);
			}
		} else dirty = true;
		return true;
	}

	function rowFor(node: Node | null | undefined): Row | undefined {
		const el = node instanceof Element ? node : node?.parentElement;
		const row = el?.closest<HTMLElement>("[data-row-key]");
		return row?.parentNode === host ? keys.get(row.dataset.rowKey!) : undefined;
	}

	function nextGap(label: string, height: number, live: Set<string>): HTMLElement | undefined {
		if (height <= 0) return;
		live.add(label);
		let gap = gaps.get(label);
		if (!gap) {
			gap = document.createElement("div");
			gap.className = "transcript-gap";
			gap.setAttribute("aria-hidden", "true");
			gaps.set(label, gap);
		}
		gap.style.height = `${height}px`;
		return gap;
	}

	function refresh(target?: Row): void {
		const selection = getSelection();
		const selected = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : undefined;
		const promoted = applyPromotions(selected);
		rebuild();
		const followTail = !target && visibleRows > 0 && following();
		const height = host.clientHeight;
		const max = Math.max(0, index.totalHeight - height);
		const top = target ? index.offsetAt(target.index) : followTail ? max : anchor ? index.offsetAt(anchor.row.index) + anchor.offset : base + host.scrollTop - origin();
		const geometry = index.scrollGeometry(Math.min(max, top), height, base);
		base = geometry.base;
		// At the live tail, off-screen history cannot enter the viewport without
		// navigation. Avoid building a full history buffer on every live paint.
		const { start, end: last } = index.range(geometry.logicalTop, height, followTail ? FOLLOW_OVERSCAN : undefined);
		const wanted = new Set<Row>(rows.slice(start, last));
		if (target) wanted.add(target);
		const focused = document.activeElement;
		const focusedRow = rowFor(focused);
		for (const pinned of [focusedRow, rowFor(selection?.anchorNode), rowFor(selection?.focusNode)]) if (pinned) wanted.add(pinned);
		selectionPinned = false;
		// A native range can span virtual gaps. Retain the mounted rows it covers,
		// but never build DOM for intervening history only because it is selected.
		for (const row of mountedRows) {
			if (wanted.has(row) && (!row.options.hidden || row === focusedRow)) continue;
			if (row.element && selected?.intersectsNode(row.element)) {
				selectionPinned = true;
				wanted.add(row);
			} else unmount(row);
		}
		const nodes: HTMLElement[] = [];
		const live = new Set<string>();
		const physicalEnd = base + geometry.height;
		let lastOffset = base;
		for (const row of [...wanted].sort((a, b) => a.index - b.index)) {
			if (row.options.hidden && !row.element) continue;
			const el = row.element ?? draw(row);
			if (!el) continue;
			const outsideBand = index.offsetAt(row.index + 1) <= base || index.offsetAt(row.index) >= physicalEnd;
			el.classList.toggle("transcript-pinned", outsideBand);
			if (outsideBand) { nodes.push(el); continue; }
			const offset = Math.max(base, Math.min(physicalEnd, index.offsetAt(row.index)));
			const gap = nextGap(row.key, offset - lastOffset, live);
			if (gap) nodes.push(gap);
			nodes.push(el);
			lastOffset = Math.max(lastOffset, Math.min(physicalEnd, index.offsetAt(row.index + 1)));
		}
		const tail = nextGap("", physicalEnd - lastOffset, live);
		if (tail) nodes.push(tail);
		for (const [label, gap] of gaps) if (!live.has(label)) { gap.remove(); gaps.delete(label); }
		let next: Node = end;
		for (let i = nodes.length - 1; i >= 0; i--) {
			const node = nodes[i];
			if (node.nextSibling !== next) {
				const key = node.dataset.rowKey;
				const row = key === undefined ? undefined : keys.get(key);
				const newlyMounted = node.parentNode !== host;
				// Chromium can lose a flex container's child layout after repeated atomic moves.
				// Reserve them for rows where detaching would disturb focus or selection.
				if (!newlyMounted && row && typeof host.moveBefore === "function" &&
					(node.contains(focused) || selected?.intersectsNode(node))) {
					host.moveBefore(node, next);
				} else if (row) insertRow(row, node, next, newlyMounted);
				else host.insertBefore(node, next);
			}
			next = node;
		}
		if (followTail) host.scrollTop = host.scrollHeight;
		else if (visibleRows > 0) {
			const anchoredElement = anchor?.row.element;
			if (!target && anchor && anchoredElement && !anchoredElement.classList.contains("transcript-pinned")) {
				const viewportTop = host.getBoundingClientRect().top + host.clientTop;
				host.scrollTop += rowBounds(anchoredElement).top - viewportTop + anchor.offset;
			} else host.scrollTop = geometry.top + origin() + (base === 0 ? Math.min(0, top) : 0);
		}
		appliedTop = host.scrollTop;
		const limit = host.scrollHeight - host.clientHeight;
		extentChanged = limit !== appliedLimit;
		appliedLimit = limit;
		if (!following() && target) anchor = { row: target, offset: 0 };
		if (promoted) onPromotion();
	}

	function onScroll(): number {
		// Reading onboarding content is native scrolling, not pausing Follow.
		if (!visibleRows) return 0;
		const top = host.scrollTop;
		const delta = top - appliedTop;
		if (Math.abs(delta) < 1) return 0;
		const limit = host.scrollHeight - host.clientHeight;
		const manual = pointerId !== undefined || performance.now() < scrollIntentUntil;
		const wasFollowing = following();
		if (wasFollowing && manual && delta < 0 && limit - top > 1) pause();
		if (!following()) rememberTop();
		queue();
		return manual || !wasFollowing && !extentChanged && limit === appliedLimit ? delta : 0;
	}

	function rememberTop(): void {
		const viewportTop = host.getBoundingClientRect().top + host.clientTop;
		for (const element of host.children) {
			if (!(element instanceof HTMLElement) || element.classList.contains("transcript-pinned") || !element.dataset.rowKey) continue;
			const bounds = rowBounds(element);
			if (bounds.bottom <= viewportTop) continue;
			if (bounds.top <= viewportTop || (base === 0 && host.scrollTop <= origin())) {
				const row = keys.get(element.dataset.rowKey);
				if (row) { anchor = { row, offset: viewportTop - bounds.top }; return; }
			}
			break;
		}
		rebuild();
		const top = base + host.scrollTop - origin();
		const i = index.rowAt(top);
		if (i >= 0) anchor = { row: rows[i], offset: top - index.offsetAt(i) };
	}

	function reveal(key: string, offset?: number): HTMLElement | undefined {
		const row = keys.get(key);
		if (!row || row.options.hidden) return;
		// Deliberate row reveals can update appliedTop before the scroll listener runs.
		if (offset === undefined) onNavigate?.();
		if (row.element && offset === undefined && !row.element.classList.contains("transcript-pinned")) return row.element;
		if (!row.element && !draw(row)) return;
		pause();
		anchor = { row, offset: offset ?? 0 };
		refresh();
		if (anchor?.row === row && row.element && !row.element.classList.contains("transcript-pinned")) {
			const viewportTop = host.getBoundingClientRect().top + host.clientTop;
			anchor = { row, offset: viewportTop - rowBounds(row.element).top };
		}
		return row.element;
	}

	function jumpToEdge(edge: "start" | "latest"): void {
		const row = edge === "start" ? rows.find(row => !row.options.hidden) : rows.findLast(row => !row.options.hidden);
		if (!row) return;
		if (edge === "start") {
			pause();
			anchor = { row, offset: -origin() };
			refresh();
		} else {
			refresh(row);
			host.scrollTop = host.scrollHeight;
			appliedTop = host.scrollTop;
			rememberTop();
		}
	}

	/** Logical distances, also valid when the physical scrollbar has rebased. */
	function pagingViewport() {
		rebuild();
		const height = host.clientHeight;
		const top = following() ? Math.max(0, index.totalHeight - height) : Math.max(0, base + host.scrollTop - origin());
		return {
			top, height, end: index.totalHeight,
			position(key: string) {
				const row = keys.get(key);
				return row && index.offsetAt(row.index);
			},
		};
	}

	function onKey(event: KeyboardEvent): void {
		const key = event.key;
		if (key === "ArrowUp" || key === "ArrowDown" || key === "PageUp" || key === "PageDown" || key === "Home" || key === "End" || key === " ") noteScrollIntent();
		if (event.altKey || event.ctrlKey || event.metaKey || key !== "Tab") return;
		const focused = document.activeElement;
		const row = rowFor(focused);
		if (!row?.element) return;
		const direction = event.shiftKey ? -1 : 1;
		rebuild();
		const controls = (node: HTMLElement) => [node, ...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.matches(FOCUSABLE) && el.checkVisibility());
		const current = controls(row.element);
		if (focused !== (direction < 0 ? current[0] : current.at(-1))) return;
		for (let i = row.index + direction; i >= 0 && i < rows.length; i += direction) {
			const destination = rows[i];
			if (destination.element && controls(destination.element).length) return;
			if (destination.element) continue;
			const el = reveal(destination.key);
			const candidates = el && controls(el);
			const next = candidates && (direction < 0 ? candidates.at(-1) : candidates[0]);
			if (next) {
				event.preventDefault();
				// VS Code Elements reflect their tab stop after connection. Resolve the
				// current node at paint, since a measurement can move the window first.
				requestAnimationFrame(() => {
					if (document.activeElement !== focused || !destination.element) return;
					const current = controls(destination.element);
					(direction < 0 ? current.at(-1) : current[0])?.focus();
				});
				return;
			}
		}
	}

	function clear(): void {
		for (const row of mountedRows) unmount(row);
		for (const gap of gaps.values()) gap.remove();
		gaps.clear();
		rows.length = 0;
		keys.clear();
		tail.clear();
		index.reset([]);
		dirty = false;
		base = appliedTop = appliedLimit = visibleRows = 0;
		extentChanged = false;
		scrollIntentUntil = 0;
		selectionPinned = false;
		anchor = undefined;
	}

	return { set, remove, reveal, refresh, rememberTop, onScroll, onKey, moveBefore, promote, clear, get size() { return visibleRows; },
		insertBatchBefore,
		jumpToEdge, pagingViewport,
		nextKey(key: string) {
			const row = keys.get(key);
			return row && rows[(dirty ? rows.indexOf(row) : row.index) + 1]?.key;
		},
		get loadedCount() { return rows.length; }, get mountedCount() { return mountedRows.size; },
		get gapCount() { return gaps.size; },
		has: (key: string) => keys.has(key), mounted: (key: string) => keys.get(key)?.element,
		messageIndex: (key: string) => keys.get(key)?.options.index,
		withMountedCitationScope(key: string, scan: (el: HTMLElement) => void): void {
			const row = keys.get(key);
			const el = row?.element;
			if (row && el) withCitationScope(row.citationOwner ?? row, () => scan(el));
		},
		readerAnchor: () => following() || !anchor ? undefined : { key: anchor.row.key, offset: anchor.offset, pageAnchor: anchor.row.options.pageAnchor },
		*entries(reverse = false) {
			for (let i = reverse ? rows.length - 1 : 0; i >= 0 && i < rows.length; i += reverse ? -1 : 1) {
				const { key, options, promoted } = rows[i];
				yield { key, ...options, promoted };
			}
		},
	};
}
