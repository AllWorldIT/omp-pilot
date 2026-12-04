// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { UiRequest } from "../../../shared/protocol";
import { projectStructuredQuestions, type QuestionSummary } from "../../../shared/question-summary";
import { projectFormQuestions } from "../session/form-dialog";
import { renderQuestionSummary } from "./question-summary-view";
import { ircCustomType, parentIrcRecord } from "../../../shared/irc";
import { findMentions, splitContext } from "../../../shared/mentions";
import { PLAN_PROMPT_PREFIX } from "../../../shared/permissions";
import { assistantPhase } from "../../../shared/transcript-presentation";
import { toolCommandChanges, toolCommandLabel, toolCommandSummary, type ToolCommandChanges } from "../../../shared/tool-command-notice";
import { isAnswerRequestMethod, isHostTranscriptType, SUBAGENT_STEERING_TYPE, type TranscriptOutputMessage } from "../../../shared/transcript-output";
import { cardIcon, copyButton, h, icon, post, rec, setCardIconState, str } from "../../dom";
import { linkify } from "../../links";
import { messageTime } from "../../time";
import { outputBlock, renderMarkdownInto, renderText, updateEvidence, updateBlockEvidence, renderContentInto } from "./content-blocks";
import { assistantFailureText, contentText, setStatusPill, thinkingSummaryLines, updateOwnedText, usageCost } from "./received-text";
import { contextDivider } from "./transcript-viewport";
import { renderTaskThinkingSummary } from "./task-thinking";

export function authoredPrompt(m: Record<string, unknown>): string | undefined {
	if (m.role !== "user" || m.attribution === "agent" || parentIrcRecord(m)) return;
	const full = contentText(m.content);
	const text = splitContext(full.startsWith(PLAN_PROMPT_PREFIX) ? full.slice(PLAN_PROMPT_PREFIX.length) : full).text;
	return text.trim() ? text : undefined;
}

export function renderUser(m: Record<string, unknown>): HTMLElement {
	const full = contentText(m.content);
	// Context expanded from @mentions is collapsed below what the user typed.
	const planned = full.startsWith(PLAN_PROMPT_PREFIX);
	const { text, context } = splitContext(planned ? full.slice(PLAN_PROMPT_PREFIX.length) : full);
	const el = h("div", { class: `msg user${m.attribution === "agent" ? " agent-authored" : ""}`, title: timeTitle(m) });
	const bubble = h("div", { class: "bubble" });
	const queued = /^\[Task (\d+)\/(\d+) from the queue\] /.exec(text);
	if (queued) {
		el.classList.add("queued-task");
		renderMarkdownInto(bubble, text.slice(queued[0].length).replace(/\n\nWork through this task completely[\s\S]*$/, ""));
		bubble.prepend(h("div", { class: "task-chip" }, `Queued task ${queued[1]}/${queued[2]}`));
	} else renderMarkdownInto(bubble, text);
	if (planned) bubble.prepend(h("div", { class: "task-chip", title: "Sent in Plan mode: read-only, file edits refused" }, "Plan mode"));
	if (context) {
		const body = h("div", { class: "md" });
		const kinds = findMentions(text);
		const details = h("details", { class: "ctx" }, h("summary", {}, `Context from VS Code${kinds.length ? `: ${kinds.map(k => `@${k}`).join(" ")}` : ""}`), body);
		details.addEventListener("toggle", () => {
			if (details.open && !body.childElementCount) {
				renderMarkdownInto(body, context);
				linkify(body);
			}
		});
		bubble.append(details);
	}
	const media = Array.isArray(m.content) ? m.content.filter(block => rec(block)?.type !== "text") : [];
	if (media.length) {
		const row = h("div", { class: "user-images" });
		renderContentInto(row, media);
		bubble.append(row);
	}
	const userAuthored = m.attribution !== "agent";
	el.append(
		h("div", { class: "user-bubble-row" }, cardIcon(userAuthored ? "person" : "agent"), bubble),
		h(
			"div",
			{ class: "msg-actions" },
			userAuthored ? h("button", { class: "icon-btn", title: "Restore Checkpoint: rewind to before this prompt, including files when allowed", onclick: () => post({ type: "restoreCheckpoint", text: full }) }, icon("undo")) : "",
			userAuthored ? h("button", { class: "icon-btn", title: "Edit & resend from here (rewinds the conversation)", onclick: () => post({ type: "rewindTo", text: full }) }, icon("edit")) : "",
			userAuthored ? h("button", { class: "icon-btn", title: "Fork: continue from this message in a new transcript", onclick: () => post({ type: "forkFrom", text: full }) }, icon("fork")) : "",
			copyButton(() => text, "Copy message"),
			shortTime(m) ? h("span", { class: "msg-meta" }, shortTime(m)) : "",
		),
	);
	linkify(bubble);
	return el;
}

