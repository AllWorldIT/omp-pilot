// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { assistantStreamAttempt } from "../../../shared/assistant-stream";
import { ircCustomType, parentIrcRecord } from "../../../shared/irc";
import { assistantBlockHasOutput, subagentTranscript, type SubagentEntry, type SubagentPlacement, type SubagentRowChange, type SubagentTranscript } from "../../../shared/subagent-transcript";
import { receivedKey, sameReceived as sameValue } from "../../../shared/tool-result";
import { completeTaskEnvelopeOutput } from "../../../shared/transcript-presentation";
import { cardIcon, h, rec, setCardIconState, str } from "../../dom";
import { linkify } from "../../links";
import { retainedResultEntries, taskEnvelopeDependencies, SubagentIngestion } from "../../subagent-ingestion";
import { subagentStatus, terminalSubagent } from "../../subagent-lifecycle";
import { appendContentSearchText, markdownSearchText, renderMarkdownInto, renderText, updateEvidence, updatePriorDiagnostics, renderContentInto } from "./content-blocks";
import { messageSearchText, type FindSearchEntry } from "./find";
import { contentText, receivedDataText, updateOwnedText } from "./received-text";
import { renderIrcMessage, renderUser, ownedTranscriptType, createOwnedTranscript, updateOwnedTranscript } from "./message-content";
import { formatToolDuration } from "./tool-duration";
import { toolOutputChanged, type ToolCard, type ToolCardView } from "./tool-cards";
import { matchesTaskAssignment, type TaskAssignment } from "./tool-presentations";
import { retainedPlacement, type ScheduleRetainedSubagentRow } from "../../subagent-placement";
import type { TranscriptRowOptions, TranscriptRowSink } from "./transcript-rows";

type Prompt = { rowKey: string; order: number; batch: number; visible: boolean; queued: boolean; text: string };
type StructuredGroup = { complete: number; wrappers: Map<string, SubagentEntry>; shown?: SubagentEntry };
type RawEvidence = { redundant: boolean; dependencies?: string[] };
type RetainedEntry = { rendered: SubagentEntry; prompt?: Prompt; segments?: number; snapshotOpen?: boolean };
const TITLE_REGIONS = [["goal", "Current goal"], ["queue", "Current queue"], ["todos", "Current todos"]] as const;
const SNAPSHOT_TITLE = "Progress snapshot";
const SNAPSHOT_STATUS = "Partial";
const FINAL_OUTPUT_TITLE = "Final output";
const PREVIEW_TITLE = "Preview";
const DIAGNOSTIC_TITLE = "Diagnostic";

function promptBefore(left: Prompt, right: Prompt): boolean {
	return left.batch < right.batch || left.batch === right.batch && left.order < right.order;
}

function enqueuePrompt(heap: Prompt[], prompt: Prompt): void {
	let index = heap.length;
	while (index > 0) {
		const parent = (index - 1) >> 1;
		if (!promptBefore(prompt, heap[parent])) break;
		heap[index] = heap[parent];
		index = parent;
	}
	heap[index] = prompt;
	prompt.queued = true;
}

function firstVisiblePrompt(heap: Prompt[]): Prompt | undefined {
	while (heap[0] && !heap[0].visible) {
		heap[0].queued = false;
		const last = heap.pop()!;
		if (!heap.length) return;
		let index = 0;
		for (let child = 1; child < heap.length; child = index * 2 + 1) {
			if (child + 1 < heap.length && promptBefore(heap[child + 1], heap[child])) child++;
			if (!promptBefore(heap[child], last)) break;
			heap[index] = heap[child];
			index = child;
		}
		heap[index] = last;
	}
	return heap[0];
}

