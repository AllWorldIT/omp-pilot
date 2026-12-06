// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Pure board logic shared by the Kanban webview and the extension: columns per mode, ordering,
// drop planning (field + rank updates), priority cycling and filtering.
// No DOM, vscode or node imports (type-only): it is bundled into the webview too.

import type { OrgColor, OrgGroup, OrgLane, Priority } from "../shared/organize";
import type { SessionMeta, SessionStatus } from "../shared/protocol";

export type { OrgColor, Priority };
export type BoardMode = "status" | "lane" | "group" | "priority";
export const BOARD_MODES: readonly BoardMode[] = ["status", "lane", "group", "priority"];
export const MAX_BOARD_EDITS = 256;

/** Highest first (board column order); same values as organize.ts's PRIORITIES. */
export const PRIORITIES: readonly Priority[] = ["urgent", "high", "normal", "low"];
export const PRIORITY_LABEL: Record<Priority, string> = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };

export interface BoardCard {
	id: string;
	title: string;
	cwd: string;
	/** Project display label, disambiguated by the host when roots share a name. */
	project: string;
	/** Stable project identity, independent of the display label or session working directory. */
	projectRoot: string;
	status: SessionStatus;
	lastText?: string;
	cost?: number;
	queue?: Pick<NonNullable<SessionMeta["queue"]>, "pending" | "running" | "done" | "total" | "autoRun" | "startAt">;
	/** Set while the session waits for a global concurrency slot. */
	waiting?: { position: number; since: number };
	createdAt: number;
	updatedAt: number;
	unread: boolean;
	priority: Priority;
	/** Effective manual order (organize.ts `effectiveRank`); lower first. */
	rank: number;
	color?: OrgColor;
	/** The session's own color, excluding inherited group and lane colors. */
	ownColor?: OrgColor;
	pinned: boolean;
	archived: boolean;
	tags: string[];
	lane?: string;
	group?: string;
}

export type BoardLane = OrgLane;
export type BoardGroup = OrgGroup;

export interface BoardData {
	cards: BoardCard[];
	lanes: BoardLane[];
	groups: BoardGroup[];
}

/** Cards of one drop container: the column itself (depth 0) or a nested sub-group inside it. */
export interface BoardSection {
	/** Unique across the board: `<columnId>` or `<columnId>/<groupId>`. */
	id: string;
	/** Group mode: the group a card dropped here joins (undefined = ungrouped). */
	groupId?: string;
	title?: string;
	color?: OrgColor;
	depth: number;
	/** Ancestor section ids (collapsing one hides the descendants). */
	ancestors: string[];
	cards: BoardCard[];
}

export interface BoardColumn {
	id: string;
	/** Lane id / group id / priority / status key; undefined for "Ungrouped". */
	value?: string;
	title: string;
	color?: OrgColor;
	/** Accepts cards from other columns. */
	droppable: boolean;
	/** Status mode's Queued column: order = scheduler position. */
	queued?: boolean;
	sections: BoardSection[];
	count: number;
}

export type CardPatch = { lane?: string; group?: string | null; priority?: Priority; rank?: number };
export interface CardUpdate {
	id: string;
	patch: CardPatch;
}

// ---------- ordering ----------