const ircLabels = {
	"irc:incoming": "Agent message",
	"irc:autoreply": "Automatic reply",
	"irc:relay": "Peer relay",
	"irc:workpool": "Workpool update",
};

/** Render coordination as received text, never as a prompt or an action. */
export function renderIrcMessage(message: Record<string, unknown>, taskOwner?: HTMLElement): HTMLDetailsElement | undefined {
	if (message.display === false) return undefined;
	const parent = parentIrcRecord(message);
	const type = ircCustomType(message);
	if (!parent && !type) return undefined;
	const incoming = type === "irc:incoming";
	const details = rec(parent ? message.parentIrc : message.details);
	const from = str(details?.from) || (type === "irc:autoreply" ? "This session" : "Unknown sender");
	const to = str(details?.to) || (incoming || parent ? "This session" : "Unknown recipient");
	const label = type ? ircLabels[type] : "Parent steering";
	const receivedBody = parent?.body ?? (incoming ? details?.message : details?.body);
	// Older or incomplete records may have only content; show it literally, without unwrapping it.
	const body = typeof receivedBody === "string" ? receivedBody : contentText(message.content);
	const metadata: string[] = [];
	const id = str(details?.id);
	const replyTo = str(details?.replyTo);
	const pool = str(details?.pool);
	const mode = str(details?.mode);
	if (id) metadata.push(`Message ID: ${id}`);
	if (replyTo) metadata.push(`Reply to: ${replyTo}`);
	if (pool) metadata.push(`Pool: ${pool}`);
	if (mode) metadata.push(`Mode: ${mode}`);
	if (details?.broadcast === true) metadata.push("Broadcast");
	if (details?.progress === true) metadata.push("Progress");
	if (details?.wakeRelay === true) metadata.push("Wake-turn reply");
	if (details?.fromParent === true) metadata.push("From parent");
	const time = timeTitle(message);
	if (time) metadata.push(time);
	if (parent) {
		const recipient = str(details?.to);
		return h("details", { class: "irc-note parent-steering-card no-link", title: time },
			h("summary", {}, h("span", { class: "tool-group thead-main" }, cardIcon("comment"), h("strong", {}, label),
				h("span", { class: "dim" }, `· From: ${from}`),
				h("span", { class: "steering-recipient dim" }, "· To: ", recipient || taskOwner || to),
				recipient ? taskOwner : undefined,
			)),
			h("div", { class: "tbody" },
				metadata.length ? h("div", { class: "irc-meta dim" }, metadata.join(" · ")) : undefined,
				h("div", { class: "irc-body" }, body),
			),
		);
	}
	return h("details", { class: "note irc-note no-link", title: time },
		h("summary", {}, cardIcon("comment"), h("strong", {}, label), ` · From: ${from} · To: ${to}`),
		metadata.length ? h("div", { class: "irc-meta" }, metadata.join(" · ")) : undefined,
		h("div", { class: "irc-body" }, body),
	);
}

function renderAdvisorMessage(message: Record<string, unknown>): HTMLDetailsElement {
	const notes = rec(message.details)?.notes;
	const rows = Array.isArray(notes) ? notes.flatMap(value => {
		const note = rec(value);
		const text = str(note?.note);
		if (!text.trim()) return [];
		const age = note?.turnsAgo;
		const metadata = [str(note?.severity), str(note?.advisor),
			typeof age === "number" && age > 0 ? `${age} ${age === 1 ? "turn" : "turns"} ago` : "",
		].filter(Boolean).join(" · ");
		return [h("li", {}, metadata ? h("div", { class: "dim small" }, metadata) : undefined, text)];
	}) : [];
	return h("details", { class: "advisor-card no-link", title: timeTitle(message) },
		h("summary", {}, h("span", { class: "tool-group thead-main" }, cardIcon("inbox"), h("strong", {}, "Advisor"))),
		h("div", { class: "tbody advisor-body" }, rows.length ? h("ul", { class: "advisor-notes" }, ...rows) : contentText(message.content)),
	);
}

