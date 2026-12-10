// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { projectStructuredQuestions, questionSummaryText, type QuestionSummary } from "../../../shared/question-summary";
import { sameReceived } from "../../../shared/tool-result";
import { projectFormQuestions } from "../session/form-dialog";
import { renderQuestionSummary } from "./question-summary-view";
import { supportedLinkKind } from "../../../shared/link-kind";
import { consumeButtonActivation, copyButton, h, rec, str } from "../../dom";
import type { VscodeButton } from "../../controls";
import { highlight, languageFor } from "../../highlight";
import { fileLink } from "../../links";
import { updateOwnedText } from "./received-text";
import { formatToolDuration } from "./tool-duration";

interface PresentationRow {
	text: string;
	path?: string;
	line?: number;
	column?: number;
	agentId?: string;
	agentTarget?: TaskAssignment["getTarget"];
	brief?: string;
	source?: { index: number; code: string; language?: string };
}
interface Presentation {
	title: string;
	rows: PresentationRow[];
	questions?: QuestionSummary[];
}

/** An existing child row with an explicit relationship to the scoped launch call. */
export interface TaskAssignment {
	id: string;
	index: number | undefined;
	getTarget: () => HTMLElement | undefined;
	text: string;
}

type OriginalAgentTarget = (id: string) => TaskAssignment["getTarget"] | undefined;
const signatures = new WeakMap<HTMLElement, { view: Presentation | undefined; status: string; toolName: string; fileLinks: boolean }>();
const evalSourceText = new WeakMap<HTMLElement, string>();

