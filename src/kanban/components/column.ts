// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { PRIORITIES } from "../board";
import { button, el, icon, priorityIcon } from "../dom";
import type { BoardCard, BoardColumn, BoardMode, BoardSection } from "../board";
import type { ShowMenu } from "./menu";

export interface LaneEdit {
	id: string | null;
	value: string;
}

export interface LaneActions {
	startEdit(id: string | null, value: string): void;
	updateDraft(value: string): void;
	commitEdit(value: string): void;
	cancelEdit(): void;
	blurEdit(value: string): void;
	move(id: string, delta: -1 | 1): void;
	delete(id: string): void;
	showMenu: ShowMenu;
}

function laneHeaderControls(col: BoardColumn, index: number, total: number, actions: LaneActions): HTMLElement | null {
	const id = col.value;
	if (id === undefined) return null;
	const control = button("icon-btn col-menu", "Lane actions", [icon("more")], anchor =>
		actions.showMenu(anchor, [
			{ label: "Rename…", run: () => actions.startEdit(id, col.title) },
			...(index > 0 ? [{ label: "Move left", run: () => actions.move(id, -1) }] : []),
			...(index < total - 1 ? [{ label: "Move right", run: () => actions.move(id, 1) }] : []),
			...(total > 1 ? [{ label: "Delete lane…", danger: true, run: () => actions.delete(id) }] : []),
		]),
	);
	control.dataset.lane = id;
	return control;
}

function laneInput(value: string, actions: LaneActions): HTMLInputElement {
	const input = el("input", "lane-input");
	input.value = value;
	input.placeholder = "Lane name";
	input.addEventListener("input", () => actions.updateDraft(input.value));
	input.addEventListener("keydown", ev => {
		ev.stopPropagation();
		if (ev.key === "Enter") actions.commitEdit(input.value);
		else if (ev.key === "Escape") actions.cancelEdit();
	});
	input.addEventListener("blur", () => actions.blurEdit(input.value));
	return input;
}

function statusDot(col: BoardColumn, mode: BoardMode): HTMLElement | null {
	if (mode === "status") return el("span", `dot s-${col.value ?? ""}`);
	if (mode === "priority" && col.value) {
		const p = PRIORITIES.find(x => x === col.value);
		return p ? priorityIcon(p) : null;
	}
	return null;
}

export interface GroupCollapse {
	collapsed: boolean;
	toggle(anchor: HTMLButtonElement): void;
}

function groupHeaderToggle(col: BoardColumn, { collapsed, toggle }: GroupCollapse): HTMLButtonElement {
	const control = button("icon-btn group-toggle", `${collapsed ? "Expand" : "Collapse"} ${col.title}`, [icon("chevron", `chev${collapsed ? "" : " open"}`)], toggle);
	control.dataset.group = col.id;
	control.setAttribute("aria-expanded", String(!collapsed));
	return control;
}

export function renderColumnHeader(col: BoardColumn, mode: BoardMode, index: number, total: number, count: number, edit: LaneEdit | undefined, actions: LaneActions, group?: GroupCollapse): HTMLElement {
	const editing = mode === "lane" && edit?.id === col.value ? edit : undefined;
	const title = editing ? laneInput(editing.value, actions) : el("span", "col-title", col.title);
	if (!editing && mode === "lane" && col.value !== undefined) {
		const id = col.value;
		title.title = "Double-click to rename";
		title.addEventListener("dblclick", () => actions.startEdit(id, col.title));
	}
	const head = el("div", `col-head${col.color ? ` c-${col.color}` : ""}${col.queued ? " queued" : ""}`,
		group ? groupHeaderToggle(col, group) : null,
		col.color ? el("span", `dot c-${col.color}`) : statusDot(col, mode),
		title,
		el("span", "badge", String(count)),
		mode === "lane" ? laneHeaderControls(col, index, total, actions) : null,
	);
	if (col.queued) head.title = "Sessions waiting for a global concurrency slot, in start order. Reorder to change who starts next.";
	else if (!col.droppable && mode === "status") head.title = "Status columns follow the sessions; reorder within a column only.";
	return head;
}

export function renderAddLaneHeader(edit: LaneEdit | undefined, actions: LaneActions): HTMLElement {
	return el("div", "col-head add-lane", edit?.id === null ? laneInput(edit.value, actions) : button("ghost add-lane-btn", "Add lane", [icon("plus"), "Add lane"], () => actions.startEdit(null, "")));
}

interface ColumnContentActions {
	toggleCollapse(id: string): void;
	renderCard(card: BoardCard, row: string): HTMLElement;
}

function appendSection(cell: HTMLElement, col: BoardColumn, sec: BoardSection, row: string, collapsed: ReadonlySet<string>, actions: ColumnContentActions): void {
	const hidden = sec.ancestors.some(a => collapsed.has(a));
	const isCollapsed = collapsed.has(sec.id);
	if (sec.depth > 0) {
		const head = el("div", `section-head${sec.color ? ` c-${sec.color}` : ""}`);
		head.style.setProperty("--depth", String(sec.depth));
		const chev = icon("chevron", `chev${isCollapsed ? "" : " open"}`);
		const title = sec.title ?? "";
		const toggleBtn = button("section-toggle", isCollapsed ? "Expand" : "Collapse", [chev, sec.color ? el("span", `dot c-${sec.color}`) : null, el("span", "section-title", title), el("span", "badge", String(sec.cards.length))], () => actions.toggleCollapse(sec.id));
		toggleBtn.setAttribute("aria-label", title);
		toggleBtn.setAttribute("aria-expanded", String(!isCollapsed));
		head.append(toggleBtn);
		if (hidden) head.hidden = true;
		cell.append(head);
	}
	const zone = el("div", `zone${sec.depth > 0 ? " sub" : ""}`);
	zone.style.setProperty("--depth", String(sec.depth));
	zone.dataset.column = col.id;
	zone.dataset.section = sec.id;
	zone.dataset.row = row;
	zone.setAttribute("role", "list");
	for (const c of sec.cards) zone.append(actions.renderCard(c, row));
	if (sec.cards.length === 0 && sec.depth === 0 && !col.sections.some(s => s.cards.length)) zone.append(el("div", "empty", col.droppable ? "Drop sessions here" : "No sessions"));
	if (hidden || isCollapsed) zone.hidden = true;
	cell.append(zone);
}

export function renderColumn(col: BoardColumn, row: string, collapsed: ReadonlySet<string>, actions: ColumnContentActions): HTMLElement {
	const cell = el("div", `col${col.droppable ? "" : " locked"}${col.queued ? " queued" : ""}`);
	cell.dataset.column = col.id;
	for (const sec of col.sections) appendSection(cell, col, sec, row, collapsed, actions);
	return cell;
}
