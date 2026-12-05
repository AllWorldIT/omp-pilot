// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type BoardCard,
	type BoardColumn,
	type BoardGroup,
	type BoardLane,
	RANK_STEP,
	adjacentTarget,
	buildColumns,
	cyclePriority,
	filterCards,
	planDrop,
	planQueuedDrop,
	rankInsert,
	stepTarget,
} from "../../src/kanban/board";
import { emptyOrgData, schedulingOrder } from "../../src/shared/organize";

const NOW = 1_700_000_000_000;

function card(id: string, extra: Partial<BoardCard> = {}): BoardCard {
	return {
		id,
		title: `Session ${id}`,
		cwd: `/work/${extra.project ?? "app"}`,
		project: "app",
		projectRoot: `/work/${extra.project ?? "app"}`,
		status: "idle",
		createdAt: NOW,
		updatedAt: NOW,
		unread: false,
		priority: "normal",
		rank: 0,
		pinned: false,
		archived: false,
		tags: [],
		...extra,
	};
}
const lanes: BoardLane[] = [
	{ id: "backlog", name: "Backlog", order: 0 },
	{ id: "doing", name: "In Progress", order: 1 },
	{ id: "done", name: "Done", order: 2 },
];
const groups: BoardGroup[] = [
	{ id: "b", name: "Beta", order: 1 },
	{ id: "a", name: "Alpha", order: 0, color: "red" },
	{ id: "a2", name: "Alpha child 2", parentId: "a", order: 1 },
	{ id: "a1", name: "Alpha child 1", parentId: "a", order: 0 },
	{ id: "a11", name: "Grandchild", parentId: "a1", order: 0 },
];
const ids = (col: BoardColumn | undefined, section = 0): string[] => col?.sections[section]?.cards.map(c => c.id) ?? [];
const byId = (cols: BoardColumn[], id: string) => cols.find(c => c.id === id);

describe("buildColumns", () => {
	test("status: needs input / working / queued / idle / stopped; queued ordered by slot position", () => {
		const cols = buildColumns("status", { lanes, groups }, [
			card("w", { status: "waiting" }),
			card("s", { status: "starting" }),
			card("k", { status: "working" }),
			card("q2", { waiting: { position: 2, since: NOW }, rank: -5 }),
			card("q1", { waiting: { position: 1, since: NOW }, rank: 5 }),
			card("i"),
			card("x", { status: "stopped", waiting: { position: 3, since: NOW } }),
		]);
		assert.deepEqual(
			cols.map(c => [c.title, ids(c)]),
			[
				["Needs input", ["w"]],
				["Working", ["k", "s"]],
				["Queued", ["q1", "q2"]],
				["Idle", ["i"]],
				["Stopped", ["x"]],
			],
		);
		assert.ok(cols.every(c => !c.droppable));
		assert.equal(cols.filter(c => c.queued).length, 1);
	});

	test("lane: user lanes in order; unknown/missing lane falls into the first", () => {
		const cols = buildColumns("lane", { lanes, groups }, [card("a", { lane: "done" }), card("b"), card("c", { lane: "gone" }), card("d", { lane: "doing", rank: -1 }), card("e", { lane: "doing", rank: 3 })]);
		assert.deepEqual(
			cols.map(c => [c.value, ids(c)]),
			[
				["backlog", ["b", "c"]],
				["doing", ["d", "e"]],
				["done", ["a"]],
			],
		);
		assert.deepEqual(buildColumns("lane", { lanes: [], groups }, [card("a")]).map(c => c.droppable), [false]);
	});

	test("group: Ungrouped + top-level groups by order; nested sub-groups as sections (depth-first)", () => {
		const cols = buildColumns("group", { lanes, groups }, [card("u"), card("x", { group: "missing" }), card("ta", { group: "a" }), card("c1", { group: "a1" }), card("g", { group: "a11" }), card("tb", { group: "b" })]);
		assert.deepEqual(
			cols.map(c => c.title),
			["Ungrouped", "Alpha", "Beta"],
		);
		assert.deepEqual(ids(cols[0]), ["u", "x"]);
		const alpha = cols[1];
		assert.equal(alpha.color, "red");
		assert.equal(alpha.count, 3);
		assert.deepEqual(
			alpha.sections.map(s => [s.groupId, s.depth, s.ancestors, s.cards.map(c => c.id)]),
			[
				["a", 0, [], ["ta"]],
				["a1", 1, ["group:a"], ["c1"]],
				["a11", 2, ["group:a", "group:a/a1"], ["g"]],
				["a2", 1, ["group:a"], []],
			],
		);
		assert.deepEqual(cols[2].sections[0].ancestors, []);
	});

	test("priority: urgent → low", () => {
		const cols = buildColumns("priority", { lanes, groups }, [card("n"), card("u", { priority: "urgent" }), card("l", { priority: "low" })]);
		assert.deepEqual(
			cols.map(c => [c.value, ids(c)]),
			[
				["urgent", ["u"]],
				["high", []],
				["normal", ["n"]],
				["low", ["l"]],
			],
		);
	});

	test("cards sort by rank, then most recently updated", () => {
		const cols = buildColumns("priority", { lanes, groups }, [card("old", { rank: 1, updatedAt: 1 }), card("new", { rank: 1, updatedAt: 2 }), card("first", { rank: 0 })]);
		assert.deepEqual(ids(byId(cols, "priority:normal")), ["first", "new", "old"]);
	});
});

