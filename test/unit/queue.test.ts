// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import type { QueueOp, QueueTask, TaskQueue } from "../../src/shared/protocol";
import { applyQueueOps, emptyQueue, nextPending, normalizeQueue, planQueueMove, queueSummary, readQueueFile, settleInterrupted, taskPrompt, writeQueueFile } from "../../src/shared/queue";

const NOW = 1_700_000_000_000;

function task(id: string, status: QueueTask["status"] = "pending", extra: Partial<QueueTask> = {}): QueueTask {
	return { id, title: `task ${id}`, subtasks: [], status, createdAt: NOW, ...extra };
}
function queueOf(...tasks: QueueTask[]): TaskQueue {
	return { tasks, autoRun: false };
}
const ids = (q: TaskQueue): string[] => q.tasks.map(t => t.id);
/** Ops as they may arrive from the wire: unvalidated. */
const wire = (ops: unknown): QueueOp[] => ops as QueueOp[];

describe("applyQueueOps", () => {
	test("add: trims/collapses titles, ignores empty ones, clamps the index", () => {
		const q = applyQueueOps(
			queueOf(task("a"), task("b")),
			[
				{ op: "add", title: "  first \n line  ", index: -5 },
				{ op: "add", title: "   " },
				{ op: "add", title: "last", index: 99 },
				{ op: "add", title: "mid", index: 2 },
			],
			NOW,
		);
		assert.deepEqual(
			q.tasks.map(t => t.title),
			["first line", "task a", "mid", "task b", "last"],
		);
		const added = q.tasks[0];
		assert.equal(added.status, "pending");
		assert.equal(added.createdAt, NOW);
		assert.match(added.id, /^[0-9a-f]{10}$/);
		assert.equal(new Set(ids(q)).size, 5);
	});

	test("add: non-numeric index appends; subtasks cleaned; blank notes dropped", () => {
		const q = applyQueueOps(queueOf(task("a")), wire([{ op: "add", title: "x", index: "0", subtasks: ["one", " ", 3, "two"], notes: "  " }]), NOW);
		assert.deepEqual(ids(q).slice(0, 1), ["a"]);
		assert.deepEqual(
			q.tasks[1].subtasks.map(s => [s.title, s.done]),
			[
				["one", false],
				["two", false],
			],
		);
		assert.equal(q.tasks[1].notes, undefined);
	});

	test("unknown ids and junk ops are ignored; input is not mutated", () => {
		const input = queueOf(task("a"), task("b"));
		const before = structuredClone(input);
		const q = applyQueueOps(
			input,
			wire([null, 3, { op: "nope" }, { op: "update", id: "zz", title: "x" }, { op: "remove", id: "zz" }, { op: "move", id: "zz", index: 0 }, { op: "addSubtask", id: "zz", title: "s" }]),
			NOW,
		);
		assert.deepEqual(q, before);
		assert.deepEqual(input, before);
		assert.deepEqual(applyQueueOps(input, wire("not an array")), before);
	});

	test("update: title/notes/status; running is never set by a client", () => {
		const start = queueOf(task("a", "pending", { subtasks: [{ id: "s1", title: "s", done: false }], notes: "n" }));
		let q = applyQueueOps(start, [{ op: "update", id: "a", title: "  ", notes: "", status: "running" }], NOW);
		assert.equal(q.tasks[0].title, "task a", "blank title keeps the old one");
		assert.equal(q.tasks[0].notes, undefined, "empty notes clear");
		assert.equal(q.tasks[0].status, "pending");
		q = applyQueueOps(q, [{ op: "update", id: "a", status: "done" }], NOW);
		assert.equal(q.tasks[0].status, "done");
		assert.equal(q.tasks[0].finishedAt, NOW);
		assert.equal(q.tasks[0].subtasks[0].done, true);
		q = applyQueueOps(queueOf(task("a", "failed", { startedAt: 1, finishedAt: 2, summary: "boom" })), [{ op: "update", id: "a", status: "pending" }], NOW);
		assert.deepEqual([q.tasks[0].startedAt, q.tasks[0].finishedAt, q.tasks[0].summary], [undefined, undefined, undefined]);
		q = applyQueueOps(queueOf(task("a")), wire([{ op: "update", id: "a", status: "bogus" }]), NOW);
		assert.equal(q.tasks[0].status, "pending");
	});

	test("update: a running task cannot be re-statused by a client", () => {
		for (const status of ["done", "skipped", "pending", "failed"] as const) {
			const q = applyQueueOps(queueOf(task("a", "running", { startedAt: NOW })), [{ op: "update", id: "a", status }], NOW);
			assert.equal(q.tasks[0].status, "running", `running → ${status} must be refused`);
			assert.equal(q.tasks[0].startedAt, NOW);
		}
	});

	test("remove: running tasks stay", () => {
		const q = applyQueueOps(queueOf(task("a", "running"), task("b")), [
			{ op: "remove", id: "a" },
			{ op: "remove", id: "b" },
		]);
		assert.deepEqual(ids(q), ["a"]);
	});

	test("move: clamps to bounds", () => {
		const base = queueOf(task("a"), task("b"), task("c"));
		assert.deepEqual(ids(applyQueueOps(base, [{ op: "move", id: "a", index: 99 }])), ["b", "c", "a"]);
		assert.deepEqual(ids(applyQueueOps(base, [{ op: "move", id: "c", index: -3 }])), ["c", "a", "b"]);
		assert.deepEqual(ids(applyQueueOps(base, [{ op: "move", id: "a", index: 1.9 }])), ["b", "a", "c"]);
	});

	test("subtask ops: add/update/move/remove; unknown subtask ids ignored", () => {
		let q = applyQueueOps(queueOf(task("a")), [
			{ op: "addSubtask", id: "a", title: "one" },
			{ op: "addSubtask", id: "a", title: "two" },
			{ op: "addSubtask", id: "a", title: "  " },
		]);
		const [s1, s2] = q.tasks[0].subtasks;
		assert.deepEqual(
			q.tasks[0].subtasks.map(s => s.title),
			["one", "two"],
		);
		q = applyQueueOps(q, [
			{ op: "updateSubtask", id: "a", subtaskId: s1.id, title: "ONE", done: true },
			{ op: "updateSubtask", id: "a", subtaskId: "zz", title: "x" },
			{ op: "moveSubtask", id: "a", subtaskId: s2.id, index: -1 },
			{ op: "moveSubtask", id: "a", subtaskId: "zz", index: 0 },
		]);
		assert.deepEqual(
			q.tasks[0].subtasks.map(s => [s.title, s.done]),
			[
				["two", false],
				["ONE", true],
			],
		);
		q = applyQueueOps(q, [
			{ op: "removeSubtask", id: "a", subtaskId: s2.id },
			{ op: "removeSubtask", id: "a", subtaskId: "zz" },
		]);
		assert.deepEqual(
			q.tasks[0].subtasks.map(s => s.id),
			[s1.id],
		);
	});

	test("run: promotes the task before the first open task and arms autoRun", () => {
		const base = queueOf(task("d1", "done"), task("r", "running"), task("p1"), task("f", "failed", { startedAt: 5, finishedAt: 6 }));
		const q = applyQueueOps(base, [{ op: "run", id: "f" }]);
		assert.deepEqual(ids(q), ["d1", "f", "r", "p1"]);
		assert.equal(q.tasks[1].status, "pending");
		assert.equal(q.tasks[1].startedAt, undefined);
		assert.equal(q.tasks[1].finishedAt, undefined);
		assert.equal(q.autoRun, true);
	});

	test("run: no open tasks → appended; without id → first pending, order kept; running task untouched", () => {
		assert.deepEqual(ids(applyQueueOps(queueOf(task("a", "done"), task("b", "done")), [{ op: "run", id: "a" }])), ["b", "a"]);
		const q = applyQueueOps(queueOf(task("d", "done"), task("p1"), task("p2")), [{ op: "run" }]);
		assert.deepEqual(ids(q), ["d", "p1", "p2"]);
		assert.equal(q.autoRun, true);
		const r = applyQueueOps(queueOf(task("p"), task("r", "running")), [{ op: "run", id: "r" }]);
		assert.deepEqual(ids(r), ["p", "r"]);
		assert.equal(r.tasks[1].status, "running");
		assert.equal(r.autoRun, true);
	});

	test("Run Now refuses to retry a task that became interrupted or was interrupted again after review", () => {
		const interrupted = task("a", "pending", { interrupted: NOW + 1 });
		const pending = task("b");
		const queue = queueOf(interrupted, pending);
		for (const expectedInterruption of [null, NOW]) {
			assert.throws(
				() => applyQueueOps(queue, [{ op: "run", id: interrupted.id, expectedInterruption }]),
				/review it again/i,
			);
		}
		assert.deepEqual(queue, queueOf(task("a", "pending", { interrupted: NOW + 1 }), task("b")));
	});

	test("scheduling refuses replay when the interruptions no longer match the reviewed queue", () => {
		const queue = queueOf(task("a", "pending", { interrupted: NOW }), task("b"), task("c", "pending", { interrupted: NOW + 1 }));
		const at = NOW + 60_000;
		const previouslyReviewed = [
			[], // An interruption appeared after the time was entered without a consent prompt.
			[{ id: "a", interrupted: NOW }, { id: "b", interrupted: NOW + 1 }], // Same count, different task.
			[{ id: "a", interrupted: NOW }, { id: "c", interrupted: NOW }], // Same task interrupted again.
		];
		for (const expectedInterruptions of previouslyReviewed) {
			assert.throws(() => applyQueueOps(queue, [{ op: "schedule", at, expectedInterruptions }]), /review them again/i);
		}
		assert.deepEqual(queue, queueOf(task("a", "pending", { interrupted: NOW }), task("b"), task("c", "pending", { interrupted: NOW + 1 })));
	});

	test("autoRun and clearDone", () => {
		let q = applyQueueOps(queueOf(task("a", "done"), task("b", "skipped"), task("c", "failed"), task("d")), [{ op: "autoRun", value: true }, { op: "clearDone" }]);
		assert.deepEqual(ids(q), ["c", "d"]);
		assert.equal(q.autoRun, true);
		q = applyQueueOps(q, wire([{ op: "autoRun", value: "yes" }]));
		assert.equal(q.autoRun, false, "only literal true arms it");
	});
});

