// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { sameReceived as sameValue } from "../../../shared/tool-result";
import { h, post } from "../../dom";
import type { VscodeButton } from "../../controls";
import type { SessionState } from "../../session-state";
import type { SessionPresentation } from "../../../shared/protocol";

const queueLabels = {
	adopted: ["Steering · adopted", "Already adopted input for this turn; cannot be retracted"],
	steering: ["Steering · pending", "Pending input for live consumption or a turn/tool-batch boundary"],
	followUp: ["Follow-up · after this turn", "When the agent would otherwise stop; not all background jobs finishing"],
} as const;
type QueueGroup = keyof typeof queueLabels;

interface QueueChip {
	text: string;
	group: QueueGroup;
	el: HTMLDivElement;
	label: HTMLSpanElement;
	remove?: VscodeButton;
}

const todoStatus: Record<string, readonly [glyph: string, label: string]> = {
	completed: ["✔", "Completed"],
	in_progress: ["◐", "In progress"],
	pending: ["○", "Pending"],
	abandoned: ["✕", "Abandoned"],
	blocked: ["⛔", "Blocked"],
};

export function createTaskSurfaces(session: SessionState, focusComposer: () => void) {
	const renderedPhases = new WeakMap<HTMLElement, NonNullable<SessionState["state"]>["todoPhases"]>();
	const widgets = new Map<string, SessionPresentation["widgets"][string]>();

	const todoBox = h("div", { class: "todos hidden" });
	const widgetBox = h("div", { class: "widgets hidden" });
	const belowWidgetBox = h("div", { class: "widgets hidden" });
	const queueBox = h("div", { class: "queue hidden", role: "region", "aria-label": "Queued messages", tabindex: "0" });
	let chips: QueueChip[] = [];
	let queueAvailable = false;

	function updateChip(chip: QueueChip, group: QueueGroup): void {
		chip.group = group;
		const [label, description] = queueLabels[group];
		chip.el.title = description;
		chip.label.textContent = `${label}: ${chip.text}`;
		if (group === "adopted") {
			chip.remove?.remove();
			chip.remove = undefined;
		} else if (!chip.remove) {
			const type = group === "steering" ? "steering" : "follow-up";
			const remove = h("button", {
				class: "x", tabindex: "0", disabled: !queueAvailable, title: "Remove pending message",
				"aria-label": `Remove pending ${type} message: ${chip.text}`,
				onclick: () => {
					if (queueAvailable && remove.isConnected) post({ type: "removeQueued", text: chip.text, queue: group });
				},
			}, "×");
			chip.remove = remove;
			chip.el.append(remove);
		}
	}

	function createChip(text: string, group: QueueGroup): QueueChip {
		const label = h("span", { class: "qchip-text" });
		const el = h("div", { class: "qchip" }, h("details", {}, h("summary", {}, h("span", { class: "todo-chevron", "aria-hidden": "true" }), label)));
		const chip: QueueChip = { text, group, el, label };
		updateChip(chip, group);
		return chip;
	}

	function setQueueAvailable(available: boolean): void {
		if (queueAvailable === available) return;
		queueAvailable = available;
		for (const { remove } of chips) if (remove) remove.disabled = !available;
	}

	function renderQueue(steering: string[], followUp: string[], liveSteered = session.state?.queuedMessages?.liveSteered ?? 0): void {
		const groupAt = (index: number): QueueGroup => index < steering.length ? index < liveSteered ? "adopted" : "steering" : "followUp";
		const total = steering.length + followUp.length;
		if (chips.length === total && chips.every((chip, i) => chip.group === groupAt(i) && chip.text === (i < steering.length ? steering[i] : followUp[i - steering.length]))) return;

		const focused = document.hasFocus() ? document.activeElement : null;
		const focusedIndex = queueBox.contains(focused) ? chips.findIndex(chip => chip.el.contains(focused)) : -1;
		const focusedChip = chips[focusedIndex];
		// Returned adopted steering is prepended to the pending queue. If the steering
		// sequence is intact, preserve its occurrences across the changed adoption boundary.
		let steeringPrefix = 0;
		while (steeringPrefix < chips.length && chips[steeringPrefix].group !== "followUp") {
			if (chips[steeringPrefix].text !== steering[steeringPrefix]) {
				steeringPrefix = 0;
				break;
			}
			steeringPrefix++;
		}
		const next = new Array<QueueChip>(total);
		for (let i = 0; i < steeringPrefix; i++) next[i] = chips[i];
		const previous: Record<QueueGroup, Map<string, QueueChip[]>> = { adopted: new Map(), steering: new Map(), followUp: new Map() };
		const incoming: Record<QueueGroup, Map<string, number[]>> = { adopted: new Map(), steering: new Map(), followUp: new Map() };
		for (let i = steeringPrefix; i < chips.length; i++) {
			const chip = chips[i];
			const group = previous[chip.group];
			const matches = group.get(chip.text);
			if (matches) matches.push(chip);
			else group.set(chip.text, [chip]);
		}
		for (let i = steeringPrefix; i < total; i++) {
			const kind = groupAt(i);
			const text = i < steering.length ? steering[i] : followUp[i - steering.length];
			if (!previous[kind].has(text)) continue;
			const group = incoming[kind];
			const matches = group.get(text);
			if (matches) matches.push(i);
			else group.set(text, [i]);
		}
		for (const group of ["adopted", "steering", "followUp"] as const) for (const [text, matches] of previous[group]) {
			const positions = incoming[group].get(text);
			if (positions) {
				// The protocol identifies prompts by text; consumption/removal takes the first match.
				const offset = Math.max(0, matches.length - positions.length);
				for (let i = 0; i < positions.length && i + offset < matches.length; i++) next[positions[i]] = matches[i + offset];
				matches.length = offset;
			}
			if (group !== "followUp") matches.reverse();
		}
		const positions = new Map<QueueChip, number>();
		for (let i = 0; i < total; i++) {
			const group = groupAt(i);
			const text = i < steering.length ? steering[i] : followUp[i - steering.length];
			// Steering may be adopted, or returned to the queue after an interruption.
			let chip = next[i] ?? (group === "followUp" ? undefined : previous[group === "adopted" ? "steering" : "adopted"].get(text)?.pop());
			if (!chip) chip = createChip(text, group);
			else if (chip.group !== group) updateChip(chip, group);
			next[i] = chip;
			positions.set(chip, i);
		}
		for (const chip of chips) if (!positions.has(chip)) chip.el.remove();
		const keptFocus = focusedChip && focusedChip.el.contains(focused) ? positions.get(focusedChip) : undefined;
		function placeChips(start: number, end: number, before: ChildNode | null): void {
			for (let i = end - 1; i >= start; i--) {
				const { el } = next[i];
				if (el.parentNode !== queueBox || el.nextSibling !== before) queueBox.insertBefore(el, before);
				before = el;
			}
		}
		// Reorder around a still-focused row rather than detaching its controls.
		placeChips((keptFocus ?? -1) + 1, total, null);
		if (keptFocus !== undefined) placeChips(0, keptFocus, next[keptFocus].el);
		queueBox.classList.toggle("hidden", total === 0);

		if (focusedChip && keptFocus === undefined && document.activeElement === document.body) {
			const retainedIndex = positions.get(focusedChip);
			let boundary = retainedIndex ?? 0;
			if (retainedIndex === undefined) {
				for (let i = focusedIndex - 1; i >= 0; i--) {
					const position = positions.get(chips[i]);
					if (position === undefined) continue;
					boundary = position + 1;
					break;
				}
			}
			const remove = next.find((chip, i) => i >= boundary && chip.remove && !chip.remove.disabled)?.remove
				?? next.findLast((chip, i) => i < boundary && chip.remove && !chip.remove.disabled)?.remove;
			if (remove) remove.focus();
			else focusComposer();
		} else if (!total && focused === queueBox && document.activeElement === document.body) focusComposer();
		chips = next;
	}

	function resetQueue(steering: string[], followUp: string[], liveSteered?: number): void {
		const restoreFocus = document.hasFocus() && queueBox.contains(document.activeElement);
		queueBox.replaceChildren();
		queueBox.classList.add("hidden");
		chips = [];
		renderQueue(steering, followUp, liveSteered);
		queueBox.scrollTop = 0;
		if (restoreFocus && document.activeElement === document.body) focusComposer();
	}

	function renderTodos(): void {
		const phases = session.state?.todoPhases ?? [];
		const tasks = phases.flatMap(p => p.tasks);
		if (!tasks.length) {
			todoBox.classList.add("hidden");
			return;
		}
		const done = tasks.filter(t => t.status === "completed" || t.status === "abandoned").length;
		const current = tasks.find(t => t.status === "in_progress");
		let details = todoBox.querySelector<HTMLDetailsElement>(":scope > details");
		if (!details) {
			details = h("details", {}, h("summary", {}, h("span", { class: "todo-chevron", "aria-hidden": "true" }), h("span", { class: "meter wide", "aria-hidden": "true" }, h("span")), h("span", { class: "todo-summary" }), h("span", { class: "todo-current dim" })), h("div", { class: "todo-phases" }));
			todoBox.append(details);
		}
		todoBox.classList.remove("hidden");
		details.querySelector<HTMLElement>(".meter > span")!.style.width = `${Math.round((done / tasks.length) * 100)}%`;
		details.querySelector(".todo-summary")!.textContent = `Todos ${done}/${tasks.length}`;
		details.querySelector(".todo-current")!.textContent = current ? ` — ${current.content}` : "";
		const rows = details.querySelector<HTMLElement>(".todo-phases")!;
		if (!sameValue(renderedPhases.get(rows), phases)) {
			renderedPhases.set(rows, phases);
			rows.replaceChildren(...phases.map(p => h("div", { class: "phase" }, phases.length > 1 ? h("div", { class: "pname" }, p.name) : "", ...p.tasks.map(t => {
				const [glyph, status] = Object.hasOwn(todoStatus, t.status) ? todoStatus[t.status] : ["○", t.status];
				return h("div", { class: `todo ${t.status}` }, h("span", { "aria-hidden": "true" }, `${glyph} `), h("span", { class: "sr-only" }, `${status}: `), t.content);
			}))));
		}
	}

	function renderWidgets(): void {
		for (const [placement, box] of [["aboveEditor", widgetBox], ["belowEditor", belowWidgetBox]] as const) {
			const lines = [...widgets.values()].filter(widget => widget.placement === placement).flatMap(widget => widget.lines);
			box.classList.toggle("hidden", lines.length === 0);
			box.replaceChildren(...lines.map(line => h("div", {}, line)));
		}
	}

	return { todoBox, widgetBox, belowWidgetBox, queueBox, widgets, renderQueue, resetQueue, setQueueAvailable, renderTodos, renderWidgets };
}
