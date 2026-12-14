// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { type FileDiff, INLINE_DIFF_TEXT_LIMIT, inlineDiffTexts } from "../../../shared/diff";
import { finishScaleTiming, getScaleWork, startScaleTiming } from "../../../shared/scale-stats";
import { editPreviewBatch, effectiveTool, mergeEditPreview, type EffectiveTool, type SubagentPlacement } from "../../../shared/subagent-transcript";
import { mergeToolResult, sameReceived as sameValue, type DiagnosticHistory } from "../../../shared/tool-result";
import { equivalentEvalOutput, outputAvailability, projectEvalOutput, projectWaitOutput, waitPollIdentity, type OutputAvailability, type WaitOutputPart } from "../../../shared/transcript-presentation";
import { diffSearchText, renderFileDiff } from "./diffview";
import { numberedEditDiff, proposedFiles, rawEditDiff, renderProposedFiles } from "./edit-preview";
import { cardIcon, copyButton, h, icon, post, rec, setCardIconState, str, type CardIconTone } from "../../dom";
import { languageFor } from "../../highlight";
import { fileLink, linkify } from "../../links";
import { readSearchProjection, renderReadView } from "./read-view";
import { directOutboundPayload, directWriteTarget, outboundSearchText, renderOutbound, retainToolReplies, type DirectWriteTarget } from "./tool-outbound";
import { renderToolPresentation, toolPresentationSearchText, waitSummary, type TaskAssignment } from "./tool-presentations";
import { formatToolDuration } from "./tool-duration";
import type { SessionState } from "../../session-state";
import type { DiffsByPath, InlineDiffSource, ReadEvidenceSettings, ToolEvidenceSettings } from "../../../shared/webview";
import type { FileChange, OmpFrame, RunningTool } from "../../../shared/protocol";
import type { SubagentIngestion } from "../../subagent-ingestion";
import { retainedPlacement } from "../../subagent-placement";
import { contentText, receivedDataText, setStatusPill, updateOwnedText } from "./received-text";
import { appendContentSearchText, bashCommand, markdownSearchText, renderMarkdownInto, updateEvidence, updatePriorDiagnostics, renderContentInto, outputBlock, toolSourceBlock } from "./content-blocks";
import type { TranscriptRowSink } from "./transcript-rows";

const TOOL_ICONS: Readonly<Record<string, string>> = {
	read: "book", grep: "search", ast_grep: "search", find: "search", search: "search", recall: "search",
	todo: "edit", edit: "edit", ast_edit: "edit", memory_edit: "edit", write: "file-add", glob: "folder-search",
	bash: "terminal", shell: "terminal", terminal: "terminal", task: "agent", agent: "agent",
	web_search: "globe", web: "globe", browser: "globe", fetch: "globe", github: "globe",
	ask: "help", eval: "code", lsp: "code", notebook: "code", computer: "terminal", debug: "bug", security_scan: "search",
	wait: "clock", yield: "clock", goal: "list", checkpoint: "archive", rewind: "undo",
	context_notes: "comment", new_context: "archive", manage_skill: "tool", learn: "book", retain: "archive",
	think: "thought", reflect: "thought", generate_image: "image",
	irc: "comment", irc_send: "comment", irc_inbox: "inbox", workpool: "agent",
	vibe_spawn: "agent", vibe_send: "comment", vibe_wait: "clock", vibe_kill: "agent", vibe_list: "agent",
};

const TOOL_CARDS_PER_FRAME = 8;
const BASH_SOURCE_LABEL = "Code · bash";

function receivedPreview(name: string, current: unknown, update: unknown, completed: boolean, restoring: boolean): unknown {
	if (editPreviewBatch(name, update) || editPreviewBatch(name, current)) return mergeEditPreview(name, current, update);
	// Unversioned retained previews fill a gap but cannot replace terminal evidence.
	if (completed && (!restoring || current !== undefined)) return current;
	const delta = rec(update)?.delta;
	return typeof delta === "string" ? `${typeof current === "string" ? current : ""}${delta}` : update;
}

/** Result envelopes can be enriched by replay or message_end without new displayed evidence. */
export function toolOutputChanged(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): boolean {
	return before !== after && (!sameValue(before?.content, after?.content) || !sameValue(before?.details, after?.details));
}

function genericPreviewContent(preview: unknown): unknown {
	return rec(preview)?.content ?? [{ type: "text", text: receivedDataText(preview) }];
}

function appendDiffSearchText(parts: string[], diff: FileDiff | undefined, patch: string | undefined): void {
	const numbered = diff ?? (patch ? numberedEditDiff(patch) : undefined);
	if (numbered) parts.push(diffSearchText(numbered));
	else if (patch) parts.push(patch);
}

function resultDiagnostics(details: Record<string, unknown> | undefined): string[] {
	return [...new Set([str(details?.error), str(details?.errorMessage), str(details?.abortReason), str(details?.stderr)].filter(Boolean))];
}

function availabilityLabels(availability: OutputAvailability, showRaw: boolean): string[] {
	const labels = availability.facts.map(fact => {
		const value = rec(fact.value);
		switch (fact.kind) {
			case "truncation": return `Upstream partial output${typeof value?.outputLines === "number" && typeof value.totalLines === "number" ? `: ${value.outputLines} of ${value.totalLines} lines` : ""}${str(value?.artifactId) ? ` · Artifact: ${str(value?.artifactId)}${typeof value?.artifactElidedBytes === "number" && value.artifactElidedBytes > 0 ? " (partial capture)" : ""}` : ""}`;
			case "minimized": return `Upstream transformed output${str(value?.filter) ? ` (${str(value?.filter)})` : ""}${str(value?.artifactId) ? ` · Raw capture: ${str(value?.artifactId)}` : ""}`;
			case "artifactError": return `Full output capture unavailable${typeof fact.value === "string" ? `: ${fact.value}` : ""}`;
			case "limits": return `Upstream output limits applied${showRaw ? " — inspect raw evidence for limits and recovery targets" : ""}`;
			case "pagedSource": return "Bounded source page; additional source content may be available";
		}
	});
	if (availability.source) labels.push(`Source (${str(availability.source.type) || "unknown"}): ${str(availability.source.value)}`);
	return labels;
}


function outputLimits(toolName: string, details: Record<string, unknown> | undefined, availability: OutputAvailability) {
	const limits = rec(availability.meta?.limits);
	const columns = rec(limits?.columnTruncated)?.maxColumn;
	const columnCut = typeof columns === "number" && columns > 0;
	// Glob also sets its flat `truncated` flag for a scan timeout. A cap
	// reached at the same time still doesn't prove that more matches were cut.
	const flatCut = details?.truncated === true && (toolName === "read" || toolName === "grep" || toolName === "fetch" ||
		toolName === "glob" && details.timedOut !== true);
	const truncated = availability.facts.some(fact => fact.kind === "truncation") || rec(details?.truncation)?.truncated === true || columnCut || flatCut;
	const bounded = availability.facts.some(fact => fact.kind === "limits") &&
		(!columnCut || ["matchLimit", "resultLimit", "headLimit"].some(key => rec(limits?.[key])));
	const captureFailed = availability.facts.some(fact => fact.kind === "artifactError");
	const partial = availability.facts.some(fact => fact.kind === "pagedSource") || truncated && (bounded || captureFailed);
	return { truncated, partial, bounded, captureFailed };
}

export interface ToolCard {
	id: string;
	name: string;
	args: Record<string, unknown>;
	intent?: string;
	status: "pending" | "running" | "done" | "error";
	result?: { content?: unknown; details?: Record<string, unknown>; dispatchEvidence?: unknown; isError?: boolean };
	transportName: string;
	partial?: { content?: unknown; details?: Record<string, unknown>; dispatchEvidence?: unknown };
	acceptedReplies?: readonly string[];
	missingFinalResult?: boolean;
	preview?: unknown;
	priorOutputs?: unknown[];
	interrupted?: boolean;
	transportArgs?: unknown;
	deviceDispatch?: boolean;
	dispatch?: Record<string, unknown>;
	normalized?: boolean;
	priorDiagnostics?: DiagnosticHistory;
	background?: Record<string, unknown>;
	asyncUpdated?: boolean;
	previewOnly?: boolean;
	child?: boolean;
	live?: string;
	open?: boolean;
	startedAt?: number;
	endedAt?: number;
}

/** DOM owned by the currently mounted transcript row, not by the retained call. */
export interface ToolCardView {
	el: HTMLDetailsElement;
	container: HTMLElement;
	statusEl: HTMLElement;
	summary: HTMLElement;
	badges: HTMLElement;
	readBadges: HTMLElement;
	body: HTMLElement;
	durEl: HTMLElement;
	open: boolean;
	bash?: { code: HTMLElement; block?: HTMLDivElement };
	renderInputs?: unknown[];
}

interface ToolSummaryItem {
	text: string;
	path?: string;
	className?: string;
	code?: "plain" | "bash";
}

function evalLanguage(value: unknown) {
	switch (str(value).toLowerCase()) {
		case "js": case "javascript": return "JavaScript";
		case "py": case "python": return "Python";
	}
}

function toolLanguage(card: ToolCard) {
	if (card.name === "bash") return "Bash";
	if (card.name !== "eval") return;
	const details = card.result?.details;
	const language = str(card.args.language) || str(details?.language);
	if (language) return evalLanguage(language);
	// Result-only history can report the language on each cell instead of the call.
	const cells = Array.isArray(details?.cells) ? details.cells : card.args.cells;
	if (!Array.isArray(cells)) return;
	const first = evalLanguage(rec(cells[0])?.language);
	return first && cells.every(cell => evalLanguage(rec(cell)?.language) === first) ? first : undefined;
}

function updateToolName(element: HTMLElement, name: string, language: string | undefined): void {
	if (element.textContent === name && element.querySelector(".ic")?.getAttribute("aria-label") === language) return;
	element.textContent = name;
	if (!language) return;
	const logo = icon(language.toLowerCase());
	setCardIconState(logo, "neutral", language);
	element.append(logo);
}