function renderAsyncNotify(message: Record<string, unknown>): HTMLDetailsElement {
	const value = rec(message.details)?.reports;
	const reports = Array.isArray(value) ? value.flatMap(item => {
		const report = rec(item);
		const id = str(report?.id);
		if (!id || (report?.type !== "bash" && report?.type !== "service") || !Array.isArray(report.lines) ||
			!report.lines.every(line => typeof line === "string")) return [];
		return [{ id, service: report.type === "service", lines: report.lines as string[], pattern: str(report.pattern),
			status: report.running === true ? "Running" : report.running === false ? "Ended" : "",
			omitted: typeof report.omitted === "number" && Number.isSafeInteger(report.omitted) && report.omitted > 0 ? report.omitted : 0,
			stopped: report.stopped === true }];
	}) : [];
	const single = reports.length === 1 ? reports[0] : undefined;
	const title = single ? single.service ? "Supervised process output" : "Background job output" : "Background output";
	const summary = h("span", { class: "tool-group thead-main" }, cardIcon("inbox"), h("strong", {}, title));
	if (single) summary.append(h("code", {}, single.id), single.status ? h("span", { class: "dim" }, single.status) : "");
	else if (reports.length) summary.append(h("span", { class: "dim" }, `${reports.length} sources`));
	const body = h("div", { class: "tbody async-notify-body" });
	for (const report of reports) {
		body.append(h("div", { class: "async-notify-report" },
			single ? undefined : h("div", {}, h("strong", {}, report.service ? "Supervised process" : "Background job"),
				" · ", h("code", {}, report.id), report.status ? ` · ${report.status}` : ""),
			report.pattern ? h("div", { class: "dim" }, "Matched ", h("code", {}, `/${report.pattern}/`)) : undefined,
			report.lines.length ? h("pre", {}, report.lines.join("\n")) : undefined,
			report.omitted ? h("div", { class: "dim" }, `${report.omitted} matching ${report.omitted === 1 ? "line" : "lines"} omitted`) : undefined,
			report.stopped ? h("div", { class: "dim" }, "Further match notices suppressed") : undefined));
	}
	const raw = contentText(message.content);
	if (raw && !reports.length) body.append(h("pre", {}, raw));
	else if (raw) {
		const evidence = h("details", { class: "async-notify-evidence" }, h("summary", {}, "Raw notice"), h("pre"));
		updateEvidence(evidence, raw);
		body.append(evidence);
	}
	return h("details", { class: "async-notify-card no-link", title: timeTitle(message) }, h("summary", {}, summary), body);
}

/** Host-owned records are inert history, never a replay of an extension request. */
export function ownedTranscriptType(message: Record<string, unknown>): TranscriptOutputMessage["customType"] | typeof SUBAGENT_STEERING_TYPE | "thinking_level_changed" | undefined {
	if (message.role !== "custom") return;
	const type = message.customType;
	return isHostTranscriptType(type) || type === "thinking_level_changed" ? type : undefined;
}

function questionAnswerPreview(record: Record<string, unknown>): string {
	if (record.status !== "resolved" || record.method === "form" || record.secret === true || record.redacted === true) return "";
	const message = str(record.message);
	const attribution = record.automatic === true ? "Automatic answer" : "You";
	const answerLine = (value: string) => `${attribution}: ${value || "(empty)"}`;
	if (typeof record.answer !== "string" && typeof record.answer !== "boolean") return "";
	const answer = answerLine(typeof record.answer === "string" ? record.answer : record.answer ? "Yes" : "No");
	return message ? `${message}\n${answer}` : answer;
}

