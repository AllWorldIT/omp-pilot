// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Transcript find bar (Ctrl/Cmd+F): highlights mounted text and navigates to retained rows by key.
import { h, rec, str } from "../../dom";
import type { VscodeButton, VscodeTextfield } from "../../controls";
import { ircCustomType, parentIrcRecord } from "../../../shared/irc";
import { splitContext } from "../../../shared/mentions";
import { PLAN_PROMPT_PREFIX } from "../../../shared/permissions";
import { toolCommandChanges, toolCommandLabel, toolCommandSummary } from "../../../shared/tool-command-notice";
import { isHostTranscriptType } from "../../../shared/transcript-output";
import { markdownSearchText } from "./content-blocks";
import { pendingDiffSearch } from "./diffview";
import { createFindMatcher, findTextRuns, type FindMatcher } from "./find-text";
import { assistantFailureText, contentText, retainedThinkingSummaryLines } from "./received-text";

/** Highlighting stops here; the count still says how many were found. */
const MAX_MARKS = 5000;

/** Non-overlapping [start, end) ranges of `query` in `text` (smart case). */
export function findRanges(text: string, query: string): Array<[number, number]> {
	return Array.from(createFindMatcher(query).ranges(text));
}

/** Project text from supported visible message fields, never from raw evidence or transport metadata. */
export function messageSearchText(message: unknown): string {
	const m = rec(message);
	if (!m || m.display === false || m.customType === "async-result" || m.role === "toolResult" || m.role === "sideQuestion") return "";
	const body = () => contentText(m.content);
	const parent = parentIrcRecord(m);
	const irc = ircCustomType(m);
	if (parent || irc) {
		const details = rec(parent ? m.parentIrc : m.details);
		const received = parent?.body ?? (irc === "irc:incoming" ? details?.message : details?.body);
		return [str(details?.from), str(details?.to), typeof received === "string" ? received : body()].filter(Boolean).join("\n");
	}
	if (m.role === "user") {
		const content = body();
		const planned = content.startsWith(PLAN_PROMPT_PREFIX);
		const { text } = splitContext(planned ? content.slice(PLAN_PROMPT_PREFIX.length) : content);
		const queued = /^\[Task (\d+)\/(\d+) from the queue\] /.exec(text);
		return queued ? `Queued task ${queued[1]}/${queued[2]}\n${markdownSearchText(text.slice(queued[0].length).replace(/\n\nWork through this task completely[\s\S]*$/, ""))}` : markdownSearchText(text);
	}
	if (m.role === "assistant") {
		const parts: string[] = [];
		if (typeof m.content === "string") parts.push(markdownSearchText(m.content));
		else for (const raw of Array.isArray(m.content) ? m.content : [m.content]) {
			const block = rec(raw);
			if (block?.type === "text") parts.push(markdownSearchText(str(block.text)));
			else if (block?.type === "thinking") {
				const text = str(block.thinking);
				if (block.narration === true) parts.push(markdownSearchText(text));
				else if (block.summary === true) parts.push(...retainedThinkingSummaryLines(text));
				else if (text.trim()) parts.push(markdownSearchText(text));
			}
		}
		if (m.stopReason === "error") parts.push(assistantFailureText(m));
		if (m.stopReason === "aborted") parts.push("Interrupted");
		return parts.join("\n");
	}
	if (m.role === "bashExecution") return [str(m.command), str(m.output)].join("\n");
	if (m.role === "commandOutput") return str(m.text);
	if (m.role === "notice") {
		const changes = toolCommandChanges(m);
		return changes ? [toolCommandSummary(changes), ...changes.added.map(toolCommandLabel), ...changes.removed.map(toolCommandLabel)].join("\n") : str(m.message) || body() || str(m.summary) || str(m.output);
	}
	if (m.role === "custom") {
		const record = rec(m.record);
		if (m.customType === "pilot-voice") {
			const turns = Array.isArray(record?.turns) ? record.turns : [];
			return ["Voice conversation", str(record?.status), str(record?.error), ...turns.map(turn => str(rec(turn)?.text))].join("\n");
		}
		if (m.customType === "pilot-question") return ["Extension question", str(record?.title), str(record?.status), str(record?.error)].join("\n");
		if (isHostTranscriptType(m.customType) || m.customType === "thinking_level_changed") return body();
		if (m.customType === "advisor") {
			const notes = rec(m.details)?.notes;
			const text = Array.isArray(notes) ? notes.flatMap(raw => {
				const note = rec(raw);
				const words = str(note?.note);
				return words.trim() ? [str(note?.severity), str(note?.advisor), words] : [];
			}).join("\n") : "";
		return `Advisor\n${text || body()}`;
		}
		if (m.customType === "async-notify") {
			const reports = rec(m.details)?.reports;
			const text = Array.isArray(reports) ? reports.flatMap(raw => {
				const report = rec(raw);
				const id = str(report?.id);
				if (!id || (report?.type !== "bash" && report?.type !== "service") || !Array.isArray(report.lines) || !report.lines.every(line => typeof line === "string")) return [];
				return [[id, str(report.pattern), ...report.lines].join("\n")];
			}) : [];
		return text.length ? text.join("\n") : body();
		}
	}
	// Generic note cards show known text blocks, never their structured evidence.
	const text = Array.isArray(m.content) ? body() : body() || str(m.summary) || str(m.output);
	return [m.role === "compactionSummary" ? "Context compacted" : m.role === "branchSummary" ? "Branch summary" : str(m.customType) || str(m.role), text].filter(Boolean).join("\n");
}

