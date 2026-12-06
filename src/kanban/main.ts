// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Sessions board webview: columns per mode, cards, drag & drop, keyboard moves, filters, swimlanes.
import { BOARD_MODES, MAX_BOARD_EDITS, adjacentTarget, buildColumns, cyclePriority, filterCards, findCard, planDrop, stepTarget } from "./board";
import { mountBoard, renderBoardGrid, renderDragGhost, renderDropIndicator } from "./components/board-grid";
import { createBoardMenu } from "./components/menu";
import { renderSessionCard } from "./components/session-card";
import { createToolbar } from "./components/toolbar";
import type { Spinner } from "../webview/spinner";
import type { BoardCard, BoardColumn, BoardData, BoardMode, BoardSection, CardUpdate, DropTarget, FromBoard, OrgColor, Priority, SchedulerInfo, ToBoard } from "./board";
import type { BoardRow } from "./components/board-grid";
import type { LaneActions, LaneEdit } from "./components/column";
import type { SessionCardActions } from "./components/session-card";

interface VsCodeApi {
	postMessage(msg: FromBoard): void;
	setState(state: unknown): void;
	getState(): unknown;
}
declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (msg: FromBoard): void => vscode.postMessage(msg);

// ---------- view state (persisted by the webview, restored after reloads) ----------

interface ViewState {
	mode: BoardMode;
	filter: string;
	showArchived: boolean;
	showStopped: boolean;
	swimlanes: boolean;
	/** Collapsed sub-group sections and swimlanes. */
	collapsed: string[];
}

function loadState(): ViewState {
	const raw = vscode.getState();
	const s: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
	return {
		mode: BOARD_MODES.find(m => m === s.mode) ?? "status",
		filter: typeof s.filter === "string" ? s.filter : "",
		showArchived: s.showArchived === true,
		showStopped: s.showStopped !== false,
		swimlanes: s.swimlanes === true,
		collapsed: Array.isArray(s.collapsed) ? s.collapsed.filter((x): x is string => typeof x === "string") : [],
	};
}
const view = loadState();
const collapsed = new Set(view.collapsed);
function saveState(): void {
	view.collapsed = [...collapsed];
	vscode.setState(view);
}

// ---------- model ----------

let data: BoardData = { cards: [], lanes: [], groups: [] };
let scheduler: SchedulerInfo | null = null;
let loaded = false;
const selected = new Set<string>();
let focusedId: string | undefined;
/** Rows (one per swimlane, or a single row) as last rendered: drop planning and keyboard moves use them. */
let rows: BoardRow[] = [];
let dragging: { ids: string[]; moving: ReadonlySet<string>; row: string } | undefined;
let renderPending = false;
let replacingGrid = false;
let editingLane: LaneEdit | undefined;

const menu = createBoardMenu();
function priorityMenu(anchor: HTMLElement, ids: string[]): void {
	const current = ids.length === 1 ? data.cards.find(c => c.id === ids[0])?.priority : undefined;
	menu.showPriority(anchor, current, priority => setPriority(ids, priority));
}
function colorMenu(anchor: HTMLElement, ids: string[]): void {
	const current = ids.length === 1 ? (data.cards.find(c => c.id === ids[0])?.ownColor ?? null) : undefined;
	menu.showColor(anchor, current, color => setColor(ids, color));
}

// ---------- actions (optimistic: patch locally, the extension pushes the authoritative data) ----------

function patchLocal(id: string, fn: (c: BoardCard) => void): void {
	const c = data.cards.find(x => x.id === id);
	if (c) fn(c);
}
function allowBoardEdit(count: number, message = `Select ${MAX_BOARD_EDITS} or fewer sessions and try again.`): boolean {
	if (count > MAX_BOARD_EDITS) toolbar.announce(message);
	return count > 0 && count <= MAX_BOARD_EDITS;
}