describe("normalizeQueue", () => {
	test("non-objects become an empty queue", () => {
		for (const raw of [null, undefined, 3, "x", [], [{ title: "a" }]]) assert.deepEqual(normalizeQueue(raw), emptyQueue());
	});

	test("drops junk tasks, dedupes ids, defaults status, keeps autoRun only when true", () => {
		const q = normalizeQueue({
			autoRun: "true",
			tasks: [
				null,
				{ title: "" },
				{ id: "a", title: " one ", status: "weird", notes: "  " },
				{ id: "a", title: "two", status: "done", createdAt: 5, summary: "s" },
				{ title: "three", subtasks: [null, { title: "" }, { id: "x", title: "s1", done: "yes" }, { id: "x", title: "s2", done: true }] },
			],
		});
		assert.equal(q.autoRun, false);
		assert.deepEqual(
			q.tasks.map(t => [t.title, t.status]),
			[
				["one", "pending"],
				["two", "done"],
				["three", "pending"],
			],
		);
		assert.equal(q.tasks[0].id, "a");
		assert.notEqual(q.tasks[1].id, "a", "duplicate id replaced");
		assert.equal(q.tasks[0].notes, undefined);
		assert.equal(q.tasks[1].createdAt, 5);
		assert.equal(q.tasks[1].summary, "s");
		const subs = q.tasks[2].subtasks;
		assert.deepEqual(
			subs.map(s => [s.title, s.done]),
			[
				["s1", false],
				["s2", true],
			],
		);
		assert.equal(subs[0].id, "x");
		assert.notEqual(subs[1].id, "x");
		assert.equal(normalizeQueue({ tasks: [], autoRun: true }).autoRun, true);
	});
});

