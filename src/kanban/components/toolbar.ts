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

function actionButton(action: string, ...args: Parameters<typeof button>): HTMLButtonElement {
	const b = button(...args);
	b.dataset.action = action;
	return b;
}

function toggle(action: string, label: string, title: string, pressed: boolean, run: () => void): HTMLButtonElement {
	const b = actionButton(action, "toggle", title, [label], run);
	b.setAttribute("aria-pressed", String(pressed));
	return b;
}

function renderBulk(count: number, canResume: boolean, actions: ToolbarActions): HTMLElement {
	return el(
		"div", "bulk",
		el("span", "bulk-count", `${count} selected`),
		actionButton("bulk-priority", "ghost", "Set priority", ["Priority"], actions.choosePriority),
		actionButton("bulk-color", "ghost", "Set color", ["Color"], actions.chooseColor),
		actionButton("bulk-archive", "ghost", "Archive", ["Archive"], () => actions.setArchived(true)),
		actionButton("bulk-unarchive", "ghost", "Unarchive", ["Unarchive"], () => actions.setArchived(false)),
		actionButton("bulk-stop", "ghost", "Stop", ["Stop"], actions.stop),
		canResume && actionButton("bulk-resume", "ghost", "Resume", ["Resume"], actions.resume),
		actionButton("bulk-clear", "ghost", "Clear selection (Esc)", ["Clear"], actions.clearSelection),
	);
}

/** Keeps the search input (and its controller listeners) across toolbar redraws. */
export function createToolbar(initialFilter: string, actions: ToolbarActions): Toolbar {
	const element = el("header", "bar");
	const modes = el("div", "segmented");
	modes.setAttribute("role", "tablist");
	const toggles = el("div", "toggles");
	const right = el("div", "right");
	const filterInput = el("input", "filter");
	filterInput.type = "search";
	filterInput.placeholder = "Filter  ·  text, #tag, project:name";
	filterInput.value = initialFilter;
	filterInput.setAttribute("aria-label", "Filter sessions");
	const status = el("span");
	status.setAttribute("role", "status");
	element.append(modes, filterInput, toggles, right, status);
	let bulk: HTMLElement | undefined;

	modes.addEventListener("keydown", ev => {
		const from = ev.target;
		if (!(from instanceof HTMLButtonElement) || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
		const to = ev.key === "ArrowLeft" ? from.previousElementSibling ?? modes.lastElementChild
			: ev.key === "ArrowRight" ? from.nextElementSibling ?? modes.firstElementChild : null;
		if (!(to instanceof HTMLButtonElement)) return;
		ev.preventDefault();
		ev.stopPropagation();
		from.tabIndex = -1;
		to.tabIndex = 0;
		to.focus();
	});
	modes.addEventListener("focusout", ev => {
		if (ev.relatedTarget instanceof Node && modes.contains(ev.relatedTarget)) return;
		const selected = modes.querySelector<HTMLButtonElement>('button[aria-selected="true"]');
		if (selected && ev.target instanceof HTMLButtonElement && selected !== ev.target) {
			ev.target.tabIndex = -1;
			selected.tabIndex = 0;
		}
	});

	return {
		element,
		filterInput,
		announce(message) { status.textContent = message; },
		render(state, cardCount, selectionCount, canResume, scheduler) {
			const activeElement = document.hasFocus() ? document.activeElement : null;
			const action = activeElement instanceof HTMLButtonElement && element.contains(activeElement) ? activeElement.dataset.action : undefined;
			const modeStop = action?.startsWith("mode:") ? action : `mode:${state.mode}`;
			const tabs: HTMLButtonElement[] = [];
			for (const m of BOARD_MODES) {
				const label = m === "status" ? "Status" : m === "lane" ? "Lanes" : m === "group" ? "Groups" : "Priority";
				const active = state.mode === m;
				const b = actionButton(`mode:${m}`, `seg${active ? " active" : ""}`, `Columns by ${label.toLowerCase()}`, [label], () => actions.setMode(m));
				b.tabIndex = b.dataset.action === modeStop ? 0 : -1;
				b.setAttribute("role", "tab");
				b.setAttribute("aria-selected", String(active));
				tabs.push(b);
			}
			modes.replaceChildren(...tabs);
			toggles.replaceChildren(
				toggle("stopped", "Stopped", "Show stopped sessions", state.showStopped, () => actions.setToggle("showStopped")),
				toggle("archived", "Archived", "Show archived sessions", state.showArchived, () => actions.setToggle("showArchived")),
				toggle("swimlanes", "Swimlanes", "One row per project", state.swimlanes, () => actions.setToggle("swimlanes")),
			);
			right.replaceChildren(
				...(scheduler ? [renderScheduler(scheduler, actions.setConcurrency)] : []),
				el("span", "count", `${cardCount} session${cardCount === 1 ? "" : "s"}`),
				actionButton("maximize", "icon-btn", "Toggle full width (maximize editor group)", [icon("expand")], actions.maximize),
				actionButton("new", "primary", "New session", [icon("plus"), "New"], actions.newSession),
			);
			bulk?.remove();
			bulk = selectionCount ? renderBulk(selectionCount, canResume, actions) : undefined;
			if (bulk) status.before(bulk);
			status.textContent = "";
			if (action) element.querySelector<HTMLButtonElement>(`button[data-action="${CSS.escape(action)}"]:enabled`)?.focus({ preventScroll: true });
		},
	};
}