function inheritedColor(groupId: string | undefined): OrgColor | undefined {
	const seen = new Set<string>();
	while (groupId && !seen.has(groupId)) {
		seen.add(groupId);
		const group = data.groups.find(g => g.id === groupId);
		if (group?.color) return group.color;
		groupId = group?.parentId;
	}
	return undefined;
}
function applyUpdates(updates: CardUpdate[]): void {
	if (!allowBoardEdit(updates.length, `A move can update at most ${MAX_BOARD_EDITS} sessions. Move fewer sessions or try another position.`)) return;
	for (const u of updates)
		patchLocal(u.id, c => {
			if (u.patch.lane !== undefined) c.lane = u.patch.lane;
			if (u.patch.group !== undefined) {
				c.group = u.patch.group ?? undefined;
				c.color = c.ownColor ?? inheritedColor(c.group);
			}
			if (u.patch.priority !== undefined) c.priority = u.patch.priority;
			if (u.patch.rank !== undefined) c.rank = u.patch.rank;
		});
	post({ type: "apply", updates });
	render();
}
function setPriority(ids: string[], priority: Priority): void {
	if (!allowBoardEdit(ids.length)) return;
	for (const id of ids)
		patchLocal(id, c => {
			c.priority = priority;
		});
	post({ type: "setPriority", ids, priority });
	render();
}
function setColor(ids: string[], color: OrgColor | null): void {
	if (!allowBoardEdit(ids.length)) return;
	for (const id of ids)
		patchLocal(id, c => {
			c.ownColor = color ?? undefined;
			c.color = c.ownColor ?? inheritedColor(c.group);
		});
	post({ type: "setColor", ids, color });
	render();
}
function setArchived(ids: string[], archived: boolean): void {
	if (!allowBoardEdit(ids.length)) return;
	for (const id of ids)
		patchLocal(id, c => {
			c.archived = archived;
		});
	if (!view.showArchived && archived) for (const id of ids) selected.delete(id);
	post({ type: "setArchived", ids, archived });
	render();
}
/** The cards an action on `id` applies to: the selection when `id` is part of it. */
function targets(id: string): string[] {
	return selected.has(id) ? orderedSelection() : [id];
}
/** Selected ids in visible board order. */
function sessionAction(type: "stop" | "resume", ids: string[]): void {
	if (type === "resume") {
		const stopped = new Set(data.cards.filter(c => c.status === "stopped").map(c => c.id));
		ids = ids.filter(id => stopped.has(id));
	}
	if (allowBoardEdit(ids.length)) post({ type, ids });
}

function sectionVisible(section: BoardSection): boolean {
	return !collapsed.has(section.id) && !section.ancestors.some(id => collapsed.has(id));
}

function orderedSelection(onlyRow?: BoardRow): string[] {
	const order: string[] = [];
	for (const row of rows) {
		if ((onlyRow && row !== onlyRow) || collapsed.has(row.key)) continue;
		for (const col of row.columns) for (const section of col.sections) {
			if (sectionVisible(section)) for (const c of section.cards) if (selected.has(c.id)) order.push(c.id);
		}
	}
	return order;
}
function rowOf(id: string): BoardRow | undefined {
	return rows.find(row => {
		if (collapsed.has(row.key)) return false;
		const at = findCard(row.columns, id);
		return at && sectionVisible(at.section);
	});
}

/** First card that survives the grid's collapsed-row and collapsed-section rules. */
function firstVisibleCardId(): string | undefined {
	for (const row of rows) {
		if (collapsed.has(row.key)) continue;
		for (const column of row.columns) for (const section of column.sections) {
			if (sectionVisible(section) && section.cards.length) return section.cards[0].id;
		}
	}
	return undefined;
}

function moveSelection(id: string, row: BoardRow): string[] | undefined {
	if (!selected.has(id)) return [id];
	const ids = orderedSelection(row);
	if (ids.length === selected.size) return ids;
	toolbar.announce("Move sessions from one project row at a time.");
	return undefined;
}
function moveCards(ids: string[], target: DropTarget | undefined, columns: BoardColumn[]): void {
	if (!target) return;
	const plan = planDrop(view.mode, columns, ids, target);
	if (!plan) return;
	if (Array.isArray(plan)) applyUpdates(plan);
	else post(plan);
}

// ---------- assemble the board and connect its controls ----------

const cardActions: SessionCardActions = {
	open: id => post({ type: "open", id }),
	stop: id => sessionAction("stop", targets(id)),
	resume: id => sessionAction("resume", targets(id)),
	choosePriority: (id, anchor) => priorityMenu(anchor, targets(id)),
	chooseColor: (id, anchor) => colorMenu(anchor, targets(id)),
	setArchived: (id, archived) => setArchived(targets(id), archived),
};