function questionAnswers(record: Record<string, unknown>): Map<string, string> | undefined {
	if (record.status !== "resolved" || record.secret === true || record.redacted === true || !Array.isArray(record.answers)) return;
	const attribution = record.automatic === true ? "Automatic answer" : "You";
	const answers = new Map<string, string>();
	for (const raw of record.answers) {
		const answer = rec(raw);
		if (typeof answer?.id !== "string") continue;
		const selected = Array.isArray(answer.selectedOptions) ? answer.selectedOptions.filter((value): value is string => typeof value === "string") : [];
		if (typeof answer.customInput === "string") selected.push(answer.customInput);
		answers.set(answer.id, `${attribution}: ${selected.join("\n") || "(empty)"}`);
	}
	return answers;
}

const transcriptTurnNodes = new WeakMap<HTMLElement, Map<string, HTMLElement>>();

const liveFormQuestions = new Map<string, QuestionSummary[]>();

export function retainLiveFormQuestions(requests: readonly UiRequest[]): Set<string> {
	const changed = new Set<string>();
	for (const request of requests) {
		if (request.method !== "form" || typeof request.id !== "string" || typeof request.html !== "string" || liveFormQuestions.has(request.id)) continue;
		liveFormQuestions.set(request.id, projectFormQuestions(request.html));
		changed.add(request.id);
	}
	return changed;
}

export function clearLiveFormQuestions(): void { liveFormQuestions.clear(); }

function transcriptQuestions(record: Record<string, unknown>): QuestionSummary[] {
	if (record.method === "form") return liveFormQuestions.get(str(record.id)) ?? [];
	return projectStructuredQuestions(record, questionAnswers(record));
}
export function createOwnedTranscript(message: Record<string, unknown>): HTMLDetailsElement {
	const type = ownedTranscriptType(message);
	const identity = cardIcon(type === "pilot-voice" ? "mic" : type === "pilot-question" ? "help" : type === SUBAGENT_STEERING_TYPE ? "comment" : "thought");
	const element = h("details", { class: `note transcript-record no-link ${str(message.customType)}` }, h("summary", {}, identity, h("span", { class: "record-label" }), h("span", { class: "record-status dim" })), h("div", { class: "record-body" }));
	updateOwnedTranscript(element, message);
	return element;
}