describe("summary, nextPending, taskPrompt, files", () => {
	test("queueSummary and nextPending", () => {
		const q: TaskQueue = { autoRun: true, tasks: [task("a", "done"), task("b", "running"), task("c"), task("d", "failed"), task("e")] };
		assert.deepEqual(queueSummary(q), { pending: 2, running: 1, done: 1, total: 5, autoRun: true });
		assert.equal(nextPending(q)?.id, "c");
		assert.equal(nextPending(queueOf(task("a", "done"))), undefined);
	});

	test("interrupted work blocks later pending tasks until explicitly requeued", () => {
		const q = queueOf(task("a", "pending", { interrupted: NOW }), task("b"));
		assert.equal(nextPending({ ...q, autoRun: true }), undefined);
		assert.equal(nextPending(applyQueueOps(q, [{ op: "run", id: "a" }]))?.id, "a");
	});

	test("taskPrompt carries position, title, notes and subtasks", () => {
		const t = task("a", "pending", {
			title: "echo one",
			notes: "be brief",
			subtasks: [
				{ id: "1", title: "first", done: true },
				{ id: "2", title: "second", done: false },
			],
		});
		const text = taskPrompt(t, { index: 2, total: 3 }, "queue.json");
		const lines = text.split("\n");
		assert.equal(lines[0], "[Task 2/3 from the queue] echo one");
		assert.ok(lines.includes("be brief"));
		assert.ok(lines.includes("- [x] first"));
		assert.ok(lines.includes("- [ ] second"));
		assert.equal(taskPrompt(task("b"), { index: 1, total: 1 }, "queue.json").split("\n")[0], "[Task 1/1 from the queue] task b");
	});

	test("readQueueFile tolerates missing files but surfaces corrupt storage; writes round-trip atomically", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-queue-"));
		try {
			const file = path.join(dir, "queue.json");
			assert.deepEqual(readQueueFile(file), emptyQueue());
			fs.writeFileSync(file, "{not json");
			assert.throws(() => readQueueFile(file), /Cannot read queue.*Repair queue storage/);
			const q: TaskQueue = { autoRun: true, tasks: [task("a"), task("b", "done", { summary: "ok", finishedAt: NOW })] };
			writeQueueFile(file, q);
			// normalizeQueue spells out optional fields as undefined; compare the JSON form.
			assert.deepEqual(JSON.parse(JSON.stringify(readQueueFile(file))), q);
			assert.deepEqual(fs.readdirSync(dir), ["queue.json"], "no temp files left");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("failed queue replacement cleans temporary files and keeps the prior running snapshot", t => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-queue-write-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const file = path.join(dir, "queue.json");
		const running = { tasks: [task("a", "running")], autoRun: true };
		writeQueueFile(file, running);
		fs.unlinkSync(file);
		fs.mkdirSync(file);
		assert.throws(() => writeQueueFile(file, { tasks: [task("a")], autoRun: true }));
		assert.equal(fs.readdirSync(dir).some(name => name.endsWith(".tmp")), false);
		assert.throws(() => readQueueFile(file), /Cannot read queue.*Repair queue storage/, "unavailable main contents cannot be overwritten by marker-only recovery");
	});

	test("a durable running snapshot prevents replay of a replaced pending outcome", t => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-queue-recovery-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const file = path.join(dir, "queue.json");
		writeQueueFile(file, { tasks: [task("a", "running")], autoRun: true });
		// Models a rename that reached disk before the outcome's directory flush failed.
		fs.writeFileSync(file, JSON.stringify({ tasks: [task("a")], autoRun: true }));
		const recovered = readQueueFile(file);
		assert.equal(settleInterrupted(recovered, NOW), true);
		assert.equal(nextPending(recovered), undefined);
		assert.equal(nextPending(applyQueueOps(recovered, [{ op: "autoRun", value: true }])), undefined);
		assert.equal(nextPending(applyQueueOps(recovered, [{ op: "run", id: "a" }]))?.id, "a");
		writeQueueFile(file, recovered);
		assert.equal(fs.existsSync(`${file}.running`), false);
	});

	test("corrupt recovery markers surface an actionable failure rather than empty runnable state", t => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-queue-marker-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const file = path.join(dir, "queue.json");
		writeQueueFile(file, { tasks: [task("a")], autoRun: true });
		fs.writeFileSync(`${file}.running`, "{broken");
		assert.throws(() => readQueueFile(file), /Cannot recover queue.*Repair the running-task marker/);
	});

	test("malformed persisted task state stays unavailable rather than normalizing into replayable work", t => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-queue-malformed-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const file = path.join(dir, "queue.json");
		for (const raw of [null, {}, { tasks: [], autoRun: "yes" }, { tasks: [{ ...task("a"), status: "unknown" }], autoRun: true }]) {
			const contents = JSON.stringify(raw);
			fs.writeFileSync(file, contents);
			assert.throws(() => readQueueFile(file), /Cannot read queue.*Repair queue storage/);
			assert.equal(fs.readFileSync(file, "utf8"), contents);
		}
	});
});