const toolbar = createToolbar(view.filter, {
	setMode(mode) {
		view.mode = mode;
		saveState();
		render();
	},
	setToggle(key) {
		view[key] = !view[key];
		saveState();
		render();
	},
	setConcurrency: delta => post(delta === undefined ? { type: "concurrency" } : { type: "concurrency", delta }),
	maximize: () => post({ type: "maximize" }),
	newSession: () => post({ type: "newSession" }),
	choosePriority: anchor => priorityMenu(anchor, orderedSelection()),
	chooseColor: anchor => colorMenu(anchor, orderedSelection()),
	setArchived: archived => setArchived(orderedSelection(), archived),
	stop: () => sessionAction("stop", orderedSelection()),
	resume: () => sessionAction("resume", orderedSelection()),
	clearSelection() {
		selected.clear();
		render();
	},
});
const boardEl = mountBoard(toolbar.element);
const { filterInput } = toolbar;
let filterTimer: number | undefined;
function flushFilter(): void {
	if (filterTimer !== undefined) window.clearTimeout(filterTimer);
	filterTimer = undefined;
	view.filter = filterInput.value;
	saveState();
	render();
}
filterInput.addEventListener("input", () => {
	if (filterTimer !== undefined) window.clearTimeout(filterTimer);
	filterTimer = window.setTimeout(flushFilter, 80);
});
filterInput.addEventListener("keydown", ev => {
	if (ev.key === "Escape" && filterInput.value) {
		ev.stopPropagation();
		filterInput.value = "";
		flushFilter();
	} else if (ev.key === "ArrowDown" || ev.key === "Enter") {
		ev.preventDefault();
		ev.stopPropagation();
		flushFilter();
		const id = visibleBoardCards()[0]?.dataset.id;
		if (id) {
			focusCard(id);
			if (ev.key === "Enter") post({ type: "open", id });
		}
	}
});

function startLaneEdit(id: string | null, value: string): void {
	editingLane = { id, value };
	render("lane-editor");
}

function commitLaneEdit(value: string): void {
	const edit = editingLane;
	editingLane = undefined;
	const name = value.trim();
	if (edit && name) post(edit.id === null ? { type: "addLane", name } : { type: "renameLane", id: edit.id, name });
	render();
}

const laneActions: LaneActions = {
	startEdit: startLaneEdit,
	updateDraft(value) {
		if (editingLane) editingLane.value = value;
	},
	commitEdit: commitLaneEdit,
	cancelEdit() {
		editingLane = undefined;
		render();
	},
	blurEdit(value) {
		if (editingLane && !replacingGrid) commitLaneEdit(value);
	},
	move: (id, delta) => post({ type: "moveLane", id, delta }),
	delete: id => post({ type: "deleteLane", id }),
	showMenu: menu.show,
};

let boardSpinners: Spinner[] = [];

const gridActions = {
	lane: laneActions,
	toggleCollapse(id: string) {
		if (collapsed.has(id)) collapsed.delete(id);
		else collapsed.add(id);
		saveState();
		render();
	},
};