export function compareCards(a: BoardCard, b: BoardCard): number {
	return a.rank - b.rank || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

function compareQueued(a: BoardCard, b: BoardCard): number {
	return (a.waiting?.position ?? Number.MAX_SAFE_INTEGER) - (b.waiting?.position ?? Number.MAX_SAFE_INTEGER) || compareCards(a, b);
}

// ---------- columns ----------

export const STATUS_COLUMNS = [
	{ key: "waiting", title: "Needs input" },
	{ key: "working", title: "Working" },
	{ key: "queued", title: "Queued" },
	{ key: "idle", title: "Idle" },
	{ key: "stopped", title: "Stopped" },
] as const;
export type StatusKey = (typeof STATUS_COLUMNS)[number]["key"];

export function statusKey(c: BoardCard): StatusKey {
	if (c.status === "stopped") return "stopped";
	if (c.status === "waiting") return "waiting";
	if (c.status === "working" || c.status === "starting") return "working";
	if (c.waiting) return "queued";
	return "idle";
}

function section(columnId: string, cards: BoardCard[], sort = compareCards): BoardSection {
	return { id: columnId, depth: 0, ancestors: [], cards: cards.sort(sort) };
}

function column(id: string, title: string, value: string | undefined, droppable: boolean, sections: BoardSection[], extra: Partial<BoardColumn> = {}): BoardColumn {
	return { id, value, title, droppable, sections, count: sections.reduce((n, s) => n + s.cards.length, 0), ...extra };
}

function sortGroups(groups: BoardGroup[]): BoardGroup[] {
	return [...groups].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

/** Columns for `mode` over `cards` (already filtered); column set depends only on mode + lanes/groups. */
export function buildColumns(mode: BoardMode, data: Pick<BoardData, "lanes" | "groups">, cards: BoardCard[]): BoardColumn[] {
	switch (mode) {
		case "status":
			return STATUS_COLUMNS.map(s => {
				const id = `status:${s.key}`;
				const mine = cards.filter(c => statusKey(c) === s.key);
				return column(id, s.title, s.key, false, [section(id, mine, s.key === "queued" ? compareQueued : compareCards)], s.key === "queued" ? { queued: true } : {});
			});
		case "priority":
			return PRIORITIES.map(p => {
				const id = `priority:${p}`;
				return column(id, PRIORITY_LABEL[p], p, true, [section(id, cards.filter(c => c.priority === p))]);
			});
		case "lane": {
			if (data.lanes.length === 0) return [column("lane:", "No lanes", undefined, false, [section("lane:", [...cards])])];
			const known = new Set(data.lanes.map(l => l.id));
			const first = data.lanes[0].id;
			return data.lanes.map(l => {
				const id = `lane:${l.id}`;
				const mine = cards.filter(c => (c.lane && known.has(c.lane) ? c.lane : first) === l.id);
				return column(id, l.name, l.id, true, [section(id, mine)], { color: l.color });
			});
		}
		case "group": {
			const byId = new Map(data.groups.map(g => [g.id, g]));
			const children = new Map<string | undefined, BoardGroup[]>();
			for (const g of data.groups) {
				const parent = g.parentId && byId.has(g.parentId) ? g.parentId : undefined;
				children.set(parent, [...(children.get(parent) ?? []), g]);
			}
			const cardsIn = (groupId: string | undefined) => cards.filter(c => (c.group && byId.has(c.group) ? c.group : undefined) === groupId);
			const ungrouped = column("group:", "Ungrouped", undefined, true, [section("group:", cardsIn(undefined))]);
			const tops = sortGroups(children.get(undefined) ?? []).map(top => {
				const id = `group:${top.id}`;
				const sections: BoardSection[] = [{ ...section(id, cardsIn(top.id)), groupId: top.id }];
				const seen = new Set([top.id]);
				const walk = (parentId: string, depth: number, ancestors: string[]) => {
					for (const g of sortGroups(children.get(parentId) ?? [])) {
						if (seen.has(g.id)) continue;
						seen.add(g.id);
						const sid = `${id}/${g.id}`;
						sections.push({ id: sid, groupId: g.id, title: g.name, color: g.color, depth, ancestors, cards: cardsIn(g.id).sort(compareCards) });
						walk(g.id, depth + 1, [...ancestors, sid]);
					}
				};
				walk(top.id, 1, [id]);
				return column(id, top.name, top.id, true, sections, { color: top.color });
			});
			return [ungrouped, ...tops];
		}
	}
}

// ---------- rank math ----------

export const RANK_STEP = 1024;

/**
 * Ranks that put `moving` (in order) at `index` of `list` (the container without the moving cards).
 * Only the moving cards change when the neighbours leave room; otherwise the whole container is
 * renumbered, keeping its first rank when that leaves enough safe numeric space.
 */
export function rankInsert(list: Array<Pick<BoardCard, "id" | "rank">>, index: number, moving: string[]): Array<{ id: string; rank: number }> {
	const at = Math.max(0, Math.min(index, list.length));
	const lo = list[at - 1]?.rank;
	const hi = list[at]?.rank;
	const n = moving.length;
	if (lo === undefined && hi === undefined) return moving.map((id, i) => ({ id, rank: i * RANK_STEP }));
	const between = moving.map((id, i) => {
		let rank: number;
		if (lo === undefined) rank = hi! - (n - i) * RANK_STEP;
		else if (hi === undefined) rank = lo + (i + 1) * RANK_STEP;
		else rank = lo + ((hi - lo) * (i + 1)) / (n + 1);
		return { id, rank };
	});
	// At either end as well as between neighbors, a proposed rank can round back to a tie.
	if (between.every(({ rank }, i) => Math.abs(rank) <= Number.MAX_SAFE_INTEGER
		&& rank > (i === 0 ? lo ?? Number.NEGATIVE_INFINITY : between[i - 1].rank)
		&& (hi === undefined || rank < hi))) return between;
	const order = [...list.slice(0, at).map(c => c.id), ...moving, ...list.slice(at).map(c => c.id)];
	const first = Math.min(list[0].rank, lo ?? list[0].rank);
	const base = Math.abs(first) <= Number.MAX_SAFE_INTEGER && first + (order.length - 1) * RANK_STEP <= Number.MAX_SAFE_INTEGER ? first : 0;
	const old = new Map(list.map(c => [c.id, c.rank]));
	return order.map((id, i) => ({ id, rank: base + i * RANK_STEP })).filter(r => old.get(r.id) !== r.rank);
}

// ---------- drops ----------

export interface DropTarget {
	columnId: string;
	sectionId: string;
	/** Insert before this card; undefined = at the end. */
	beforeId?: string;
}

export type QueuedMove = { type: "reorderQueued"; ids: string[] } & (
	| { beforeId: string; afterId?: never }
	| { beforeId?: never; afterId: string }
);

export interface QueueOrderCard {
	id: string;
	organized: boolean;
	priority: Priority;
	/** Explicit organize rank, not the board's creation-time fallback. */
	rank?: number;
}

/** Plan a move against the live waiters in dispatch order, including those hidden from the board. */
export function planQueuedDrop(waiters: readonly QueueOrderCard[], move: QueuedMove): CardUpdate[] | undefined {
	const ids = new Set(move.ids);
	if (ids.size === 0 || ids.size !== move.ids.length) return undefined;
	const byId = new Map(waiters.map(c => [c.id, c]));
	const moving: QueueOrderCard[] = [];
	for (const id of move.ids) {
		const card = byId.get(id);
		if (!card) return undefined;
		moving.push(card);
	}
	const rest = waiters.filter(c => !ids.has(c.id));
	const anchor = move.beforeId ?? move.afterId;
	const at = rest.findIndex(c => c.id === anchor);
	if (at < 0) return undefined;
	const index = at + (move.afterId === undefined ? 0 : 1);
	if (moving.every((card, i) => waiters[index + i]?.id === card.id)) return [];

	const priorities = new Map<string, Priority>();
	let upper = 0;
	for (let i = 0; i < index; i++) {
		const card = rest[i];
		upper = Math.max(upper, PRIORITIES.indexOf(card.priority));
		// A newly ranked card joins the organized bucket. Promote the untouched waiters that
		// must stay ahead of it, without overtaking any preceding organized priority band.
		if (!card.organized) priorities.set(card.id, PRIORITIES[upper]);
	}
	const next = rest[index];
	const lower = next?.organized ? PRIORITIES.indexOf(next.priority) : PRIORITIES.length - 1;
	for (const card of moving) {
		upper = Math.min(lower, Math.max(upper, PRIORITIES.indexOf(card.priority)));
		priorities.set(card.id, PRIORITIES[upper]);
	}

	const ordered = [...rest.slice(0, index), ...moving, ...rest.slice(index)];
	const updates: CardUpdate[] = [];
	for (const priority of new Set(priorities.values())) {
		const ranked: Array<{ id: string; rank: number }> = [];
		const pending: string[] = [];
		let insertAt = 0;
		let writeCount = 0;
		for (const card of ordered) {
			const changed = priorities.get(card.id);
			if ((changed ?? card.priority) !== priority) continue;
			if (changed === undefined && !card.organized) continue;
			if (changed === undefined && card.rank !== undefined) {
				ranked.push({ id: card.id, rank: card.rank });
			} else {
				if (pending.length === 0) insertAt = ranked.length;
				pending.push(card.id);
				// An organized but unranked waiter sorts after every explicit rank; materialize
				// only those unranked waiters preceding a newly ranked one of the same priority.
				if (changed !== undefined) writeCount = pending.length;
			}
		}
		pending.length = writeCount;
		for (const { id, rank } of rankInsert(ranked, insertAt, pending)) {
			const card = byId.get(id)!;
			const patch: CardPatch = {};
			if (rank !== card.rank) patch.rank = rank;
			if (priority !== card.priority) patch.priority = priority;
			if (patch.rank !== undefined || patch.priority !== undefined) updates.push({ id, patch });
		}
	}
	return updates;
}

export interface BoardCardLocation {
	column: BoardColumn;
	section: BoardSection;
	index: number;
}

export function findCard(columns: BoardColumn[], cardId: string): BoardCardLocation | undefined {
	for (const column of columns)
		for (const section of column.sections) {
			const index = section.cards.findIndex(c => c.id === cardId);
			if (index >= 0) return { column, section, index };
		}
	return undefined;
}

/** Field updates or a queued move intent; undefined when the drop is not allowed. */
export function planDrop(mode: BoardMode, columns: BoardColumn[], movingIds: string[], target: DropTarget): CardUpdate[] | QueuedMove | undefined {
	const col = columns.find(c => c.id === target.columnId);
	const sec = col?.sections.find(s => s.id === target.sectionId);
	if (!col || !sec || movingIds.length === 0) return undefined;
	const moving: BoardCardLocation[] = [];
	for (const id of movingIds) {
		const at = findCard(columns, id);
		if (!at || (!col.droppable && at.column !== col)) return undefined;
		moving.push(at);
	}
	const ids = new Set(movingIds);
	const rest = sec.cards.filter(c => !ids.has(c.id));
	const index = target.beforeId === undefined ? rest.length : rest.findIndex(c => c.id === target.beforeId);
	if (index < 0) return undefined;
	if (col.queued) {
		if (movingIds.every((id, i) => sec.cards[index + i]?.id === id)) return undefined;
		if (target.beforeId !== undefined) return { type: "reorderQueued", ids: movingIds, beforeId: target.beforeId };
		const afterId = rest.at(-1)?.id;
		return afterId === undefined ? undefined : { type: "reorderQueued", ids: movingIds, afterId };
	}
	const patches = new Map<string, CardPatch>();
	const set = (id: string, patch: CardPatch) => patches.set(id, { ...patches.get(id), ...patch });
	for (const r of rankInsert(rest, index, movingIds)) set(r.id, { rank: r.rank });
	const p = mode === "priority" ? PRIORITIES.find(x => x === col.value) : undefined;
	for (const { column: source, section, index: sourceIndex } of moving) {
		const c = section.cards[sourceIndex];
		if (mode === "lane" && col.value !== undefined && source !== col) set(c.id, { lane: col.value });
		if (mode === "group" && (c.group ?? undefined) !== sec.groupId) set(c.id, { group: sec.groupId ?? null });
		if (p && c.priority !== p) set(c.id, { priority: p });
	}
	return [...patches].map(([id, patch]) => ({ id, patch }));
}

/** Drop target that moves `cardId` one place up (-1) or down (+1) in its container. */
export function stepTarget(columns: BoardColumn[], cardId: string, delta: -1 | 1): DropTarget | undefined {
	const at = findCard(columns, cardId);
	if (!at) return undefined;
	const { column, section, index } = at;
	if (delta < 0 && index === 0) return undefined;
	if (delta > 0 && index === section.cards.length - 1) return undefined;
	const beforeId = delta < 0 ? section.cards[index - 1].id : section.cards[index + 2]?.id;
	return { columnId: column.id, sectionId: section.id, beforeId };
}

/** Drop target in the nearest droppable column, at the same index among nonmoving destination cards. */
export function adjacentTarget(columns: BoardColumn[], cardId: string, delta: -1 | 1, movingIds: string[]): DropTarget | undefined {
	const at = findCard(columns, cardId);
	if (!at) return undefined;
	for (let i = columns.indexOf(at.column) + delta; i >= 0 && i < columns.length; i += delta) {
		const col = columns[i];
		if (!col.droppable) continue;
		const sec = col.sections[0];
		const moving = new Set(movingIds);
		let index = at.index;
		for (const card of sec.cards) {
			if (moving.has(card.id)) continue;
			if (index-- === 0) return { columnId: col.id, sectionId: sec.id, beforeId: card.id };
		}
		return { columnId: col.id, sectionId: sec.id, beforeId: undefined };
	}
	return undefined;
}

// ---------- priority ----------

/** low → normal → high → urgent → low (dir -1 reverses). */
export function cyclePriority(p: Priority, dir: 1 | -1 = 1): Priority {
	const up: Priority[] = ["low", "normal", "high", "urgent"];
	return up[(up.indexOf(p) + dir + up.length) % up.length];
}

// ---------- filtering ----------

export interface BoardFilter {
	/** Free text; `#tag` matches tags, `project:name` the project; other words title/text/project/tags/folder. */
	text: string;
	showArchived: boolean;
	showStopped: boolean;
}

export function filterCards(cards: BoardCard[], f: BoardFilter): BoardCard[] {
	const tokens = f.text.toLowerCase().split(/\s+/).filter(Boolean);
	return cards.filter(c => {
		if (c.archived && !f.showArchived) return false;
		if (c.status === "stopped" && !f.showStopped) return false;
		const tags = c.tags.map(t => t.toLowerCase());
		const hay = `${c.title}\n${c.lastText ?? ""}\n${c.project}\n${c.projectRoot}\n${c.cwd}\n${tags.map(t => `#${t}`).join(" ")}`.toLowerCase();
		return tokens.every(t => {
			if (t.startsWith("#") && t.length > 1) return tags.some(tag => tag.includes(t.slice(1)));
			if (t.startsWith("project:")) {
				const query = t.slice(8);
				return c.project.toLowerCase().includes(query) || c.projectRoot.toLowerCase().includes(query) || c.cwd.toLowerCase().includes(query);
			}
			return hay.includes(t);
		});
	});
}

// ---------- extension <-> board webview ----------

interface SchedulerSlots {
	/** Queued tasks holding a global slot now. */
	running: number;
	/** 0 = unlimited. */
	max: number;
	/** Sessions waiting for a slot. */
	waiting: number;
	paused: boolean;
}

/** Capacity is unavailable when the scheduler cannot read its state. */
export type SchedulerInfo = SchedulerSlots | { error: string };

export type ToBoard = { type: "data"; data: BoardData; scheduler: SchedulerInfo | null } | { type: "focusFilter" };

export type FromBoard =
	| { type: "ready" }
	| { type: "open"; id: string }
	| { type: "stop"; ids: string[] }
	| { type: "resume"; ids: string[] }
	/** Moves (drag & drop, keyboard): lane/group/priority/rank patches applied in one store write. */
	| { type: "apply"; updates: CardUpdate[] }
	/** Queued moves are ranked by the host using the global set of live waiters. */
	| QueuedMove
	| { type: "setPriority"; ids: string[]; priority: Priority }
	| { type: "setColor"; ids: string[]; color: OrgColor | null }
	| { type: "setArchived"; ids: string[]; archived: boolean }
	| { type: "addLane"; name: string }
	| { type: "renameLane"; id: string; name: string }
	| { type: "moveLane"; id: string; delta: -1 | 1 }
	| { type: "deleteLane"; id: string }
	/** New limit (0 = unlimited), step from the current host limit, or prompt when neither is set. */
	| { type: "concurrency"; max?: number; delta?: never }
	| { type: "concurrency"; max?: never; delta: -1 | 1 }
	| { type: "newSession" }
	| { type: "maximize" };