test("image queues and their crash markers cannot be mistaken for legacy text queues", t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-image-marker-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "queue.json");
	const images = [{ mimeType: "image/png", size: 12, sha256: "a".repeat(64) }];
	writeQueueFile(file, queueOf(task("review", "running", { images })));
	for (const name of [file, `${file}.running`]) {
		const raw = JSON.parse(fs.readFileSync(name, "utf8"));
		assert.equal(Array.isArray(raw.tasks), false, "legacy owners would discard image references");
	}
	fs.unlinkSync(file);
	const recovered = readQueueFile(file);
	assert.equal(settleInterrupted(recovered, NOW), true);
	assert.deepEqual(recovered.tasks[0].images, images);
	assert.equal(nextPending(recovered), undefined);
});

test("invalid stored image references block recovery rather than silently dropping the image", t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-image-recovery-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "queue.json");
	const image = { mimeType: "image/png", size: 12, sha256: "a".repeat(64) };
	for (const images of [[], null, [{ ...image, sha256: "../outside" }], [{ ...image, size: -1 }], [{ ...image, mimeType: "text/plain" }]]) {
		fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...task("inspect"), images }], autoRun: true }));
		assert.throws(() => readQueueFile(file), /Invalid queued image/);
	}
});

test("corrupt file references cannot cross the boundary between selected paths and stored bytes", () => {
	const file = { name: "report.txt", size: 2, sha256: "b".repeat(64) };
	for (const files of [[{ ...file, path: "/outside" }], [{ ...file, name: "../report.txt" }], [{ ...file, sha256: "../outside" }], [{ name: "report.txt", path: "relative" }]]) {
		assert.throws(() => normalizeQueue({ tasks: [{ ...task("inspect"), files }] }), /Invalid queued file/);
	}
});