describe("rankInsert", () => {
	const list = [
		{ id: "a", rank: 0 },
		{ id: "b", rank: 1024 },
		{ id: "c", rank: 2048 },
	];
	test("between neighbours: only the moving cards change", () => {
		assert.deepEqual(rankInsert(list, 1, ["x"]), [{ id: "x", rank: 512 }]);
		assert.deepEqual(rankInsert(list, 1, ["x", "y"]), [
			{ id: "x", rank: 1024 / 3 },
			{ id: "y", rank: 2048 / 3 },
		]);
	});
	test("top, bottom and empty containers", () => {
		assert.deepEqual(rankInsert(list, 0, ["x", "y"]), [
			{ id: "x", rank: -2 * RANK_STEP },
			{ id: "y", rank: -RANK_STEP },
		]);
		assert.deepEqual(rankInsert(list, 99, ["x"]), [{ id: "x", rank: 2048 + RANK_STEP }]);
		assert.deepEqual(rankInsert([], 0, ["x", "y"]), [
			{ id: "x", rank: 0 },
			{ id: "y", rank: RANK_STEP },
		]);
	});
	test("no room (ties, inverted, float exhaustion) renumbers the container", () => {
		const tied = [
			{ id: "a", rank: 5 },
			{ id: "b", rank: 5 },
			{ id: "c", rank: 6 },
		];
		assert.deepEqual(rankInsert(tied, 1, ["x"]), [
			{ id: "x", rank: 5 + RANK_STEP },
			{ id: "b", rank: 5 + 2 * RANK_STEP },
			{ id: "c", rank: 5 + 3 * RANK_STEP },
		]);
		const tight = [
			{ id: "a", rank: -NOW },
			{ id: "b", rank: -NOW + 0.0001 },
		];
		const out = rankInsert(tight, 1, ["x"]);
		const order = [...tight.filter(t => !out.some(o => o.id === t.id)), ...out].sort((p, q) => p.rank - q.rank).map(r => r.id);
		assert.deepEqual(order, ["a", "x", "b"]);
	});
});