type HistoryDirection = "earlier" | "later";

export interface FindSearchEntry {
	key: string;
	text: string | (() => string);
	/** Unpaged rows aren't navigable until the user asks to show them. */
	unloaded?: { direction: HistoryDirection; kind: "target" | "page" };
}

export interface FindHooks {
	/** Yield unique row keys newest first, computing text without mounting offscreen rows. */
	source(signal: AbortSignal, query: string): Iterable<FindSearchEntry> | AsyncIterable<FindSearchEntry>;
	/** Mount the keyed row. A direction is supplied only for unloaded history. */
	reveal(key: string, signal: AbortSignal, direction?: HistoryDirection): HTMLElement | void | Promise<HTMLElement | void>;
	/** Load just the nearest page when the first earlier match is further back. */
	showEarlier?(signal: AbortSignal): boolean | Promise<boolean>;
	/** Restore focus when the bar closes. */
	onClose(opener: HTMLElement | undefined): void;
	/** Invalidate older reader work at user intent, before any async Find result. */
	onIntent?(): void;
	/** Record an app-driven change to the viewport without resuming follow. */
	onNavigate(): void;
	/** Materialize only matching retained evidence before scanning rendered text. */
	prepareSearch?(query: string, row: HTMLElement, filter: (details: HTMLDetailsElement) => boolean): void;
}

interface MatchPosition {
	key: string;
	occurrence: number;
}

interface FindHit extends MatchPosition {
	marks: HTMLElement[];
	range?: Range;
}

interface MountedFindRow {
	element: HTMLElement;
	count: number;
	hits: Map<number, FindHit>;
	pending?: Array<{ start: number; end: number; expand(): void }>;
}

interface HitPart {
	node: Text;
	start: number;
	end: number;
}

interface FindRowMatch {
	key: string;
	count: number;
}

interface KeyedSearch {
	query: string;
	matcher: FindMatcher;
	controller: AbortController;
	navigation?: AbortController;
	preferred?: MatchPosition;
	history?: NonNullable<FindSearchEntry["unloaded"]> & { key: string };
	loadingHistory?: boolean;
	refreshPending?: boolean;
	matches?: FindRowMatch[];
	row: number;
	occurrence: number;
	rank: number;
	total: number;
	partial: boolean;
	pendingSteps: number;
}

const ROW = "[data-row-key]";
const OMIT_FROM_FIND = [
	".find-bar", ".transcript-activity", ".msg-speaker", ".thinking-summary-prefix", ".thinking-summary-metadata", "script", "style", ".hidden", "[hidden]",
	".block-evidence", ".inert-content-evidence", ".server-tool-evidence", ".async-notify-evidence",
	'.content-block[data-kind="image"] > details', ".ctx > .md", ".record-fallback", ".pilot-question .record-content",
	".tool-input", ".tool-structured", ".tool-dispatch", ".read-original", ".wait-raw-evidence", ".prior-diagnostics", ".sa-result-evidence", ".sa-snapshot-source",
	".diff :is(.ln, .sg)", ".diff > .show-more",
	".tree-context-marker",
].join(", ");
const OMIT_WITH_NESTED_ROWS = `${ROW}, ${OMIT_FROM_FIND}`;
const EARLIER_TOOLTIP = "Render earlier messages so their matches can be shown";
const CURRENT_RANGE = "pilot-find-current";