export function updateOwnedTranscript(element: HTMLDetailsElement, message: Record<string, unknown>): void {
	const type = ownedTranscriptType(message);
	const record = rec(message.record) ?? {};
	if (type === SUBAGENT_STEERING_TYPE) {
		const recipient = str(record.agent) || str(record.subagentId);
		updateOwnedText(element.querySelector<HTMLElement>(".record-label")!, `User steering · To: ${recipient}`);
		updateOwnedText(element.querySelector<HTMLElement>(".record-status")!, " · Accepted by OMP");
		element.title = timeTitle(message) ?? "";
		element.dataset.status = "accepted";
		const body = element.querySelector<HTMLElement>(".record-body")!;
		body.replaceChildren(
			h("div", { class: "dim small" }, `Recipient ID: ${str(record.subagentId)} · Consumption not confirmed`),
			h("pre", { class: "out record-content" }, str(message.content)),
		);
		return;
	}
	const status = str(record.status);
	const label = type === "pilot-voice" ? record.rawHistorical === true ? `${Array.isArray(record.turns) && record.turns.length ? "Voice conversation" : "Voice diagnostic"} · raw historical evidence (partial; capture association unavailable)` : "Voice conversation" : type === "pilot-question" ? `Extension question${record.title ? `: ${str(record.title)}` : ""}` : "Thinking changed";
	updateOwnedText(element.querySelector<HTMLElement>(".record-label")!, label);
	const waiting = type === "pilot-question" && status === "pending" && isAnswerRequestMethod(record.method);
	const listening = type === "pilot-voice" && status === "running" && record.rawHistorical !== true;
	const activeLabel = waiting ? "Awaiting answer" : listening ? "Listening" : undefined;
	const statusEl = element.querySelector<HTMLElement>(".record-status")!;
	statusEl.classList.toggle("status-pill", activeLabel !== undefined);
	statusEl.classList.toggle("waiting", waiting);
	statusEl.classList.toggle("listening", listening);
	updateOwnedText(statusEl, activeLabel ?? (status ? ` · ${status}` : ""));
	element.dataset.status = status;
	const tone = status === "error" || status === "failed" ? "error"
		: record.rawHistorical === true || status === "interrupted" || status === "timed-out" ? "warning"
		: status === "running" ? "busy" : status === "pending" ? "pending"
		: status === "completed" || status === "resolved" ? "completed" : "neutral";
	setCardIconState(element.querySelector<HTMLElement>(":scope > summary > .card-icon")!, tone, activeLabel ?? (record.rawHistorical === true && tone === "warning" ? "Partial historical evidence" : status || undefined));
	if (type === "pilot-question") {
		// Keep the readable answer in the summary; the disclosure still owns the full evidence.
		const summary = element.querySelector(":scope > summary")!;
		const preview = summary.querySelector<HTMLElement>(":scope > .record-answer-preview");
		const text = questionAnswerPreview(record);
		if (!text) preview?.remove();
		else if (preview) updateOwnedText(preview, text);
		else summary.append(h("span", { class: "record-answer-preview" }, text));
	}
	const body = element.querySelector<HTMLElement>(".record-body")!;
	const questionSummaryHost = element.querySelector<HTMLElement>(":scope > summary")!;
	if (type === "pilot-question") {
		const questions = transcriptQuestions(record);
		let summary = questionSummaryHost.querySelector<HTMLElement>(":scope > .question-summary");
		const projected = renderQuestionSummary(questions);
		if (!projected) summary?.remove();
		else if (summary) summary.replaceChildren(...Array.from(projected.childNodes));
		else { summary = projected; questionSummaryHost.append(summary); }
	}
	if (type === "pilot-voice" && Array.isArray(record.turns)) {
		let turns = body.querySelector<HTMLElement>(":scope > .record-turns");
		if (!turns) { turns = h("div", { class: "record-turns" }); body.prepend(turns); }
		let nodes = transcriptTurnNodes.get(turns);
		if (!nodes) { nodes = new Map(); transcriptTurnNodes.set(turns, nodes); }
		for (const raw of record.turns) {
			const turn = rec(raw);
			if (!turn) continue;
			const key = `${str(turn.role)}:${String(turn.turn)}`;
			let row = nodes.get(key);
			if (!row) { row = h("div", { class: "record-turn", "data-turn": key }, h("div", { class: "record-turn-label dim small" }), h("pre", { class: "out" })); nodes.set(key, row); turns.append(row); }
			updateOwnedText(row.querySelector<HTMLElement>(".record-turn-label")!, `${turn.role === "user" ? "You" : "omp"} · turn ${String(turn.turn)}${turn.final === false ? " · partial" : ""}`);
			updateOwnedText(row.querySelector<HTMLElement>("pre")!, str(turn.text));
		}
	}
	let error = body.querySelector<HTMLElement>(":scope > .record-error");
	if (!error) { error = h("pre", { class: "record-error msg-error" }); body.append(error); }
	error.classList.toggle("hidden", !record.error);
	updateOwnedText(error, str(record.error));
	let content = body.querySelector<HTMLElement>(".record-content");
	if (!content) {
		content = h("pre", { class: "out record-content" });
		if (type === "pilot-voice") body.append(h("details", { class: "record-fallback" }, h("summary", {}, "Full voice record"), content));
		else body.append(content);
	}
	// Plain text deliberately avoids links, HTML and arbitrary extension renderers.
	updateOwnedText(content, contentText(message.content));
}


export function bashCard(command: string, output: string, exitCode?: number, cancelled?: boolean): HTMLElement {
	const outcome = h("span", { class: "tool-outcome dim small" }, cancelled ? "Cancelled" : typeof exitCode === "number" ? `Exited · ${exitCode}` : "Outcome unavailable");
	setStatusPill(outcome, cancelled || exitCode === undefined ? "neutral" : exitCode === 0 ? "success" : "error");
	const card = h(
		"details",
		{ class: "tool tool-bash user-bash", open: true },
		h(
			"summary",
			{},
			h(
				"div",
				{ class: "thead" },
				cardIcon("terminal", cancelled || exitCode === undefined ? "neutral" : exitCode === 0 ? "completed" : "error", outcome.textContent ?? undefined),
				h("span", { class: "tname" }, "shell"),
				h("code", { class: "tsummary no-link" }, command),
				outcome,
			),
		),
		h("div", { class: "tbody" }, output ? outputBlock(output, !!exitCode) : h("div", { class: "dim small" }, "(no output)")),
	);
	linkify(card);
	return card;
}

