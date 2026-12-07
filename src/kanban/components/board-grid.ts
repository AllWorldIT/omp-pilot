// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { button, el, icon } from "../dom";
import { renderAddLaneHeader, renderColumn, renderColumnHeader } from "./column";
import type { BoardCard, BoardColumn, BoardMode } from "../board";
import type { LaneActions, LaneEdit } from "./column";

export interface BoardRow {
	key: string;
	title: string;
	columns: BoardColumn[];
}

const NOTICE = {
	loading: "Loading sessions…",
	empty: "No sessions yet. Start one with New.",
	filtered: "No sessions match the filter.",
};

interface GridState {
	mode: BoardMode;
	swimlanes: boolean;
	columns: readonly BoardColumn[];
	rows: readonly BoardRow[];
	collapsed: ReadonlySet<string>;
	editingLane?: LaneEdit;
	notice?: keyof typeof NOTICE;
}

interface GridActions {
	lane: LaneActions;
	toggleCollapse(id: string): void;
	renderCard(card: BoardCard, row: string): HTMLElement;
}

export function mountBoard(toolbar: HTMLElement): HTMLElement {
	const board = el("main", "board");
	board.setAttribute("aria-label", "Sessions board");
	document.body.append(el("div", "app", toolbar, board));
	return board;
}

function swimlaneHeader(row: BoardRow, collapsed: boolean, toggleCollapse: GridActions["toggleCollapse"]): HTMLButtonElement {
	const n = row.columns.reduce((s, c) => s + c.count, 0);
	const t = button("swim-head", collapsed ? "Expand" : "Collapse", [icon("chevron", `chev${collapsed ? "" : " open"}`), icon("folder"), el("span", "swim-title", row.title), el("span", "badge", String(n))], () => toggleCollapse(row.key));
	t.setAttribute("aria-label", row.title);
	t.setAttribute("aria-expanded", String(!collapsed));
	return t;
}

export function renderBoardGrid({ mode, swimlanes, columns, rows, collapsed, editingLane, notice }: GridState, actions: GridActions): HTMLElement {
	const grid = el("div", `grid${swimlanes ? " swim" : ""}`);
	const addCol = mode === "lane";
	grid.style.setProperty("--cols", String(columns.length));
	grid.style.gridTemplateColumns = `repeat(${columns.length}, minmax(260px, 340px))${addCol ? " 220px" : ""}`;
	columns.forEach((col, i) => {
		const count = swimlanes ? rows.reduce((n, r) => n + (r.columns[i]?.count ?? 0), 0) : col.count;
		const group = mode === "group" && col.value !== undefined ? {
			collapsed: collapsed.has(col.id),
			toggle(anchor: HTMLButtonElement) {
				const board = grid.parentElement;
				const restoreFocus = document.activeElement === anchor;
				actions.toggleCollapse(col.id);
				if (restoreFocus && !anchor.isConnected) board?.querySelector<HTMLButtonElement>(`.group-toggle[data-group="${CSS.escape(col.id)}"]`)?.focus({ preventScroll: true });
			},
		} : undefined;
		grid.append(renderColumnHeader(col, mode, i, columns.length, count, editingLane, actions.lane, group));
	});
	if (addCol) grid.append(renderAddLaneHeader(editingLane, actions.lane));
	if (notice) grid.append(el("div", "notice", NOTICE[notice]));
	for (const row of rows) {
		if (swimlanes) {
			const rowCollapsed = collapsed.has(row.key);
			grid.append(swimlaneHeader(row, rowCollapsed, actions.toggleCollapse));
			if (rowCollapsed) continue;
		}
		for (const col of row.columns) grid.append(renderColumn(col, row.key, collapsed, actions));
		if (addCol) grid.append(el("div", "col ghost-col"));
	}
	return grid;
}

export function renderDragGhost(count: number): HTMLElement {
	return el("div", "drag-ghost", `${count} sessions`);
}

export function renderDropIndicator(): HTMLElement {
	return el("div", "drop-line");
}
