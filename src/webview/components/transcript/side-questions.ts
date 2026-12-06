// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { reduceBtwRecord } from "../../../shared/host-events";
import { cardIcon, h, rec, setCardIconState, str } from "../../dom";
import { linkify, withCitationScope } from "../../links";
import { renderMarkdownInto, updateEvidence, renderContentInto } from "./content-blocks";
import { contentText, setStatusPill, updateOwnedText } from "./received-text";
import type { TranscriptRowSink } from "./transcript-rows";

function topicTurns(record: Record<string, unknown>): Record<string, unknown>[] {
	return [record, ...(Array.isArray(record.followUps) ? record.followUps.map(value => rec(value) ?? {}) : [])];
}

function settledAnswer(status: string | undefined): boolean {
	return status === "complete" || status === "completed" || status === "cancelled" || status === "error" || status === "interrupted";
}

export function sideQuestionKey(id: string): string { return `root:side-question:${id}`; }

export function sideQuestionSearchText(record: Record<string, unknown>): string {
	return topicTurns(record).map((turn, index) => {
		const status = str(turn.status);
		const label = status === "complete" ? "Complete" : status === "error" ? "Error" : status;
		return [index ? "follow-up" : "side question", str(turn.question), label, str(turn.answer), str(turn.error), contentText(turn.attachments)].filter(Boolean).join("\n");
	}).join("\n");
}

type AnswerCitationScopes = Map<string, { text: string }>;

export function createSideQuestions({ getSink, updateEmpty, queueScroll, refreshFind }: { getSink: () => TranscriptRowSink; updateEmpty: () => void; queueScroll: () => void; refreshFind: () => void }) {
	const sideQuestions = new Map<string, { record: Record<string, unknown>; citations: AnswerCitationScopes }>();
	const mountedTurns = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
	function render(record: Record<string, unknown>, citations: AnswerCitationScopes, current?: HTMLElement): HTMLElement {
		const el = current ?? h("section", { class: "side-q", "aria-label": "Side question" });
		let nodes = mountedTurns.get(el);
		if (!nodes) mountedTurns.set(el, nodes = new Map());
		const turns = topicTurns(record);
		const questions = new Map<string, number>();
		const turnKeys = turns.map((turn, index) => {
			if (!index) return "root";
			if (typeof turn.id === "string") return `id:${turn.id}`;
			if (turn.createdAt !== undefined) return `created:${String(turn.createdAt)}`;
			const question = str(turn.question);
			if (!question) return `position:${index}`;
			const occurrence = questions.get(question) ?? 0;
			questions.set(question, occurrence + 1);
			return `question:${question}:${occurrence}`;
		});
		const turnNodes = nodes;
		turns.forEach((turn, index) => {
			const key = turnKeys[index];
			let row = turnNodes.get(key);
			if (!row) {
				row = h("section", { class: "btw-turn", "data-turn": String(index) }, h("div", { class: "side-q-head" }, index === 0 ? cardIcon("help") : undefined, h("span", { class: "chip" }, index ? "follow-up" : "side question"), h("span", { class: "btw-question" }), h("span", { class: "btw-status dim" })), h("div", { class: "btw-answer md" }), h("div", { class: "btw-error msg-error" }), h("div", { class: "btw-attachments" }));
				turnNodes.set(key, row);
				let following: HTMLElement | undefined;
				for (let next = index + 1; next < turnKeys.length; next++) {
					following = turnNodes.get(turnKeys[next]);
					if (following?.parentElement === el) break;
					following = undefined;
				}
				el.insertBefore(row, following ?? el.querySelector(":scope > details"));
			}
			row.dataset.turn = String(index);
			const wasSettled = settledAnswer(row.dataset.status);
			updateOwnedText(row.querySelector<HTMLElement>(".btw-question")!, str(turn.question));
			const outcome = row.querySelector<HTMLElement>(".btw-status")!;
			const status = str(turn.status);
			row.dataset.status = status;
			const label = status === "complete" ? "Complete" : status === "error" ? "Error" : status;
			updateOwnedText(outcome, label);
			if (index === 0) {
				const tone = status === "complete" ? "completed" : status === "error" ? "error" : status === "running" ? "busy" : status === "pending" ? "pending" : "neutral";
				setCardIconState(row.querySelector<HTMLElement>(":scope > .side-q-head > .card-icon")!, tone, label || undefined);
			}
			setStatusPill(outcome, status === "complete" ? "success" : status === "error" ? "error" : undefined);
			const answer = row.querySelector<HTMLElement>(".btw-answer")!;
			const text = str(turn.answer);
			const settled = settledAnswer(status);
			const changed = answer.dataset.src !== text;
			if (changed || (wasSettled && !settled)) {
				answer.dataset.src = text;
				renderMarkdownInto(answer, text);
			}
			if (settled && (changed || !wasSettled)) {
				let scope = citations.get(key);
				if (scope?.text !== text) citations.set(key, scope = { text });
				withCitationScope(scope, () => linkify(answer));
			}
			updateOwnedText(row.querySelector<HTMLElement>(".btw-error")!, str(turn.error));
			renderContentInto(row.querySelector<HTMLElement>(".btw-attachments")!, turn.attachments);
		});
		let evidence = el.querySelector<HTMLDetailsElement>(":scope > details");
		if (!evidence) { evidence = h("details", {}, h("summary", {}, "Side-question evidence"), h("pre", { class: "out" })); el.append(evidence); }
		updateEvidence(evidence, record);
		return el;
	}
	function setRecord(id: string, record: Record<string, unknown>, index?: number): void {
		const citations = sideQuestions.get(id)?.citations ?? new Map();
		sideQuestions.set(id, { record, citations });
		getSink().set(sideQuestionKey(id), current => render(record, citations, current), { index, text: () => sideQuestionSearchText(record) });
		updateEmpty(); queueScroll(); refreshFind();
	}
	function onBtwRecord(record: Record<string, unknown>, index?: number, older = false): void {
		const id = str(record.id);
		if (!id) return;
		const previous = sideQuestions.get(id)?.record;
		if (older && previous) return;
		setRecord(id, reduceBtwRecord(previous, { type: "btw_record", record }) ?? record, index);
	}
	function onBtwDelta(recordId: string, delta: string): void {
		const next = reduceBtwRecord(sideQuestions.get(recordId)?.record, { type: "btw_delta", recordId, delta });
		if (next) setRecord(recordId, next);
	}

	return { onBtwRecord, onBtwDelta, clear: () => sideQuestions.clear() };
}