describe("planQueueMove", () => {
	test("admits one metadata-complete task at 499 entries, in order, and rejects overflow atomically", () => {
		const moved = task("moved", "failed", {
			notes: "acceptance details",
			subtasks: [{ id: "check", title: "verify output", done: true }],
			options: { model: "fake/model", thinking: "high", retries: 2 },
			summary: "previous result",
			attempts: 1,
		});
		const full = queueOf(...Array.from({ length: 499 }, (_, i) => task(`existing-${i}`)));
		const accepted = planQueueMove(full, { op: "admitHeld", tasks: [moved], before: full.tasks[0].id });
		assert.deepEqual(accepted.result, { kind: "admitted", ids: [accepted.next?.tasks[0].id] });
		assert.equal(accepted.next?.tasks.length, 500);
		assert.equal(accepted.next?.tasks[1].id, full.tasks[0].id);
		assert.notEqual(accepted.next?.tasks[0].id, moved.id, "admission creates a new task identity");
		assert.equal(accepted.next?.tasks[0].status, "pending", "admission never replays the prior run state");
		assert.equal(accepted.next?.tasks[0].notes, moved.notes);
		assert.deepEqual(accepted.next?.tasks[0].subtasks.map(({ title, done }) => ({ title, done })), moved.subtasks.map(({ title, done }) => ({ title, done })));
		assert.deepEqual(accepted.next?.tasks[0].options, moved.options);
		assert.equal(accepted.next?.tasks[0].attempts, undefined);
		const rejected = planQueueMove(queueOf(...full.tasks, task("last")), { op: "admitHeld", tasks: [moved] });
		assert.deepEqual(rejected.result, { kind: "rejected", message: "The destination queue does not have room for all selected tasks." });
		assert.equal(rejected.next, undefined);
		const multi = planQueueMove(queueOf(...full.tasks.slice(0, 499)), { op: "admitHeld", tasks: [task("x"), task("y")] });
		assert.equal(multi.result.kind, "rejected", "the entire selection must fit before any save");
		assert.equal(multi.next, undefined);
	});

	test("inspects current owner state and removes only unchanged, still-eligible source tasks", () => {
		const eligible = task("eligible");
		const inspected = planQueueMove(queueOf(eligible), { op: "inspect", ids: [eligible.id] });
		assert.deepEqual(inspected.result, { kind: "inspected", tasks: [eligible] });
		for (const guarded of [task("running", "running"), task("interrupted", "pending", { interrupted: NOW }), task("aborted", "pending", { summary: "Interrupted." })]) {
			const result = planQueueMove(queueOf(guarded), { op: "inspect", ids: [guarded.id] });
			assert.equal(result.result.kind, "rejected");
			assert.match(result.result.kind === "rejected" ? result.result.message : "", /running or interrupted/i);
		}
		const changed = task("changed", "pending", { notes: "edited after admission" });
		const changedSnapshot = task("changed");
		const removed = planQueueMove(queueOf(eligible, changed), { op: "remove", tasks: [eligible, changedSnapshot] });
		assert.deepEqual(removed.result, { kind: "removed", count: 1 });
		assert.deepEqual(removed.next?.tasks, [changed]);
		const started = planQueueMove(queueOf(task(eligible.id, "running")), { op: "remove", tasks: [eligible] });
		assert.deepEqual(started.result, { kind: "removed", count: 0 });
		assert.equal(started.next, undefined);
	});

	test("armed queues dispatch a held move only after a guarded release or explicit task recovery", () => {
		const unrelated = task("interrupted", "pending", { interrupted: NOW, summary: "Review the interrupted run." });
		const queue: TaskQueue = { autoRun: true, tasks: [unrelated] };
		const accepted = planQueueMove(queue, { op: "admitHeld", tasks: [task("x"), task("y")], before: unrelated.id });
		assert.ok(accepted.result.kind === "admitted" && accepted.next);
		const [x, y] = accepted.result.ids;
		const held = normalizeQueue(JSON.parse(JSON.stringify(accepted.next)));
		assert.equal(held.autoRun, true);
		assert.deepEqual(ids(held), [x, y, unrelated.id]);
		assert.equal(queueSummary(held).interrupted, 1, "move holds are not reported as interrupted runs");
		assert.match(held.tasks[0].summary ?? "", /move pending/i);
		held.tasks[0].summary = "Move pending: Review both queues before restarting."; // Earlier recovery wording on disk.
		assert.equal(nextPending(held), undefined);
		assert.equal(nextPending(applyQueueOps(held, [{ op: "run" }])), undefined);
		assert.equal(nextPending(applyQueueOps(held, [{ op: "schedule", at: NOW + 1000 }])), undefined);
		const recovered = applyQueueOps(held, [{ op: "run", id: x }]);
		assert.equal(nextPending(recovered)?.id, x);
		const stale = planQueueMove(recovered, { op: "release", ids: accepted.result.ids });
		assert.equal(stale.result.kind, "rejected", "a manual decision makes the original release inapplicable");
		assert.equal(stale.next, undefined);
		for (const ids of [[x, "missing"], [x, unrelated.id]]) {
			const invalid = planQueueMove(held, { op: "release", ids });
			assert.equal(invalid.result.kind, "rejected");
			assert.equal(invalid.next, undefined);
		}
		const otherMove = planQueueMove(held, { op: "admitHeld", tasks: [task("other move")] });
		assert.ok(otherMove.result.kind === "admitted" && otherMove.next);
		const released = planQueueMove(otherMove.next, { op: "release", ids: accepted.result.ids });
		assert.ok(released.result.kind === "released" && released.next);
		assert.equal(released.next.autoRun, true);
		assert.equal(nextPending(released.next)?.id, x);
		assert.equal(released.next.tasks[1].interrupted, undefined);
		assert.equal(released.next.tasks[0].summary, undefined);
		assert.deepEqual(released.next.tasks[2], held.tasks[2]);
		assert.deepEqual(released.next.tasks[3], otherMove.next.tasks[3], "a different move remains held");
	});

	test("armed destination refuses interrupted work instead of making it dispatchable", () => {
		const interrupted = task("interrupted", "pending", { interrupted: NOW });
		const result = planQueueMove({ tasks: [], autoRun: true, startAt: NOW + 1000 }, { op: "admitHeld", tasks: [interrupted] });
		assert.equal(result.result.kind, "rejected");
		assert.equal(result.next, undefined);
	});
});