function isElapsedMs(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function taskOutputCollection(text: string, complete: boolean, data?: unknown): object | undefined {
	if (data && typeof data === "object") return data;
	if (!complete || !/^\s*[\[{]/.test(text)) return;
	try {
		const value: unknown = JSON.parse(text);
		if (value && typeof value === "object") return value;
	} catch { /* Non-JSON output remains Markdown. */ }
}

function taskOutputValue(value: unknown): HTMLElement {
	if (Array.isArray(value)) {
		if (!value.length) return h("span", {}, "[]");
		const list = h("ol", { class: "task-output-list" });
		for (const item of value) list.append(h("li", {}, taskOutputValue(item)));
		return list;
	}
	if (value && typeof value === "object") {
		const fields = h("dl", { class: "task-output-fields" });
		for (const [key, field] of Object.entries(value)) {
			fields.append(h("dt", { class: "no-link" }, key || '""'), h("dd", {}, taskOutputValue(field)));
		}
		return fields.firstChild ? fields : h("span", {}, "{}");
	}
	return h("span", { class: "task-output-value" }, value === "" ? '""' : String(value));
}

/** Match the structured task output's field and value boundaries without building its DOM. */
function taskOutputSearchText(value: unknown): string {
	if (Array.isArray(value)) return value.length ? value.map(taskOutputSearchText).join("\n") : "[]";
	if (value && typeof value === "object") {
		const fields = Object.entries(value);
		return fields.length ? fields.map(([key, field]) => `${key || '\"\"'}\n${taskOutputSearchText(field)}`).join("\n") : "{}";
	}
	return value === "" ? '\"\"' : String(value);
}

function historyBlocks(entry: SubagentEntry): unknown[] {
	return entry.priorOutputs?.flatMap(value => Array.isArray(value) ? value : [{ type: "text", text: receivedDataText(value) }]) ?? [];
}

function regionVisible(value: unknown): boolean {
	return value !== undefined && value !== null && (!Array.isArray(value) || value.length > 0);
}

type AssistantPart =
	| { index: number; message?: Record<string, unknown>; last: boolean }
	| { id: string; call: Record<string, unknown> };

function* assistantParts(entry: SubagentEntry, message: Record<string, unknown>): Generator<AssistantPart> {
	if (message.display === false || message.customType === "async-result") return;
	const content = message.content;
	function segment(index: number, blocks: unknown, last: boolean): AssistantPart {
		const hasOutput = Array.isArray(blocks) ? blocks.some(block => rec(block)?.type !== "toolCall" && assistantBlockHasOutput(block, true)) : blocks !== undefined && blocks !== "";
		const stopped = last && (message.stopReason === "error" || message.stopReason === "aborted");
		if (!hasOutput && !stopped && (index !== 0 || !entry.priorOutputs?.length && !entry.priorDiagnostics?.length)) return { index, last };
		const data = index === 0 ? message : { role: "assistant", phase: message.phase, channel: message.channel };
		return { index, last, message: { ...data, content: blocks, stopReason: last ? message.stopReason : undefined, errorMessage: last ? message.errorMessage : undefined } };
	}

	let start = 0;
	let index = 0;
	if (Array.isArray(content)) for (let i = 0; i < content.length; i++) {
		const call = rec(content[i]);
		const id = str(call?.id);
		if (call?.type !== "toolCall" || !id) continue;
		yield segment(index++, content.slice(start, i), false);
		yield { id, call };
		start = i + 1;
	}
	yield segment(index, start && Array.isArray(content) ? content.slice(start) : content, true);
}

function messageRowText(key: string, entry: SubagentEntry, message: Record<string, unknown>, history = true): string {
	const parts = [`Task: ${key}`, messageSearchText(message)];
	if (history && entry.priorOutputs?.length) appendContentSearchText(parts, historyBlocks(entry), "task-history");
	return parts.filter(Boolean).join("\n");
}

function messageVisible(entry: SubagentEntry, message: Record<string, unknown>): boolean {
	if (message.display === false || message.customType === "async-result" || message.role === "sideQuestion") return false;
	if (message.role === "user" || message.role === "notice" || message.role === "commandOutput" || message.role === "bashExecution") return true;
	if (message.role === "custom" && (message.customType === "advisor" || message.customType === "async-notify" || ircCustomType(message) || ownedTranscriptType(message))) return true;
	return message.content !== undefined || !!(str(message.summary) || str(message.output)).trim() || !!(entry.priorOutputs?.length || entry.priorDiagnostics?.length);
}

const snapshotSearchTexts = new WeakMap<SubagentEntry, string>();

function deliverySearchText(key: string, entry: SubagentEntry): string {
	if (entry.kind === "snapshot") {
		let text = snapshotSearchTexts.get(entry);
		if (text === undefined) {
			text = [`Task: ${key}`, SNAPSHOT_TITLE, SNAPSHOT_STATUS, markdownSearchText(entry.text ?? "")].join("\n");
			snapshotSearchTexts.set(entry, text);
		}
		return text;
	}
	const structured = entry.kind === "structured-delivery";
	const data = structured ? rec(entry.structuredOutput)?.data : undefined;
	const raw = structured ? JSON.stringify(data, null, 2) : entry.text;
	const collection = taskOutputCollection(raw ?? "", entry.completeOutput === true, data);
	const text = collection ? taskOutputSearchText(collection) : markdownSearchText(raw ?? "");
	const title = entry.deliveryRole === "preview" ? PREVIEW_TITLE : entry.deliveryRole === "diagnostic" ? DIAGNOSTIC_TITLE : structured || entry.completeOutput ? FINAL_OUTPUT_TITLE : "Output";
	return [`Task: ${key}`, title, entry.fullOutput ? `Full output: ${entry.fullOutput}` : undefined, text].filter(Boolean).join("\n");
}

interface ChildTitle {
	status?: string;
	elapsed?: number;
	detached?: boolean;
	explicitParent?: boolean;
	relationship?: string;
	thinking?: string;
	regions?: Pick<SubagentTranscript, "goal" | "queue" | "todos">;
	taskText?: string;
	assignmentDescription?: string;
}

function childDuration(agent: Record<string, unknown>, status: string): number | undefined {
	// Prefer the final measurement; an initial progress value of zero is not measured.
	const finalDuration = rec(agent.result)?.durationMs;
	const progressDuration = rec(agent.progress)?.durationMs;
	return terminalSubagent(status) && isElapsedMs(finalDuration) ? finalDuration
		: isElapsedMs(progressDuration) && progressDuration > 0 ? progressDuration : undefined;
}

function childTitleFields(agent: Record<string, unknown>, scoped: SubagentTranscript): ChildTitle & { taskText: string; parentAgentId: string; parentToolCallId: string } {
	const progress = rec(agent.progress) ?? {};
	const result = rec(agent.result) ?? {};
	const status = subagentStatus(agent);
	const taskText = str(agent.assignment) || str(progress.assignment) || str(result.assignment) || str(agent.task) || str(progress.task) || str(result.task);
	const parentAgentId = str(agent.parentAgentId) || str(progress.parentAgentId);
	const parentToolCallId = str(agent.parentToolCallId) || str(progress.parentToolCallId);
	return {
		status,
		taskText,
		parentAgentId,
		parentToolCallId,
		explicitParent: !!parentAgentId,
		detached: agent.detached === true,
		relationship: parentAgentId ? `Parent agent: ${parentAgentId}${parentToolCallId ? ` · Launch call: ${parentToolCallId}` : ""}`
			: parentToolCallId ? `Launch call: ${parentToolCallId} · Parent agent unavailable` : "Parent relationship unavailable",
		thinking: scoped.thinking ? Object.entries(scoped.thinking).map(([name, value]) => `${name[0].toUpperCase()}${name.slice(1)}: ${receivedDataText(value)}`).join(" · ") : undefined,
		regions: { goal: scoped.goal, queue: scoped.queue, todos: scoped.todos },
		elapsed: childDuration(agent, status),
		assignmentDescription: str(progress.description) || str(agent.description) || str(result.description) || taskText.split("\n").find(line => line.trim() && !/^#|complete assignment/i.test(line))?.slice(0, 120) || str(agent.agent),
	};
}

function titleSearchText(key: string, fields: ChildTitle, hasPrompt: boolean): string {
	const parts = [`Task: ${key}`, hasPrompt ? "Task details" : fields.assignmentDescription, fields.relationship,
		fields.elapsed === undefined ? undefined : formatToolDuration(fields.elapsed), hasPrompt ? undefined : fields.taskText, fields.thinking];
	for (const [kind, label] of TITLE_REGIONS) {
		const value = fields.regions?.[kind];
		if (regionVisible(value)) parts.push(label, receivedDataText(value));
	}
	return parts.filter(Boolean).join("\n");
}

function titleHasDetails(fields: ChildTitle): boolean {
	return fields.status === "running" && !!fields.detached || !!fields.explicitParent || fields.thinking !== undefined || TITLE_REGIONS.some(([kind]) => regionVisible(fields.regions?.[kind]));
}

function fallbackEvidence(agent: Record<string, unknown>, progress = rec(agent.progress) ?? {}, result = rec(agent.result) ?? {}): { output: string; errors: string[] } {
	const yields = rec(progress.extractedToolData)?.yield;
	const yielded = Array.isArray(yields) ? yields.map(rec).filter(item => item && !Array.isArray(item.type)) : [];
	const output = str(result.output) || (rec(result.structuredOutput)?.data === undefined ? yielded.map(item => receivedDataText(item?.data)).filter(Boolean).join("\n\n") : "");
	const errors = [...new Set([str(result.error), str(result.stderr), str(result.abortReason), str(agent.error), str(rec(progress.retryFailure)?.errorMessage), str(rec(progress.retryState)?.errorMessage), ...yielded.map(item => str(item?.error))].filter(Boolean))];
	return { output, errors };
}

function fallbackSearchText(key: string, output: string, error: string): string {
	const collection = taskOutputCollection(output, true);
	return [`Task: ${key}`, "Task result", collection ? taskOutputSearchText(collection) : markdownSearchText(output), error].join("\n");
}

export function createSubagentView({ getCard, mountCardView, scheduleCard, unmountWithin, visibleSearchText, retractToolPreview, refreshTaskLaunch, refreshFind, refreshWaitAgentLinks, renderAssistantInto, renderOther, getSink, updateEmpty, queueScroll }: {
	getCard: (id: string, name: string) => ToolCard;
	mountCardView: (card: ToolCard) => ToolCardView;
	scheduleCard: (card: ToolCard) => void;
	unmountWithin: (row: HTMLElement) => void;
	visibleSearchText: (id: string, evidence?: ToolCard) => string[];
	retractToolPreview: (id: string) => void;
	refreshTaskLaunch: (id: string) => void;
	refreshFind: () => void;
	refreshWaitAgentLinks?: () => void;
	renderAssistantInto: (el: HTMLElement, message: Record<string, unknown>, live: boolean, toolPrefix: string) => void;
	renderOther: (message: Record<string, unknown>) => HTMLElement | null;
	getSink: () => TranscriptRowSink;
	updateEmpty: () => void;
	queueScroll: () => void;
}) {
	let showRawEvidence = false;
	const subagentIngestion = new SubagentIngestion(renderSubagentState);
	let scheduleRetainedRow: ScheduleRetainedSubagentRow | undefined;
	let promptOrder = 0;
	let olderBatches = 0;
	let currentBatch = 0;
	interface SubagentView extends ChildTitle {
		key: string;
		headerPlacement?: SubagentPlacement;
		headerRetained: boolean;
		headerIndex?: number;
		headerAnchor?: string;
		prefix: string;
		assignmentPrompt?: string;
		assignment?: TaskAssignment & { launchId: string };
		pills: Set<HTMLElement>;
		entries: Map<string, RetainedEntry>;
		prompts: Prompt[];
		pendingRows?: Map<string, { entry?: SubagentEntry }>;
		pendingRegistrations?: Map<string, { apply: () => void }>;
		structuredGroups?: Map<string, StructuredGroup>;
		visibleStructured?: Set<string>;
		assignmentText?: string;
		fallback?: { output: string; errors: string[] };
		rawEvidence?: Map<unknown, RawEvidence>;
		rawDependencies?: Map<string, Set<RawEvidence>>;
	}
	const subagentViews = new Map<string, SubagentView>();
	const launchAssignments = new Map<string, TaskAssignment[]>();
	let pendingRows = 0;
	let pendingRegistrations = 0;
	let rawEvidence = 0;
	let structuredGroups = 0;
	const rowPills = new WeakMap<HTMLElement, HTMLElement>();
	const rowMessages = new WeakMap<HTMLElement, Record<string, unknown>>();
	const titleEvidence = new WeakMap<HTMLElement, Map<RawEvidence, HTMLDetailsElement>>();

	function titleKey(view: { prefix: string }): string { return `${view.prefix}:title`; }
	function entryKey(view: { prefix: string }, id: string, segment = 0): string { return `${view.prefix}:${segment}:${id}`; }

	function unmountRow(view: SubagentView, row: HTMLElement): void {
		const pill = rowPills.get(row);
		if (pill) view.pills.delete(pill);
		unmountWithin(row);
	}

	function hideRow(view: SubagentView, rowKey: string): void {
		if (view.pendingRegistrations?.delete(rowKey)) pendingRegistrations--;
		const sink = getSink();
		if (sink.has(rowKey)) sink.set(rowKey, current => current, { hidden: true, unmount: row => unmountRow(view, row) });
	}

	function removeRow(view: SubagentView, rowKey: string): void {
		if (view.pendingRegistrations?.delete(rowKey)) pendingRegistrations--;
		getSink().remove(rowKey);
	}

	/** Queue registration, not rendering, at a retained receipt. Later evidence can replace it in place. */
	function registerRow(view: SubagentView, rowKey: string, apply: () => void, defer?: SubagentPlacement): void {
		const current = view.pendingRegistrations?.get(rowKey);
		if (current) { current.apply = apply; return; }
		if (!defer || !scheduleRetainedRow || getSink().has(rowKey)) { apply(); return; }
		const pending = view.pendingRegistrations ??= new Map();
		const registration = { apply };
		pending.set(rowKey, registration);
		pendingRegistrations++;
		scheduleRetainedRow(defer, () => {
			if (subagentViews.get(view.key) !== view || pending.get(rowKey) !== registration) return;
			pending.delete(rowKey);
			pendingRegistrations--;
			registration.apply();
		});
	}

	function updateTaskAssignment(view: SubagentView, id: string, launchId: string, index: number | undefined, text: string): void {
		const previous = view.assignment;
		if (previous?.launchId === launchId && previous.text === text && previous.index === index) return;
		if (previous && previous.launchId !== launchId) {
			const others = launchAssignments.get(previous.launchId)?.filter(child => child !== previous);
			if (others?.length) launchAssignments.set(previous.launchId, others);
			else launchAssignments.delete(previous.launchId);
			refreshTaskLaunch(previous.launchId);
		}
		view.assignment = launchId ? {
			launchId, id, index, text,
			getTarget: () => view.assignment?.launchId === launchId ? getSink().reveal(view.assignmentPrompt ?? titleKey(view)) : undefined,
		} : undefined;
		if (!view.assignment) return;
		const children = launchAssignments.get(launchId);
		if (!children) launchAssignments.set(launchId, [view.assignment]);
		else if (previous?.launchId === launchId) children[children.indexOf(previous)] = view.assignment;
		else children.push(view.assignment);
		refreshTaskLaunch(launchId);
	}

	function rawVisible(pane: RawEvidence): boolean { return !pane.redundant || showRawEvidence; }

	function titleHidden(view: SubagentView): boolean {
		if (!view.assignmentPrompt || titleHasDetails(view)) return false;
		if (view.rawEvidence) for (const pane of view.rawEvidence.values()) if (rawVisible(pane)) return false;
		return true;
	}

	function subagentText(section: HTMLElement, text: string, mode: "text" | "markdown" | "final" = "text", data?: unknown): void {
		section.classList.toggle("hidden", !text);
		const previous = section.dataset.src;
		if (previous === text && section.dataset.outputMode === mode) return;
		section.dataset.src = text;
		section.dataset.outputMode = mode;
		const scrollTop = previous ? section.scrollTop : 0;
		const scrollLeft = previous ? section.scrollLeft : 0;
		const structured = taskOutputCollection(text, mode === "final", data);
		if (structured) section.replaceChildren(taskOutputValue(structured));
		else if (mode !== "text") renderMarkdownInto(section, text);
		else renderText(section, text);
		linkify(section);
		if (previous) { section.scrollTop = scrollTop; section.scrollLeft = scrollLeft; }
	}

	function taskPill(view: SubagentView): HTMLElement {
		const { key } = view;
		const pill = h("span", { class: "task-name-pill", title: `Subagent ID: ${key}` }, `Task: ${key}`);
		pill.classList.toggle("task-completed", view.status === "completed");
		view.pills.add(pill);
		return pill;
	}

	function createEntry(view: SubagentView, id: string, label = "", appearance?: "assistant" | "output" | "tool"): HTMLElement {
		const output = appearance === "output";
		const pill = taskPill(view);
		const row = h("div", { class: `sa-entry${output ? " task-output-card" : appearance === "assistant" ? " msg assistant" : ""}`, "data-agent-id": view.key, "data-entry-id": id },
			appearance === "tool" ? null : output ? h("header", { class: "sa-entry-label" }, pill, label)
				: h("div", { class: "sa-entry-label dim small" }, pill, label), h("div", { class: "sa-entry-content" }));
		rowPills.set(row, pill);
		return row;
	}


	function firstThinkingLabel(body: HTMLElement): HTMLElement | undefined {
		const blocks = body.querySelector(":scope > .blocks");
		if (!blocks) return;
		let label: HTMLElement | undefined;
		for (const block of blocks.children) {
			if (block.matches(".hidden, [hidden]")) continue;
			if (block.classList.contains("thinking")) {
				label ??= block.querySelector<HTMLElement>(":scope > summary > .thinking-label, :scope > .thinking-summary-heading > .thinking-summary-headline") ?? undefined;
			} else {
				if (block.getAttribute("data-kind") !== "text") return;
				for (const child of block.childNodes) {
					if (child instanceof Element && !child.matches(".hidden, [hidden]")) return;
					if (child instanceof Text && child.data.trim()) return;
				}
			}
		}
		return label;
	}

	function renderHistory(body: HTMLElement, entry: SubagentEntry): void {
		let history = body.querySelector<HTMLDetailsElement>(":scope > .message-output-history");
		if (!entry.priorOutputs?.length && !entry.priorDiagnostics?.length) { history?.remove(); return; }
		if (!history) {
			history = h("details", { class: "message-output-history" }, h("summary", {}, "Earlier received output"), h("div", { class: "output-history-blocks" }));
			body.append(history);
		}
		renderContentInto(history.querySelector<HTMLElement>(".output-history-blocks")!, historyBlocks(entry), "task-history");
		let diagnostics = history.querySelector<HTMLDetailsElement>(":scope > .prior-diagnostics");
		if (!entry.priorDiagnostics?.length) { diagnostics?.remove(); return; }
		if (!diagnostics) {
			diagnostics = h("details", { class: "prior-diagnostics" }, h("summary", {}, "Earlier received diagnostics"), h("pre", { class: "out" }));
			history.append(diagnostics);
		}
		updatePriorDiagnostics(diagnostics, entry.priorDiagnostics);
	}

	function renderAssistantSegment(view: SubagentView, entry: SubagentEntry, segment: number, message: Record<string, unknown>, live: boolean, current?: HTMLElement): HTMLElement {
		const row = current ?? createEntry(view, segment === 0 ? entry.id : `${entry.id}:continuation:${segment}`, "", "assistant");
		const body = row.querySelector<HTMLElement>(":scope > .sa-entry-content")!;
		const label = row.querySelector<HTMLElement>(":scope > .sa-entry-label")!;
		const pill = rowPills.get(row)!;
		renderAssistantInto(body, message, live, `${view.key}:`);
		const thinking = firstThinkingLabel(body);
		if (thinking) {
			if (pill.previousElementSibling !== thinking) thinking.after(pill);
		} else if (pill.parentElement !== label) label.prepend(pill);
		pill.classList.toggle("thinking-task-pill", !!thinking);
		label.hidden = !!thinking;
		if (segment === 0) renderHistory(body, entry);
		return row;
	}

	function renderAssistantRows(view: SubagentView, entry: SubagentEntry, message: Record<string, unknown>, retained: RetainedEntry): void {
		let previousPlacement = entry.placement;
		let segments = 0;
		for (const part of assistantParts(entry, message)) {
			if ("id" in part) {
				const toolId = `tool:${part.id}`;
				const queued = view.pendingRows?.get(toolId);
				const placement = entry.toolPlacements?.[part.id] ?? queued?.entry?.placement;
				const card = getCard(`${view.key}:${part.id}`, str(part.call.name) || "tool");
				if (!card.normalized) card.args = rec(part.call.arguments) ?? {};
				card.intent = str(part.call.intent) || card.intent;
				if (!queued) registerToolRow(view, toolId, card, placement, placement);
				scheduleCard(card);
				previousPlacement = placement;
				continue;
			}
			const { index, last, message: scoped } = part;
			segments++;
			const rowKey = entryKey(view, entry.id, index);
			if (!scoped) { hideRow(view, rowKey); continue; }
			const recorded = entry.segmentPlacements?.[index];
			const placement = recorded ?? (index === 0 ? previousPlacement : undefined);
			const defer = index > 0 || recorded && recorded.receipt !== entry.placement?.receipt ? recorded ?? previousPlacement : undefined;
			registerRow(view, rowKey, () => getSink().set(rowKey,
				current => renderAssistantSegment(view, entry, index, scoped, !entry.done && last, current), {
					placement, text: () => messageRowText(view.key, entry, scoped, index === 0), unmount: row => unmountRow(view, row),
				}), defer);
		}
		for (let i = segments; i < (retained.segments ?? 0); i++) hideRow(view, entryKey(view, entry.id, i));
		retained.segments = Math.max(segments, retained.segments ?? 0);
	}

	function registerToolRow(view: SubagentView, id: string, card: ToolCard, placement?: SubagentPlacement, defer?: SubagentPlacement): void {
		const rowKey = entryKey(view, id);
		if (getSink().has(rowKey)) return;
		const scopedId = `${view.key}:${id.slice(5)}`;
		registerRow(view, rowKey, () => getSink().set(rowKey, current => {
			if (current) return current;
			const tool = mountCardView(card);
			const row = createEntry(view, id, "", "tool");
			tool.summary.before(rowPills.get(row)!);
			row.querySelector(".sa-entry-content")!.append(tool.container);
			scheduleCard(card);
			return row;
		}, { placement, text: () => [`Task: ${view.key}`, ...visibleSearchText(scopedId)].join("\n"), unmount: row => unmountRow(view, row) }), defer);
	}

	function retractToolRow(view: SubagentView, id: string): void {
		removeRow(view, entryKey(view, id));
		view.entries.delete(id);
		retractToolPreview(`${view.key}:${id.slice(5)}`);
	}
	function retractAssistantOnlyPreviews(view: SubagentView, assistant: SubagentEntry): void {
		// Assistant snapshots can introduce a call before any retained tool event exists.
		const content = assistant.message?.content;
		if (Array.isArray(content)) for (const block of content) {
			const call = rec(block);
			if (call?.type !== "toolCall" || typeof call.id !== "string" || !call.id) continue;
			const id = `tool:${call.id}`;
			if (!view.entries.has(id) && !view.pendingRows?.get(id)?.entry) retractToolRow(view, id);
		}
	}

	function updateRawEvidence(view: SubagentView, value: unknown, redundant: boolean, dependencies?: string[]): void {
		const received = view.rawEvidence ??= new Map();
		let pane = received.get(value);
		if (!pane) {
			pane = { redundant, dependencies };
			received.set(value, pane);
			rawEvidence++;
			if (dependencies) {
				const index = view.rawDependencies ??= new Map();
				for (const text of dependencies) {
					let panes = index.get(text);
					if (!panes) index.set(text, panes = new Set());
					panes.add(pane);
				}
			}
		}
		pane.redundant = redundant;
	}

	function registerEnvelope(key: string, view: SubagentView, raw: unknown): void {
		if (raw === undefined || view.rawEvidence?.has(raw)) return;
		const dependencies = typeof raw === "string" ? taskEnvelopeDependencies(key, raw) : undefined;
		updateRawEvidence(view, raw, dependencies?.every(text => subagentIngestion.delivery(key, text)) === true, dependencies);
		if (typeof raw === "string") {
			const entry = subagentIngestion.delivery(key, raw, "raw");
			if (entry) hideRow(view, entryKey(view, entry.id));
		}
	}

	function renderDuration(row: HTMLElement, elapsed: number | undefined): void {
		const duration = row.querySelector<HTMLElement>(".tool-duration")!;
		const text = elapsed === undefined ? "" : formatToolDuration(elapsed);
		if (duration.hidden !== (elapsed === undefined)) duration.hidden = elapsed === undefined;
		if (duration.textContent !== text) {
			if (duration.firstChild instanceof Text) updateOwnedText(duration, text);
			else duration.textContent = text;
		}
	}

	function renderTitle(view: SubagentView, current?: HTMLElement): HTMLElement {
		let row = current;
		if (!row) {
			const pill = taskPill(view);
			const header = h("span", { class: "tool-group thead" },
				h("span", { class: "thead-main" }, cardIcon("agent"), pill, h("span", { class: "sa-desc" })),
				h("span", { class: "tool-duration", title: "Elapsed duration", hidden: true }),
			);
			const body = h("div", { class: "sa-body" }, h("div", { class: "sa-ancestry dim small" }),
				h("pre", { class: "sa-task dim no-link" }), h("div", { class: "sa-thinking dim small" }));
			for (const [kind, label] of TITLE_REGIONS) body.append(h("details", { class: `sa-${kind}` }, h("summary", {}, label), h("pre", { class: "out" })));
			row = h("details", { class: "subagent", "data-agent-id": view.key }, h("summary", {}, header), body);
			rowPills.set(row, pill);
		}
		const status = view.status ?? "running";
		if (row.dataset.status !== status) {
			row.dataset.status = status;
			const stateLabel = status.charAt(0).toUpperCase() + status.slice(1);
			const tone = status === "completed" ? "completed" : status === "failed" ? "error" : status === "aborted" ? "warning"
				: status === "running" ? "busy" : status === "pending" || status === "queued" ? "pending" : "neutral";
			setCardIconState(row.querySelector<HTMLElement>(".thead-main > .card-icon")!, tone, stateLabel);
		}
		renderDuration(row, view.elapsed);
		const description = row.querySelector<HTMLElement>(".sa-desc")!;
		const descriptionText = view.assignmentPrompt ? "Task details" : view.assignmentDescription ?? "";
		if (description.textContent !== descriptionText) description.textContent = descriptionText;
		const task = row.querySelector<HTMLElement>(".sa-task")!;
		const taskText = view.taskText ?? "";
		// Find may have split the text into marks. Only rewrite it when the receipt changes.
		if (task.dataset.src !== taskText) { task.dataset.src = taskText; task.textContent = taskText; }
		task.hidden = !!view.assignmentPrompt || !taskText;
		const ancestry = row.querySelector<HTMLElement>(".sa-ancestry")!;
		ancestry.classList.toggle("sa-explicit-parent", !!view.explicitParent);
		if (ancestry.textContent !== view.relationship) ancestry.textContent = view.relationship ?? "";
		const thinking = row.querySelector<HTMLElement>(".sa-thinking")!;
		thinking.classList.toggle("hidden", view.thinking === undefined);
		if (thinking.textContent !== view.thinking) thinking.textContent = view.thinking ?? "";
		for (const [kind] of TITLE_REGIONS) {
			const value = view.regions?.[kind];
			const region = row.querySelector<HTMLDetailsElement>(`.sa-${kind}`)!;
			region.classList.toggle("hidden", !regionVisible(value));
			updateEvidence(region, value);
		}
		if (view.rawEvidence) {
			let disclosures = titleEvidence.get(row);
			if (!disclosures) titleEvidence.set(row, disclosures = new Map());
			for (const [value, pane] of view.rawEvidence) {
				let disclosure = disclosures.get(pane);
				if (!disclosure) {
					disclosure = h("details", { class: "sa-result-evidence" }, h("summary", {}, "Raw agent delivery evidence"), h("pre", { class: "out" }));
					row.querySelector(":scope > .sa-body")!.append(disclosure);
					updateEvidence(disclosure, value);
					disclosures.set(pane, disclosure);
				}
				disclosure.hidden = !rawVisible(pane);
			}
		}
		return row;
	}

	function updateTitle(view: SubagentView): void {
		if (!view.headerRetained) return;
		const sink = getSink();
		const key = titleKey(view);
		const hidden = titleHidden(view);
		const focusPrompt = hidden && sink.mounted(key)?.contains(document.activeElement) ? view.assignmentPrompt : undefined;
		sink.set(key, current => renderTitle(view, current), {
			placement: view.headerPlacement,
			index: view.headerIndex,
			atBoundaryStart: !view.headerPlacement && view.headerIndex !== undefined,
			pageAnchor: view.headerAnchor,
			hidden,
			text: () => titleSearchText(view.key, view, !!view.assignmentPrompt),
			unmount: row => unmountRow(view, row),
		});
		if (focusPrompt) sink.reveal(focusPrompt)?.focus({ preventScroll: true });
	}

	function updateSubagentMetadata(key: string, view: SubagentView, agent: Record<string, unknown>): void {
		const progress = rec(agent.progress) ?? {};
		const result = rec(agent.result) ?? {};
		const { taskText: task, parentAgentId, parentToolCallId, ...title } = childTitleFields(agent, agent.transcript as SubagentTranscript);
		const completed = title.status === "completed";
		if ((view.status === "completed") !== completed) {
			for (const pill of view.pills) pill.classList.toggle("task-completed", completed);
		}
		Object.assign(view, title, { taskText: task });
		const launchId = !parentToolCallId || agent.relationshipUnavailable === true ? "" : parentAgentId ? `${parentAgentId}:${parentToolCallId}` : parentToolCallId;
		const index = [progress.index, agent.index, result.index].find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
		registerEnvelope(key, view, result.rawEnvelope);
		view.assignmentText = task.trim().replace(/\r\n?/g, "\n");
		updateTaskAssignment(view, key, launchId, index, task);
		view.fallback = fallbackEvidence(agent, progress, result);
	}

	function applyToolEntry(card: ToolCard, entry: SubagentEntry, inactive = false): void {
		card.name = entry.toolName || "tool";
		card.transportName = entry.transportToolName || card.name;
		card.args = rec(entry.args) ?? card.args;
		card.transportArgs = entry.transportArgs;
		card.dispatch = entry.dispatch;
		card.normalized = true;
		card.result = entry.done ? entry.result : undefined;
		card.missingFinalResult = entry.missingFinalResult || inactive && !entry.done;
		card.partial = !entry.done ? entry.result : undefined;
		card.priorOutputs = entry.priorOutputs;
		card.background = entry.background;
		card.asyncUpdated = entry.asyncUpdated;
		card.priorDiagnostics = entry.priorDiagnostics;
		card.preview = entry.preview;
		card.previewOnly = entry.previewOnly;
		card.live = !entry.done ? contentText(entry.result?.content) : undefined;
		card.status = entry.done || inactive ? entry.isError ? "error" : "done" : "running";
	}

	function renderToolEntry(view: SubagentView, entry: SubagentEntry): void {
		const card = getCard(`${view.key}:${entry.id.slice(5)}`, entry.toolName || "tool");
		applyToolEntry(card, entry, subagentIngestion.states.get(view.key)?.registryInactive === true);
		registerToolRow(view, entry.id, card, entry.placement);
		scheduleCard(card);
	}


	function updatePromptAttributes(row: HTMLElement | undefined, assignment: boolean): void {
		if (!row) return;
		row.toggleAttribute("data-task-assignment-prompt", assignment);
		if (assignment) row.tabIndex = -1;
		else row.removeAttribute("tabindex");
	}

	function updateAssignmentPrompt(view: SubagentView): boolean {
		const prompt = firstVisiblePrompt(view.prompts);
		const assignmentPrompt = prompt && matchesTaskAssignment(prompt.text, view.assignmentText ?? "") ? prompt.rowKey : undefined;
		const previous = view.assignmentPrompt;
		if (previous === assignmentPrompt) return false;
		view.assignmentPrompt = assignmentPrompt;
		const sink = getSink();
		if (previous) updatePromptAttributes(sink.mounted(previous), false);
		if (assignmentPrompt) updatePromptAttributes(sink.mounted(assignmentPrompt), true);
		return true;
	}

	function renderMessageRow(view: SubagentView, rowKey: string, entry: SubagentEntry, message: Record<string, unknown>, current?: HTMLElement): HTMLElement {
		const row = current ?? createEntry(view, entry.id);
		const body = row.querySelector<HTMLElement>(":scope > .sa-entry-content")!;
		const previous = rowMessages.get(row);
		const child = body.firstElementChild?.matches(".message-output-history") ? undefined : body.firstElementChild;
		const owned = ownedTranscriptType(message);
		if (owned) {
			const disclosure = child instanceof HTMLDetailsElement && previous && ownedTranscriptType(previous) === owned ? child : createOwnedTranscript(message);
			if (disclosure !== child) { child?.remove(); body.prepend(disclosure); }
			updateOwnedTranscript(disclosure, message);
		} else if (!sameValue(previous, message)) {
			const user = message.role === "user";
			const label = row.querySelector<HTMLElement>(".sa-entry-label")!;
			const pill = rowPills.get(row)!;
			const steering = user ? renderIrcMessage(message, pill) : undefined;
			const rendered = user ? steering ?? renderUser({ ...message, attribution: "agent" }) : renderOther(message);
			const cardHeader = rendered?.querySelector(":scope:is(.advisor-card, .async-notify-card) > summary > .thead-main");
			if (rendered instanceof HTMLDetailsElement && rendered.matches(".irc-note, .advisor-card, .async-notify-card")) rendered.open = child instanceof HTMLDetailsElement && child.open;
			if (cardHeader) cardHeader.append(pill);
			label.hidden = !!(steering || cardHeader);
			if (!label.hidden && pill.parentElement !== label) label.prepend(pill);
			(user && !steering ? rendered?.querySelector(".user-bubble-row > .bubble") ?? row : row).prepend(label);
			child?.remove();
			if (rendered) body.prepend(rendered);
		}
		rowMessages.set(row, message);
		renderHistory(body, entry);
		row.hidden = !body.childElementCount;
		updatePromptAttributes(row, view.assignmentPrompt === rowKey);
		return row;
	}

	function registerMessageRow(view: SubagentView, entry: SubagentEntry, message: Record<string, unknown>, retained: RetainedEntry): void {
		const rowKey = entryKey(view, entry.id);
		const visible = message.display !== false && message.customType !== "async-result";
		const user = message.role === "user";
		const promptVisible = visible && user && !parentIrcRecord(message);
		if (promptVisible) {
			const text = contentText(message.content).trim().replace(/\r\n?/g, "\n");
			const prompt = retained.prompt ??= { rowKey, order: promptOrder++, batch: currentBatch, visible: true, queued: false, text };
			prompt.visible = true;
			prompt.text = text;
			if (!prompt.queued) enqueuePrompt(view.prompts, prompt);
		} else if (retained.prompt) retained.prompt.visible = false;
		if (visible && message.role === "sideQuestion") renderOther(message);
		getSink().set(rowKey, current => renderMessageRow(view, rowKey, entry, message, current), {
			placement: entry.placement,
			hidden: !messageVisible(entry, message),
			text: () => messageRowText(view.key, entry, message),
			unmount: row => unmountRow(view, row),
		});
		if ((user || retained.prompt) && updateAssignmentPrompt(view)) {
			updateTitle(view);
			if (!view.headerRetained) refreshWaitAgentLinks?.();
		}
	}

	function renderSnapshot(view: SubagentView, entry: SubagentEntry, retained: RetainedEntry): void {
		getSink().set(entryKey(view, entry.id), current => {
			let row = current;
			if (!row) {
				const pill = taskPill(view);
				const details = h("details", { class: "sa-entry task-snapshot-card", "data-agent-id": view.key, "data-entry-id": entry.id },
					h("summary", {}, h("span", { class: "thead-main" }, pill, h("strong", {}, SNAPSHOT_TITLE), h("span", { class: "dim small" }, SNAPSHOT_STATUS))),
					h("div", { class: "sa-entry-content tbody" }, h("div", { class: "md" }),
						h("details", { class: "sa-snapshot-source" }, h("summary", {}, "Snapshot source"), h("pre", { class: "out" }))));
				details.open = retained.snapshotOpen === true;
				rowPills.set(details, pill);
				row = details;
			}
			const text = entry.text ?? "";
			subagentText(row.querySelector<HTMLElement>(".md")!, text, "markdown");
			updateEvidence(row.querySelector<HTMLDetailsElement>(".sa-snapshot-source")!, text);
			return row;
		}, {
			placement: entry.placement,
			text: () => deliverySearchText(view.key, entry),
			unmount: row => {
				retained.snapshotOpen = (row as HTMLDetailsElement).open;
				unmountRow(view, row);
			},
		});
	}

	function renderDelivery(key: string, view: SubagentView, entry: SubagentEntry): void {
		const rowKey = entryKey(view, entry.id);
		const structured = entry.kind === "structured-delivery";
		const data = structured ? rec(entry.structuredOutput)?.data : undefined;
		if (structured) updateRawEvidence(view, entry.structuredOutput, data !== undefined);
		if (entry.kind === "delivery" && entry.text?.startsWith(`<task-result id="${key}"`)) registerEnvelope(key, view, entry.text);
		// The exact envelope has one disclosure, not a second copy in the stream.
		const hidden = structured && !view.visibleStructured?.has(entry.id) || entry.kind === "delivery" && view.rawEvidence?.has(entry.text) === true;
		getSink().set(rowKey, current => {
			const label = entry.deliveryRole === "preview" ? PREVIEW_TITLE : entry.deliveryRole === "diagnostic" ? DIAGNOSTIC_TITLE : structured || entry.completeOutput ? FINAL_OUTPUT_TITLE : "Output";
			const row = current ?? createEntry(view, entry.id, label, "output");
			const header = row.querySelector<HTMLElement>(".sa-entry-label");
			if (header && current) for (const child of header.childNodes) if (child.nodeType === Node.TEXT_NODE) { child.textContent = label; break; }
			const body = row.querySelector<HTMLElement>(".sa-entry-content")!;
			const text = structured ? JSON.stringify(data, null, 2) : entry.text;
			subagentText(body, text ?? "", entry.completeOutput ? "final" : "markdown", data);
			let reference = body.querySelector<HTMLElement>(":scope > .sa-full-output-reference");
			if (entry.fullOutput) {
				if (!reference) { reference = h("div", { class: "sa-full-output-reference dim small" }); body.append(reference); }
				updateOwnedText(reference, `Full output: ${entry.fullOutput}`);
			} else reference?.remove();
			return row;
		}, {
			placement: entry.placement,
			hidden,
			text: () => hidden ? "" : deliverySearchText(view.key, entry),
			unmount: row => unmountRow(view, row),
		});
	}

	function renderEntry(key: string, view: SubagentView, entry: SubagentEntry): void {
		const previous = view.entries.get(entry.id);
		if (entry.kind !== "structured-delivery" && previous && sameValue(previous.rendered, entry)) {
			previous.rendered = entry;
			return;
		}
		const retained = previous ?? { rendered: entry };
		if (entry.kind === "message" && entry.message?.role === "assistant" && previous && assistantStreamAttempt(entry.message) > assistantStreamAttempt(previous.rendered.message)) {
			retractAssistantOnlyPreviews(view, previous.rendered);
		}
		retained.rendered = entry;
		view.entries.set(entry.id, retained);
		if (entry.kind === "tool") renderToolEntry(view, entry);
		else if (entry.kind === "snapshot") renderSnapshot(view, entry, retained);
		else if (entry.kind !== "message") renderDelivery(key, view, entry);
		else if (entry.message?.role === "assistant") renderAssistantRows(view, entry, entry.message, retained);
		else if (entry.message) registerMessageRow(view, entry, entry.message, retained);
	}

	function updateFallbackResult(key: string, view: SubagentView): void {
		if (!view.fallback) return;
		const { output, errors } = view.fallback;
		const finalOutput = subagentIngestion.delivery(key, output) ? "" : output;
		const error = errors.filter(text => !subagentIngestion.delivery(key, text, "diagnostic")).join("\n\n");
		const rowKey = `${view.prefix}:fallback`;
		if (!finalOutput && !error) { hideRow(view, rowKey); return; }
		getSink().set(rowKey, current => {
			const row = current ?? createEntry(view, "final", "Task result", "output");
			const body = row.querySelector<HTMLElement>(".sa-entry-content")!;
			if (!current) body.append(h("div", { class: "md sa-result" }), h("pre", { class: "sa-error" }));
			subagentText(body.querySelector<HTMLElement>(".sa-result")!, finalOutput, "final");
			subagentText(body.querySelector<HTMLElement>(".sa-error")!, error);
			return row;
		}, {
			text: () => fallbackSearchText(view.key, finalOutput, error),
			unmount: row => unmountRow(view, row),
		});
	}

	function indexDeliveryChanges(key: string, view: SubagentView, changes: SubagentRowChange[]): void {
		let affected: Set<string> | undefined;
		let envelopes: Set<RawEvidence> | undefined;
		let touchedWrappers: Set<SubagentEntry> | undefined;
		function record(entry: SubagentEntry | undefined, delta: 1 | -1): void {
			if (entry?.kind !== "delivery" && entry?.kind !== "structured-delivery") return;
			const structured = entry.kind === "structured-delivery";
			const alter = (value: unknown) => {
				const id = receivedKey(value);
				const index = view.structuredGroups ??= new Map();
				let group = index.get(id);
				if (!group) {
					index.set(id, group = { complete: 0, wrappers: new Map() });
					structuredGroups++;
				}
				if (!structured) group.complete += delta;
				else if (delta > 0) group.wrappers.set(entry.id, entry);
				else group.wrappers.delete(entry.id);
				(affected ??= new Set()).add(id);
			};
			if (structured) {
				const data = rec(entry.structuredOutput)?.data;
				if (data !== undefined) alter(data);
			} else if (entry.text !== undefined) {
				for (const pane of view.rawDependencies?.get(entry.text) ?? []) (envelopes ??= new Set()).add(pane);
				if (!entry.completeOutput) return;
				alter(entry.text);
				try {
					const parsed: unknown = JSON.parse(entry.text);
					if (parsed !== entry.text) alter(parsed);
				} catch { /* Plain complete text only matches that exact string. */ }
			}
		}
		for (const { before, after } of changes) {
			record(before, -1);
			if (after?.kind === "structured-delivery") (touchedWrappers ??= new Set()).add(after);
			record(after, 1);
		}
		if (envelopes) for (const pane of envelopes) pane.redundant = pane.dependencies?.every(text => subagentIngestion.delivery(key, text)) === true;
		if (affected) for (const id of affected) {
			const group = view.structuredGroups!.get(id)!;
			const before = group.shown;
			const after = !group.complete ? group.wrappers.values().next().value : undefined;
			group.shown = after;
			if (!group.complete && !group.wrappers.size && view.structuredGroups!.delete(id)) structuredGroups--;
			if (before?.id !== after?.id) {
				if (before) {
					view.visibleStructured?.delete(before.id);
					hideRow(view, entryKey(view, before.id));
				}
				if (after) {
					(view.visibleStructured ??= new Set()).add(after.id);
					// A previously hidden wrapper may become the only remaining output.
					if (!view.pendingRows?.has(after.id) && !touchedWrappers?.has(after)) renderEntry(key, view, after);
				}
			}
		}
	}

	function projectRow(key: string, view: SubagentView, change: SubagentRowChange, placement: SubagentEntry["placement"]): void {
		const { before, after } = change;
		const id = (after ?? before)!.id;
		const pending = view.pendingRows?.get(id);
		if (pending) {
			pending.entry = after;
			if (!after && before?.kind === "tool") retractToolRow(view, id);
			return;
		}
		if (after) {
			if (!before && scheduleRetainedRow && placement && !view.entries.has(id)) {
				const row: { entry?: SubagentEntry } = { entry: after };
				(view.pendingRows ??= new Map()).set(id, row);
				pendingRows++;
				const schedule = scheduleRetainedRow;
				const batch = currentBatch;
				schedule(placement, () => {
					if (subagentViews.get(key) !== view) return;
					if (view.pendingRows?.delete(id)) pendingRows--;
					if (!row.entry) return;
					const previous = scheduleRetainedRow;
					const previousBatch = currentBatch;
					scheduleRetainedRow = schedule;
					currentBatch = batch;
					try {
						renderEntry(key, view, row.entry);
						if (row.entry.kind === "delivery" || row.entry.kind === "structured-delivery") updateTitle(view);
					} finally {
						scheduleRetainedRow = previous;
						currentBatch = previousBatch;
					}
				});
			} else renderEntry(key, view, after);
			return;
		}
		if (before?.kind === "tool") retractToolRow(view, id);
		else {
			const row = view.entries.get(id);
			if (!row) return;
			view.entries.delete(id);
			if (row.prompt) {
				row.prompt.visible = false;
				if (updateAssignmentPrompt(view)) {
					updateTitle(view);
					if (!view.headerRetained) refreshWaitAgentLinks?.();
				}
			}
			for (let segment = 0; segment < (row.segments ?? 1); segment++) removeRow(view, entryKey(view, id, segment));
		}
	}

	function renderSubagentState(key: string, next: Record<string, unknown>, changes: SubagentRowChange[], metadata: "metadata" | "duration" | undefined, live = false): void {
		let view = subagentViews.get(key);
		if (!view) {
			view = { key, prefix: `child:${key.length}:${key}`, pills: new Set(), entries: new Map(), prompts: [], headerRetained: next.headerInPage !== false,
				...(typeof next.transcriptIndex === "number" && Number.isSafeInteger(next.transcriptIndex) && next.transcriptIndex >= 0 ? { headerIndex: next.transcriptIndex } : {}),
				...(typeof next.headerAnchor === "string" && next.headerAnchor ? { headerAnchor: next.headerAnchor } : {}),
				...(retainedPlacement(next.headerPlacement) ? { headerPlacement: retainedPlacement(next.headerPlacement) } : {}) };
			subagentViews.set(key, view);
			refreshWaitAgentLinks?.();
		}
		if (metadata === "duration") {
			view.elapsed = childDuration(next, subagentStatus(next));
			const mounted = getSink().mounted(titleKey(view));
			if (mounted) renderDuration(mounted, view.elapsed);
		} else if (metadata === "metadata") {
			const headerWasRetained = view.headerRetained;
			if (next.headerInPage === true) view.headerRetained = true;
			view.headerPlacement = retainedPlacement(next.headerPlacement) ?? view.headerPlacement;
			if (typeof next.transcriptIndex === "number" && Number.isSafeInteger(next.transcriptIndex) && next.transcriptIndex >= 0) view.headerIndex = next.transcriptIndex;
			view.headerAnchor = str(next.headerAnchor) || view.headerAnchor;
			updateSubagentMetadata(key, view, next);
			const promptChanged = updateAssignmentPrompt(view);
			if (!headerWasRetained && view.headerRetained || !view.headerRetained && promptChanged) refreshWaitAgentLinks?.();
			updateTitle(view);
			for (const { rendered } of view.entries.values()) if (rendered.kind === "tool") renderToolEntry(view, rendered);
		}
		const deliveryChanged = changes.some(({ before, after }) => before?.kind === "delivery" || before?.kind === "structured-delivery" || after?.kind === "delivery" || after?.kind === "structured-delivery");
		if (deliveryChanged) indexDeliveryChanges(key, view, changes);
		let placement: SubagentEntry["placement"];
		for (const change of changes) {
			// Unplaced history only knows its order within this owner's retained transcript.
			placement = change.after?.placement ?? placement;
			const { before, after } = change;
			const promotedKey = live && after?.kind === "tool" && (
				after.done && (!before?.done || before.isError !== after.isError || before.missingFinalResult && !after.missingFinalResult) ||
				toolOutputChanged(before?.result, after.result) || !sameValue(before?.preview, after.preview) ||
				before?.priorOutputs !== after.priorOutputs || before?.priorDiagnostics !== after.priorDiagnostics
			) ? entryKey(view, after.id) : undefined;
			const existing = promotedKey && getSink().has(promotedKey);
			projectRow(key, view, change, placement);
			if (existing) getSink().promote(promotedKey);
		}
		if (metadata === "metadata" || deliveryChanged) {
			updateFallbackResult(key, view);
			if (deliveryChanged) updateTitle(view);
		}
		if (changes.length || metadata) refreshFind();
		if (changes.length || metadata === "metadata") {
			updateEmpty();
			queueScroll();
		}
	}

	function replaySnapshot(frame: Record<string, unknown>, schedule: ScheduleRetainedSubagentRow, historical = false): void {
		const previous = scheduleRetainedRow;
		const previousBatch = currentBatch;
		scheduleRetainedRow = schedule;
		if (historical) currentBatch = --olderBatches;
		try { subagentIngestion.snapshot(frame, historical); }
		finally {
			scheduleRetainedRow = previous;
			currentBatch = previousBatch;
		}
		const payload = rec(frame.payload);
		const id = str(rec(payload?.progress)?.id) || str(payload?.id);
		const view = id ? subagentViews.get(id) : undefined;
		if (view) {
			const wasRetained = view.headerRetained;
			if (payload?.headerInPage === true) view.headerRetained = true;
			let coordinatesChanged = false;
			if (view.headerRetained) {
				const placement = retainedPlacement(payload?.headerPlacement);
				if (placement && !sameValue(placement, view.headerPlacement)) { view.headerPlacement = placement; coordinatesChanged = true; }
				const anchor = str(payload?.headerAnchor);
				if (anchor && anchor !== view.headerAnchor) { view.headerAnchor = anchor; coordinatesChanged = true; }
				if (typeof payload?.transcriptIndex === "number" && Number.isSafeInteger(payload.transcriptIndex) && payload.transcriptIndex >= 0 && payload.transcriptIndex !== view.headerIndex) {
					view.headerIndex = payload.transcriptIndex;
					coordinatesChanged = true;
				}
				if (!wasRetained || coordinatesChanged) updateTitle(view);
			}
			if (!wasRetained && view.headerRetained) {
				refreshWaitAgentLinks?.();
				refreshFind();
			}
		}
	}

	/** Project catalogue candidates with the exact keys that page replay will register. */
	function* searchSnapshot(frame: Record<string, unknown>): Generator<FindSearchEntry & Pick<TranscriptRowOptions, "placement" | "index" | "atBoundaryStart" | "pageAnchor">> {
		const payload = rec(frame.payload);
		if (!payload) return;
		const key = str(rec(payload.progress)?.id) || str(payload.id);
		if (!key) return;
		const scope = { prefix: `child:${key.length}:${key}` };
		const view = subagentViews.get(key);
		const scoped = subagentTranscript(payload.transcript);
		const results = retainedResultEntries(payload);
		const entries = results.length ? [...scoped.entries, ...results] : scoped.entries;
		const position = payload.transcriptIndex;
		const headerIndex = typeof position === "number" && Number.isSafeInteger(position) && position >= 0 ? position : undefined;
		const index = headerIndex ?? entries.find(entry => entry.placement)?.placement?.transcriptIndex;
		const rawEnvelope = rec(payload.result)?.rawEnvelope;
		const delivered = new Set<string>();
		const completeOutputs = new Set<string>();
		const toolIds = new Map<string, SubagentEntry>();
		for (const entry of entries) {
			if (entry.kind === "tool") toolIds.set(entry.id, entry);
			if (entry.kind !== "delivery" || entry.text === undefined) continue;
			delivered.add(entry.text);
			if (!entry.completeOutput) continue;
			completeOutputs.add(receivedKey(entry.text));
			try { completeOutputs.add(receivedKey(JSON.parse(entry.text))); } catch { /* A prose delivery matches only its text. */ }
		}
		if (!view?.headerRetained && payload.headerInPage !== false) {
			const fields = childTitleFields(payload, scoped);
			const prompt = entries.find(({ message }) => message?.role === "user" && message.display !== false && message.customType !== "async-result" && !parentIrcRecord(message));
			const hasPrompt = !!prompt && matchesTaskAssignment(contentText(prompt.message?.content).trim().replace(/\r\n?/g, "\n"), fields.taskText.trim().replace(/\r\n?/g, "\n"));
			const rawNeeded = typeof rawEnvelope === "string" && (showRawEvidence || taskEnvelopeDependencies(key, rawEnvelope)?.every(text => delivered.has(text)) !== true);
			const placement = retainedPlacement(payload.headerPlacement);
			if (!hasPrompt || titleHasDetails(fields) || rawNeeded) yield { key: titleKey(scope), placement, index: headerIndex,
				atBoundaryStart: !placement && headerIndex !== undefined, pageAnchor: str(payload.headerAnchor) || undefined, text: () => titleSearchText(key, fields, hasPrompt) };
		}
		const seen = new Set<string>();
		const structuredData = new Set<string>();
		for (const entry of entries) {
			const { placement, message } = entry;
			const rowKey = entryKey(scope, entry.id);
			if (entry.kind === "tool") {
				if (seen.has(rowKey)) continue;
				seen.add(rowKey);
				const id = `${key}:${entry.id.slice(5)}`;
				yield { key: rowKey, placement, index, text: () => {
					const card: ToolCard = { id, name: "tool", transportName: "tool", args: {}, status: "pending" };
					applyToolEntry(card, entry, payload.registryInactive === true);
					return [`Task: ${key}`, ...visibleSearchText(id, card)].join("\n");
				} };
			} else if (message?.role === "assistant") {
				let previousPlacement = placement;
				for (const part of assistantParts(entry, message)) {
					if ("id" in part) {
						const toolId = `tool:${part.id}`;
						previousPlacement = entry.toolPlacements?.[part.id] ?? toolIds.get(toolId)?.placement;
						const toolKey = entryKey(scope, toolId);
						if (toolIds.has(toolId) || seen.has(toolKey)) continue;
						seen.add(toolKey);
						const id = `${key}:${part.id}`;
						const name = str(part.call.name) || "tool";
						yield { key: toolKey, placement: previousPlacement, index, text: () => [`Task: ${key}`, ...visibleSearchText(id, {
							id, name, transportName: name, args: rec(part.call.arguments) ?? {}, status: "pending", intent: str(part.call.intent),
						})].join("\n") };
					} else if (part.message) {
						const { message: projected, index: segment } = part;
						yield { key: entryKey(scope, entry.id, segment), placement: entry.segmentPlacements?.[segment] ?? previousPlacement, index,
							text: () => messageRowText(key, entry, projected, segment === 0) };
					}
				}
			} else if (entry.kind === "message") {
				if (!message || !messageVisible(entry, message)) continue;
				yield { key: rowKey, placement, index, text: () => messageRowText(key, entry, message) };
			} else {
				let deliveryKey = rowKey;
				if (entry.kind === "structured-delivery") {
					const data = rec(entry.structuredOutput)?.data;
					if (data === undefined) continue;
					const value = receivedKey(data);
					const known = view?.structuredGroups?.get(value);
					if (structuredData.has(value) || completeOutputs.has(value) || known?.complete || known?.shown) continue;
					structuredData.add(value);
				} else if (entry.kind === "delivery" && entry.text !== undefined) {
					if (entry.text === rawEnvelope || entry.text.startsWith(`<task-result id="${key}"`) || view?.rawEvidence?.has(entry.text)) continue;
					const canonical = subagentIngestion.delivery(key, entry.text);
					if (canonical) deliveryKey = entryKey(scope, canonical.id);
				}
				if (seen.has(deliveryKey)) continue;
				seen.add(deliveryKey);
				yield { key: deliveryKey, placement, index, text: () => deliverySearchText(key, entry) };
			}
		}
		if (!view) {
			const { output, errors } = fallbackEvidence(payload);
			const finalOutput = delivered.has(output) ? "" : output;
			const error = errors.filter(text => !delivered.has(text)).join("\n\n");
			if (finalOutput || error) yield { key: `${scope.prefix}:fallback`, index, text: () => fallbackSearchText(key, finalOutput, error) };
		}
	}

	function configureEvidence(showRaw: boolean): void {
		if (showRawEvidence === showRaw) return;
		showRawEvidence = showRaw;
		for (const view of subagentViews.values()) if (view.rawEvidence) updateTitle(view);
		refreshFind();
	}

	function findDelivery(id: string, envelope: string): HTMLElement | undefined {
		const view = subagentViews.get(id);
		if (!view) return;
		const output = completeTaskEnvelopeOutput(envelope, id);
		const entry = output && subagentIngestion.delivery(id, output);
		const sink = getSink();
		if (entry && !view.rawEvidence?.has(entry.text)) {
			const row = sink.reveal(entryKey(view, entry.id));
			if (row?.isConnected && !row.hidden) return row;
		}
		const pane = view.rawEvidence?.get(envelope);
		if (!pane || !rawVisible(pane)) return;
		const title = sink.reveal(titleKey(view));
		return title ? titleEvidence.get(title)?.get(pane) : undefined;
	}

	function clear(): void {
		subagentIngestion.clear();
		subagentViews.clear();
		launchAssignments.clear();
		pendingRows = pendingRegistrations = rawEvidence = structuredGroups = 0;
		olderBatches = 0;
		currentBatch = 0;
	}

	function scaleStats() {
		return {
			childViews: subagentViews.size, childLaunchAssignments: launchAssignments.size,
			childPendingRows: pendingRows, childPendingRegistrations: pendingRegistrations,
			childRawEvidence: rawEvidence, childStructuredGroups: structuredGroups,
		};
	}

	return { ingestion: subagentIngestion, replaySnapshot, searchSnapshot, findDelivery, retainedHeaderKey: (id: string): string | undefined => {
		const view = subagentViews.get(id);
		return view?.headerRetained ? titleKey(view) : undefined;
	}, originalAgentTarget: (id: string): (() => HTMLElement | undefined) | undefined => {
		const view = subagentViews.get(id);
		if (!view || !view.headerRetained && !view.assignmentPrompt) return;
		return () => subagentViews.get(id) === view
			? (view.headerRetained ? getSink().reveal(titleKey(view)) : undefined) ?? (view.assignmentPrompt ? getSink().reveal(view.assignmentPrompt) : undefined)
			: undefined;
	}, taskAssignments: (id: string): readonly TaskAssignment[] => launchAssignments.get(id) ?? [], configureEvidence, clear, scaleStats };
}