describe("planDrop", () => {
	test("lane: moving between columns sets lane + rank among the target's cards", () => {
		const cols = buildColumns("lane", { lanes, groups }, [card("a", { rank: 0 }), card("b", { rank: 10, lane: "doing" }), card("c", { rank: 20, lane: "doing" })]);
		assert.deepEqual(planDrop("lane", cols, ["a"], { columnId: "lane:doing", sectionId: "lane:doing", beforeId: "c" }), [{ id: "a", patch: { rank: 15, lane: "doing" } }]);
		assert.deepEqual(planDrop("lane", cols, ["a"], { columnId: "lane:done", sectionId: "lane:done" }), [{ id: "a", patch: { rank: 0, lane: "done" } }]);
	});

	test("reorder within a column changes rank only; multi-select keeps order", () => {
		const cols = buildColumns("lane", { lanes, groups }, [card("a", { rank: 0 }), card("b", { rank: 10 }), card("c", { rank: 20 }), card("d", { rank: 30 })]);
		assert.deepEqual(planDrop("lane", cols, ["d", "a"], { columnId: "lane:backlog", sectionId: "lane:backlog", beforeId: "c" }), [
			{ id: "d", patch: { rank: 10 + 10 / 3 } },
			{ id: "a", patch: { rank: 10 + 20 / 3 } },
		]);
	});

	test("group: dropping into a nested sub-group section sets groupId; Ungrouped clears it", () => {
		const cols = buildColumns("group", { lanes, groups }, [card("u"), card("g", { group: "a1" })]);
		assert.deepEqual(planDrop("group", cols, ["u"], { columnId: "group:a", sectionId: "group:a/a11" }), [{ id: "u", patch: { rank: 0, group: "a11" } }]);
		assert.deepEqual(planDrop("group", cols, ["g"], { columnId: "group:", sectionId: "group:" }), [{ id: "g", patch: { rank: RANK_STEP, group: null } }]);
	});

	test("priority: sets priority", () => {
		const cols = buildColumns("priority", { lanes, groups }, [card("a")]);
		assert.deepEqual(planDrop("priority", cols, ["a"], { columnId: "priority:urgent", sectionId: "priority:urgent" }), [{ id: "a", patch: { rank: 0, priority: "urgent" } }]);
	});

	test("status: rejects moves between columns, allows reorder inside one", () => {
		const cols = buildColumns("status", { lanes, groups }, [card("i", { rank: 0 }), card("j", { rank: 5 }), card("w", { status: "waiting" })]);
		assert.equal(planDrop("status", cols, ["w"], { columnId: "status:idle", sectionId: "status:idle" }), undefined);
		assert.equal(planDrop("status", cols, ["i", "w"], { columnId: "status:idle", sectionId: "status:idle" }), undefined);
		assert.deepEqual(planDrop("status", cols, ["j"], { columnId: "status:idle", sectionId: "status:idle", beforeId: "i" }), [{ id: "j", patch: { rank: -RANK_STEP } }]);
	});

	test("queued: appending in a filtered view anchors after the last visible remaining waiter", () => {
		const cols = buildColumns("status", { lanes, groups }, [card("a", { waiting: { position: 1, since: NOW } }), card("b", { waiting: { position: 3, since: NOW } })]);
		assert.deepEqual(planDrop("status", cols, ["a"], { columnId: "status:queued", sectionId: "status:queued" }), {
			type: "reorderQueued",
			ids: ["a"],
			afterId: "b",
		});
	});

	test("unknown target or card → undefined", () => {
		const cols = buildColumns("lane", { lanes, groups }, [card("a")]);
		assert.equal(planDrop("lane", cols, ["a"], { columnId: "lane:nope", sectionId: "lane:nope" }), undefined);
		assert.equal(planDrop("lane", cols, ["zz"], { columnId: "lane:done", sectionId: "lane:done" }), undefined);
	});

	test("an explicit anchor cannot be a moving card or silently become an append", () => {
		const cols = buildColumns("lane", { lanes, groups }, [card("a"), card("b", { lane: "doing" }), card("c", { lane: "doing" })]);
		const drop = { columnId: "lane:doing", sectionId: "lane:doing" };
		assert.equal(planDrop("lane", cols, ["a", "b"], { ...drop, beforeId: "b" }), undefined);
		assert.equal(planDrop("lane", cols, ["a", "b"], { ...drop, beforeId: "missing" }), undefined);
	});
});

describe("planQueuedDrop", () => {
	test("moving across priority bands changes the moved waiter's priority to match the insertion", () => {
		const org = emptyOrgData();
		org.sessions = { u: { priority: "urgent", rank: 50 }, h: { priority: "high", rank: 0 }, l: { priority: "low", rank: 0 } };
		const arrival = ["h", "l", "u"];
		const waiters = schedulingOrder(org, arrival).map(id => ({ id, organized: true, priority: org.sessions[id].priority ?? "normal", rank: org.sessions[id].rank }));
		const updates = planQueuedDrop(waiters, { type: "reorderQueued", ids: ["l"], beforeId: "h" });
		assert.ok(updates);
		for (const { id, patch } of updates) Object.assign(org.sessions[id], patch);
		assert.deepEqual(schedulingOrder(org, arrival), ["u", "l", "h"]);
		assert.equal(org.sessions.l.priority, "high");
	});

	test("untouched predecessors stay behind organized low-priority waiters and ahead of the moved waiter", () => {
		const org = emptyOrgData();
		org.sessions.low = { priority: "low" };
		const arrival = ["a", "hidden", "b", "tail", "low"];
		const waiters = schedulingOrder(org, arrival).map(id => ({ id, organized: org.sessions[id] !== undefined, priority: org.sessions[id]?.priority ?? "normal", rank: org.sessions[id]?.rank }));
		const updates = planQueuedDrop(waiters, { type: "reorderQueued", ids: ["a"], afterId: "b" });
		assert.ok(updates);
		for (const { id, patch } of updates) Object.assign((org.sessions[id] ??= {}), patch);
		assert.deepEqual(schedulingOrder(org, arrival), ["low", "hidden", "b", "a", "tail"]);
		assert.equal(org.sessions.tail, undefined);
	});

	test("queue moves break arrival-order ties even when stored ranks leave no room at the tail", () => {
		const org = emptyOrgData();
		const arrival = ["a", "b", "c"];
		for (const id of arrival) org.sessions[id] = { rank: 1e30 };
		const waiters = schedulingOrder(org, arrival).map(id => ({ id, organized: true, priority: "normal" as const, rank: org.sessions[id].rank }));
		const updates = planQueuedDrop(waiters, { type: "reorderQueued", ids: ["a"], afterId: "c" });
		assert.ok(updates);
		for (const { id, patch } of updates) Object.assign(org.sessions[id], patch);
		assert.deepEqual(schedulingOrder(org, arrival), ["b", "c", "a"]);
	});

	test("a queued move with a departed anchor is rejected rather than moved to the tail", () => {
		const waiters = ["a", "b"].map(id => ({ id, organized: false, priority: "normal" as const }));
		assert.equal(planQueuedDrop(waiters, { type: "reorderQueued", ids: ["a"], afterId: "gone" }), undefined);
	});
});