test("settleInterrupted: a running task left by a dead host goes back to pending, marked, and the queue stops; running it again clears the mark", () => {
	const q: TaskQueue = { tasks: [task("a", "running", { startedAt: NOW }), task("b")], autoRun: true, startAt: NOW + 1000 };
	assert.equal(settleInterrupted(q, NOW + 5), true);
	assert.equal(q.tasks[0].status, "pending");
	assert.equal(q.tasks[0].interrupted, NOW + 5);
	assert.equal(q.autoRun, false);
	assert.equal(q.startAt, undefined);
	assert.equal(queueSummary(q).interrupted, 1);
	assert.equal(normalizeQueue(JSON.parse(JSON.stringify(q))).tasks[0].interrupted, NOW + 5, "survives a round trip");
	assert.equal(settleInterrupted(q), false, "nothing running: unchanged");
	const rerun = applyQueueOps(q, [{ op: "run", id: "a" }]);
	assert.equal(rerun.tasks[0].interrupted, undefined);
	assert.equal(rerun.autoRun, true);
	assert.equal(queueSummary(rerun).interrupted, undefined);
	const rescheduled = applyQueueOps(q, [{ op: "schedule", at: NOW + 60_000 }]);
	assert.equal(rescheduled.tasks[0].interrupted, undefined, "scheduling restarts it at that time");
	assert.deepEqual([rescheduled.startAt, rescheduled.autoRun, queueSummary(rescheduled).interrupted], [NOW + 60_000, false, undefined]);
});