function projectRows(cards: readonly BoardCard[], columnsFor: (cards: BoardCard[]) => BoardColumn[]): BoardRow[] {
	const projects = new Map<string, BoardCard[]>();
	for (const card of cards) {
		const members = projects.get(card.projectRoot);
		if (members) members.push(card);
		else projects.set(card.projectRoot, [card]);
	}
	return Array.from(projects, ([root, members]) => ({ key: `swim:${root}`, title: members[0].project, columns: columnsFor(members) }))
		.sort((a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
}

function render(focus?: "lane-editor"): void {
	if (dragging) {
		renderPending = true;
		return;
	}
	const activeBefore = document.activeElement;
	const ownsFocus = document.hasFocus();
	const focusedCard = ownsFocus && activeBefore instanceof HTMLElement ? activeBefore.closest<HTMLElement>(".card") : null;
	const focusedAction = focusedCard && activeBefore instanceof HTMLButtonElement ? activeBefore.dataset.action : undefined;
	const laneInputBefore = ownsFocus && activeBefore instanceof HTMLInputElement && activeBefore.classList.contains("lane-input") ? activeBefore : null;
	const laneSelection = laneInputBefore ? [laneInputBefore.selectionStart, laneInputBefore.selectionEnd, laneInputBefore.selectionDirection] as const : undefined;
	if (focusedCard?.dataset.id) focusedId = focusedCard.dataset.id;
	renderPending = false;
	const visible = filterCards(data.cards, { text: view.filter, showArchived: view.showArchived, showStopped: view.showStopped });
	const lanesData = { lanes: data.lanes, groups: data.groups };
	const keep = (c: BoardColumn) => !(view.mode === "status" && c.value === "stopped" && !view.showStopped);
	const columnsFor = (cards: BoardCard[]) => buildColumns(view.mode, lanesData, cards).filter(keep);
	const columns = columnsFor(view.swimlanes ? [] : visible);
	rows = view.swimlanes ? projectRows(visible, columnsFor) : [{ key: "", title: "", columns }];
	if (selected.size) {
		const remaining = orderedSelection();
		if (remaining.length !== selected.size) {
			selected.clear();
			for (const id of remaining) selected.add(id);
		}
	}
	const canResume = selected.size > 0 && visible.some(c => c.status === "stopped" && selected.has(c.id));
	toolbar.render(view, visible.length, selected.size, canResume, scheduler);
	// An inactive webview can still report a card or body as its active element.
	// A passive refresh must not take focus from a native workbench picker.
	const tabStopId = focusedId && rowOf(focusedId) ? focusedId : firstVisibleCardId();
	const nextSpinners: Spinner[] = [];
	const registerSpinner = (spinner: Spinner) => { nextSpinners.push(spinner); };
	const grid = renderBoardGrid({
		mode: view.mode,
		swimlanes: view.swimlanes,
		columns,
		rows,
		collapsed,
		editingLane,
		notice: !loaded ? "loading" : data.cards.length === 0 ? "empty" : visible.length === 0 ? "filtered" : undefined,
	}, {
		...gridActions,
		renderCard: (card, row) => {
			const element = renderSessionCard(card, row, selected.has(card.id), cardActions, registerSpinner);
			if (card.id === tabStopId) {
				element.tabIndex = 0;
				focusedId = card.id;
			}
			return element;
		},
	});
	const { scrollTop, scrollLeft } = boardEl;
	for (const spinner of boardSpinners) spinner.stop();
	replacingGrid = true;
	try {
		boardEl.replaceChildren(grid);
	} finally {
		replacingGrid = false;
	}
	for (const spinner of boardSpinners) spinner.start();
	boardEl.scrollTop = scrollTop;
	boardEl.scrollLeft = scrollLeft;
	const laneEdit = boardEl.querySelector<HTMLInputElement>(".lane-input");
	if (laneEdit && (laneInputBefore || focus === "lane-editor")) {
		laneEdit.focus({ preventScroll: true });
		if (laneSelection) laneEdit.setSelectionRange(laneSelection[0], laneSelection[1], laneSelection[2] ?? "none");
		else if (focus === "lane-editor") laneEdit.setSelectionRange(laneEdit.value.length, laneEdit.value.length);
	} else if (focusedCard && focusedId) {
		const card = cardEl(focusedId);
		const action = focusedAction && focusedCard.dataset.id === focusedId ? card?.querySelector<HTMLButtonElement>(`button[data-action="${CSS.escape(focusedAction)}"]:enabled`) : undefined;
		if (action && card) {
			card.focus({ preventScroll: true });
			action.focus({ preventScroll: true });
		} else card?.focus({ preventScroll: true });
	}
}

function cardEl(id: string): HTMLElement | null {
	return boardEl.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"]`);
}

/** Rendered cards in display order, excluding cards hidden by collapsed rows or sections. */
function visibleBoardCards(): HTMLElement[] {
	return Array.from(boardEl.querySelectorAll<HTMLElement>(".card")).filter(card => !card.closest("[hidden]"));
}

function focusCard(id: string | undefined): void {
	if (!id) return;
	const e = visibleBoardCards().find(card => card.dataset.id === id);
	if (!e) return;
	const prev = focusedId ? cardEl(focusedId) : null;
	if (prev) prev.tabIndex = -1;
	focusedId = id;
	e.tabIndex = 0;
	e.focus();
	e.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// ---------- pointer: click / multi-select ----------

let anchorId: string | undefined;
boardEl.addEventListener("click", ev => {
	const target = ev.target instanceof Element ? ev.target : null;
	const card = target?.closest<HTMLElement>(".card");
	if (!card?.dataset.id) {
		if (target === boardEl || target?.classList.contains("grid")) {
			selected.clear();
			render();
		}
		return;
	}
	const id = card.dataset.id;
	if (ev.shiftKey && anchorId) {
		const row = rowOf(id);
		const at = row && findCard(row.columns, id);
		const flat = at ? visibleCards(at.column) : [];
		const a = flat.indexOf(anchorId);
		const b = flat.indexOf(id);
		if (a < 0 || b < 0) selected.add(id);
		else for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(flat[i]);
		focusedId = id;
		render();
		return;
	}
	if (ev.metaKey || ev.ctrlKey) {
		if (selected.has(id)) selected.delete(id);
		else selected.add(id);
		anchorId = id;
		focusedId = id;
		render();
		return;
	}
	anchorId = id;
	focusedId = id;
	post({ type: "open", id });
});

// ---------- drag & drop ----------

const MIME = "application/x-omp-board";
let indicator: HTMLElement | undefined;
let lastDrop: { zone: HTMLElement; target: DropTarget; columns: BoardColumn[] } | undefined;

function clearIndicator(): void {
	indicator?.remove();
	indicator = undefined;
	for (const z of boardEl.querySelectorAll(".zone.over, .col.over, .col.reject")) z.classList.remove("over", "reject");
	lastDrop = undefined;
}

boardEl.addEventListener("dragstart", ev => {
	const card = ev.target instanceof Element ? ev.target.closest<HTMLElement>(".card") : null;
	const id = card?.dataset.id;
	if (!card || !id || !ev.dataTransfer) return;
	menu.close();
	const row = rowOf(id);
	const ids = row && moveSelection(id, row);
	if (!row || !ids || !allowBoardEdit(ids.length)) {
		ev.preventDefault();
		return;
	}
	const drag = { ids, moving: new Set(ids), row: row.key };
	dragging = drag;
	ev.dataTransfer.effectAllowed = "move";
	ev.dataTransfer.setData(MIME, JSON.stringify(ids));
	ev.dataTransfer.setData("text/plain", ids.map(x => data.cards.find(c => c.id === x)?.title ?? x).join("\n"));
	if (ids.length > 1) {
		const ghost = renderDragGhost(ids.length);
		document.body.append(ghost);
		ev.dataTransfer.setDragImage(ghost, 12, 12);
		setTimeout(() => ghost.remove(), 0);
	}
	requestAnimationFrame(() => {
		if (dragging !== drag) return;
		for (const x of ids) cardEl(x)?.classList.add("dragging");
	});
});

boardEl.addEventListener("dragover", ev => {
	if (!dragging) return;
	const t = ev.target instanceof Element ? ev.target : null;
	const zone = t?.closest<HTMLElement>(".zone") ?? (t?.closest<HTMLElement>(".col")?.querySelector<HTMLElement>(".zone:not([hidden])") ?? null);
	const row = rows.find(r => r.key === zone?.dataset.row);
	if (!zone || !row) {
		clearIndicator();
		return;
	}
	if (zone.dataset.row !== dragging.row) {
		clearIndicator();
		zone.closest<HTMLElement>(".col")?.classList.add("reject");
		if (ev.dataTransfer) ev.dataTransfer.dropEffect = "none";
		return;
	}
	let beforeEl: HTMLElement | undefined;
	for (const c of zone.querySelectorAll<HTMLElement>(":scope > .card")) {
		if (c.dataset.id && dragging.moving.has(c.dataset.id)) continue;
		const r = c.getBoundingClientRect();
		if (ev.clientY < r.top + r.height / 2) {
			beforeEl = c;
			break;
		}
	}
	const target: DropTarget = { columnId: zone.dataset.column ?? "", sectionId: zone.dataset.section ?? "", beforeId: beforeEl?.dataset.id };
	const ok = !!planDrop(view.mode, row.columns, dragging.ids, target);
	const colEl = zone.closest<HTMLElement>(".col");
	if (!ok) {
		clearIndicator();
		colEl?.classList.add("reject");
		if (ev.dataTransfer) ev.dataTransfer.dropEffect = "none";
		return;
	}
	ev.preventDefault();
	if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
	if (lastDrop && lastDrop.zone === zone && lastDrop.target.beforeId === target.beforeId) return;
	clearIndicator();
	zone.classList.add("over");
	colEl?.classList.add("over");
	indicator = renderDropIndicator();
	indicator.style.top = `${beforeEl?.offsetTop ?? zone.clientHeight}px`;
	zone.insertBefore(indicator, beforeEl ?? null);
	lastDrop = { zone, target, columns: row.columns };
});

boardEl.addEventListener("drop", ev => {
	ev.preventDefault();
	const drop = lastDrop;
	const ids = dragging?.ids;
	clearIndicator();
	dragging = undefined;
	for (const e of boardEl.querySelectorAll(".card.dragging")) e.classList.remove("dragging");
	if (renderPending) render();
	if (drop && ids) moveCards(ids, drop.target, drop.columns);
});

boardEl.addEventListener("dragleave", ev => {
	if (ev.relatedTarget instanceof Node && boardEl.contains(ev.relatedTarget)) return;
	clearIndicator();
});

document.addEventListener("dragend", () => {
	clearIndicator();
	if (!dragging) return;
	dragging = undefined;
	for (const e of boardEl.querySelectorAll(".card.dragging")) e.classList.remove("dragging");
	if (renderPending) render();
});

// ---------- keyboard ----------

/** Visible cards of a column in display order (collapsed sections skipped). */
function visibleCards(col: BoardColumn): string[] {
	return col.sections.filter(sectionVisible).flatMap(s => s.cards.map(c => c.id));
}

document.addEventListener("keydown", ev => {
	if (menu.isOpen()) return;
	const active = document.activeElement;
	const inInput = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
	if ((ev.key === "/" && !inInput) || (ev.key.toLowerCase() === "f" && (ev.ctrlKey || ev.metaKey))) {
		ev.preventDefault();
		filterInput.focus();
		filterInput.select();
		return;
	}
	if (inInput) return;
	if (ev.key === "Escape" && selected.size) {
		selected.clear();
		render();
		return;
	}
	const id = active instanceof HTMLElement && active.classList.contains("card") ? active.dataset.id : undefined;
	if (!id) return;
	const row = rowOf(id);
	if (!row) return;
	const at = findCard(row.columns, id);
	if (!at) return;
	const vertical = ev.key === "ArrowUp" ? -1 : ev.key === "ArrowDown" ? 1 : 0;
	const horizontal = ev.key === "ArrowLeft" ? -1 : ev.key === "ArrowRight" ? 1 : 0;
	if (ev.altKey && (vertical || horizontal)) {
		ev.preventDefault();
		const ids = moveSelection(id, row);
		if (!ids || !allowBoardEdit(ids.length)) return;
		const target = vertical ? (ids.length === 1 ? stepTarget(row.columns, id, vertical === -1 ? -1 : 1) : undefined) : adjacentTarget(row.columns, id, horizontal === -1 ? -1 : 1, ids);
		moveCards(ids, target, row.columns);
		focusCard(id);
		return;
	}
	if (vertical) {
		ev.preventDefault();
		const list = visibleCards(at.column);
		focusCard(list[list.indexOf(id) + vertical]);
		if (ev.shiftKey && focusedId) {
			selected.add(id);
			selected.add(focusedId);
			render();
		}
		return;
	}
	if (horizontal) {
		ev.preventDefault();
		const index = visibleCards(at.column).indexOf(id);
		for (let i = row.columns.indexOf(at.column) + horizontal; i >= 0 && i < row.columns.length; i += horizontal) {
			const list = visibleCards(row.columns[i]);
			if (list.length) {
				focusCard(list[Math.min(index, list.length - 1)]);
				break;
			}
		}
		return;
	}
	if (ev.key === "Enter") {
		ev.preventDefault();
		post({ type: "open", id });
	} else if (ev.key === " ") {
		ev.preventDefault();
		if (selected.has(id)) selected.delete(id);
		else selected.add(id);
		anchorId = id;
		render();
	} else if (ev.key.toLowerCase() === "p" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
		ev.preventDefault();
		const card = data.cards.find(c => c.id === id);
		if (card) setPriority(targets(id), cyclePriority(card.priority, ev.shiftKey ? -1 : 1));
	} else if (ev.key === "ContextMenu" || (ev.key === "F10" && ev.shiftKey)) {
		ev.preventDefault();
		const anchor = cardEl(id) ?? boardEl;
		const card = data.cards.find(c => c.id === id);
		menu.showSession(anchor, id, card, cardActions);
	}
});


boardEl.addEventListener("focusin", ev => {
	const card = ev.target instanceof HTMLElement ? ev.target.closest<HTMLElement>(".card") : null;
	if (card?.dataset.id && card.dataset.id !== focusedId) {
		const prev = focusedId ? cardEl(focusedId) : null;
		if (prev) prev.tabIndex = -1;
		focusedId = card.dataset.id;
		card.tabIndex = 0;
	}
});

// ---------- extension messages ----------

window.addEventListener("message", (ev: MessageEvent<ToBoard>) => {
	const msg = ev.data;
	if (msg.type === "data") {
		data = msg.data;
		scheduler = msg.scheduler;
		loaded = true;
		if (editingLane?.id && !data.lanes.some(l => l.id === editingLane?.id)) editingLane = undefined;
		render();
	} else if (msg.type === "focusFilter") {
		filterInput.focus();
		filterInput.select();
	}
});

// Relative times on cards.
setInterval(() => {
	if (!dragging && !menu.isOpen() && !editingLane) render();
}, 60_000);

render();
post({ type: "ready" });