export function createToolCards({ session, changesByTool, diffsByTool, inlineDiffSources, requestDiff, getSubagents, getSink, queueScroll, shortPath, absPath, onDiffRowsChanged }: {
	session: SessionState;
	changesByTool: ReadonlyMap<string, FileChange>;
	diffsByTool: ReadonlyMap<string, DiffsByPath>;
	inlineDiffSources: ReadonlyMap<string, InlineDiffSource>;
	requestDiff: (source: InlineDiffSource) => void;
	onDiffRowsChanged: () => void;
	getSubagents: () => {
		ingestion: SubagentIngestion;
		findDelivery: (id: string, envelope: string) => HTMLElement | undefined;
		configureEvidence: (showRaw: boolean) => void;
		taskAssignments: (scopedCallId: string) => readonly TaskAssignment[];
		originalAgentTarget: (id: string) => (() => HTMLElement | undefined) | undefined;
	};
	getSink: () => TranscriptRowSink;
	queueScroll: () => void;
	shortPath: (path: string) => string;
	absPath: (path: string) => string;
}) {
	/** New non-edit tool cards start closed by default. */
	let toolCardsCollapsed = true;
	let readEvidence: ReadEvidenceSettings | undefined;
	let toolEvidence: ToolEvidenceSettings | undefined;

	const cards = new Map<string, ToolCard>();
	const views = new Map<string, ToolCardView>();
	const mountedWaitCards = new Set<ToolCard>();
	const cardsByContainer = new WeakMap<HTMLElement, ToolCard>();
	const assistantCalls = new Map<string, string>();
	const detached = new Map<string, SubagentPlacement | undefined>();
	let priorOutputs = 0;
	let priorDiagnostics = 0;
	let previews = 0;
	let backgroundJobs = 0;
	const clockCards = new Set<ToolCard>();
	const executedCards = new WeakSet<ToolCard>();
	const inViewport = new Set<ToolCard>();
	const observedViews = new WeakSet<ToolCardView>();
	const diffObserver = new IntersectionObserver(entries => {
		for (const entry of entries) {
			const el = entry.target as HTMLElement;
			const card = cards.get(el.dataset.toolCallId ?? "");
			if (!card || views.get(card.id)?.el !== el) continue;
			if (entry.isIntersecting) inViewport.add(card);
			else inViewport.delete(card);
			scheduleCard(card);
		}
	});
	document.addEventListener("visibilitychange", () => {
		for (const card of inViewport) scheduleCard(card);
	});

	function applySubagentDetails(card: ToolCard, details: Record<string, unknown> | undefined): void {
		getSubagents().ingestion.toolResult(card.id, card.name, details);
	}

	const toolStatus = {
		pending: ["pending", "Pending"],
		running: ["busy", "Running"],
		done: ["completed", "Completed"],
		error: ["error", "Error"],
		interrupted: ["warning", "Interrupted"],
		missing: ["warning", "No final result received"],
		preview: ["warning", "Provisional"],
		partial: ["warning", "Partial upstream output"],
		failedTargets: ["warning", "Read targets failed"],
		timeout: ["warning", "Timed out"],
		partialCoverage: ["warning", "Partial search coverage"],
		captureUnavailable: ["warning", "Full output capture unavailable"],
		bounded: ["warning", "Upstream output limits applied"],
		truncated: ["warning", "Truncated"],
	} as const satisfies Record<string, readonly [CardIconTone, string]>;
	const EDIT_TOOLS: Record<string, true> = { edit: true, ast_edit: true, write: true, notebook: true };

	function editPaths(args: Record<string, unknown>): string[] {
		const out: string[] = [];
		for (const k of ["path", "file", "file_path"]) if (typeof args[k] === "string") out.push(String(args[k]));
		const inputText = str(args.input) || str(args.patch);
		for (const m of inputText.matchAll(/^\[([^\]\n#]+)#[0-9A-Za-z]{2,8}\]/gm)) out.push(m[1].trim());
		for (const m of inputText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.push(m[1].trim());
		return [...new Set(out)];
	}


	function toolSummary(card: ToolCard, outboundPath?: string, askBrief?: string): ToolSummaryItem[] {
		if (outboundPath !== undefined) return [{ text: outboundPath, className: "no-link" }];
		const a = card.args;
		if (card.name === "ask" && typeof a.html === "string") return askBrief ? [{ text: askBrief, className: "dim no-link" }] : [];
		const pathArg = str(a.path) || str(a.file) || str(a.file_path);
		if (card.deviceDispatch && ["read", "write", "edit", "ast_edit", "notebook"].includes(card.name)) return [{ text: pathArg ? shortPath(pathArg) : card.name }];
		switch (card.name) {
			case "write":
			case "edit":
			case "ast_edit":
			case "notebook": {
				const ps = editPaths(a);
				const out: ToolSummaryItem[] = [];
				ps.forEach((p, i) => {
					if (i) out.push({ text: ", ", className: "dim" });
					out.push({ path: absPath(p), text: shortPath(p) });
				});
				return out;
			}
			case "bash":
				return [{ text: str(a.command), code: "bash" }];
			case "grep":
				return [{ text: str(a.pattern), code: "plain" }, ...(a.path ? [{ text: ` in ${str(a.path)}`, className: "dim" }] : [])];
			case "glob":
				return [{ text: str(a.path) || str(a.pattern), code: "plain" }];
			case "web_search":
				return [{ text: str(a.query) }];
			case "task": {
				const tasks = Array.isArray(a.tasks) ? a.tasks : [a];
				return tasks.flatMap(task => {
					const name = str(rec(task)?.name).trim();
					return name ? [{ text: `Task: ${name}`, className: "task-name-pill" }] : [];
				});
			}
			default: {
				const first = Object.entries(a).find(([k, v]) => k !== "i" && typeof v === "string" && v.length < 200);
				if (card.name === "eval" && (first?.[0] === "code" || first?.[0] === "language" && evalLanguage(first[1]))) {
					const title = str(a.title);
					return title && title.length < 200 ? [{ text: title, className: "dim" }] : [];
				}
				return first ? [{ text: String(first[1]), className: "dim" }] : [];
			}
		}
	}

	function getCard(id: string, name: string, child = false): ToolCard {
		const existing = cards.get(id);
		if (existing) {
			if (name && name !== "tool" && existing.transportName === "tool") {
				existing.transportName = name;
				if (!existing.normalized) existing.name = name;
			}
			return existing;
		}
		const card: ToolCard = { id, name, transportName: name, args: {}, status: "pending", child };
		cards.set(id, card);
		return card;
	}

	function setPreview(card: ToolCard, preview: unknown): void {
		if (!card.child) previews += Number(preview !== undefined) - Number(card.preview !== undefined);
		card.preview = preview;
	}

	function defaultOpen(card: ToolCard): boolean {
		const name = effectiveCardName(card, projectedWrite(card));
		return !!EDIT_TOOLS[name] || name === "ask" || !toolCardsCollapsed || !!card.acceptedReplies?.length;
	}

	/** Move the same highlighted command so Find sees it once, even on a collapsed card. */
	function placeBashCommand(view: ToolCardView): void {
		const bash = view.bash;
		if (!bash) return;
		if (view.el.open) {
			if (bash.block?.parentElement === view.body) return;
			if (bash.block) bash.block.querySelector("pre")!.append(bash.code);
			else bash.block = toolSourceBlock(bash.code, BASH_SOURCE_LABEL, "Copy command");
			view.body.prepend(bash.block);
		} else if (bash.code.parentElement !== view.summary) {
			bash.block?.remove();
			view.summary.append(bash.code);
		}
	}

	function setViewOpen(view: ToolCardView, open: boolean): void {
		view.open = open;
		view.el.open = open;
		placeBashCommand(view);
	}

	/** Create a shell only when a row renderer owns its lifetime. */
	function mountCardView(card: ToolCard): ToolCardView {
		const existing = views.get(card.id);
		if (existing) return existing;
		const name = effectiveCardName(card, projectedWrite(card));
		const { id } = card;
		const statusEl = cardIcon(Object.hasOwn(TOOL_ICONS, name) ? TOOL_ICONS[name] : "tool", ...toolStatus.pending);
		const summary = h("span", { class: "tsummary" });
		const badges = h("span", { class: "tbadges" });
		const readBadges = h("span", { class: "tbadges" });
		const durEl = h("span", { class: "tool-duration", title: "Elapsed duration", hidden: true });
		const head = h("div", { class: "thead" },
			h("div", { class: "thead-main" }, statusEl, h("span", { class: "tname" }, name), summary,
				h("span", { class: "tmeta" }, readBadges, badges, h("span", { class: "tool-outcome dim small", hidden: true }))),
			durEl,
		);
		const body = h("div", { class: "tbody" });
		const el = h("details", { class: `tool tool-${name}`, "data-tool-call-id": id }, h("summary", {}, head), body);
		const container = h("div", { class: "tool-group" }, el);
		const view: ToolCardView = { el, container, statusEl, summary, badges, readBadges, body, durEl, open: false };
		views.set(id, view);
		cardsByContainer.set(container, card);
		setViewOpen(view, card.open ?? defaultOpen(card));
		el.addEventListener("toggle", () => {
			if (views.get(id) !== view) return;
			if (view.open !== el.open) view.open = card.open = el.open;
			placeBashCommand(view);
			if (observedViews.has(view)) scheduleCard(card);
		});
		return view;
	}

	function forgetView(card: ToolCard, view: ToolCardView): void {
		if (view.open !== view.el.open) card.open = view.el.open;
		diffObserver.unobserve(view.el);
		inViewport.delete(card);
		pendingCards.delete(card.id);
		clockCards.delete(card);
		mountedWaitCards.delete(card);
		views.delete(card.id);
		cardsByContainer.delete(view.container);
		writePreviews.delete(card);
	}

	/** Release the mounted card(s) when a containing row or block is removed. */
	function unmountWithin(row: HTMLElement): void {
		function release(container: HTMLElement): void {
			const card = cardsByContainer.get(container);
			if (!card) return;
			const view = views.get(card.id);
			if (view?.container === container) forgetView(card, view);
		}
		if (cardsByContainer.has(row)) release(row);
		for (const container of row.querySelectorAll<HTMLElement>(".tool-group")) release(container);
	}

	const requestedDiffs = new WeakMap<ToolCard, number>();
	const writePreviews = new WeakMap<ToolCard, { path: string; text: string; diff?: FileDiff }>();
	type FileRow = { path: string; sourcePath?: string; op?: FileChange["files"][number]["op"]; diff?: FileDiff; omp?: string; line?: number; proposed?: true };
	const renderedDiffRows = new WeakMap<HTMLElement, { row: FileRow; el: HTMLElement; final: boolean }[]>();

	const noReplacedPaths: ReadonlySet<string> = new Set();
	const hasFileDiff = ({ omp, diff }: FileRow): boolean => !!omp || (diff?.hunks.some(hunk => hunk.lines.length > 0) ?? false);
	function replacedDiffPaths(rows: readonly FileRow[]): ReadonlySet<string> {
		if (!rows.length) return noReplacedPaths;
		const paths = new Set<string>();
		for (const row of rows) if (row.path && hasFileDiff(row)) paths.add(row.path);
		return paths;
	}

	function canComputeInline(card: ToolCard, view: ToolCardView): boolean {
		return inViewport.has(card) && view.el.open && view.el.isConnected && document.visibilityState !== "hidden" && !view.el.parentElement?.closest("details:not([open])");
	}

	function previewContentFor(card: ToolCard, rows: readonly FileRow[], successful: boolean, replaced: ReadonlySet<string>, includeRaw = true) {
		const batch = editPreviewBatch(card.name, card.preview);
		if (batch) return { files: proposedFiles(batch.files, replaced, absPath) };
		if (card.preview !== undefined && !(successful && rows.some(hasFileDiff))) {
			const generic = includeRaw ? genericPreviewContent(card.preview) : rec(card.preview)?.content ?? (typeof card.preview === "string" ? card.preview : undefined);
			return { generic };
		}
		return {};
	}

	function fileRows(card: ToolCard, visible = false, original?: ToolCard): FileRow[] {
		const source = inlineDiffSources.get(card.id);
		const computed = diffsByTool.get(card.id);
		const files = new Map<string, FileRow>();
		const capturedOperations = new Map(changesByTool.get(card.id)?.files.map(file => [file.path, file.op] as const));
		for (const file of source?.paths ?? []) {
			const path = absPath(file);
			const diff = computed && Object.hasOwn(computed, file) ? computed[file] : undefined;
			files.set(path, { path, sourcePath: file, op: capturedOperations.get(file), diff, line: diff?.hunks[0]?.lines.find(line => line.t !== " ")?.n });
		}
		const additionalEvidence: FileRow[] = [];
		// Resolve OMP's per-file or single diff first. Keep received evidence searchable
		// inside closed cards, independently of eventual computed rows for other paths.
		const details = card.result?.details ?? {};
		const entries = Array.isArray(details.perFileResults) ? details.perFileResults : details.diff ? [details] : [];
		for (const entry of entries) {
			const result = rec(entry);
			if (!result || typeof result.diff !== "string" || !result.diff) continue;
			const paths = !result.path && entries.length === 1 ? editPaths(card.args) : [];
			const filename = str(result.path) || (paths.length === 1 ? paths[0] : "");
			const path = filename ? absPath(filename) : "";
			const captured = files.get(path);
			const received = { path, sourcePath: captured?.sourcePath, op: captured?.op, omp: result.diff, line: typeof result.firstChangedLine === "number" ? result.firstChangedLine : undefined };
			if (captured?.omp) additionalEvidence.push(received);
			else files.set(path, received);
		}
		if (!files.size && card.name === "write" && card.status !== "done" && typeof card.args.content === "string" && card.args.content.length <= INLINE_DIFF_TEXT_LIMIT) {
			const file = editPaths(card.args)[0];
			if (file) {
				const path = absPath(file);
				const text = card.args.content;
				let preview = original && writePreviews.get(original);
				if (preview?.path !== path || preview.text !== text) {
					preview = visible ? { path, text, diff: inlineDiffTexts("", text) } : undefined;
					if (original && preview) writePreviews.set(original, preview);
				}
				files.set(path, { path, diff: preview?.diff, proposed: true });
			}
		}
		return [...files.values(), ...additionalEvidence];
	}

	function renderCardDiffs(original: ToolCard, card: ToolCard, view: ToolCardView, host: HTMLElement, eligible: boolean): FileRow[] {
		if (!eligible) {
			if (host.childElementCount) {
				host.replaceChildren();
				renderedDiffRows.delete(host);
				onDiffRowsChanged();
			}
			return [];
		}
		if (!observedViews.has(view)) {
			observedViews.add(view);
			diffObserver.observe(view.el);
		}
		const visible = canComputeInline(original, view);
		const rows = fileRows(card, visible, original);
		const source = inlineDiffSources.get(card.id);
		if (visible && source && !diffsByTool.get(card.id) && requestedDiffs.get(original) !== source.revision && rows.some(row => row.sourcePath !== undefined && !row.omp)) {
			requestedDiffs.set(original, source.revision);
			requestDiff(source);
		}
		const previous = renderedDiffRows.get(host) ?? [];
		const final = !!original.result && !original.missingFinalResult;
		let changed = rows.length !== previous.length || previous.some(item => item.final !== final);
		const next = rows.map((row, index) => {
			const old = previous[index];
			if (old && old.final === final && sameValue(old.row, row)) return old;
			const { path, diff: computedDiff, omp } = row;
			const diff = computedDiff ?? (omp ? numberedEditDiff(omp) : undefined);
			const el = h("div", { class: "file-block" }, fileHeader(card.id, row, diff));
			if (diff) el.append(renderFileDiff(diff, {
				onLine: path && final && !row.proposed ? line => post({ type: "openFile", path, line }) : undefined,
				language: languageFor(path), onExpand: onDiffRowsChanged,
			}));
			else if (omp) el.append(rawEditDiff(omp));
			if (old) old.el.replaceWith(el);
			else host.append(el);
			changed = true;
			return { row, el, final };
		});
		for (let i = rows.length; i < previous.length; i++) previous[i].el.remove();
		if (changed) {
			renderedDiffRows.set(host, next);
			onDiffRowsChanged();
		}
		return rows;
	}

	/** Only replace OMP's known form-data echo; keep notes, images and unknown result text. */
	function withoutAskFormData(content: unknown, details: Record<string, unknown> | undefined, form: boolean): unknown {
		if (!Array.isArray(content)) return content;
		const first = rec(content[0]);
		if (first?.type !== "text" || typeof first.text !== "string") return content;
		const envelope = /^(User answers:|No answer before the timeout; submitted the form's current values:|Ask interrupted by message\. Answers the user gave before it:)\r?\n(\{\}|\{\r?\n[\s\S]*?\r?\n\})(?=\s*(?:$|Option notes:\r?\n))/.exec(first.text);
		if (!envelope) return content;
		const interrupted = envelope[1].startsWith("Ask interrupted");
		try {
			const data = rec(JSON.parse(envelope[2]));
			if (!data) return content;
			if (!form) {
				if (interrupted || !Array.isArray(details?.answers) || !details.answers.length) return content;
				const names = new Set<string>();
				for (const value of details.answers) {
					const answer = rec(value);
					if (typeof answer?.name !== "string" || typeof answer.question !== "string" || typeof answer.answer !== "string") return content;
					names.add(answer.name);
				}
				if (!Object.keys(data).every(name => names.has(name))) return content;
			}
		} catch { return content; }
		let notes = first.text.slice(envelope[0].length).trimStart();
		if (form && notes) {
			// Native option notes repeat raw field names and values; keep only the note text.
			const texts = Array.isArray(details?.notes) ? details.notes.map(note => str(rec(note)?.text)).filter(Boolean)
				: notes.split(/\r?\n/).map(line => /^- .+? \[[^=\r\n]+="(?:[^"\\]|\\.)*"\] — (.*)$/.exec(line)?.[1]).filter(Boolean);
			notes = texts.length ? `Option notes:\n${texts.map(text => `- ${text}`).join("\n")}` : "";
		}
		const text = [interrupted ? "Ask interrupted by message." : "", notes].filter(Boolean).join("\n\n");
		return text ? [{ ...first, text }, ...content.slice(1)] : content.slice(1);
	}

	/** OMP's successful edit result repeats the numbered diff as compact file excerpts. */
	function withoutEditExcerpts(content: unknown, rows: readonly FileRow[], replaced: ReadonlySet<string>): unknown {
		if (!replaced.size || !Array.isArray(content)) return content;
		let projected: unknown[] | undefined;
		for (const [index, value] of content.entries()) {
			const block = rec(value);
			if (block?.type !== "text" || typeof block.text !== "string" || !block.text.startsWith("[")) {
				projected?.push(value);
				continue;
			}
			const sections = block.text.split(/\r?\n\r?\n/);
			const remaining = sections.filter(section => {
				const [header, ...lines] = section.split(/\r?\n/);
				const match = /^\[(.+?)\]$/.exec(header);
				if (!match || !lines.some(line => /^\d+:/.test(line)) || !lines.every(line => line === "…" || /^\d+:/.test(line))) return true;
				const path = absPath(match[1]);
				// Prefer the literal path: a tagless filename can itself end in #text.
				if (replaced.has(path)) return false;
				if (rows.some(row => row.path === path)) return true;
				const tag = /#[a-z0-9]+$/i.exec(match[1]);
				if (!tag) return true;
				const taggedPath = absPath(match[1].slice(0, tag.index));
				return !replaced.has(taggedPath);
			});
			if (remaining.length === sections.length) projected?.push(value);
			else {
				projected ??= content.slice(0, index);
				if (remaining.length) projected.push({ ...block, text: remaining.join("\n\n") });
			}
		}
		return projected ?? content;
	}

	function fileHeader(toolCallId: string, { path, sourcePath, line, op: change }: FileRow, diff: FileDiff | undefined): HTMLElement {
		const op = change === "create" ? "new" : change === "delete" ? "deleted" : "";
		return h(
			"div",
			{ class: "file-head" },
			icon("file", "dim"),
			path ? fileLink(path, shortPath(path), line) : h("span", {}, "File change"),
			op ? h("span", { class: `op op-${op}` }, op) : "",
			diff ? h("span", { class: "stats" }, h("span", { class: "add" }, `+${diff.added}`), h("span", { class: "del" }, `−${diff.removed}`)) : "",
			h("span", { class: "spacer" }),
			sourcePath === undefined ? "" : h("button", { class: "mini", title: "Open in VS Code's diff editor", onclick: (e: Event) => (e.preventDefault(), post({ type: "openDiff", toolCallId, path: sourcePath })) }, icon("diff"), "Diff"),
			path ? h("button", { class: "mini ghost", title: "Open file", onclick: (e: Event) => (e.preventDefault(), post({ type: "openFile", path, line })) }, "Open") : "",
		);
	}


	const evalOutputValues = new WeakMap<HTMLElement, unknown>();
	const evalCellViews = new WeakMap<HTMLElement, Map<number, { cell: Record<string, unknown>; section: HTMLElement }>>();
	function renderEvalOutput(host: HTMLElement, details: Record<string, unknown> | undefined): boolean {
		if (evalOutputValues.has(host) && sameValue(evalOutputValues.get(host), details)) return host.childElementCount > 0;
		evalOutputValues.set(host, details);
		const cells = projectEvalOutput(details);
		if (!cells) { host.replaceChildren(); return false; }
		const retained = evalCellViews.get(host) ?? new Map<number, { cell: Record<string, unknown>; section: HTMLElement }>();
		evalCellViews.set(host, retained);
		const sections = cells.map(({ cell, index, parts }) => {
			const previous = retained.get(index);
			if (previous && sameValue(previous.cell, cell)) return previous.section;
			const body = h("div", { class: "eval-cell-output" });
			for (const part of parts) {
				const text = str(part.source.output).slice(part.start, part.end);
				if (part.kind === "text") body.append(outputBlock(text));
				else {
					const view = rec(part.entry.view)!;
					if (view.kind === "markdown") {
						const formatted = h("div", { class: "md" });
						renderMarkdownInto(formatted, str(view.text));
						formatted.append(copyButton(() => str(view.text), "Copy formatted output (Markdown)"));
						body.append(formatted);
					} else if (view.kind === "table") {
						const columns = Array.isArray(view.columns) ? view.columns : [];
						const rows = Array.isArray(view.rows) ? view.rows : [];
						const head = h("thead", {}, h("tr", {}, ...columns.map(column => h("th", {}, str(rec(column)?.head)))));
						const tableBody = h("tbody", {}, ...rows.map(row => h("tr", {}, ...(Array.isArray(row) ? row : []).map(value => h("td", {}, str(value))))));
						body.append(h("div", { class: "md eval-table" }, h("table", {}, head, tableBody)));
					} else body.append(outputBlock(receivedDataText(view.value)));
				}
			}
			const status = str(cell.status);
			const outcome = h("span", {}, status === "complete" ? "Completed" : status);
			setStatusPill(outcome, status === "complete" ? "success" : status === "error" ? "error" : undefined);
			const section = h("section", { class: "eval-cell" }, h("div", { class: "dim small" }, `Cell ${index}${status ? " · " : ""}`, outcome, typeof cell.exitCode === "number" ? ` · exit ${cell.exitCode}` : ""), body, copyButton(() => str(cell.output), "Copy raw cell output"));
			previous?.section.replaceWith(section);
			retained.set(index, { cell, section });
			return section;
		});
		let notice = host.querySelector<HTMLElement>(":scope > .diag");
		if (!notice && str(details?.notice)) { notice = h("div", { class: "diag" }); host.prepend(notice); }
		if (notice) { notice.textContent = str(details?.notice); notice.classList.toggle("hidden", !notice.textContent); }
		for (const [index, previous] of retained) if (!cells.some(cell => cell.index === index)) { previous.section.remove(); retained.delete(index); }
		let before: Element | null = notice ? notice.nextElementSibling : host.firstElementChild;
		for (const section of sections) {
			if (section !== before) host.insertBefore(section, before);
			before = section.nextElementSibling;
		}
		return true;
	}

	function withoutEmptyWaitText(content: unknown): unknown {
		if (content === "") return undefined;
		if (!Array.isArray(content)) return content;
		let visible: unknown[] | undefined;
		for (const [index, value] of content.entries()) {
			const block = rec(value);
			if (block?.type === "text" && block.text === "" && Object.keys(block).length === 2) visible ??= content.slice(0, index);
			else visible?.push(value);
		}
		return visible ?? content;
	}

	const waitOutputValues = new WeakMap<HTMLElement, unknown>();
	function ownedWaitOutput(content: unknown, details: unknown) {
		const parts = projectWaitOutput(content, details);
		if (!parts) return;
		const deliveries = new Map<WaitOutputPart, { id: string; envelope: string }>();
		for (const part of parts) {
			if (part.kind !== "job" || part.job.type !== "task") continue;
			const id = str(part.job.agentUrlId) || str(part.job.id);
			const envelope = str(part.job.resultText);
			if (getSubagents().ingestion.retainsDelivery(id, envelope)) deliveries.set(part, { id, envelope });
		}
		if (deliveries.size) return { parts, deliveries };
	}

	function renderWaitOutput(host: HTMLElement, content: unknown, details: Record<string, unknown> | undefined): boolean {
		const projected = ownedWaitOutput(content, details);
		if (!projected) { host.replaceChildren(); waitOutputValues.delete(host); return false; }
		const { parts, deliveries } = projected;
		const values = [content, details, [...deliveries.values()].map(delivery => delivery.id)];
		if (sameValue(waitOutputValues.get(host), values)) return true;
		waitOutputValues.set(host, values);
		const nodes = parts.map(part => {
			const owned = deliveries.get(part);
			if (!owned) return outputBlock(str(part.source.text).slice(part.start, part.end));
			const { id, envelope } = owned;
			return h("button", { class: "tool-agent-link", type: "button", "data-agent-target": id, title: `Show original agent ${id}`, onclick: () => {
				const delivery = getSubagents().findDelivery(id, envelope);
				if (!delivery) return;
				if (delivery instanceof HTMLDetailsElement) {
					const launch = delivery.closest<HTMLDetailsElement>(".subagent");
					if (launch) launch.open = true;
					delivery.open = true;
				}
				delivery.tabIndex = -1;
				delivery.scrollIntoView({ block: "nearest" });
				delivery.focus({ preventScroll: true });
			} }, `Delivered output → ${id}`);
		});
		const raw = h("details", { class: "wait-raw-output" }, h("summary", {}, "Raw wait output"), h("pre", { class: "out" }));
		updateEvidence(raw, content);
		host.replaceChildren(...nodes, h("div", { class: "wait-raw-evidence" }, copyButton(() => contentText(content), "Copy raw wait output"), raw));
		return true;
	}

	const cardSummaryValues = new WeakMap<HTMLElement, unknown[]>();
	const waitGroups = new WeakMap<HTMLElement, { card: ToolCard; count: number }>();
	function sameWaitResult(left: ToolCard["result"], right: ToolCard["result"]): boolean {
		if (sameValue(left, right)) return true;
		const before = waitPollIdentity(left?.content, left?.details);
		return before !== undefined && before === waitPollIdentity(right?.content, right?.details);
	}
	function groupUnchangedWait(card: ToolCard, { container, summary }: ToolCardView): void {
		const existingGroup = waitGroups.get(container);
		if (existingGroup && !sameWaitResult(existingGroup.card.result, card.result)) {
			container.classList.remove("wait-repeat");
			delete container.dataset.waitGrouped;
			summary.querySelector(".wait-repeat-label")?.remove();
			waitGroups.delete(container);
		}
		const details = card.result?.details;
		if (card.name !== "wait" || card.status !== "done" || details?.op !== "wait" || !Array.isArray(details.jobs) || !details.jobs.length || card.priorOutputs?.length) return;
		// Native CoordinationDetails snapshots are idle only while every watched job runs.
		// Unknown fields and diagnostics deliberately disqualify grouping.
		if (Object.keys(details).some(key => key !== "op" && key !== "jobs")) return;
		if (!details.jobs.every(raw => {
			const job = rec(raw);
			return job?.status === "running" && Object.keys(job).every(key => ["id", "type", "status", "label", "intent", "durationMs", "settledAtMs", "resolvedModel", "resolvedModelRole", "resolvedThinkingLevel", "advisor", "completionPercent", "stage", "requests", "cost", "contextTokens", "contextWindow", "agentUrlId", "agentOutputPublished"].includes(key));
		})) return;
		if (container.closest(".wait-repeat") || container.dataset.waitGrouped) return;
		const anchor = container.parentElement?.matches(".msg") ? container.parentElement : container.parentElement?.matches(".sa-entry-content") ? container.parentElement.parentElement : container;
		const previous = anchor?.previousElementSibling;
		if (!(previous instanceof HTMLElement)) return;
		const previousContainer = previous.classList.contains("tool-group") ? previous : previous.querySelector<HTMLElement>(":scope > .tool-group, :scope > .blocks > .tool-group:last-child, :scope > .sa-entry-content > .tool-group");
		if (!previousContainer) return;
		const grouped = waitGroups.get(previousContainer);
		if (previousContainer.closest<HTMLElement>("[data-agent-id]")?.dataset.agentId !== container.closest<HTMLElement>("[data-agent-id]")?.dataset.agentId) return;
		const previousCard = grouped?.card ?? cardsByContainer.get(previousContainer);
		if (!previousCard || previousCard.name !== "wait" || previousCard.status !== "done" || !sameWaitResult(previousCard.result, card.result)) return;
		const group = { card: previousCard, count: (grouped?.count ?? 0) + 1 };
		waitGroups.set(container, group);
		container.dataset.waitGrouped = "true";
		container.classList.add("wait-repeat");
		summary.prepend(h("span", { class: "dim wait-repeat-label" }, `Unchanged wait ${group.count + 1} · `));
	}

	// A running write can project a device call before the result normalizes the card.
	const writeProjections = new WeakMap<ToolCard, { args: ToolCard["args"]; details: unknown; tool: EffectiveTool }>();
	function projectedWrite(card: ToolCard): EffectiveTool | undefined {
		if (card.normalized || card.transportName !== "write") return;
		const { args } = card;
		const details = (card.result ?? card.partial)?.details;
		const cached = writeProjections.get(card);
		if (cached?.args === args && cached.details === details) return cached.tool;
		const tool = effectiveTool(card.transportName, args, details);
		writeProjections.set(card, { args, details, tool });
		return tool;
	}

	function effectiveCardName(card: ToolCard, write: EffectiveTool | undefined): string {
		return write?.toolName ?? (card.normalized ? card.name : card.transportName);
	}

	function evidenceFor(name: string, read: ReadEvidenceSettings | undefined, tools: ToolEvidenceSettings | undefined) {
		return name === "read" ? read : tools?.[name];
	}

	function projectCard(original: ToolCard): ToolCard & { resultContentMode: "markdown" | "text" } {
		const result = original.result ?? original.partial;
		const write = projectedWrite(original);
		const name = effectiveCardName(original, write);
		const dispatch = original.normalized ? original.dispatch : write?.dispatch;
		const deviceDispatch = !!dispatch || original.normalized && original.transportName !== original.name || /^xd:\/\//.test(str(rec(original.transportArgs)?.path ?? original.args.path));
		return {
			...original, name, dispatch, deviceDispatch,
			args: rec(write ? write.args : original.args) ?? original.args,
			result: result ? { ...result, details: rec(write ? write.details : result.details) } : undefined,
			resultContentMode: name === "task" ? "markdown" : "text",
		};
	}

	function projectDirectPayload(card: ToolCard, target: DirectWriteTarget | undefined, terminal: boolean) {
		if (!target) return;
		const settlement = card.interrupted ? "unconfirmed" : card.status === "error" || terminal && card.result?.isError === true ? "failed"
			: card.status !== "done" ? "pending" : terminal && !card.missingFinalResult ? "finished" : "unconfirmed";
		return directOutboundPayload(target, card.args.content, card.result?.details, settlement);
	}

	function updateCard(original: ToolCard, view: ToolCardView): void {
		const card = { ...projectCard(original), ...view };
		const result = original.result ?? original.partial;
		const { name: toolName, dispatch: dispatchMetadata, deviceDispatch } = card;
		const directTarget = directWriteTarget(toolName, card.args);
		card.body.classList.toggle("no-link", !!deviceDispatch || directTarget?.kind === "message");
		card.summary.classList.toggle("no-link", directTarget?.kind === "message");
		if (original.open === undefined && (directTarget || card.acceptedReplies?.length) && view.open === view.el.open && !view.open) setViewOpen(view, true);
		const details = card.result?.details;
		const interrupted = card.interrupted || card.name === "wait" && details?.interrupted === true;
		let rich = card.body.querySelector<HTMLElement>(":scope > .tool-rich");
		if (!rich) { rich = h("div", { class: "tool-rich" }); card.body.prepend(rich); }
		const isRead = card.name === "read";
		const isWait = card.name === "wait";
		if (isWait) mountedWaitCards.add(original);
		else mountedWaitCards.delete(original);
		const meta = card.el.querySelector<HTMLElement>(".tmeta")!;
		let readAction = meta.querySelector<HTMLElement>(".read-action");
		if (isRead && !readAction) {
			// The delegated link handler still receives clicks; cancel the summary's default action.
			readAction = h("span", { class: "read-action", onclick: event => event.preventDefault() });
			meta.append(readAction);
		}
		if (!isRead) readAction?.remove();
		const content = card.result?.content ?? card.live;
		const read = isRead && readAction ? renderReadView(rich, readAction, { args: card.args, details: card.result?.details, content, cwd: session.meta?.cwd ?? "", home: session.home, fileLinks: !deviceDispatch }) : undefined;
		card.el.classList.toggle("tool-read", isRead);
		card.el.classList.toggle("task-launch", card.name === "task");
		rich.classList.toggle("no-link", isRead);
		const askBrief = isRead ? undefined : renderToolPresentation(rich, card.name, card.args, card.result, interrupted ? "interrupted" : card.status, !deviceDispatch,
			card.name === "task" ? getSubagents().taskAssignments(card.id) : undefined, isWait ? getSubagents().originalAgentTarget : undefined);
		if (renderOutbound(card.body, projectDirectPayload(card, directTarget, !!original.result), card.acceptedReplies)) onDiffRowsChanged();
		let history = card.body.querySelector<HTMLDetailsElement>(":scope > .tool-output-history");
		if ((original.priorOutputs?.length || original.priorDiagnostics?.length) && !history) {
			history = h("details", { class: "tool-output-history" }, h("summary", {}, "Earlier received output"), h("div", { class: "output-history-blocks" }));
			card.body.append(history);
		}
		if (history) {
			renderContentInto(history.querySelector<HTMLElement>(".output-history-blocks")!, original.priorOutputs?.flatMap(value => Array.isArray(value) ? value : [{ type: "text", text: receivedDataText(value) }]) ?? []);
			let diagnostics = history.querySelector<HTMLDetailsElement>(":scope > .prior-diagnostics");
			if (!diagnostics && original.priorDiagnostics?.length) { diagnostics = h("details", { class: "prior-diagnostics" }, h("summary", {}, "Earlier received diagnostics"), h("pre", { class: "out" })); history.append(diagnostics); }
			if (diagnostics) updatePriorDiagnostics(diagnostics, original.priorDiagnostics, true);
		}
		card.el.dataset.toolCallId = card.id;
		card.el.dataset.status = card.status;
		const availability = outputAvailability(details);
		const { truncated, partial, bounded, captureFailed } = outputLimits(card.name, details, availability);
		const findTimeout = card.name === "find" ? rec(details?.timeout) : undefined;
		const timedOut = details?.timedOut === true || typeof findTimeout?.verified === "number" && typeof findTimeout.passages === "number";
		const failed = card.status === "error" || card.result?.isError === true;
		const missing = card.status === "done" && (!original.result || card.missingFinalResult);
		const nativePreview = !!editPreviewBatch(card.name, card.preview);
		const waitState = isWait ? waitSummary(details, interrupted ? "interrupted" : failed ? "error" : missing ? "missing" : card.status) : undefined;
		const state = interrupted ? "interrupted" : failed ? "error" : card.previewOnly && nativePreview ? "preview" : missing ? "missing" : card.previewOnly ? "preview"
			: partial ? "partial" : read?.failures ? "failedTargets"
			: timedOut ? "timeout" : card.name === "find" && details?.coverage === "partial" ? "partialCoverage"
			: captureFailed ? "captureUnavailable" : bounded ? "bounded" : truncated ? "truncated" : card.status;
		const [tone, stateLabel] = toolStatus[state];
		const retainedPartial = original.partial || card.preview !== undefined || card.interrupted && card.result?.content !== undefined;
		const label = state === "interrupted" && retainedPartial ? `${stateLabel} · partial retained` : stateLabel;
		const name = Object.hasOwn(TOOL_ICONS, card.name) ? TOOL_ICONS[card.name] : "tool";
		if (view.statusEl.dataset.icon !== name) {
			const next = cardIcon(name);
			view.statusEl.replaceWith(next);
			view.statusEl = next;
		}
		setCardIconState(view.statusEl, tone, truncated && state !== "truncated" ? `${waitState ?? label} · Truncated` : waitState ?? label);
		const outcome = meta.querySelector<HTMLElement>(".tool-outcome")!;
		const exitCode = details?.exitCode;
		const hasFailureLabel = !!read || typeof exitCode === "number" && exitCode !== 0;
		const showOutcome = waitState === undefined && (state === "done" || state === "preview" ? card.name === "edit"
			: state === "error" ? card.name === "edit" || !hasFailureLabel : state !== "running" && state !== "pending" && state !== "failedTargets");
		const outcomeText = showOutcome ? truncated && state !== "truncated" ? `${label} · Truncated` : label : truncated ? "Truncated" : "";
		outcome.hidden = !outcomeText;
		updateOwnedText(outcome, outcomeText);
		card.durEl.hidden = card.startedAt === undefined;
		card.durEl.textContent = card.startedAt === undefined ? "" : formatToolDuration((card.endedAt ?? Date.now()) - card.startedAt);
		const toolLabel = !read ? card.name : state === "error" ? "Read failed" : card.status === "running" ? "Reading" : "Read";
		updateToolName(card.el.querySelector<HTMLElement>(".tname")!, toolLabel, toolLanguage(card));
		const summaryValues = [card.name, card.name === "bash" ? card.args.command : card.args, card.intent, deviceDispatch, read?.summary, read?.failures, waitState, askBrief];
		if (!sameValue(cardSummaryValues.get(card.summary), summaryValues)) {
			cardSummaryValues.set(card.summary, summaryValues);
			view.bash?.block?.remove();
			view.bash = undefined;
			const summary = read ? [read.summary] : waitState !== undefined ? [h("span", { class: "wait-summary" }, waitState)]
				: toolSummary(card, directTarget?.path, askBrief).map(({ text, path, code, className }) => {
					if (path) return fileLink(path, text);
					if (code === "bash" && text) {
						view.bash = { code: bashCommand(text) };
						return view.bash.code;
					}
					return h(code ? "code" : "span", { class: className }, text);
				});
			card.summary.replaceChildren(...(card.intent ? [h("span", { class: "intent" }, card.intent)] : []), ...summary);
			placeBashCommand(view);
			card.readBadges.replaceChildren();
			if (read?.failures) card.readBadges.append(h("span", { class: "status-pill warning" }, `${read.failures} failed`));
		}
		const evidence = evidenceFor(toolName, readEvidence, toolEvidence);
		const showArguments = evidence?.showCompleteArguments === true;
		const showRaw = evidence?.showRawResultEvidence === true;
		let inputs = card.body.querySelector<HTMLDetailsElement>(":scope > .tool-input");
		if (!inputs) {
			inputs = h("details", { class: "tool-input" }, h("summary"), h("pre", { class: "args" }));
			card.body.append(h("div", { class: "tool-diffs" }), h("details", { class: "tool-preview hidden" }, h("summary", {}, "Preview (not committed)"), h("div", { class: "preview-content" })), h("div", { class: "tool-output" }), inputs, h("details", { class: "tool-structured" }, h("summary", {}, "Raw result evidence"), h("pre", { class: "out" })));
		}
		const argsLabel = card.name === "task" ? "Complete task arguments" : "Complete arguments";
		const argsSummary = inputs.querySelector("summary")!;
		if (argsSummary.textContent !== argsLabel) argsSummary.textContent = argsLabel;
		inputs.classList.toggle("hidden", !showArguments);
		if (showArguments) updateEvidence(inputs, card.args);
		const diffHost = card.body.querySelector<HTMLElement>(".tool-diffs")!;
		const rows = renderCardDiffs(original, card, view, diffHost, !directTarget && !deviceDispatch && Object.hasOwn(EDIT_TOOLS, card.name));
		const preview = card.body.querySelector<HTMLDetailsElement>(".tool-preview")!;
		const successful = !!original.result && card.status === "done" && !missing && !failed && !interrupted;
		const replaced = successful && card.name === "edit" ? replacedDiffPaths(rows) : noReplacedPaths;
		const { files: proposed, generic } = previewContentFor(card, rows, successful, replaced);
		const showPreview = proposed ? proposed.length > 0 : generic !== undefined;
		const previewWasVisible = !preview.classList.contains("hidden");
		preview.classList.toggle("hidden", !showPreview);
		const previewContent = preview.querySelector<HTMLElement>(".preview-content")!;
		updateOwnedText(preview.querySelector("summary")!, nativePreview ? "Proposed changes" : "Preview (not committed)");
		let previewChanged = false;
		if (proposed) previewChanged = renderProposedFiles(previewContent, proposed, onDiffRowsChanged);
		else if (showPreview || previewWasVisible) renderContentInto(previewContent, generic);
		if (previewChanged || previewWasVisible !== showPreview) onDiffRowsChanged();
		const output = card.body.querySelector<HTMLElement>(".tool-output")!;
		let readFallback = card.body.querySelector<HTMLElement>(":scope > .read-fallback");
		if (readFallback && !read?.fallbackLabel) {
			readFallback.replaceWith(output);
			readFallback = null;
		}
		let originalOutput = card.body.querySelector<HTMLDetailsElement>(":scope > .read-original");
		if (read?.useOriginalDisclosure && !originalOutput) {
			originalOutput = h("details", { class: "read-original" }, h("summary", {}, "Original tool output"));
			output.before(originalOutput);
			originalOutput.append(output);
		} else if (!read?.useOriginalDisclosure && originalOutput) {
			originalOutput.replaceWith(output);
			originalOutput = null;
		}
		if (read?.fallbackLabel) {
			if (!readFallback) {
				readFallback = h("section", { class: "read-source read-fallback" }, h("div", { class: "read-target" }));
				output.before(readFallback);
				readFallback.append(output);
			}
			readFallback.classList.toggle("read-combined-output", read.combinedFallback);
			readFallback.setAttribute("aria-label", read.fallbackLabel);
			updateOwnedText(readFallback.firstElementChild as HTMLElement, read.fallbackLabel);
		}
		const outputSection = originalOutput ?? readFallback ?? output;
		let evalOutput = card.body.querySelector<HTMLElement>(":scope > .tool-eval-output");
		if (!evalOutput) { evalOutput = h("div", { class: "tool-eval-output" }); outputSection.before(evalOutput); }
		const hasEval = card.name === "eval" && renderEvalOutput(evalOutput, card.result?.details);
		if (card.name !== "eval") evalOutput.replaceChildren();
		const equivalent = hasEval && equivalentEvalOutput(content, card.result?.details);
		let waitOutput = card.body.querySelector<HTMLElement>(":scope > .tool-wait-output");
		if (!waitOutput) { waitOutput = h("div", { class: "tool-wait-output" }); outputSection.before(waitOutput); }
		const canonicalWait = card.name === "wait" && renderWaitOutput(waitOutput, content, card.result?.details);
		if (card.name !== "wait") waitOutput.replaceChildren();
		waitOutput.querySelector(".wait-raw-evidence")?.classList.toggle("hidden", !showRaw);
		const showOriginal = !originalOutput || readEvidence?.showOriginalOutput === true;
		const displayedContent = card.name === "edit" ? withoutEditExcerpts(content, rows, replaced)
			: card.name === "ask" && (successful || typeof card.args.html === "string") ? withoutAskFormData(content, details, typeof card.args.html === "string")
			: card.name === "wait" ? withoutEmptyWaitText(content) : content;
		const contentProjected = displayedContent !== content;
		output.classList.toggle("hidden", equivalent || canonicalWait);
		renderContentInto(output, !showOriginal || equivalent || canonicalWait ? undefined : displayedContent, card.resultContentMode, card.status === "error");
		if (!originalOutput && content === undefined && (card.status === "done" || card.status === "error") && !output.childElementCount) output.append(h("div", { class: "dim small" }, "(no output received)"));
		if (originalOutput) originalOutput.classList.toggle("hidden", !showOriginal || content === undefined);
		const structured = card.body.querySelector<HTMLDetailsElement>(":scope > .tool-structured")!;
		const showStructured = showRaw && (!!details || contentProjected);
		structured.classList.toggle("hidden", !showStructured);
		if (showStructured) updateEvidence(structured, contentProjected ? { content, details } : details);
		const diagnostics = resultDiagnostics(details);
		let diagnosticOutput = card.body.querySelector<HTMLElement>(":scope > .tool-result-diagnostics");
		if (diagnostics.length) {
			const primaryText = contentText(displayedContent);
			const extra = diagnostics.filter(text => !primaryText.includes(text)).join("\n\n");
			if (extra && !diagnosticOutput) {
				diagnosticOutput = h("pre", { class: "out diag tool-result-diagnostics", tabindex: "0", "aria-label": "Tool diagnostics" });
				outputSection.before(diagnosticOutput);
			}
			if (diagnosticOutput) updateOwnedText(diagnosticOutput, extra);
		} else if (diagnosticOutput) updateOwnedText(diagnosticOutput, "");
		diagnosticOutput?.classList.toggle("hidden", !diagnosticOutput.textContent);
		let availabilityNote = card.body.querySelector<HTMLElement>(":scope > .tool-availability");
		if (!availabilityNote) { availabilityNote = h("div", { class: "tool-availability diag", role: "note" }); outputSection.before(availabilityNote); }
		const availabilityText = availabilityLabels(availability, showRaw).join("\n");
		if (availabilityNote.textContent !== availabilityText) availabilityNote.textContent = availabilityText;
		availabilityNote.classList.toggle("hidden", !availabilityText);
		const exitLabel = typeof exitCode === "number" ? `exit ${exitCode}` : "";
		if (card.badges.textContent !== exitLabel) card.badges.replaceChildren(
			...(exitLabel ? [h("span", { class: `status-pill ${exitCode === 0 ? "success" : "error"}` }, exitLabel)] : []),
		);
		linkify(card.body, history ? ".prior-diagnostics" : undefined);
		let dispatch = card.body.querySelector<HTMLDetailsElement>(":scope > .tool-dispatch");
		if (deviceDispatch && !dispatch) {
			dispatch = h("details", { class: "tool-dispatch" }, h("summary", {}, "Original device dispatch"), h("pre", { class: "out" }));
			card.body.append(dispatch);
		}
		dispatch?.classList.toggle("hidden", !deviceDispatch || !showArguments && !showRaw);
		if (dispatch) {
			let outerArguments = dispatch.querySelector<HTMLDetailsElement>(":scope > .outer-dispatch-arguments");
			if (!outerArguments) {
				outerArguments = h("details", { class: "outer-dispatch-arguments" }, h("summary", {}, "Complete outer dispatch arguments"), h("pre", { class: "args" }));
				dispatch.append(outerArguments);
			}
			const rawDispatch = dispatch.querySelector<HTMLElement>(":scope > pre")!;
			rawDispatch.classList.toggle("hidden", !showRaw);
			if (showRaw) updateEvidence(dispatch, {
				toolName: original.transportName,
				...(showArguments ? { args: original.transportArgs ?? original.args } : {}),
				details: result?.dispatchEvidence ?? result?.details,
				dispatch: dispatchMetadata,
			});
			dispatch.querySelector(":scope > .icon-btn")?.classList.toggle("hidden", !showRaw);
			outerArguments.classList.toggle("hidden", !showArguments);
			if (showArguments) {
				const args = original.transportArgs ?? original.args;
				outerArguments.querySelector("pre")!.setAttribute("data-wrap-eligible", String(receivedDataText(args).split("\n").some(line => line.length > 120)));
				updateEvidence(outerArguments, args);
			}
		}
		groupUnchangedWait(original, view);
	}

	const pendingCards = new Map<string, ToolCard>();
	const afterCardRenderCallbacks: (() => void)[] = [];
	let cardFrame: number | undefined;
	function queueCardRender(): void {
		// Continue in insertion order without rescanning the deleted prefix each frame.
		const pending = pendingCards.values();
		function drain(): void {
			const sliceStartedAt = startScaleTiming();
			let rendered = false;
			try {
				for (let count = 0; count < TOOL_CARDS_PER_FRAME; count++) {
					const next = pending.next();
					if (next.done) break;
					const card = next.value;
					pendingCards.delete(card.id);
					const view = views.get(card.id);
					if (!view) continue;
					const startedAt = startScaleTiming();
					updateCard(card, view);
					finishScaleTiming("cardRender", startedAt);
					rendered = true;
				}
			} finally {
				finishScaleTiming("cardRenderSlice", sliceStartedAt);
				cardFrame = pendingCards.size ? requestAnimationFrame(drain) : undefined;
				if (rendered) queueScroll();
				if (cardFrame === undefined) for (const callback of afterCardRenderCallbacks.splice(0)) callback();
			}
		}
		cardFrame = requestAnimationFrame(drain);
	}

	function afterCardRenders(callback: () => void): void {
		if (cardFrame === undefined && pendingCards.size === 0) callback();
		else afterCardRenderCallbacks.push(callback);
	}

	function updateClockMembership(card: ToolCard): void {
		if (card.status === "running" && card.startedAt !== undefined) clockCards.add(card);
		else clockCards.delete(card);
	}

	function scheduleCard(card: ToolCard): void {
		const write = projectedWrite(card);
		const name = effectiveCardName(card, write);
		card.acceptedReplies = retainToolReplies(name, card.acceptedReplies, write ? write.details : (card.result ?? card.partial)?.details);
		const view = views.get(card.id);
		if (!view?.container.parentNode) return;
		updateClockMembership(card);
		const inputs = [name, card.transportName, card.normalized, card.dispatch, card.background, card.args, card.transportArgs, card.interrupted, card.intent, card.status, card.result, card.missingFinalResult, card.partial, card.live, card.preview, card.previewOnly, card.priorOutputs, card.priorDiagnostics, card.acceptedReplies, card.startedAt, card.endedAt, diffsByTool.get(card.id), changesByTool.get(card.id), evidenceFor(name, readEvidence, toolEvidence)];
		inputs.push(inlineDiffSources.get(card.id), canComputeInline(card, view));
		if (view.renderInputs?.every((value, index) => value === inputs[index])) return;
		view.renderInputs = inputs;
		pendingCards.set(card.id, card);
		if (cardFrame === undefined) queueCardRender();
	}

	/** A call block received after a standalone card may enrich it, but does not own it. */
	function markDetached(id: string, placement: SubagentPlacement, older = false): void {
		if (!assistantCalls.has(id) && (!older || !detached.has(id))) detached.set(id, placement);
	}

	function retainAssistantCalls(message: Record<string, unknown>, owner = "", older = false): void {
		if (!Array.isArray(message.content)) return;
		for (const block of message.content) {
			const call = rec(block);
			const id = str(call?.id);
			if (call?.type !== "toolCall" || !id || older && (assistantCalls.has(id) || detached.has(id))) continue;
			const card = getCard(id, str(call.name) || "tool");
			if (!detached.has(id)) assistantCalls.set(id, owner);
			if (!card.normalized) card.args = rec(call.arguments) ?? {};
			card.intent = str(call.intent) || card.intent;
			scheduleCard(card);
		}
	}

	function ownsAssistantCall(id: string, owner?: string): boolean {
		return cards.has(id) && !detached.has(id) && (owner === undefined || assistantCalls.get(id) === owner);
	}

	function mountAssistantCall(id: string, host: HTMLElement, before: Element | null): HTMLElement | undefined {
		const card = cards.get(id);
		if (!card || detached.has(id)) return;
		const { container } = mountCardView(card);
		container.dataset.kind = "toolCall";
		if (container !== before) host.insertBefore(container, before);
		scheduleCard(card);
		return container;
	}

	function standaloneKey(id: string): string { return `root-tool:${id}`; }

	function promoteCard(card: ToolCard): void {
		if (detached.has(card.id)) getSink().promote(standaloneKey(card.id));
	}
	function attachCard(card: ToolCard): boolean {
		if (assistantCalls.has(card.id) || views.get(card.id)?.container.parentNode && !detached.has(card.id)) return false;
		const sink = getSink();
		const key = standaloneKey(card.id);
		if (sink.has(key)) return false;
		const placement = detached.get(card.id);
		detached.set(card.id, placement);
		sink.set(key, current => {
			const { container } = mountCardView(card);
			const row = current ?? h("div", { class: "msg assistant" });
			if (container.parentElement !== row) row.append(container);
			scheduleCard(card);
			return row;
		}, { placement, text: () => visibleSearchText(card.id).join("\n"), unmount: unmountWithin });
		return true;
	}

	function mountCard(card: ToolCard): void {
		attachCard(card);
		scheduleCard(card);
	}

	/** A retry can retract previews before snapshot replay reaches their execution receipts. */
	function* preserveSnapshotExecutions(runningTools: readonly RunningTool[], events: readonly OmpFrame[], messages: readonly unknown[]): Generator<void> {
		if (!cards.size) return;
		// Only protect existing cards. Applying receipts here would mount them out of order.
		function preserve(id: string): void {
			const card = cards.get(id);
			if (card) executedCards.add(card);
		}
		for (const tool of runningTools) {
			if (!tool.previewOnly) preserve(tool.toolCallId);
			yield;
		}
		for (const event of events) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") preserve(str(event.toolCallId));
			yield;
		}
		for (const value of messages) {
			const message = rec(value);
			if (message?.role === "toolResult") preserve(str(message.toolCallId));
			yield;
		}
	}

	function retractAssistantPreview(id: string, abandonedBlocks?: HTMLElement | null, placement?: SubagentPlacement, owner?: string): void {
		const card = cards.get(id);
		const currentOwner = assistantCalls.get(id);
		if (!card || owner !== undefined && currentOwner !== undefined && owner !== currentOwner) return;
		const wasOwned = assistantCalls.delete(id);
		if (executedCards.has(card)) {
			if (wasOwned) {
				// Keep the existing live view while its replacement logical row queues a mount.
				const view = views.get(id);
				if (abandonedBlocks && view?.container.parentElement === abandonedBlocks) abandonedBlocks.before(view.container);
				detached.set(id, placement);
				attachCard(card);
			}
			return;
		}
		getSink().remove(standaloneKey(id));
		const view = views.get(id);
		if (view) {
			view.container.remove();
			forgetView(card, view);
		}
		if (!card.child) {
			priorOutputs -= card.priorOutputs?.length ?? 0;
			priorDiagnostics -= card.priorDiagnostics?.length ?? 0;
			backgroundJobs -= Number(!!str(card.background?.jobId));
			previews -= Number(card.preview !== undefined);
		}
		cards.delete(id);
		detached.delete(id);
	}

	function mergeCardResult(card: ToolCard, result: Record<string, unknown>, source: "update" | "end" | "snapshot" = "end"): boolean {
		const effective = card.normalized && !rec(result.details)?.xdev ? { toolName: card.name, args: card.args, details: result.details, dispatch: card.dispatch } : effectiveTool(card.transportName, card.transportArgs ?? card.args, result.details);
		const incoming = effective.dispatch ? { ...result, details: effective.details, ...(rec(result.details)?.xdev ? { dispatchEvidence: result.details } : {}) } : result;
		const incomingJob = rec(rec(incoming.details)?.async);
		if (card.background && incomingJob?.jobId !== undefined && incomingJob.jobId !== card.background.jobId) return false;
		const previousReplies = card.acceptedReplies;
		card.acceptedReplies = retainToolReplies(effective.toolName, previousReplies, effective.details);
		const current = { result: card.result ?? card.partial, priorOutputs: card.priorOutputs, priorDiagnostics: card.priorDiagnostics, background: card.background, asyncUpdated: card.asyncUpdated };
		const merged = mergeToolResult(current, incoming, source, !!card.result);
		if (source === "update" && merged === current) return card.acceptedReplies !== previousReplies;
		if (effective.dispatch) {
			card.transportArgs ??= card.args;
			card.name = effective.toolName;
			card.args = rec(effective.args) ?? card.args;
			if (!card.dispatch || effective.dispatch.mode !== "pending") card.dispatch = effective.dispatch;
			card.normalized = true;
		}
		if (card.result || source !== "update") card.result = merged.result;
		else card.partial = merged.result;
		if (!card.child && (current.priorOutputs !== merged.priorOutputs || current.priorDiagnostics !== merged.priorDiagnostics || current.background !== merged.background) && cards.get(card.id) === card) {
			// Scoped child projections share evidence with their ingestion store; count it there only.
			priorOutputs += (merged.priorOutputs?.length ?? 0) - (current.priorOutputs?.length ?? 0);
			priorDiagnostics += (merged.priorDiagnostics?.length ?? 0) - (current.priorDiagnostics?.length ?? 0);
			backgroundJobs += Number(!!str(merged.background?.jobId)) - Number(!!str(current.background?.jobId));
		}
		card.priorOutputs = merged.priorOutputs;
		card.background = merged.background;
		card.priorDiagnostics = merged.priorDiagnostics;
		card.asyncUpdated = merged.asyncUpdated;
		// A terminal result can arrive without an execution-start event.
		if (source !== "update") card.previewOnly = false;
		return true;
	}

	/** Search the card's retained projection without mounting or indexing individual frames. */
	function earlierSearchText(id: string, messageEvidence: readonly { evidence: Record<string, unknown>; call: boolean }[], frames: readonly OmpFrame[]): string[] {
		const retained = cards.get(id);
		const state: ToolCard = retained ? { ...retained } : { id, name: "tool", transportName: "tool", args: {}, status: "pending" };
		for (const { evidence, call } of messageEvidence) {
			const name = str(call ? evidence.name : evidence.toolName);
			if (name && state.transportName === "tool") state.transportName = name;
			if (call) {
				if (!state.normalized) state.args = rec(evidence.arguments) ?? state.args;
				state.intent = str(evidence.intent) || state.intent;
			} else if (mergeCardResult(state, { ...evidence, details: rec(evidence.details) }, "snapshot")) {
				state.missingFinalResult = false;
				state.status = evidence.isError || state.status === "error" ? "error" : "done";
			}
		}
		for (const frame of frames) {
			const work = getScaleWork();
			if (work) work.runtimeVisited++;
			if (frame.toolCallId !== id) continue;
			const name = str(frame.toolName);
			if (name && state.transportName === "tool") state.transportName = name;
			switch (frame.type) {
				case "tool_execution_start":
					if (!state.normalized && (!state.result || !Object.keys(state.args).length)) state.args = rec(frame.args) ?? state.args;
					state.intent = str(frame.intent) || state.intent;
					if (!state.result) {
						state.interrupted = frame.replayInterrupted === true;
						state.status = state.interrupted ? "error" : "running";
					}
					break;
				case "tool_stream_update":
					state.preview = receivedPreview(effectiveCardName(state, projectedWrite(state)), state.preview, frame.update, !!state.result, true);
					break;
				case "tool_execution_update": {
					const partial = rec(frame.partialResult);
					if (partial && mergeCardResult(state, partial, "update") && !state.result) {
						if (!state.normalized) state.args = rec(frame.args) ?? state.args;
						state.interrupted = frame.replayInterrupted === true;
						state.status = state.interrupted ? "error" : "running";
					}
					break;
				}
				case "tool_execution_end": {
					const result = rec(frame.result);
					if (!mergeCardResult(state, { ...result, details: rec(result?.details) })) break;
					if (result || state.missingFinalResult === undefined) state.missingFinalResult = !result;
					state.status = frame.isError || state.status === "error" ? "error" : "done";
					break;
				}
			}
		}
		return toolSearchText(state);
	}

	/** Read displayed evidence from model state even when no card view exists. */
	function visibleSearchText(id: string, card = cards.get(id)): string[] {
		return card ? toolSearchText(card) : [];
	}

	function toolSearchText(state: ToolCard): string[] {
		const card = projectCard(state);
		const details = card.result?.details;
		const directTarget = directWriteTarget(card.name, card.args);
		const text: string[] = [card.name];
		if (card.intent) text.push(card.intent);
		const content = card.result?.content ?? card.live;
		const read = card.name === "read" ? readSearchProjection({ args: card.args, details, content, cwd: session.meta?.cwd ?? "", home: session.home, fileLinks: !card.deviceDispatch }) : undefined;
		if (read) {
			text[0] = card.status === "error" || card.result?.isError ? "Read failed" : card.status === "running" ? "Reading" : "Read";
			text.push(...read.text);
		} else {
			if (card.name === "bash" && str(card.args.command) && (state.open ?? defaultOpen(state))) text.push(BASH_SOURCE_LABEL);
			if (card.name !== "wait") text.push(toolSummary(card, directTarget?.path).map(item => item.text).join(""));
			const status = card.interrupted || card.name === "wait" && details?.interrupted === true ? "interrupted"
				: card.name === "wait" && card.result?.isError === true ? "error"
				: card.name === "wait" && card.status === "done" && (!state.result || card.missingFinalResult) ? "missing" : card.status;
			text.push(...toolPresentationSearchText(card.name, card.args, card.result, status,
				card.name === "task" ? getSubagents().taskAssignments(card.id) : undefined));
		}
		text.push(...outboundSearchText(projectDirectPayload(card, directTarget, !!state.result), retainToolReplies(card.name, card.acceptedReplies, details)));
		const rows = !directTarget && !card.deviceDispatch && Object.hasOwn(EDIT_TOOLS, card.name) ? fileRows(card) : [];
		const successful = !!state.result && card.status === "done" && !card.missingFinalResult && !card.interrupted && !card.result?.isError;
		const replaced = successful && card.name === "edit" ? replacedDiffPaths(rows) : noReplacedPaths;
		const displayedContent = card.name === "edit" ? withoutEditExcerpts(content, rows, replaced)
			: card.name === "ask" && (successful || typeof card.args.html === "string") ? withoutAskFormData(content, details, typeof card.args.html === "string")
			: card.name === "wait" ? withoutEmptyWaitText(content) : content;
		const showRaw = evidenceFor(card.name, readEvidence, toolEvidence)?.showRawResultEvidence === true;
		const cells = card.name === "eval" ? projectEvalOutput(details) : undefined;
		if (cells) for (const { cell, index, parts } of cells) {
			const status = str(cell.status);
			text.push(`Cell ${index}${status ? ` · ${status === "complete" ? "Completed" : status}` : ""}${typeof cell.exitCode === "number" ? ` · exit ${cell.exitCode}` : ""}`);
			for (const part of parts) {
				if (part.kind === "text") { text.push(str(part.source.output).slice(part.start, part.end)); continue; }
				const view = rec(part.entry.view)!;
				if (view.kind === "markdown") text.push(markdownSearchText(str(view.text)));
				else if (view.kind === "table") {
					for (const col of Array.isArray(view.columns) ? view.columns : []) text.push(str(rec(col)?.head));
					for (const row of Array.isArray(view.rows) ? view.rows : []) if (Array.isArray(row)) for (const value of row) text.push(str(value));
				} else text.push(receivedDataText(view.value));
			}
		}
		const wait = card.name === "wait" ? ownedWaitOutput(content, details) : undefined;
		if (wait) for (const part of wait.parts) {
			const owned = wait.deliveries.get(part);
			text.push(owned ? `Delivered output → ${owned.id}` : str(part.source.text).slice(part.start, part.end));
		}
		if (!read?.useOriginalDisclosure && !wait && !(cells && equivalentEvalOutput(content, details))) {
			appendContentSearchText(text, displayedContent, card.resultContentMode);
		}
		const diagnostics = resultDiagnostics(details);
		if (diagnostics.length) {
			const displayed = contentText(displayedContent);
			for (const line of diagnostics) if (!displayed.includes(line)) text.push(line);
		}
		text.push(...availabilityLabels(outputAvailability(details), showRaw));
		if (typeof details?.exitCode === "number") text.push(`exit ${details.exitCode}`);
		if (card.priorOutputs?.length) {
			text.push("Earlier received output");
			for (const prior of card.priorOutputs) appendContentSearchText(text, prior);
		}
		for (const row of rows) {
			if (row.path) text.push(shortPath(row.path));
			appendDiffSearchText(text, row.diff, row.omp);
		}
		const { files: proposed, generic } = previewContentFor(card, rows, successful, replaced, false);
		if (proposed) {
			for (const file of proposed) {
				text.push(file.path, file.rename);
				appendDiffSearchText(text, undefined, file.diff);
				text.push(file.error);
			}
		} else if (generic !== undefined) appendContentSearchText(text, generic);
		return text;
	}
	function applyToolResult(m: Record<string, unknown>, live: boolean, older = false): void {
		const id = str(m.toolCallId);
		const card = getCard(id, str(m.toolName) || "tool");
		executedCards.add(card);
		const attached = attachCard(card);
		const previous = card.result ?? card.partial;
		const settled = card.result !== undefined && !card.missingFinalResult;
		const status = card.status;
		if (!mergeCardResult(card, { ...m, details: rec(m.details) }, "snapshot")) {
			if (attached) scheduleCard(card);
			return;
		}
		card.missingFinalResult = false;
		if (!older) getSubagents().ingestion.message(m, undefined, live);
		card.status = m.isError || card.status === "error" ? "error" : "done";
		if (card.startedAt !== undefined) card.endedAt ??= Date.now();
		scheduleCard(card);
		if (live && !older && !attached && (!settled || status !== card.status || toolOutputChanged(previous, card.result))) promoteCard(card);
	}

	function setAllCards(open: boolean): void {
		for (const card of cards.values()) {
			card.open = open;
			const view = views.get(card.id);
			if (view) setViewOpen(view, open);
		}
	}

	/** Alt+T / menu: collapse every tool card if any is open, else expand all. */
	function toggleAllCards(): void {
		for (const card of cards.values()) if (views.get(card.id)?.el.open ?? card.open ?? defaultOpen(card)) { setAllCards(false); return; }
		setAllCards(true);
	}

	/** Hidden replay merges state and ingests projections without mounting the parent card. */
	function onToolEvent(ev: OmpFrame, replayingRuntime: boolean, mount = true, older = false): void {
		const id = str(ev.toolCallId);
		if (!replayingRuntime && id) {
			const placement = retainedPlacement(ev.pilotPlacement);
			if (placement) markDetached(id, placement, older);
		}
		switch (ev.type) {
		case "tool_execution_start": {
			const card = getCard(id, str(ev.toolName));
			executedCards.add(card);
			if (card.result) {
				if (replayingRuntime) {
					// Some retained invocations have a result row but no assistant call block.
					const args = rec(ev.args);
					if (args && !card.normalized && !Object.keys(card.args).length) card.args = args;
					card.intent ||= str(ev.intent) || undefined;
					if (mount) scheduleCard(card);
				} else if (mount && attachCard(card)) scheduleCard(card);
				return;
			}
			card.args = rec(ev.args) ?? card.args;
			card.intent = str(ev.intent) || card.intent;
			card.interrupted = ev.replayInterrupted === true;
			card.status = card.interrupted ? "error" : "running";
			card.previewOnly = false;
			if (!replayingRuntime) {
				card.startedAt = Date.now();
				card.endedAt = undefined;
			}
			if (mount) mountCard(card);
			return;
		}
		case "tool_execution_update": {
			const card = getCard(str(ev.toolCallId), str(ev.toolName) || "tool");
			executedCards.add(card);
			const attached = mount && attachCard(card);
			const previous = card.result ?? card.partial;
			const previousDiagnostics = card.priorDiagnostics;
			const previousReplies = card.acceptedReplies;
			const partial = rec(ev.partialResult);
			if (!partial || !mergeCardResult(card, partial, "update")) {
				if (attached) scheduleCard(card);
				return;
			}
			if (!older) getSubagents().ingestion.event({ ...ev, toolName: card.transportName }, undefined, !replayingRuntime);
			if (!card.result && !card.normalized) card.args = rec(ev.args) ?? card.args;
			card.live = contentText((card.result ?? card.partial)?.content);
			// Async tools (task) keep streaming progress after their result; never un-finish a card.
			if (!card.result) {
				card.previewOnly = false;
				card.interrupted = ev.replayInterrupted === true;
				card.status = card.interrupted ? "error" : "running";
			}
			if (mount) {
				scheduleCard(card);
				if (!replayingRuntime && !older && !attached && (toolOutputChanged(previous, card.result ?? card.partial) ||
					previousDiagnostics !== card.priorDiagnostics || previousReplies !== card.acceptedReplies)) promoteCard(card);
			}
			return;
		}
		case "tool_stream_update": {
			const card = getCard(id, str(ev.toolName) || "tool");
			const previous = card.preview;
			const preview = receivedPreview(effectiveCardName(card, projectedWrite(card)), previous, ev.update, !!card.result, replayingRuntime);
			if (sameValue(preview, previous)) {
				if (mount && (!replayingRuntime || detached.has(id)) && attachCard(card)) scheduleCard(card);
				return;
			}
			setPreview(card, preview);
			const promote = mount && !replayingRuntime && !older && getSink().has(standaloneKey(id));
			if (card.result) {
				if (mount) scheduleCard(card);
				if (promote) promoteCard(card);
				return;
			}
			card.previewOnly = card.status === "pending";
			if (ev.replayInterrupted) { card.interrupted = true; card.status = "error"; }
			if (mount) {
				mountCard(card);
				if (promote) promoteCard(card);
			} else if (ev.replayInterrupted) clockCards.delete(card);
			return;
		}
		case "tool_execution_end": {
			const card = getCard(str(ev.toolCallId), str(ev.toolName));
			executedCards.add(card);
			const r = rec(ev.result);
			const previous = card.result ?? card.partial;
			const settled = card.result !== undefined;
			const missing = card.missingFinalResult;
			const status = card.status;
			const previousDiagnostics = card.priorDiagnostics;
			if (!mergeCardResult(card, { ...r, details: rec(r?.details) })) {
				if (mount && !replayingRuntime && attachCard(card)) scheduleCard(card);
				return;
			}
			if (r || card.missingFinalResult === undefined) card.missingFinalResult = !r;
			card.status = ev.isError || card.status === "error" ? "error" : "done";
			if (!older) getSubagents().ingestion.event(ev, undefined, !replayingRuntime);
			if (card.startedAt !== undefined) card.endedAt ??= Date.now();
			if (mount) {
				const existing = !replayingRuntime && !older && getSink().has(standaloneKey(id));
				mountCard(card);
				if (existing && (!settled || missing !== card.missingFinalResult || status !== card.status ||
					toolOutputChanged(previous, card.result) || previousDiagnostics !== card.priorDiagnostics)) promoteCard(card);
			} else clockCards.delete(card);
			return;
		}
		}
	}

	function restoreRunning(runningTools: readonly RunningTool[]): void {
		for (const t of runningTools) {
			const card = getCard(t.toolCallId, t.toolName);
			if (!t.previewOnly) executedCards.add(card);
			if (!card.normalized) card.args = rec(t.args) ?? card.args;
			card.intent = t.intent;
			const name = effectiveCardName(card, projectedWrite(card));
			if (editPreviewBatch(name, t.preview?.update)) {
				setPreview(card, receivedPreview(name, card.preview, t.preview?.update, !!card.result, true));
			}
			if (!card.result && executedCards.has(card)) {
				card.status = "running";
				card.previewOnly = false;
			} else if (card.status === "pending" && t.previewOnly) card.previewOnly = true;
			const partial = rec(t.partialResult);
			if (partial && mergeCardResult(card, partial, "update")) applySubagentDetails(card, rec((card.result ?? card.partial)?.details));
			card.live = contentText((card.result ?? card.partial)?.content);
			attachCard(card);
			scheduleCard(card);
		}
	}

	/** Return whether evidence changed. Affected card renders are queued before returning. */
	function configure(collapsed: boolean, read: ReadEvidenceSettings | undefined, tools: ToolEvidenceSettings | undefined): boolean {
		const collapseChanged = toolCardsCollapsed !== collapsed;
		toolCardsCollapsed = collapsed;
		// Apply to cards the user has not opened or closed themselves.
		if (collapseChanged) for (const [id, view] of views) {
			const card = cards.get(id)!;
			if (card.open === undefined && view.open === view.el.open) setViewOpen(view, defaultOpen(card));
		}
		const previousRead = readEvidence;
		const previousTools = toolEvidence;
		if (sameValue(previousRead, read) && sameValue(previousTools, tools)) return false;
		readEvidence = read;
		toolEvidence = tools;
		if (previousTools?.task?.showRawResultEvidence !== tools?.task?.showRawResultEvidence) getSubagents().configureEvidence(tools?.task?.showRawResultEvidence === true);
		for (const id of views.keys()) {
			const card = cards.get(id)!;
			const name = effectiveCardName(card, projectedWrite(card));
			if (!sameValue(evidenceFor(name, previousRead, previousTools), evidenceFor(name, read, tools))) scheduleCard(card);
		}
		return true;
	}

	function clear(): void {
		diffObserver.disconnect();
		inViewport.clear();
		if (cardFrame !== undefined) cancelAnimationFrame(cardFrame);
		cardFrame = undefined;
		pendingCards.clear();
		afterCardRenderCallbacks.length = 0;
		clockCards.clear();
		mountedWaitCards.clear();
		cards.clear();
		views.clear();
		assistantCalls.clear();
		detached.clear();
		priorOutputs = priorDiagnostics = previews = backgroundJobs = 0;
	}

	function settlePreviewCards(): void {
		const startedAt = startScaleTiming();
		for (const card of cards.values()) if (card.previewOnly && !card.result) { card.status = "done"; scheduleCard(card); }
		finishScaleTiming("toolPreviewSettle", startedAt);
	}

	function tick(): void {
		if (!clockCards.size) return;
		const now = Date.now();
		for (const card of clockCards) {
			const view = views.get(card.id);
			if (!view || card.status !== "running" || card.startedAt === undefined) { clockCards.delete(card); continue; }
			updateOwnedText(view.durEl, formatToolDuration(now - card.startedAt));
		}
	}

	function updateDiff(id: string): void {
		const card = cards.get(id);
		if (card) scheduleCard(card);
	}

	function refreshTaskLaunch(id: string): void {
		const card = cards.get(id);
		const view = views.get(id);
		if (!card || !view || effectiveCardName(card, projectedWrite(card)) !== "task") return;
		view.renderInputs = undefined;
		scheduleCard(card);
	}

	function refreshWaitAgentLinks(): void {
		for (const card of mountedWaitCards) {
			views.get(card.id)!.renderInputs = undefined;
			scheduleCard(card);
		}
	}

	function scaleStats() {
		return {
			cards: cards.size, mountedCards: views.size, invocationIndex: assistantCalls.size + detached.size,
			previewIndex: previews, backgroundJobs, priorOutputs, priorDiagnostics, queuedCards: pendingCards.size,
			assistantCallOwners: assistantCalls.size, detachedToolOwners: detached.size, viewportCards: inViewport.size,
			clockCards: clockCards.size, afterCardRenderCallbacks: afterCardRenderCallbacks.length,
		};
	}

	return { getCard, mountCardView, mountAssistantCall, retainAssistantCalls, ownsAssistantCall, unmountWithin, scheduleCard, applyToolResult, restoreRunning, configure, updateDiff, onToolEvent, settlePreviewCards, preserveSnapshotExecutions, retractAssistantPreview, toggleAllCards, tick, clear, afterCardRenders, earlierSearchText, visibleSearchText, refreshTaskLaunch,
		refreshWaitAgentLinks, scaleStats,
		markDetached, isDetached: (id: string) => detached.has(id), hasCard: (id: string) => cards.has(id),
		hasAttachedCard: (id: string) => assistantCalls.has(id) || getSink().has(standaloneKey(id)) };
}
