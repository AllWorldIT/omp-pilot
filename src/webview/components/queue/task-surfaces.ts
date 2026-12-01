// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { sameReceived as sameValue } from "../../../shared/tool-result";
import { h, post, rec } from "../../dom";
import type { SessionState } from "../../session-state";
import type { SessionPresentation } from "../../../shared/protocol";

export function createTaskSurfaces(session: SessionState) {
	const renderedPhases = new WeakMap<HTMLElement, NonNullable<SessionState["state"]>["todoPhases"]>();
	const widgets = new Map<string, SessionPresentation["widgets"][string]>();

	const todoBox = h("div", { class: "todos hidden" });
	const widgetBox = h("div", { class: "widgets hidden" });
	const belowWidgetBox = h("div", { class: "widgets hidden" });
	const queueBox = h("div", { class: "queue hidden" });

	function renderQueue(steering: string[], followUp: string[], liveSteered = Number(rec(session.state?.queuedMessages)?.liveSteered ?? 0)): void {
		const chips = [...steering.map((t, i) => ({ t, q: "steering" as const, live: i < liveSteered })), ...followUp.map(t => ({ t, q: "followUp" as const, live: false }))];
		queueBox.classList.toggle("hidden", chips.length === 0);
		queueBox.replaceChildren(
			...chips.map(c =>
				h(
					"span",
					{ class: "qchip", title: c.q === "steering" ? c.live ? "Already adopted input for this turn; cannot be retracted" : "Pending input for live consumption or a turn/tool-batch boundary" : "When the agent would otherwise stop; not all background jobs finishing" },
					`${c.q === "steering" ? c.live ? "Steering · adopted" : "Steering · pending" : "Follow-up · after this turn"}: ${c.t}`,
					c.live ? h("span", { class: "dim" }, "adopted · not removable") : h("button", { class: "x", title: "Remove pending message", "aria-label": `Remove pending ${c.q === "steering" ? "steering" : "follow-up"} message: ${c.t}`, onclick: () => post({ type: "removeQueued", text: c.t, queue: c.q }) }, "×"),
				),
			),
		);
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
		const glyph: Record<string, string> = { completed: "✔", in_progress: "◐", pending: "○", abandoned: "✕", blocked: "⛔" };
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
			rows.replaceChildren(...phases.map(p => h("div", { class: "phase" }, phases.length > 1 ? h("div", { class: "pname" }, p.name) : "", ...p.tasks.map(t => h("div", { class: `todo ${t.status}` }, `${glyph[t.status] ?? "○"} ${t.content}`)))));
		}
	}

	function renderWidgets(): void {
		for (const [placement, box] of [["aboveEditor", widgetBox], ["belowEditor", belowWidgetBox]] as const) {
			const lines = [...widgets.values()].filter(widget => widget.placement === placement).flatMap(widget => widget.lines);
			box.classList.toggle("hidden", lines.length === 0);
			box.replaceChildren(...lines.map(line => h("div", {}, line)));
		}
	}

	return { todoBox, widgetBox, belowWidgetBox, queueBox, widgets, renderQueue, renderTodos, renderWidgets };
}