function records(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.flatMap(item => { const row = rec(item); return row ? [row] : []; }) : [];
}
function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function fields(value: Record<string, unknown>, names: readonly string[]): string {
	return names.flatMap(name => {
		const item = value[name];
		return typeof item === "string" || typeof item === "boolean" || number(item) !== undefined ? [`${name}: ${String(item)}`] : [];
	}).join(" · ");
}
function resolvedPath(path: string, cwd: unknown): string {
	if (!path || /^(?:[a-z][a-z\d+.-]*:|[/\\])/i.test(path) || typeof cwd !== "string" || !cwd) return path;
	return `${cwd.replace(/[/\\]+$/, "")}/${path}`;
}
function location(path: string, details: Record<string, unknown>, text = path, line?: number, column?: number): PresentationRow {
	// URL-shaped search/read targets stay plain text: presentation must never fetch them.
	const target = resolvedPath(path, details.cwd);
	return { text, path: target && !/^[a-z][a-z\d+.-]*:\/\//i.test(target) ? target : undefined, line, column };
}
function metadata(details: Record<string, unknown>, names: readonly string[]): PresentationRow[] {
	const text = fields(details, names);
	return text ? [{ text }] : [];
}
function background(details: Record<string, unknown>): PresentationRow[] {
	const job = rec(details.async);
	const service = rec(details.service);
	return [
		...(job ? metadata(job, ["jobId", "type", "state"]) : []),
		...(service ? metadata(service, ["name", "state", "ready", "timedOut", "pid"]) : []),
	];
}

function searchPresentation(name: string, args: Record<string, unknown>, details: Record<string, unknown>): Presentation {
	const rows: PresentationRow[] = [];
	const query = str(args.pattern) || str(args.query);
	if (query) rows.push({ text: query });
	rows.push(...metadata(details, ["scopePath", "matchCount", "fileCount", "coverage", "timedOut", "truncated", "error"]));
	if (name === "find") {
		for (const hit of records(details.hits)) {
			const path = str(hit.rel);
			const ranges = records(hit.ranges);
			if (!ranges.length && path) rows.push(location(path, details));
			for (const range of ranges) rows.push(location(path, details, `${path}:${String(range.start)}–${String(range.end)}`, number(range.start)));
		}
	} else if (Array.isArray(details.fileMatches)) {
		for (const file of records(details.fileMatches)) {
			const path = str(file.path);
			rows.push(location(path, details, `${path}${number(file.count) !== undefined ? ` · ${file.count} matches` : ""}`));
		}
	} else {
		for (const path of strings(details.files)) rows.push(location(path, details));
	}
	for (const path of strings(details.missingPaths)) rows.push({ text: `Missing path: ${path}` });
	for (const path of strings(details.binaryMatches)) rows.push(location(path, details, `Binary match: ${path}`));
	return { title: name === "grep" ? "Search matches" : name === "find" ? "Verified search locations" : "Files", rows };
}

/** LSP returns formatted text plus action/success metadata, not structured diagnostic objects. */
function lspPresentation(args: Record<string, unknown>, details: Record<string, unknown>, content: unknown): Presentation {
	const action = str(details.action) || str(args.action);
	const request = rec(details.request) ?? args;
	const rows = metadata(details, ["action", "serverName", "success"]);
	if (str(request.file)) rows.push(location(str(request.file), details, str(request.file), number(request.line)));
	const directories: string[] = [];
	let file = str(request.file);
	for (const block of records(content)) {
		if (block.type !== "text" || typeof block.text !== "string") continue;
		for (const line of block.text.split("\n")) {
			// Upstream grouped diagnostics: # dir/, ## file, then line:column [severity].
			const heading = /^(#+) (.+)$/.exec(line);
			if (heading) {
				const name = heading[2];
				directories.length = heading[1].length - 1;
				if (name.endsWith("/")) { directories.push(name); file = ""; }
				else file = directories.join("") + name;
				continue;
			}
			const diagnostic = /^(?:(.+):)?(\d+):(\d+) \[(error|warning|info|hint)\](?: |$)/.exec(line.trim());
			if (diagnostic && (diagnostic[1] || file)) {
				const path = diagnostic[1] || file;
				rows.push(location(path, details, `${path}:${diagnostic[2]}:${diagnostic[3]} · ${diagnostic[4]}`, Number(diagnostic[2]), Number(diagnostic[3])));
				continue;
			}
			const target = /^ {2}(.+):(\d+):(\d+)$/.exec(line);
			if (target) rows.push(location(target[1], details, `${target[1]}:${target[2]}:${target[3]}`, Number(target[2]), Number(target[3])));
		}
	}
	return { title: action === "diagnostics" ? "Diagnostics" : "Language server locations", rows };
}

function assignmentText(text: string): string {
	return text.trim().replace(/\r\n?/g, "\n");
}

export function matchesTaskAssignment(prompt: string, assignment: string): boolean {
	return !!assignment && (prompt === assignment || prompt === `Complete assignment thoroughly:\n\n${assignment}`);
}

function taskBriefs(args: Record<string, unknown>, assignments: readonly TaskAssignment[]): PresentationRow[] {
	const tasks = Array.isArray(args.tasks) && args.tasks.length ? args.tasks : undefined;
	const briefs: { index: number; name: string; text: string; comparable: string }[] = [];
	const counts = new Map<string, number>();
	for (const [index, raw] of (tasks ?? [args]).entries()) {
		const item = rec(raw);
		if (!item) continue;
		const steps = Array.isArray(item.steps) ? item.steps : [];
		let text = str(item.task);
		let comparable = assignmentText(text);
		if (!text && steps.length) {
			const validSteps = steps.flatMap((step, i) => typeof step === "string" ? [{ index: i + 1, text: step }] : []);
			text = validSteps.map(step => `## Step ${step.index}\n${step.text}`).join("\n\n");
			comparable = validSteps.map(step => `## Step ${step.index}\n${assignmentText(step.text)}`).join("\n");
		}
		if (!comparable) continue;
		briefs.push({ index, name: str(item.name), text, comparable });
		counts.set(comparable, (counts.get(comparable) ?? 0) + 1);
	}
	const rows: PresentationRow[] = [];
	const context = tasks ? str(args.context) : "";
	if (context.trim()) rows.push({ text: "Shared context", brief: context });
	const children = assignments.map(child => ({ child, text: assignmentText(child.text) }));
	for (const brief of briefs) {
		// A batch index is authoritative. Older receipts without an index can match
		// identical text only when it identifies one item in this explicit launch.
		const matches = children.filter(({ child, text }) => matchesTaskAssignment(text, brief.comparable) &&
			(!tasks || child.index === brief.index || child.index === undefined && counts.get(brief.comparable) === 1));
		if (matches.length === 1) continue;
		const label = tasks ? `Task brief · ${brief.name || `Task ${brief.index + 1}`}` : "Task brief";
		rows.push({ text: label, brief: brief.text });
	}
	return rows;
}

function taskPresentation(args: Record<string, unknown>, details: Record<string, unknown>, assignments: readonly TaskAssignment[]): Presentation {
	const agents = new Map<string, Record<string, unknown>>();
	for (const agent of [...records(details.progress), ...records(details.results)]) {
		const id = str(agent.id);
		if (id) agents.set(id, agent);
	}
	const targets = new Map(assignments.map(({ id, getTarget }) => [id, getTarget]));
	for (const id of targets.keys()) if (!agents.has(id)) agents.set(id, {});
	const rows: PresentationRow[] = [];
	for (const [id, agent] of agents) {
		const status = fields(agent, ["status"]);
		const summary = [fields(agent, ["agent"]), status && `At launch: ${status}`,
			fields(agent, ["description", "currentTool", "exitCode", "durationMs", "requests", "tokens"])].filter(Boolean).join(" · ");
		rows.push({ agentId: id, agentTarget: targets.get(id), text: summary ? `${id} · ${summary}` : id });
	}
	if (!agents.size) {
		for (const item of Array.isArray(args.tasks) && args.tasks.length ? records(args.tasks) : [args]) {
			const text = fields(item, ["name", "agent"]);
			if (text) rows.push({ text });
		}
	}
	rows.push(...taskBriefs(args, assignments), ...metadata(details, ["totalDurationMs"]), ...background(details).map(row => ({ ...row, text: `At launch: ${row.text}` })));
	return { title: "Agents", rows };
}

interface WaitRow {
	id: string;
	agentId?: string;
	kind: string;
	state: string;
	label: string;
	log?: string;
}

export function waitSummary(details: Record<string, unknown> | undefined, status: string): string {
	if (status === "interrupted" || details?.interrupted === true) return "Interrupted";
	if (status === "error") return "Failed";
	if (status === "missing") return "No final result received";
	if (status === "pending") return "Pending";
	const jobs = records(details?.jobs);
	const running = jobs.filter(job => job.status === "running").length;
	const agents = records(details?.agents).filter(agent => agent.live === true).length;
	const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
	if (status === "running") {
		if (running) return `Waiting on ${running === jobs.length ? count(running, "job") : `${running} of ${jobs.length} jobs`}`;
		return agents ? `Waiting on ${count(agents, "agent")}` : "Waiting";
	}
	const outcomes = [running && `${count(running, "job")} still running`, agents && `${count(agents, "agent")} still active`];
	for (const outcome of ["failed", "cancelled", "completed"]) {
		const total = jobs.filter(job => job.status === outcome).length;
		if (total) outcomes.push(`${total} ${outcome}`);
	}
	return ["Wait ended", ...outcomes.filter(Boolean)].join(" · ");
}

function waitLog(job: Record<string, unknown>): string | undefined {
	if (job.type !== "bash") return;
	const meta = rec(job.meta);
	const source = rec(meta?.source);
	const value = str(source?.value);
	if (source?.type === "internal" && /^(?:local|artifact):\/\/[^\s]+$/i.test(value) && supportedLinkKind(value) === "native") return value;
	// OMP names a captured output spill local://<artifactId>.log.
	const artifactId = str(rec(meta?.truncation)?.artifactId);
	if (/^\d+$/.test(artifactId)) return `local://${artifactId}.log`;
}

function waitWord(value: unknown): string {
	const word = str(value);
	return word ? word[0].toUpperCase() + word.slice(1).replaceAll("_", " ") : "";
}

function waitRows(details: Record<string, unknown> | undefined): WaitRow[] {
	const rows: WaitRow[] = [];
	for (const job of records(details?.jobs)) {
		const id = str(job.id);
		const elapsed = number(job.durationMs);
		const exitCode = number(job.exitCode);
		const state = [waitWord(job.status), elapsed !== undefined && elapsed >= 0 ? formatToolDuration(elapsed) : "", exitCode === undefined ? "" : `exit ${exitCode}`].filter(Boolean).join(" · ");
		rows.push({ id: id || "Job", agentId: job.type === "task" ? str(job.agentUrlId) || id || undefined : undefined,
			kind: waitWord(job.type), state, label: [str(job.intent) || str(job.label), str(job.stage)].filter(Boolean).join(" · "), log: waitLog(job) });
	}
	for (const agent of records(details?.agents)) {
		const age = number(agent.ageMs);
		const state = [agent.live === true ? "Active" : agent.live === false ? "No active turn" : "", age !== undefined && age >= 0 ? formatToolDuration(age) : ""].filter(Boolean).join(" · ");
		rows.push({ id: str(agent.id) || "Agent", agentId: str(agent.id) || undefined, kind: "Agent", state, label: str(agent.activity) });
	}
	for (const cancelled of records(details?.cancelled)) rows.push({ id: str(cancelled.id) || "Job", kind: "", state: waitWord(cancelled.status), label: "" });
	return rows;
}

function todoPresentation(details: Record<string, unknown>): Presentation {
	const rows = metadata(details, ["op", "storage"]);
	for (const phase of records(details.phases)) {
		if (str(phase.name)) rows.push({ text: str(phase.name) });
		for (const task of records(phase.tasks)) rows.push({ text: `${str(task.status)} · ${str(task.content)}` });
	}
	return { title: "Plan", rows };
}

function questionPresentation(args: Record<string, unknown>, details: Record<string, unknown>): Presentation | undefined {
	const answers = records(details.answers);
	const form = typeof args.html === "string";
	const submitted = new Map<string, { question: string; answer: string }>();
	const rows: PresentationRow[] = [];
	if (details.timedOut === true && (!form || answers.length)) rows.push({ text: "Timed out; form values submitted automatically — not a user choice" });
	for (const { name, question, answer } of answers) {
		if (typeof question !== "string" || typeof answer !== "string") continue;
		if (!form) rows.push({ text: `${question}\n${answer}` });
		else if (typeof name === "string" && !submitted.has(name)) submitted.set(name, { question, answer });
	}
	const questions = typeof args.html === "string" ? projectFormQuestions(args.html, submitted) : projectStructuredQuestions(args);
	return rows.length || questions.length ? { title: "Questions and answers", rows, questions } : undefined;
}

function evalPresentation(args: Record<string, unknown>, details: Record<string, unknown>): Presentation {
	const rows = metadata(details, ["language", "isError", "notice"]);
	const resultCells = records(details.cells);
	const argumentCells = Array.isArray(args.cells) ? records(args.cells) : [args];
	const cells = Array.isArray(details.cells) ? resultCells : argumentCells;
	for (const cell of cells) {
		const text = fields(cell, ["index", "title", "language", "status", "durationMs", "exitCode"]);
		if (text) rows.push({ text });
	}
	const sources = argumentCells.some(cell => typeof cell.code === "string" && cell.code) ? argumentCells : resultCells;
	for (const [position, cell] of sources.entries()) {
		if (typeof cell.code !== "string" || !cell.code) continue;
		const language = str(cell.language) || str(args.language) || str(details.language);
		const index = typeof cell.index === "number" && Number.isInteger(cell.index) ? cell.index : position;
		const label = sources.length > 1 ? `Cell ${index} code` : "Code";
		rows.push({ text: language ? `${label} · ${language}` : label, source: { index, code: cell.code, language } });
	}
	rows.push(...background(details));
	return { title: "Evaluation", rows };
}

function presentation(name: string, args: Record<string, unknown>, details: Record<string, unknown>, content: unknown, assignments: readonly TaskAssignment[]): Presentation | undefined {
	switch (name) {
		case "grep": case "glob": case "find": return searchPresentation(name, args, details);
		case "lsp": return lspPresentation(args, details, content);
		case "task": return taskPresentation(args, details, assignments);
		case "todo": return todoPresentation(details);
		case "ask": return questionPresentation(args, details);
		case "eval": return evalPresentation(args, details);
		case "bash": return { title: "Shell execution", rows: [...metadata(details, ["cwd", "exitCode", "timedOut", "timeoutSeconds", "timeoutDisabled", "wallTimeMs", "terminalId"]), ...background(details)] };
		default: return undefined;
	}
}

/** Search the same rich rows and fallback briefs that the mounted card shows. */
export function toolPresentationSearchText(name: string, args: Record<string, unknown>, result: { content?: unknown; details?: Record<string, unknown> } | undefined, status: string, assignments: readonly TaskAssignment[] = []): string[] {
	if (name === "wait") {
		const text = [waitSummary(result?.details, status)];
		for (const row of waitRows(result?.details)) {
			text.push(row.id, row.kind, row.state, row.label);
			if (row.log) text.push("Open log");
		}
		return text;
	}
	const view = presentation(name, args, result?.details ?? {}, result?.content, assignments);
	if (!view) return [];
	const text = name === "ask" ? questionSummaryText(view.questions ?? []) : [`${view.title} · ${status}`];
	for (const row of view.rows) {
		text.push(row.text);
		if (row.brief !== undefined) text.push(row.brief);
		if (row.source) text.push(row.source.code);
	}
	return text;
}

const agentTargets = new WeakMap<VscodeButton, TaskAssignment["getTarget"]>();

function agentLink(id: string, label: string, getTarget: TaskAssignment["getTarget"]): VscodeButton {
	const button = h("button", { type: "button", class: "tool-agent-link", "data-agent-target": id, title: `Show original agent ${id}`, onkeydown: consumeButtonActivation, onclick: () => {
		// Resolve on activation, after the destination may have been virtualized or hidden.
		const target = agentTargets.get(button)?.();
		if (!target?.isConnected) return;
		if (target instanceof HTMLDetailsElement) target.open = true;
		for (let parent = target.parentElement; parent; parent = parent.parentElement) if (parent instanceof HTMLDetailsElement) parent.open = true;
		target.scrollIntoView({ block: "nearest" });
		const focus = target instanceof HTMLDetailsElement ? target.querySelector("summary") : target;
		focus?.focus({ preventScroll: true });
	} }, label);
	agentTargets.set(button, getTarget);
	return button;
}

const lastWaitRows = new WeakMap<HTMLElement, WaitRow[]>();
function renderWaitRows(host: HTMLElement, rows: WaitRow[], originalAgentTarget: OriginalAgentTarget | undefined): void {
	const previous = lastWaitRows.get(host);
	lastWaitRows.set(host, rows);
	const existing = host.querySelector<HTMLUListElement>(".wait-rows");
	if (!rows.length) { if (existing || host.firstChild) host.replaceChildren(); return; }
	const list = existing ?? h("ul", { class: "wait-rows", "data-tool-family": "wait", "aria-label": "Background jobs and agents" });
	if (!existing) host.replaceChildren(list);
	for (const [index, row] of rows.entries()) {
		const before = previous?.[index];
		const current = list.children[index];
		if (!current || before?.id !== row.id) {
			const item = h("li", { class: "wait-row" },
				h("div", { class: "wait-row-head" }, h("strong", { class: "no-link" }, row.id),
					h("span", { class: "wait-kind" }), h("span", { class: "wait-state" })),
				h("div", { class: "wait-row-detail" }, h("span", { class: "wait-label no-link" })));
			if (current) current.replaceWith(item);
			else list.append(item);
		}
		const item = list.children[index];
		const name = item.querySelector<HTMLElement>(".wait-row-head > :first-child")!;
		const target = row.agentId ? originalAgentTarget?.(row.agentId) : undefined;
		if (row.agentId && target) {
			if (name.dataset.agentTarget === row.agentId) agentTargets.set(name as VscodeButton, target);
			else name.replaceWith(agentLink(row.agentId, row.id, target));
		} else if (name.dataset.agentTarget !== undefined) name.replaceWith(h("strong", { class: "no-link" }, row.id));
		const kind = item.querySelector<HTMLElement>(".wait-kind")!;
		const state = item.querySelector<HTMLElement>(".wait-state")!;
		const label = item.querySelector<HTMLElement>(".wait-label")!;
		updateOwnedText(kind, row.kind);
		updateOwnedText(state, row.state);
		updateOwnedText(label, row.label);
		const detail = label.parentElement!;
		const log = detail.querySelector<HTMLElement>(".ext-link");
		if (log?.dataset.url !== row.log) {
			log?.remove();
			if (row.log) detail.append(h("a", { class: "ext-link", role: "link", tabindex: "0", "data-url": row.log, title: row.log, "aria-label": `Open log for ${row.id}` }, "Open log"));
		}
		detail.hidden = !row.label && !row.log;
	}
	while (list.children.length > rows.length) list.lastElementChild?.remove();
}

function samePresentationRow(before: PresentationRow | undefined, row: PresentationRow): boolean {
	return before?.text === row.text && before.path === row.path && before.line === row.line && before.column === row.column && before.agentId === row.agentId && before.agentTarget === row.agentTarget && before.brief === row.brief && before.source?.index === row.source?.index && before.source?.code === row.source?.code && before.source?.language === row.source?.language;
}

function presentationItem(row: PresentationRow, fileLinks: boolean): HTMLLIElement {
	if (row.source) {
		const { code, language } = row.source;
		const source = h("code", { class: "hljs" });
		const html = highlight(code, language ? languageFor(language) : undefined);
		if (html === undefined) source.textContent = code;
		else source.innerHTML = html;
		evalSourceText.set(source, code);
		return h("li", { class: "eval-source" }, h("div", { class: "codeblock no-link" },
			h("div", { class: "code-head" }, h("span", {}, row.text), copyButton(() => evalSourceText.get(source) ?? source.textContent ?? "", "Copy code")), h("pre", {}, source)));
	}
	const content = row.agentId && row.agentTarget ? agentLink(row.agentId, row.text, row.agentTarget)
		: row.path && fileLinks ? fileLink(row.path, row.text, row.line) : h("span", {}, row.text);
	if (row.column !== undefined) content.dataset.col = String(row.column);
	return h("li", {}, content, row.brief === undefined ? null : h("pre", { class: "task-brief-text" }, row.brief));
}

function renderEvalPresentation(host: HTMLElement, view: Presentation, status: string, previous: readonly PresentationRow[]): void {
	const root = host.querySelector<HTMLElement>(":scope > [data-tool-family=eval]");
	const title = root?.querySelector<HTMLElement>(".tool-presentation-title") ?? h("div", { class: "tool-presentation-title" });
	const sources = root?.querySelector<HTMLUListElement>(".eval-source-list") ?? h("ul", { class: "eval-source-list" });
	const rows = root?.querySelector<HTMLUListElement>(".eval-metadata") ?? h("ul", { class: "eval-metadata" });
	if (!root) host.replaceChildren(h("div", { class: "tool-presentation", "data-tool-family": "eval" }, title, sources, rows));
	const titleText = `${view.title} · ${status}`;
	if (title.textContent !== titleText) title.textContent = titleText;
	const sourceRows = view.rows.filter(row => row.source);
	const metadataRows = view.rows.filter(row => !row.source);
	sources.hidden = !sourceRows.length;
	const previousSources = previous.filter(row => row.source);
	const existing = Array.from(sources.children);
	const used = new Set<Element>();
	const nextItems: Element[] = [];
	for (const row of sourceRows) {
		const sourceInfo = row.source;
		if (!sourceInfo) continue;
		const oldIndex = previousSources.findIndex((before, itemIndex) => !!existing[itemIndex] && !used.has(existing[itemIndex]) && before.source?.index === sourceInfo.index);
		const item = oldIndex >= 0 ? existing[oldIndex] as HTMLLIElement : presentationItem(row, false);
		used.add(item);
		nextItems.push(item);
		if (oldIndex >= 0) {
			const before = previousSources[oldIndex];
			const label = item.querySelector<HTMLElement>(".code-head > span");
			if (label && label.textContent !== row.text) label.textContent = row.text;
			if (before.source?.code !== sourceInfo.code || before.source?.language !== sourceInfo.language) {
				const code = item.querySelector<HTMLElement>(".codeblock > pre > code");
				if (code) {
					evalSourceText.set(code, sourceInfo.code);
					const html = highlight(sourceInfo.code, sourceInfo.language ? languageFor(sourceInfo.language) : undefined);
					if (html === undefined) code.textContent = sourceInfo.code;
					else code.innerHTML = html;
				}
			}
		}
	}
	for (const item of existing) if (!used.has(item)) item.remove();
	for (const [index, item] of nextItems.entries()) {
		const current = sources.children[index];
		if (item !== current) sources.insertBefore(item, current ?? null);
	}
	rows.hidden = !metadataRows.length;
	rows.replaceChildren(...metadataRows.map(row => presentationItem(row, false)));
}

function renderTaskPresentation(host: HTMLElement, view: Presentation, status: string, previous: readonly PresentationRow[]): void {
	const root = host.querySelector<HTMLElement>(":scope > [data-tool-family=task]");
	const title = root?.querySelector<HTMLElement>(".tool-presentation-title") ?? h("div", { class: "tool-presentation-title" });
	const list = root?.querySelector<HTMLUListElement>("ul") ?? h("ul");
	if (!root) host.replaceChildren(h("div", { class: "tool-presentation no-link", "data-tool-family": "task" }, title, list));
	updateOwnedText(title, `${view.title} · ${status}`);
	list.hidden = !view.rows.length;
	const items = Array.from(list.children);
	const agents = new Map<string, Element>();
	for (const [index, row] of previous.entries()) {
		if (row.agentId && row.agentTarget) agents.set(row.agentId, items[index]);
	}
	const focused = document.activeElement;
	for (const [index, row] of view.rows.entries()) {
		const owned = row.agentId && row.agentTarget ? agents.get(row.agentId) : undefined;
		const item = owned ?? (samePresentationRow(previous[index], row) ? items[index] : undefined) ?? presentationItem(row, false);
		if (owned && row.agentTarget) {
			const button = owned.firstElementChild as VscodeButton;
			agentTargets.set(button, row.agentTarget);
			updateOwnedText(button, row.text);
		}
		const current = list.children[index];
		if (item !== current) list.insertBefore(item, current ?? null);
	}
	while (list.children.length > view.rows.length) list.lastElementChild?.remove();
	if (focused instanceof HTMLElement && document.activeElement !== focused && list.contains(focused)) focused.focus({ preventScroll: true });
}

/** Render rich evidence and return the safe, short header preview for an HTML ask. */
export function renderToolPresentation(host: HTMLElement, toolName: string, args: Record<string, unknown>, result: { content?: unknown; details?: Record<string, unknown> } | undefined, status: string, fileLinks = true, assignments: readonly TaskAssignment[] = [], originalAgentTarget?: OriginalAgentTarget): string | undefined {
	if (toolName === "wait") {
		signatures.delete(host);
		renderWaitRows(host, waitRows(result?.details), originalAgentTarget);
		return;
	}
	lastWaitRows.delete(host);
	const view = presentation(toolName, args, result?.details ?? {}, result?.content, assignments);
	const firstQuestion = toolName === "ask" && typeof args.html === "string" ? view?.questions?.find(question => question.prompt || question.heading || question.choices.length) : undefined;
	const askBrief = (firstQuestion?.prompt || firstQuestion?.heading || firstQuestion?.choices[0])?.replace(/\s+/g, " ").slice(0, 180);
	const previous = signatures.get(host);
	if (previous?.toolName === toolName && previous.fileLinks === fileLinks && previous.status === status && previous.view?.title === view?.title && sameReceived(previous.view?.questions, view?.questions) && previous.view?.rows.length === view?.rows.length && view?.rows.every((row, index) => samePresentationRow(previous.view?.rows[index], row))) return askBrief;
	signatures.set(host, { view, status, toolName, fileLinks });
	if (!view) { host.replaceChildren(); return; }
	if (toolName === "ask") {
		const summary = renderQuestionSummary(view.questions ?? []);
		host.replaceChildren(h("div", { class: "tool-presentation no-link", "data-tool-family": "ask" }, summary, ...view.rows.map(row => h("p", {}, row.text))));
		return askBrief;
	}
	if (toolName === "task") {
		renderTaskPresentation(host, view, status, previous?.toolName === "task" ? previous.view?.rows ?? [] : []);
		return askBrief;
	}
	if (toolName === "eval") {
		renderEvalPresentation(host, view, status, previous?.toolName === "eval" ? previous.view?.rows ?? [] : []);
		return askBrief;
	}
	const rows = view.rows.map(row => presentationItem(row, fileLinks));
	host.replaceChildren(h("div", { class: "tool-presentation", "data-tool-family": toolName }, h("div", { class: "tool-presentation-title" }, `${view.title} · ${status}`), rows.length ? h("ul", {}, ...rows) : null));
}