export class FindBar {
	readonly el: HTMLElement;
	private readonly input: VscodeTextfield;
	private readonly status: HTMLElement;
	private readonly loadBtn: VscodeButton;
	private keyed?: KeyedSearch;
	private opener?: HTMLElement;
	private active?: FindHit;
	private readonly mounted = new Map<string, MountedFindRow>();
	private markCount = 0;
	private timer: number | undefined;

	constructor(
		private readonly root: HTMLElement,
		private readonly hooks: FindHooks,
	) {
		this.input = h("vscode-textfield", { class: "find-input", type: "text", placeholder: "Find in conversation", "aria-label": "Find in conversation", spellcheck: "false" });
		this.status = h("span", { class: "find-status", "aria-live": "polite" });
		this.loadBtn = h("button", { type: "button", class: "mini ghost hidden", title: EARLIER_TOOLTIP, onclick: () => { void this.showHistory(); } }, "Show earlier matches");
		const prev = h("button", { class: "icon-btn", title: "Previous match (Shift+Enter)", "aria-label": "Previous match", onclick: () => this.step(-1) }, "↑");
		const next = h("button", { class: "icon-btn", title: "Next match (Enter)", "aria-label": "Next match", onclick: () => this.step(1) }, "↓");
		const close = h("button", { class: "icon-btn", title: "Close (Escape)", "aria-label": "Close find", onclick: () => this.close() }, "×");
		this.el = h("div", { class: "find-bar hidden", role: "search" }, this.input, this.status, this.loadBtn, prev, next, close);
		this.input.addEventListener("input", () => {
			this.hooks.onIntent?.();
			clearTimeout(this.timer);
			this.cancelKeyed();
			this.clear();
			this.loadBtn.classList.add("hidden");
			this.status.textContent = "";
			this.timer = window.setTimeout(() => { void this.search(false); }, 120);
		});
		this.input.addEventListener("keydown", e => {
			if (e.key === "Enter" || e.key === "F3") {
				e.preventDefault();
				this.step(e.shiftKey ? -1 : 1);
			}
		});
		this.el.addEventListener("keydown", e => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			this.close();
		});
	}

	get isOpen(): boolean {
		return !this.el.classList.contains("hidden");
	}

	open(opener?: HTMLElement): void {
		if (!this.isOpen) {
			const active = this.root.ownerDocument.activeElement;
			this.opener = opener ?? (active instanceof HTMLElement ? active : undefined);
		}
		this.el.classList.remove("hidden");
		const selected = window.getSelection()?.toString().trim();
		if (selected && !selected.includes("\n") && selected.length < 200) this.input.value = selected;
		void this.input.updateComplete.then(() => {
			if (!this.isOpen || !this.input.isConnected) return;
			this.input.focus({ preventScroll: true });
			this.input.wrappedElement.select();
		});
		void this.search(false);
	}

	close(): void {
		this.interrupt();
		this.clear();
		this.status.textContent = "";
		this.el.classList.add("hidden");
		const opener = this.opener;
		this.opener = undefined;
		this.hooks.onClose(opener);
	}

	/** Re-run the search after the transcript changed, optionally without revealing the match. */
	refresh({ reveal = true } = {}): void {
		if (this.isOpen) void this.search(true, reveal);
	}

	/** Cancel pending history work before a transcript generation is replaced. */
	interrupt(): void {
		clearTimeout(this.timer);
		this.cancelKeyed();
	}

	/** Paint a mounted row (or its settled tool body) without rescanning the source or scrolling. */
	decorateMountedRow(element: HTMLElement, { recheck = false } = {}): void {
		const search = this.keyed;
		const key = element.dataset.rowKey;
		if (!search || key === undefined || !this.root.contains(element)) return;
		for (const [mountedKey, row] of this.mounted) if (!this.root.contains(row.element)) {
			this.clearRow(row);
			this.mounted.delete(mountedKey);
		}
		if (!recheck && this.mounted.get(key)?.element === element) return;
		const selected = search.matches?.[search.row]?.key === key ? search.occurrence
			: !search.matches && search.preferred?.key === key ? search.preferred.occurrence : undefined;
		const row = this.rescanRow(search, element, selected);
		const hit = selected === undefined ? undefined : row.hits.get(selected);
		if (hit) this.activate(hit, false);
	}

	private async showHistory(): Promise<void> {
		const search = this.keyed;
		if (!search || search.loadingHistory) return;
		this.hooks.onIntent?.();
		const history = search.history;
		this.input.focus({ preventScroll: true });
		if (!history) {
			if (search.partial) await this.search(true);
			return;
		}
		const { direction, key } = history;
		const showEarlier = this.hooks.showEarlier;
		const pageOnly = history.kind === "page" && direction === "earlier" && showEarlier;
		search.navigation?.abort();
		const navigation = new AbortController();
		search.navigation = navigation;
		search.loadingHistory = true;
		this.loadBtn.disabled = true;
		this.status.textContent = `Showing ${direction} messages…`;
		const { signal } = navigation;
		try {
			const loaded = pageOnly ? await pageOnly(signal) : await this.hooks.reveal(key, signal, direction);
			if (signal.aborted) return;
			if (!loaded) {
				this.status.textContent = `Unable to show ${direction} messages. Try again.`;
				return;
			}
			search.loadingHistory = false;
			search.navigation = undefined;
			const targetKey = loaded instanceof HTMLElement ? loaded.dataset.rowKey ?? key : key;
			await this.search(true, !pageOnly, pageOnly ? undefined : { key: targetKey, occurrence: 0 });
		} catch (error) {
			if (signal.aborted) return;
			console.error(`Unable to load ${direction} transcript messages`, error);
			this.status.textContent = `Unable to show ${direction} messages. Try again.`;
		} finally {
			if (search.navigation === navigation) {
				search.navigation = undefined;
				search.loadingHistory = false;
				this.loadBtn.disabled = false;
			}
		}
	}

	private step(dir: 1 | -1): void {
		this.hooks.onIntent?.();
		if (!this.keyed || this.keyed.query !== this.input.value) void this.search(false);
		const search = this.keyed;
		if (!search || search.loadingHistory) return;
		if (!search.matches) {
			search.pendingSteps += dir;
			const hits = this.mountedHits();
			if (hits.length) {
				const current = this.active ? hits.indexOf(this.active) : this.firstBelowTop(hits);
				this.activate(hits[(current + dir + hits.length) % hits.length], true);
			}
		} else if (search.matches.length) {
			this.moveKeyed(search, dir);
			void this.selectKeyed(search, true, dir);
		}
	}

	private clear(): void {
		for (const row of this.mounted.values()) this.clearRow(row);
		this.mounted.clear();
	}

	private clearRow(row: MountedFindRow): void {
		if (!row.hits.size) return;
		const parents = new Set<Node>();
		for (const hit of row.hits.values()) this.clearHit(hit, parents);
		row.hits.clear();
		for (const parent of parents) parent.normalize();
	}

	private clearHit(hit: FindHit, parents: Set<Node>): void {
		for (const mark of hit.marks) {
			const parent = mark.parentNode;
			if (!parent) continue;
			const text = mark.firstChild;
			if (text) mark.replaceWith(text);
			else mark.remove();
			parents.add(parent);
		}
		this.markCount -= hit.marks.length;
		if (this.active === hit) this.deactivate();
	}

	private deactivate(): void {
		if (!this.active) return;
		for (const mark of this.active.marks) mark.classList.remove("current");
		if (this.active.range) CSS.highlights.delete(CURRENT_RANGE);
		this.active = undefined;
	}

	private cancelKeyed(): void {
		this.keyed?.controller.abort();
		this.keyed?.navigation?.abort();
		this.keyed = undefined;
	}

	private async search(keepPosition: boolean, reveal = true, requested?: KeyedSearch["preferred"]): Promise<void> {
		clearTimeout(this.timer);
		const hooks = this.hooks;
		const query = this.input.value;
		const old = this.keyed;
		// Rendering the selected row can trigger a passive refresh itself. Selection repaints it.
		if (!reveal && old?.query === query) {
			if (old.navigation) return;
			if (!old.matches) {
				const selected = this.active ?? old.preferred;
				this.repaint(old, selected);
				const hit = selected && this.mounted.get(selected.key)?.hits.get(selected.occurrence);
				if (hit) this.activate(hit, false);
				old.refreshPending = true;
				return;
			}
		}
		const oldMatch = keepPosition && old?.query === query ? old.matches?.[old.row] : undefined;
		const previous = requested ?? (oldMatch ? { key: oldMatch.key, occurrence: old!.occurrence } : keepPosition && old?.query === query ? old.preferred : undefined);
		this.cancelKeyed();
		this.loadBtn.disabled = false;
		this.loadBtn.classList.add("hidden");
		this.loadBtn.title = EARLIER_TOOLTIP;
		this.status.classList.remove("none");
		if (!query) { this.clear(); this.status.textContent = ""; return; }
		const controller = new AbortController();
		const search: KeyedSearch = { query, matcher: createFindMatcher(query), controller, row: 0, occurrence: 0, rank: 0, total: 0, partial: false, pendingSteps: 0 };
		this.keyed = search;
		this.repaint(search, previous);
		const hits = previous ? undefined : this.mountedHits();
		const preferred = previous ?? (hits && hits[this.firstBelowTop(hits)]);
		search.preferred = preferred && { key: preferred.key, occurrence: preferred.occurrence };
		const initialHit = preferred && this.mounted.get(preferred.key)?.hits.get(preferred.occurrence);
		if (initialHit) this.activate(initialHit, reveal);
		this.status.textContent = "Searching conversation…";
		const matches: FindRowMatch[] = [];
		const mountedOnly = new Map<string, number>();
		for (const [key, row] of this.mounted) mountedOnly.set(key, row.count);
		const { signal } = controller;
		try {
			let scanned = 0;
			let deadline = performance.now() + 8;
			for await (const entry of hooks.source(signal, query)) {
				if (signal.aborted) return;
				const mountedCount = mountedOnly.get(entry.key);
				mountedOnly.delete(entry.key);
				const count = mountedCount ?? search.matcher.count(typeof entry.text === "string" ? entry.text : entry.text());
				if (count && entry.unloaded && mountedCount === undefined) {
					search.history = { key: entry.key, ...entry.unloaded };
					break;
				}
				if (count) {
					matches.push({ key: entry.key, count });
					search.total += count;
				}
				// A local iterable can be large; let input and paint run, not just microtasks.
				if (++scanned % 128 === 0 && performance.now() >= deadline) {
					const { promise, resolve } = Promise.withResolvers<void>();
					setTimeout(resolve, 0);
					await promise;
					if (signal.aborted) return;
					deadline = performance.now() + 8;
				}
			}
		} catch (error) {
			if (signal.aborted) return;
			console.error("Unable to search transcript history", error);
			search.partial = true;
		}
		if (signal.aborted) return;
		const history = search.history;
		this.loadBtn.classList.toggle("hidden", !history && !search.partial);
		if (history) {
			const { direction, kind } = history;
			this.loadBtn.textContent = kind === "page" && direction === "earlier" && hooks.showEarlier ? "Show earlier page" : `Show ${direction} matches`;
			if (direction === "later") this.loadBtn.title = "Render later messages so their matches can be shown";
		} else if (search.partial) {
			this.loadBtn.textContent = "Retry search";
			this.loadBtn.title = "Retry searching conversation history";
		}
		matches.reverse();
		for (const [key, count] of mountedOnly) if (count) {
			matches.push({ key, count });
			search.total += count;
		}
		search.matches = matches;
		if (search.preferred) {
			let rank = 0;
			for (let i = 0; i < matches.length; i++) {
				if (matches[i].key === search.preferred.key) {
					search.row = i;
					search.occurrence = Math.min(search.preferred.occurrence, matches[i].count - 1);
					search.rank = rank + search.occurrence;
					break;
				}
				rank += matches[i].count;
			}
		}
		const dir = search.pendingSteps < 0 ? -1 : 1;
		while (matches.length && search.pendingSteps) {
			this.moveKeyed(search, dir);
			search.pendingSteps -= dir;
		}
		const alreadyVisible = this.active?.key === matches[search.row]?.key && this.active?.occurrence === search.occurrence;
		await this.selectKeyed(search, reveal && !alreadyVisible, dir);
		if (!signal.aborted && search.refreshPending) void this.search(true, false);
	}

	private moveKeyed(search: KeyedSearch, dir: 1 | -1): void {
		const matches = search.matches!;
		search.rank = (search.rank + dir + search.total) % search.total;
		search.occurrence += dir;
		if (search.occurrence >= 0 && search.occurrence < matches[search.row].count) return;
		search.row = (search.row + dir + matches.length) % matches.length;
		search.occurrence = dir > 0 ? 0 : matches[search.row].count - 1;
	}

	private async selectKeyed(search: KeyedSearch, reveal: boolean, dir: 1 | -1): Promise<void> {
		search.navigation?.abort();
		const navigation = new AbortController();
		search.navigation = navigation;
		const { signal } = navigation;
		const matches = search.matches!;
		try {
			while (matches.length) {
				const result = matches[search.row];
				const rowStart = search.rank - search.occurrence;
				let element = this.mounted.get(result.key)?.element;
				if (element && !this.root.contains(element)) element = undefined;
				const needsReveal = reveal && (!element || element.classList.contains("transcript-pinned"));
				if (needsReveal) {
					const revealed = await this.hooks.reveal(result.key, signal);
					if (signal.aborted) return;
					element = revealed ?? this.root.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(result.key)}"]`) ?? undefined;
				}
				let row = element ? this.mounted.get(result.key) : undefined;
				const hit = row?.hits.get(search.occurrence);
				const staleHit = hit?.range ? hit.range.collapsed || !element?.contains(hit.range.commonAncestorContainer)
					: hit?.marks.some(mark => !mark.isConnected);
				// A virtual row can mount its shell before reveal waits for its tool body.
				if (element && (needsReveal || row?.element !== element || staleHit)) {
					row = this.rescanRow(search, element, search.occurrence);
				}
				if (row?.count === 0 || (!row && reveal)) {
					// A textual projection can differ from the rendered nodes (e.g. Markdown syntax).
					matches.splice(search.row, 1);
					search.total -= result.count;
					if (!matches.length) break;
					search.row = (search.row + (dir < 0 ? -1 : 0) + matches.length) % matches.length;
					search.occurrence = dir < 0 ? matches[search.row].count - 1 : 0;
					search.rank = (rowStart + (dir < 0 ? -1 : 0) + search.total) % search.total;
					continue;
				}
				if (row) {
					search.total += row.count - result.count;
					result.count = row.count;
				}
				search.occurrence = Math.min(search.occurrence, result.count - 1);
				search.rank = rowStart + search.occurrence;
				let selected = row?.hits.get(search.occurrence);
				if (reveal && element && row && !selected) {
					const pending = row.pending?.find(({ start, end }) => start <= search.occurrence && search.occurrence < end);
					pending?.expand();
					row = this.rescanRow(search, element, search.occurrence);
					selected = row.hits.get(search.occurrence);
				}
				if (selected) this.activate(selected, reveal);
				else this.deactivate();
				this.status.textContent = `${search.rank + 1}/${search.total}${search.partial ? " (search incomplete; try again)" : ""}`;
				return;
			}
			this.status.textContent = search.history ? `Matches in ${search.history.direction} messages` : search.partial ? "Unable to search conversation. Try again." : "No matches";
			this.status.classList.toggle("none", !search.history);
		} catch (error) {
			if (signal.aborted) return;
			console.error("Unable to reveal transcript match", error);
			this.status.textContent = "Unable to reveal match";
		} finally {
			if (search.navigation === navigation) search.navigation = undefined;
		}
	}

	private repaint(search: KeyedSearch, selected?: MatchPosition): void {
		this.clear();
		this.hooks.prepareSearch?.(search.query, this.root, details => !details.closest(OMIT_FROM_FIND));
		for (const element of this.root.querySelectorAll<HTMLElement>(ROW)) {
			const key = element.dataset.rowKey!;
			const row = this.paintRow(search, element, key, key === selected?.key ? selected.occurrence : undefined);
			this.mounted.set(key, row);
		}
	}

	private rescanRow(search: KeyedSearch, element: HTMLElement, selected?: number): MountedFindRow {
		const key = element.dataset.rowKey!;
		const previous = this.mounted.get(key);
		if (previous) {
			this.clearRow(previous);
			this.mounted.delete(key);
		}
		this.hooks.prepareSearch?.(search.query, element, details => !details.closest(OMIT_FROM_FIND));
		const row = this.paintRow(search, element, key, selected);
		this.mounted.set(key, row);
		return row;
	}

	private paintRow(search: KeyedSearch, element: HTMLElement, key: string, selected?: number): MountedFindRow {
		const row: MountedFindRow = { element, count: 0, hits: new Map() };
		if (element.closest(OMIT_FROM_FIND)) return row;
		const { matcher } = search;
		const controls = element.querySelectorAll<HTMLElement>(".diff > .show-more");
		let nextControl = 0;
		const scanPending = (control: HTMLElement) => {
			if (control.closest(ROW) !== element || control.parentElement?.closest(OMIT_FROM_FIND)) return;
			const pending = pendingDiffSearch(control);
			if (!pending) return;
			const count = matcher.count(pending.text);
			if (!count) return;
			const start = row.count;
			row.count += count;
			(row.pending ??= []).push({ start, end: row.count, expand: pending.expand });
		};
		// Keep a slot for a selected occurrence outside the ordinary markup budget.
		let available = Math.max(0, MAX_MARKS - 1 - this.markCount);
		const painted: Array<{ occurrence: number; parts: HitPart[] }> = [];
		let selectedParts: HitPart[] | undefined;
		let oversized: { start: { node: Text; offset: number }; end: { node: Text; offset: number } } | undefined;
		for (const { text, nodes } of findTextRuns(element, OMIT_WITH_NESTED_ROWS)) {
			while (nextControl < controls.length && (controls[nextControl].compareDocumentPosition(nodes[0]) & Node.DOCUMENT_POSITION_FOLLOWING)) scanPending(controls[nextControl++]);
			if (!available && (selected === undefined || selected < row.count)) {
				row.count += matcher.count(text);
				continue;
			}
			let index = 0;
			let offset = 0;
			for (const [start, end] of matcher.ranges(text)) {
				const occurrence = row.count++;
				if (!available && occurrence !== selected) continue;
				while (offset + nodes[index].length <= start) offset += nodes[index++].length;
				let last = index;
				let lastBase = offset;
				while (lastBase + nodes[last].length < end) lastBase += nodes[last++].length;
				const size = last - index + 1;
				if (occurrence === selected && size > MAX_MARKS) {
					// Store endpoints, not thousands of wrappers, for one oversized logical hit.
					oversized = { start: { node: nodes[index], offset: start - offset }, end: { node: nodes[last], offset: end - lastBase } };
				} else if (occurrence === selected || size <= available) {
					const parts: HitPart[] = [];
					for (let at = index, base = offset; at <= last; base += nodes[at++].length) {
						const node = nodes[at];
						parts.push({ node, start: Math.max(0, start - base), end: Math.min(node.length, end - base) });
					}
					if (occurrence === selected) selectedParts = parts;
					else {
						available -= size;
						painted.push({ occurrence, parts });
					}
				}
				index = last;
				offset = lastBase;
			}
		}
		while (nextControl < controls.length) scanPending(controls[nextControl++]);
		let evictedParents: Set<Node> | undefined;
		if (selectedParts && selected !== undefined) {
			let needed = selectedParts.length - available - Number(this.markCount < MAX_MARKS);
			while (needed > 0 && painted.length) needed -= painted.pop()!.parts.length;
			// A multi-node selection can need more than the reserved single slot.
			for (const other of this.mounted.values()) {
				if (needed <= 0) break;
				for (const [occurrence, hit] of other.hits) {
					if (!hit.marks.length) continue;
					this.clearHit(hit, evictedParents ??= new Set());
					other.hits.delete(occurrence);
					needed -= hit.marks.length;
					if (needed <= 0) break;
				}
			}
			const after = painted.findIndex(({ occurrence }) => occurrence > selected);
			painted.splice(after < 0 ? painted.length : after, 0, { occurrence: selected, parts: selectedParts });
		}
		// Wrap from the end so offsets in earlier matches stay valid.
		for (let i = painted.length - 1; i >= 0; i--) {
			const { occurrence, parts } = painted[i];
			const marks = new Array<HTMLElement>(parts.length);
			for (let j = parts.length - 1; j >= 0; j--) {
				const { node, start, end } = parts[j];
				const hit = start === 0 ? node : node.splitText(start);
				if (end - start < hit.length) {
					const tail = hit.splitText(end - start);
					// Adjacent ordinary hits can split the text containing a Range endpoint.
					if (oversized?.start.node === node && oversized.start.offset >= end) {
						oversized.start.node = tail;
						oversized.start.offset -= end;
					}
					if (oversized?.end.node === node && oversized.end.offset >= end) {
						oversized.end.node = tail;
						oversized.end.offset -= end;
					}
				}
				const mark = h("mark", { class: "find-hit" });
				hit.replaceWith(mark);
				mark.append(hit);
				marks[j] = mark;
			}
			this.markCount += marks.length;
			row.hits.set(occurrence, { key, occurrence, marks });
		}
		if (oversized && selected !== undefined) {
			const range = element.ownerDocument.createRange();
			range.setStart(oversized.start.node, oversized.start.offset);
			range.setEnd(oversized.end.node, oversized.end.offset);
			row.hits.set(selected, { key, occurrence: selected, marks: [], range });
		}
		if (evictedParents) for (const parent of evictedParents) parent.normalize();
		return row;
	}

	private mountedHits(): FindHit[] {
		const hits: FindHit[] = [];
		for (const row of this.mounted.values()) for (const hit of row.hits.values()) hits.push(hit);
		return hits.sort((left, right) => {
			const start = left.range?.startContainer ?? left.marks[0];
			const end = right.range?.startContainer ?? right.marks[0];
			return start === end ? 0 : start.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
		});
	}

	/** First match at or below the viewport top, so Find starts where the reader is. */
	private firstBelowTop(hits: FindHit[]): number {
		const top = this.root.getBoundingClientRect().top;
		const i = hits.findIndex(({ marks, range }) => (range?.getClientRects()[0]?.bottom ?? marks[0]?.getBoundingClientRect().bottom ?? -Infinity) >= top);
		return i < 0 ? hits.length - 1 : i;
	}

	private activate(hit: FindHit, reveal: boolean): void {
		if (this.active !== hit) {
			this.deactivate();
			this.active = hit;
			for (const mark of hit.marks) mark.classList.add("current");
			if (hit.range) CSS.highlights.set(CURRENT_RANGE, new Highlight(hit.range));
		}
		if (!reveal) return;
		const first = hit.range?.startContainer ?? hit.marks[0];
		for (let p = first.parentElement; p && p !== this.root; p = p.parentElement) {
			if (!(p instanceof HTMLDetailsElement) || p.open) continue;
			if (p.classList.contains("thinking-summary") && p.firstElementChild?.contains(first)) continue;
			p.open = true;
		}
		if (hit.range) this.revealRangeStart(hit.range);
		else hit.marks[0].scrollIntoView({ block: "center", inline: "nearest" });
		this.hooks.onNavigate();
	}

	/** Scroll the start of an oversized phrase without inserting a layout marker. */
	private revealRangeStart(range: Range): void {
		const point = range.cloneRange();
		const { startContainer: start, startOffset } = point;
		if (start instanceof Text && startOffset < start.length) point.setEnd(start, startOffset + 1);
		else point.collapse(true);
		const viewport = this.root.ownerDocument.scrollingElement;
		for (let pane = start.parentElement; pane; pane = pane.parentElement) {
			const vertical = pane.scrollHeight > pane.clientHeight;
			const horizontal = pane.scrollWidth > pane.clientWidth;
			if (!vertical && !horizontal) continue;
			const hit = point.getBoundingClientRect();
			const bounds = pane === viewport ? undefined : pane.getBoundingClientRect();
			const top = (bounds?.top ?? 0) + pane.clientTop;
			const left = (bounds?.left ?? 0) + pane.clientLeft;
			const right = left + pane.clientWidth;
			pane.scrollBy({
				top: vertical ? hit.top + (hit.height - pane.clientHeight) / 2 - top : 0,
				left: horizontal ? Math.min(hit.left - left, 0) || Math.max(hit.right - right, 0) : 0,
				behavior: "instant",
			});
		}
	}
}