describe("keyboard targets", () => {
	const cols = buildColumns("lane", { lanes, groups }, [card("a", { rank: 0 }), card("b", { rank: 1 }), card("c", { rank: 2 }), card("x", { lane: "doing" })]);
	test("Alt+↑/↓ step inside the container; no-op at the edges", () => {
		assert.deepEqual(stepTarget(cols, "b", -1), { columnId: "lane:backlog", sectionId: "lane:backlog", beforeId: "a" });
		assert.deepEqual(stepTarget(cols, "a", 1), { columnId: "lane:backlog", sectionId: "lane:backlog", beforeId: "c" });
		assert.deepEqual(stepTarget(cols, "b", 1), { columnId: "lane:backlog", sectionId: "lane:backlog", beforeId: undefined });
		assert.equal(stepTarget(cols, "a", -1), undefined);
		assert.equal(stepTarget(cols, "c", 1), undefined);
		const down = planDrop("lane", cols, ["a"], stepTarget(cols, "a", 1) ?? { columnId: "", sectionId: "" });
		assert.deepEqual(down, [{ id: "a", patch: { rank: 1.5 } }]);
	});
	test("Alt+←/→ go to the adjacent droppable column at the same index", () => {
		assert.deepEqual(adjacentTarget(cols, "b", 1, ["b"]), { columnId: "lane:doing", sectionId: "lane:doing", beforeId: undefined });
		assert.deepEqual(adjacentTarget(cols, "a", 1, ["a"]), { columnId: "lane:doing", sectionId: "lane:doing", beforeId: "x" });
		assert.equal(adjacentTarget(cols, "a", -1, ["a"]), undefined);
		const status = buildColumns("status", { lanes, groups }, [card("a")]);
		assert.equal(adjacentTarget(status, "a", 1, ["a"]), undefined);
	});

	test("Alt+Right inserts selected cards before the first unselected destination card", () => {
		const cards = [card("a"), card("b", { lane: "doing" }), card("c", { lane: "doing", rank: 1 })];
		const cols = buildColumns("lane", { lanes, groups }, cards);
		const moving = ["a", "b"];
		const target = adjacentTarget(cols, "a", 1, moving);
		assert.ok(target);
		const updates = planDrop("lane", cols, moving, target);
		assert.ok(Array.isArray(updates));
		for (const { id, patch } of updates) {
			const changed = cards.find(c => c.id === id);
			assert.ok(changed);
			Object.assign(changed, patch);
		}
		assert.deepEqual(ids(byId(buildColumns("lane", { lanes, groups }, cards), "lane:doing")), ["a", "b", "c"]);
	});
});

describe("cyclePriority", () => {
	test("low → normal → high → urgent → low, and back", () => {
		assert.deepEqual(["low", "normal", "high", "urgent"].map(p => cyclePriority(p as BoardCard["priority"])), ["normal", "high", "urgent", "low"]);
		assert.equal(cyclePriority("low", -1), "urgent");
		assert.equal(cyclePriority("high", -1), "normal");
	});
});

describe("filterCards", () => {
	const cards = [
		card("a", { title: "Fix login bug", tags: ["auth", "urgent-fix"], project: "web" }),
		card("b", { title: "Docs", lastText: "Updated the README", project: "api", cwd: "/work/api" }),
		card("c", { title: "Old", status: "stopped" }),
		card("d", { title: "Shelved", archived: true }),
	];
	const f = (text: string, showArchived = false, showStopped = false) => filterCards(cards, { text, showArchived, showStopped }).map(c => c.id);
	test("archived/stopped toggles", () => {
		assert.deepEqual(f(""), ["a", "b"]);
		assert.deepEqual(f("", true, true), ["a", "b", "c", "d"]);
	});
	test("text, #tag, project: — all tokens must match, case-insensitive", () => {
		assert.deepEqual(f("LOGIN"), ["a"]);
		assert.deepEqual(f("readme"), ["b"]);
		assert.deepEqual(f("#auth"), ["a"]);
		assert.deepEqual(f("#nope"), []);
		assert.deepEqual(f("project:api"), ["b"]);
		assert.deepEqual(f("project:web fix"), ["a"]);
		assert.deepEqual(f("project:web docs"), []);
	});
	test("project: can match the project root even when it differs from the display label or cwd", () => {
		const project = card("x", { project: "App", projectRoot: "/canonical/app", cwd: "/linked/app" });
		assert.deepEqual(filterCards([project], { text: "project:canonical", showArchived: false, showStopped: false }), [project]);
	});
});
