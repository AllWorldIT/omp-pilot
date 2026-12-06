// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { BOARD_MODES } from "../board";
import { button, el, icon } from "../dom";
import { renderScheduler } from "./scheduler";
import type { BoardMode, SchedulerInfo } from "../board";

interface ToolbarState {
	mode: BoardMode;
	showStopped: boolean;
	showArchived: boolean;
	swimlanes: boolean;
}

interface ToolbarActions {
	setMode(mode: BoardMode): void;
	setToggle(key: "showStopped" | "showArchived" | "swimlanes"): void;
	setConcurrency(delta?: -1 | 1): void;
	maximize(): void;
	newSession(): void;
	choosePriority(anchor: HTMLElement): void;
	chooseColor(anchor: HTMLElement): void;
	setArchived(archived: boolean): void;
	stop(): void;
	resume(): void;
	clearSelection(): void;
}

interface Toolbar {
	element: HTMLElement;
	filterInput: HTMLInputElement;
	render(state: ToolbarState, cardCount: number, selectionCount: number, canResume: boolean, scheduler: SchedulerInfo | null): void;
	announce(message: string): void;
}

function toggle(label: string, title: string, pressed: boolean, run: () => void): HTMLButtonElement {
	const b = button("toggle", title, [label], run);
	b.setAttribute("aria-pressed", String(pressed));
	return b;
}

function renderBulk(count: number, canResume: boolean, actions: ToolbarActions): HTMLElement {
	return el(
		"div", "bulk",
		el("span", "bulk-count", `${count} selected`),
		button("ghost", "Set priority", ["Priority"], actions.choosePriority),
		button("ghost", "Set color", ["Color"], actions.chooseColor),
		button("ghost", "Archive", ["Archive"], () => actions.setArchived(true)),
		button("ghost", "Unarchive", ["Unarchive"], () => actions.setArchived(false)),
		button("ghost", "Stop", ["Stop"], actions.stop),
		canResume && button("ghost", "Resume", ["Resume"], actions.resume),
		button("ghost", "Clear selection (Esc)", ["Clear"], actions.clearSelection),
	);
}

/** Keeps the search input (and its controller listeners) across toolbar redraws. */
export function createToolbar(initialFilter: string, actions: ToolbarActions): Toolbar {
	const element = el("header", "bar");
	const filterInput = el("input", "filter");
	filterInput.type = "search";
	filterInput.placeholder = "Filter  ·  text, #tag, project:name";
	filterInput.value = initialFilter;
	filterInput.setAttribute("aria-label", "Filter sessions");
	const status = el("span");
	status.setAttribute("role", "status");

	return {
		element,
		filterInput,
		announce(message) { status.textContent = message; },
		render(state, cardCount, selectionCount, canResume, scheduler) {
			const modes = el("div", "segmented");
			modes.setAttribute("role", "tablist");
			for (const m of BOARD_MODES) {
				const label = m === "status" ? "Status" : m === "lane" ? "Lanes" : m === "group" ? "Groups" : "Priority";
				const active = state.mode === m;
				const b = button(`seg${active ? " active" : ""}`, `Columns by ${label.toLowerCase()}`, [label], () => actions.setMode(m));
				b.setAttribute("role", "tab");
				b.setAttribute("aria-selected", String(active));
				modes.append(b);
			}
			const toggles = el(
				"div", "toggles",
				toggle("Stopped", "Show stopped sessions", state.showStopped, () => actions.setToggle("showStopped")),
				toggle("Archived", "Show archived sessions", state.showArchived, () => actions.setToggle("showArchived")),
				toggle("Swimlanes", "One row per project", state.swimlanes, () => actions.setToggle("swimlanes")),
			);
			const right = el(
				"div", "right",
				scheduler ? renderScheduler(scheduler, actions.setConcurrency) : null,
				el("span", "count", `${cardCount} session${cardCount === 1 ? "" : "s"}`),
				button("icon-btn", "Toggle full width (maximize editor group)", [icon("expand")], actions.maximize),
				button("primary", "New session", [icon("plus"), "New"], actions.newSession),
			);
			const children: Node[] = [modes, filterInput, toggles, right];
			if (selectionCount) children.push(renderBulk(selectionCount, canResume, actions));
			const keepFilterFocus = document.hasFocus() && document.activeElement === filterInput;
			status.textContent = "";
			element.replaceChildren(...children, status);
			if (keepFilterFocus) filterInput.focus();
		},
	};
}