export function noticeEl(text: string, level: "info" | "warning" | "error" = "info", markdown = false): HTMLElement {
	const el = h("div", { class: `notice ${level}` });
	if (markdown) {
		el.classList.add("md");
		renderMarkdownInto(el, text);
	} else renderText(el, text);
	const severe = level === "warning" || level === "error";
	el.prepend(severe ? cardIcon("warn", level, level === "warning" ? "Warning" : "Error") : cardIcon("info"));
	linkify(el);
	return el;
}

function toolCommandNotice(changes: ToolCommandChanges): HTMLElement {
	const { added, removed } = changes;
	const detail = h("dl", { class: "tool-command-changes" });
	for (const [label, tools] of [["Added", added], ["Removed", removed]] as const) {
		if (!tools.length) continue;
		const list = h("ul", { "aria-label": `${label} tools` });
		for (const tool of tools) list.append(h("li", {}, toolCommandLabel(tool)));
		detail.append(h("dt", {}, label), h("dd", {}, list));
	}
	return h("details", { class: "notice info" }, h("summary", {}, cardIcon("info"), toolCommandSummary(changes)), detail);
}

function commandOutputEl(text: string): HTMLElement {
	const pre = h("pre", { class: "command-output" });
	renderText(pre, text);
	linkify(pre);
	return h("div", { class: "command-output-card" }, cardIcon("terminal"), pre);
}

