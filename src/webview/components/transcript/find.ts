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
import { assistantFailureText, contentText, taskThinkingSummaryLines, thinkingSummaryLines } from "./received-text";

/** Highlighting stops here; the count still says how many were found. */
const MAX_MARKS = 5000;

/** Whether the search is case-sensitive: only when the query has an uppercase letter ("smart case"). */
export function caseSensitive(query: string): boolean {
	return query !== query.toLowerCase();
}

/** Non-overlapping [start, end) ranges of `query` in `text` (smart case). */
export function findRanges(text: string, query: string): Array<[number, number]> {
	if (!query) return [];
	const sensitive = caseSensitive(query);
	const hay = sensitive ? text : text.toLowerCase();
	const needle = sensitive ? query : query.toLowerCase();
	const out: Array<[number, number]> = [];
	for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push([i, i + needle.length]);
	return out;
}

/** Project text from supported visible message fields, never from raw evidence or transport metadata. */
export function messageSearchText(message: unknown, taskOwned = false): string {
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
		return queued ? `Queued task ${queued[1]}/${queued[2]}\n${text.slice(queued[0].length).replace(/\n\nWork through this task completely[\s\S]*$/, "")}` : text;
	}
	if (m.role === "assistant") {
		const parts: string[] = [];
		if (typeof m.content === "string") parts.push(m.content);
		else for (const raw of Array.isArray(m.content) ? m.content : [m.content]) {
			const block = rec(raw);
			if (block?.type === "text") parts.push(str(block.text));
			else if (block?.type === "thinking") {
				const text = str(block.thinking);
				if (taskOwned && block.summary === true) parts.push(...taskThinkingSummaryLines(text));
				else {
					const lines = block.summary === true ? thinkingSummaryLines(text) : [];
					if (lines.length) parts.push(...lines);
					else if (text.trim()) parts.push(text);
				}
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

export interface FindSearchEntry {
	key: string;
	text: string | (() => string);
	/** Unpaged rows require the explicit Show earlier action before they are navigable. */
	earlier?: "next-page" | "older-page";
}

export interface FindHooks {
	/** Yield unique row keys newest first, computing text without mounting offscreen rows. */
	source(signal: AbortSignal, query: string): Iterable<FindSearchEntry> | AsyncIterable<FindSearchEntry>;
	/** Mount the row before returning. Mounted rows expose their keys as data-row-key. */
	reveal(key: string, signal: AbortSignal): HTMLElement | void | Promise<HTMLElement | void>;
	/** Load just the nearest page when the first earlier match is further back. */
	showEarlier?(signal: AbortSignal): void | Promise<void>;
	/** Bar closed (focus goes back to the composer). */
	onClose(): void;
	/** Record an app-driven change to the viewport without resuming follow. */
	onNavigate(): void;
	/** Materialize only matching retained evidence before scanning rendered text. */
	prepareSearch?(query: string, row: HTMLElement, filter: (details: HTMLDetailsElement) => boolean): void;
}

interface MountedFindRow {
	element: HTMLElement;
	count: number;
	marks: HTMLElement[];
}

interface FindRowMatch {
	key: string;
	count: number;
}

interface KeyedSearch {
	query: string;
	controller: AbortController;
	navigation?: AbortController;
	mounted: Map<string, MountedFindRow>;
	preferred?: { key: string; occurrence: number };
	earlier?: { key: string; kind: NonNullable<FindSearchEntry["earlier"]> };
	loadingEarlier?: boolean;
	refreshPending?: boolean;
	matches?: FindRowMatch[];
	row: number;
	occurrence: number;
	rank: number;
	total: number;
	partial: boolean;
	pendingSteps: number;
}

function occurrenceCount(text: string, needle: string, sensitive: boolean): number {
	const hay = sensitive ? text : text.toLowerCase();
	let count = 0;
	for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) count++;
	return count;
}

const ROW = "[data-row-key]";
const OMIT_FROM_FIND = [
	".find-bar", ".transcript-activity", ".thinking-summary-title", ".task-thinking-metadata", "script", "style", ".hidden", "[hidden]",
	".block-evidence", ".inert-content-evidence", ".server-tool-evidence", ".async-notify-evidence",
	'.content-block[data-kind="image"] > details', ".ctx > .md", ".record-fallback", ".pilot-question .record-content",
	".tool-input", ".tool-structured", ".tool-dispatch", ".read-original", ".wait-raw-evidence", ".prior-diagnostics", ".sa-result-evidence", ".sa-snapshot-source",
].join(", ");

export class FindBar {
	readonly el: HTMLElement;
	private readonly input: VscodeTextfield;
	private readonly status: HTMLElement;
	private readonly loadBtn: VscodeButton;
	private keyed?: KeyedSearch;
	private active?: HTMLElement;
	private marks: HTMLElement[] = [];
	private timer: number | undefined;

	constructor(
		private readonly root: HTMLElement,
		private readonly hooks: FindHooks,
	) {
		this.input = h("vscode-textfield", { class: "find-input", type: "text", placeholder: "Find in conversation", "aria-label": "Find in conversation", spellcheck: "false" });
		this.status = h("span", { class: "find-status", "aria-live": "polite" });
		this.loadBtn = h("button", { type: "button", class: "mini ghost hidden", title: "Render earlier messages so their matches can be shown", onclick: () => { void this.showEarlier(); } }, "Show earlier matches");
		const prev = h("button", { class: "icon-btn", title: "Previous match (Shift+Enter)", "aria-label": "Previous match", onclick: () => this.step(-1) }, "↑");
		const next = h("button", { class: "icon-btn", title: "Next match (Enter)", "aria-label": "Next match", onclick: () => this.step(1) }, "↓");
		const close = h("button", { class: "icon-btn", title: "Close (Escape)", "aria-label": "Close find", onclick: () => this.close() }, "×");
		this.el = h("div", { class: "find-bar hidden", role: "search" }, this.input, this.status, this.loadBtn, prev, next, close);
		this.input.addEventListener("input", () => {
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
			} else if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				this.close();
			}
		});
	}

	get isOpen(): boolean {
		return !this.el.classList.contains("hidden");
	}

	open(): void {
		this.el.classList.remove("hidden");
		const selected = window.getSelection()?.toString().trim();
		if (selected && !selected.includes("\n") && selected.length < 200) this.input.value = selected;
		void this.input.updateComplete.then(() => {
			if (!this.isOpen || !this.input.isConnected) return;
			this.input.focus();
			this.input.wrappedElement.select();
		});
		void this.search(false);
	}

	close(): void {
		clearTimeout(this.timer);
		this.cancelKeyed();
		this.clear();
		this.status.textContent = "";
		this.el.classList.add("hidden");
		this.hooks.onClose();
	}

	/** Re-run the search after the transcript changed, optionally without revealing the match. */
	refresh({ reveal = true } = {}): void {
		if (this.isOpen) void this.search(true, reveal);
	}

	private async showEarlier(): Promise<void> {
		const search = this.keyed;
		const earlier = search?.earlier;
		if (!search || !earlier || search.loadingEarlier) return;
		const hooks = this.hooks;
		search.navigation?.abort();
		const navigation = new AbortController();
		search.navigation = navigation;
		search.loadingEarlier = true;
		this.loadBtn.disabled = true;
		if (!this.marks.length) this.status.textContent = "Showing earlier messages…";
		this.input.focus();
		const { signal } = navigation;
		const targeted = earlier.kind === "next-page" || !hooks.showEarlier;
		try {
			if (targeted) await hooks.reveal(earlier.key, signal);
			else await hooks.showEarlier?.(signal);
			if (signal.aborted) return;
			search.loadingEarlier = false;
			search.navigation = undefined;
			await this.search(true, targeted, targeted ? { key: earlier.key, occurrence: 0 } : undefined);
		} catch (error) {
			if (signal.aborted) return;
			console.error("Unable to load earlier transcript messages", error);
			this.status.textContent = "Unable to show earlier messages";
		} finally {
			if (search.navigation === navigation) {
				search.navigation = undefined;
				search.loadingEarlier = false;
				this.loadBtn.disabled = false;
			}
		}
	}

	private step(dir: 1 | -1): void {
		if (!this.keyed || this.keyed.query !== this.input.value) void this.search(false);
		const search = this.keyed;
		if (!search || search.loadingEarlier) return;
		if (!search.matches) {
			search.pendingSteps += dir;
			if (this.marks.length) {
				const current = this.active ? this.marks.indexOf(this.active) : this.firstBelowTop();
				const mark = this.marks[(current + dir + this.marks.length) % this.marks.length];
				this.activate(mark, true);
			}
		} else if (search.matches.length) {
			this.moveKeyed(search, dir);
			void this.selectKeyed(search, true, dir);
		}
	}

	private clear(): void {
		const parents = new Set<Node>();
		for (const m of this.marks) {
			const parent = m.parentNode;
			if (!parent) continue;
			parent.replaceChild(document.createTextNode(m.textContent ?? ""), m);
			parents.add(parent);
		}
		for (const p of parents) p.normalize();
		this.marks = [];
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
				const key = this.active?.closest<HTMLElement>(ROW)?.dataset.rowKey;
				const marks = key === undefined ? undefined : old.mounted.get(key)?.marks;
				const occurrence = this.active && marks ? marks.indexOf(this.active) : -1;
				old.mounted = this.repaintKeyed(query);
				const mark = key === undefined ? undefined : old.mounted.get(key)?.marks[occurrence];
				if (mark) this.activate(mark, false);
				old.refreshPending = true;
				return;
			}
		}
		const oldMatch = keepPosition && old?.query === query ? old.matches?.[old.row] : undefined;
		const previous = requested ?? (oldMatch ? { key: oldMatch.key, occurrence: old!.occurrence } : keepPosition && old?.query === query ? old.preferred : undefined);
		this.cancelKeyed();
		this.loadBtn.disabled = false;
		this.loadBtn.classList.add("hidden");
		this.status.classList.remove("none");
		if (!query) { this.clear(); this.status.textContent = ""; return; }
		const mounted = this.repaintKeyed(query);
		const first = this.marks[this.firstBelowTop()];
		const initialKey = first?.closest<HTMLElement>(ROW)?.dataset.rowKey;
		const preferred = previous ?? (initialKey === undefined ? undefined : { key: initialKey, occurrence: mounted.get(initialKey)!.marks.indexOf(first) });
		const initialMark = preferred && mounted.get(preferred.key)?.marks[preferred.occurrence];
		if (initialMark) this.activate(initialMark, reveal);
		const controller = new AbortController();
		const search: KeyedSearch = { query, controller, mounted, preferred, row: 0, occurrence: 0, rank: 0, total: 0, partial: false, pendingSteps: 0 };
		this.keyed = search;
		this.status.textContent = "Searching earlier messages…";
		const matches: FindRowMatch[] = [];
		const mountedOnly = new Map(mounted);
		const sensitive = caseSensitive(query);
		const needle = sensitive ? query : query.toLowerCase();
		const { signal } = controller;
		try {
			let scanned = 0;
			let deadline = performance.now() + 8;
			for await (const entry of hooks.source(signal, query)) {
				if (signal.aborted) return;
				const row = mountedOnly.get(entry.key);
				mountedOnly.delete(entry.key);
				const count = row?.count ?? occurrenceCount(typeof entry.text === "string" ? entry.text : entry.text(), needle, sensitive);
				if (count && entry.earlier && !row) {
					// Newest first: no more loaded rows precede the nearest match in unpaged history.
					search.earlier = { key: entry.key, kind: entry.earlier };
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
			console.error("Unable to search earlier transcript messages", error);
			search.partial = true;
		}
		if (signal.aborted) return;
		this.loadBtn.classList.toggle("hidden", !search.earlier);
		this.loadBtn.textContent = search.earlier?.kind === "older-page" && hooks.showEarlier ? "Show earlier page" : "Show earlier matches";
		matches.reverse();
		for (const [key, row] of mountedOnly) if (row.count) {
			matches.push({ key, count: row.count });
			search.total += row.count;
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
		const alreadyVisible = this.active && search.mounted.get(matches[search.row]?.key)?.marks[search.occurrence] === this.active;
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
				let row = search.mounted.get(result.key);
				if (!row?.element.isConnected || row.marks.some(mark => !mark.isConnected)) {
					if (reveal && !row?.element.isConnected) {
						await this.hooks.reveal(result.key, signal);
						if (signal.aborted) return;
					}
					search.mounted = this.repaintKeyed(search.query);
					row = search.mounted.get(result.key);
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
				const mark = row?.marks[search.occurrence];
				if (mark) this.activate(mark, reveal);
				else {
					this.active?.classList.remove("current");
					this.active = undefined;
				}
				this.status.textContent = `${search.rank + 1}/${search.total}${search.partial ? " (earlier search failed)" : ""}`;
				return;
			}
			this.status.textContent = search.earlier ? "Matches in earlier messages" : search.partial ? "Unable to search earlier messages" : "No matches";
			this.status.classList.toggle("none", !search.earlier);
		} catch (error) {
			if (signal.aborted) return;
			console.error("Unable to reveal transcript match", error);
			this.status.textContent = "Unable to reveal match";
		} finally {
			if (search.navigation === navigation) search.navigation = undefined;
		}
	}

	/** This is the only DOM search: the source supplies all unmounted text. */
	private repaintKeyed(query: string): Map<string, MountedFindRow> {
		this.clear();
		const mounted = new Map<string, MountedFindRow>();
		for (const element of this.root.querySelectorAll<HTMLElement>(ROW)) {
			mounted.set(element.dataset.rowKey!, { element, count: 0, marks: [] });
		}
		this.hooks.prepareSearch?.(query, this.root, details => !details.closest(OMIT_FROM_FIND));
		const walker = document.createTreeWalker(this.root, NodeFilter.SHOW_TEXT, {
			acceptNode: n => n.parentElement?.closest(OMIT_FROM_FIND) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
		});
		const nodes: Text[] = [];
		for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n instanceof Text) nodes.push(n);
		for (const node of nodes) {
			const key = node.parentElement?.closest<HTMLElement>(ROW)?.dataset.rowKey;
			const row = key === undefined ? undefined : mounted.get(key);
			if (!row) continue;
			const ranges = findRanges(node.data, query);
			row.count += ranges.length;
			const count = Math.min(ranges.length, MAX_MARKS - this.marks.length);
			if (!count) continue;
			const created = new Array<HTMLElement>(count);
			// Wrap from the end so earlier offsets stay valid.
			for (let i = count - 1; i >= 0; i--) {
				const [start, end] = ranges[i];
				const hit = node.splitText(start);
				hit.splitText(end - start);
				const mark = h("mark", { class: "find-hit" }, hit.data);
				hit.replaceWith(mark);
				created[i] = mark;
			}
			this.marks.push(...created);
			row.marks.push(...created);
		}
		return mounted;
	}

	/** First match at or below the top of the viewport, so a new search starts where the reader is. */
	private firstBelowTop(): number {
		const top = this.root.getBoundingClientRect().top;
		const i = this.marks.findIndex(m => m.getBoundingClientRect().bottom >= top);
		return i < 0 ? this.marks.length - 1 : i;
	}

	private activate(mark: HTMLElement, reveal: boolean): void {
		this.active?.classList.remove("current");
		this.active = mark;
		mark.classList.add("current");
		if (!reveal) return;
		for (let p = mark.parentElement; p && p !== this.root; p = p.parentElement) {
			if (!(p instanceof HTMLDetailsElement) || p.open) continue;
			if (p.classList.contains("task-thinking-summary") && p.firstElementChild?.contains(mark)) continue;
			p.open = true;
		}
		mark.scrollIntoView({ block: "center" });
		this.hooks.onNavigate();
	}
}