export function createMessageRenderer({ mountAssistantCall, unmountWithin, ownsAssistantCall }: {
	mountAssistantCall: (id: string, host: HTMLElement, before: Element | null) => HTMLElement | undefined;
	unmountWithin: (row: HTMLElement) => void;
	ownsAssistantCall: (id: string, owner?: string) => boolean;
}) {
	const assistantCopyText = new WeakMap<HTMLElement, string>();

	function renderAssistantInto(el: HTMLElement, m: Record<string, unknown>, live: boolean, toolPrefix = "", owner?: string): void {
		for (const _ of renderAssistantSteps(el, m, live, toolPrefix, owner)) { /* Drain synchronously. */ }
	}

	/** Yield after each rendered block; drain to completion to render message status and actions. */
	function* renderAssistantSteps(el: HTMLElement, m: Record<string, unknown>, live: boolean, toolPrefix = "", owner?: string): Generator<void, void> {
		const received = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : m.content === undefined ? [] : [m.content];
		const blocks = received.filter(raw => {
			const block = rec(raw);
			const kind = str(block?.type);
			if (kind === "redactedThinking" || kind === "fallback") return false;
			if (kind !== "toolCall") return true;
			const id = str(block?.id);
			return !!id && ownsAssistantCall(toolPrefix + id, owner);
		});
		let host = el.querySelector<HTMLElement>(":scope > .blocks");
		const phase = assistantPhase(m);
		el.dataset.phase = phase;
		el.classList.toggle("assistant-commentary", phase === "commentary");
		el.classList.toggle("assistant-final", phase === "final");
		el.setAttribute("aria-label", phase === "commentary" ? "Assistant commentary" : phase === "final" ? "Assistant final answer" : "Assistant");
		if (!host) {
			host = h("div", { class: "blocks" });
			el.prepend(host);
		}
		for (let i = 0; i < blocks.length; i++) {
			const raw = blocks[i];
			const b = rec(raw) ?? {};
			const kind = str(b.type);
			let child = host.children[i] as HTMLElement | undefined;
			if (child && child.dataset.kind !== kind) {
				if (child.dataset.kind === "toolCall") unmountWithin(child);
				child.remove();
				child = undefined;
			}
			if (kind === "text") {
				const text = str(b.text);
				if (!child) {
					child = h("div", { class: "md", "data-kind": kind });
					host.insertBefore(child, host.children[i] ?? null);
				}
				const blockPhase = assistantPhase(b);
				child.classList.toggle("assistant-commentary", blockPhase === "commentary");
				child.classList.toggle("assistant-final", blockPhase === "final");
				if (child.dataset.src !== text) {
					child.dataset.src = text;
					const evidence = child.querySelector<HTMLDetailsElement>(":scope > .block-evidence");
					renderMarkdownInto(child, text);
					if (evidence) child.append(evidence);
					if (!live) linkify(child);
				}
				updateBlockEvidence(child, b, ["type", "text", "phase", "channel"]);
			} else if (kind === "thinking") {
				const text = str(b.thinking);
				const taskOwnedSummary = !!toolPrefix && b.summary === true;
				const retainedSummary = !live && !toolPrefix && b.summary === true;
				if (taskOwnedSummary) {
					const summary = renderTaskThinkingSummary(child, b);
					if (!child) host.insertBefore(summary, host.children[i] ?? null);
					else if (summary !== child) child.replaceWith(summary);
					child = summary;
				} else if (retainedSummary) {
					if (child && child.localName !== "div") { child.remove(); child = undefined; }
					if (!child) {
						child = h("div", { class: "thinking", "data-kind": kind },
							h("div", { class: "thinking-summary-heading" }, cardIcon("thought"), h("span", { class: "thinking-summary-title" }, "Thinking summary")),
							h("div", { class: "thinking-summary-lines" }));
						host.insertBefore(child, host.children[i] ?? null);
					}
					if (child.dataset.src !== text) {
						child.dataset.src = text;
						const lines = thinkingSummaryLines(text);
						const summaryLines = child.querySelector(".thinking-summary-lines")!;
						summaryLines.replaceChildren();
						if (!lines.length && text.trim()) lines.push(text.trim());
						for (const line of lines) summaryLines.append(h("span", { class: "thinking-summary-line" }, line));
					}
					updateBlockEvidence(child, b, ["type", "thinking", "summary"]);
				} else {
					if (child && (child.localName !== "details" || child.classList.contains("task-thinking-summary"))) { child.remove(); child = undefined; }
					if (!child) {
						child = h("details", { class: "thinking", "data-kind": kind }, h("summary", {}, cardIcon("thought"), h("span", { class: "thinking-label" })), h("div", { class: "md" }));
						host.insertBefore(child, host.children[i] ?? null);
					}
					const thinking = live && i === blocks.length - 1;
					updateOwnedText(child.querySelector<HTMLElement>(".thinking-label")!, thinking ? "Thinking…" : "Thinking");
					setCardIconState(child.querySelector<HTMLElement>(":scope > summary > .card-icon")!, thinking ? "busy" : "neutral", thinking ? "Thinking in progress" : undefined);
					const body = child.querySelector<HTMLElement>(".md")!;
					if (body.dataset.src !== text) {
						body.dataset.src = text;
						renderMarkdownInto(body, text);
					}
					updateBlockEvidence(child, b, ["type", "thinking"]);
				}
				if (!taskOwnedSummary) child.classList.toggle("hidden", retainedSummary ? !text.trim() : !text);
			} else if (kind === "toolCall") {
				const mounted = mountAssistantCall(`${toolPrefix}${str(b.id)}`, host, child ?? null);
				if (child && child !== mounted) { unmountWithin(child); child.remove(); }
			} else {
				if (!child) {
					child = h("div", { "data-kind": kind });
					host.insertBefore(child, host.children[i] ?? null);
				}
				renderContentInto(child, [raw]);
			}
			yield;
		}
		while (host.children.length > blocks.length) {
			const child = host.lastElementChild as HTMLElement;
			if (child.dataset.kind === "toolCall") unmountWithin(child);
			child.remove();
		}
		el.querySelectorAll(":scope > .msg-error, :scope > .msg-aborted, :scope > .notice.warning, :scope > .retained-partial-label").forEach(e => e.remove());
		if (!live && m.stopReason === "error") {
			const failure = assistantFailureText(m);
			el.append(m.pilotRetryStatus ? noticeEl(failure, "warning") : h("div", { class: "msg-error" }, `⚠ ${failure}`));
		}
		const interrupted = !live && (m.stopReason === "error" || m.stopReason === "aborted");
		if (interrupted && blocks.some(raw => {
			const block = rec(raw);
			if (block?.type === "text") return str(block.text).trim() !== "";
			if (block?.type === "thinking") return str(block.thinking).trim() !== "";
			return true;
		})) {
			el.prepend(h("div", { class: "retained-partial-label dim small" }, "Retained partial · not streaming"));
		}
		if (!live && m.stopReason === "aborted") el.append(h("div", { class: "msg-aborted" }, "Interrupted"));
		if (m.pilotInterrupted && !el.querySelector(":scope > .recovery-interrupted")) el.append(h("div", { class: "recovery-interrupted msg-aborted" }, "Interrupted before host recovery; available partial output"));
		const text = blocks.map(b => rec(b)).filter(b => b?.type === "text").map(b => str(b?.text)).join("\n\n");
		if (!live && text.trim()) {
			const usage = rec(m.usage);
			const cost = usageCost(m) ? `$${usageCost(m).toFixed(4)}` : "";
			const tokens = typeof usage?.totalTokens === "number" ? `${Math.round(usage.totalTokens / 100) / 10}k tok` : "";
			const info = [shortTime(m), str(m.model), tokens, cost].filter(Boolean).join(" · ");
			assistantCopyText.set(el, text);
			let actions = el.querySelector<HTMLElement>(":scope > .msg-actions");
			if (!actions) {
				actions = h("div", { class: "msg-actions" }, copyButton(() => assistantCopyText.get(el) ?? "", "Copy response"), h("span", { class: "msg-meta" }));
				el.append(actions);
			}
			actions.querySelector<HTMLElement>(".msg-meta")!.textContent = info;
		}
	}

	function renderOther(m: Record<string, unknown>): HTMLElement | null {
		if (m.display === false || m.customType === "async-result" || m.role === "sideQuestion") return null;
		const irc = renderIrcMessage(m);
		if (irc) return irc;
		if (ownedTranscriptType(m)) return createOwnedTranscript(m);
		const role = str(m.role);
		if (role === "custom" && m.customType === "advisor") return renderAdvisorMessage(m);
		if (role === "custom" && m.customType === "async-notify") return renderAsyncNotify(m);
		const text = contentText(m.content) || str(m.summary) || str(m.output);
		if (role === "bashExecution") return bashCard(str(m.command), str(m.output), typeof m.exitCode === "number" ? m.exitCode : undefined, !!m.cancelled);
		if (role === "commandOutput") return commandOutputEl(str(m.text));
		if (role === "notice") {
			const changes = toolCommandChanges(m);
			const notice = changes
				? toolCommandNotice(changes)
				: noticeEl(str(m.message) || text, (str(m.level) as "info" | "warning" | "error") || "info", !!m.markdown);
			if (m.source) notice.dataset.source = str(m.source);
			return notice;
		}
		if (!text.trim() && m.content === undefined) return null;
		const label = role === "compactionSummary" ? "Context compacted" : role === "branchSummary" ? "Branch summary" : str(m.customType) || role || "note";
		const body = h("div", { class: "md" });
		if (Array.isArray(m.content)) renderContentInto(body, m.content, "markdown");
		else renderMarkdownInto(body, text);
		const identity = role === "compactionSummary" || role === "branchSummary" ? "archive" : "inbox";
		const card = h("details", { class: "note" }, h("summary", {}, cardIcon(identity), label), body);
		return role === "compactionSummary" ? h("div", { class: "compaction-summary" }, contextDivider("Context compacted"), card) : card;
	}

	return { renderAssistantInto, renderAssistantSteps, renderOther };
}

export function timeTitle(m: Record<string, unknown>): string | undefined {
	const ts = messageTime(m.timestamp);
	return ts === undefined ? undefined : new Date(ts).toLocaleString();
}

const shortTimeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

function shortTime(m: Record<string, unknown>): string {
	const ts = messageTime(m.timestamp);
	if (ts === undefined) return "";
	return ts <= 8.64e15 ? shortTimeFormat.format(ts) : "Invalid Date";
}
