// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { QueueRunner, type QueueRunnerHost } from "../../src/host/queue-runner";
import { Control, hasQueuedWork, hasRunnableWork } from "../../src/shared/control";
import type { TaskQueue } from "../../src/shared/protocol";
import { readQueueFile, writeQueueFile } from "../../src/shared/queue";
import { MAX_RPC_FRAME_BYTES } from "../../src/shared/rpc-frame";

async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (predicate()) return;
		await sleep(5);
	}
	assert.fail("queue did not reach the expected state");
}

function setup(t: TestContext) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-queue-runner-"));
	const previous = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	const file = path.join(home, "queue.json");
	const commands: Record<string, unknown>[] = [];
	const notices: string[] = [];
	const queue: TaskQueue = {
		autoRun: true,
		tasks: [{ id: "task", title: "perform work", status: "pending", subtasks: [], createdAt: Date.now(), options: { freshContext: true, model: "fake/other", thinking: "high", retries: 2 } }],
	};
	writeQueueFile(file, queue);
	const host: QueueRunnerHost = {
		inputLimit: MAX_RPC_FRAME_BYTES,
		log() {},
		sendOmp(command) { commands.push(command); },
		async request(command) {
			commands.push(command);
			return { type: "response", success: true, data: { model: { provider: "fake", id: "original" }, thinkingLevel: "medium" } };
		},
		async sessionCost() { return 0; },
		idle() { return true; },
		setBusy() {},
		async sessionReset() {},
		notice(_level, message) { notices.push(message); },
		changed() {},
	};
	const before = process.listeners("exit");
	t.after(() => {
		for (const listener of process.listeners("exit")) if (!before.includes(listener)) process.removeListener("exit", listener);
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	return { home, file, host, commands, notices };
}

test("queue admission returns success only for durable additions and failure never retains an unadmitted task", t => {
	const h = setup(t);
	h.host.idle = () => false;
	const runner = new QueueRunner("admission", h.file, h.host);
	assert.equal(runner.apply([{ op: "add", title: "accepted task" }], true), true);
	assert.equal(readQueueFile(h.file).tasks.some(task => task.title === "accepted task"), true);
	fs.renameSync(h.file, `${h.file}.saved`);
	fs.mkdirSync(h.file);
	assert.equal(runner.apply([{ op: "add", title: "rejected task" }], true), false);
	assert.equal(runner.queue.tasks.some(task => task.title === "rejected task"), false);
	assert.equal(runner.queue.autoRun, false);
	assert.equal(readQueueFile(`${h.file}.saved`).tasks.some(task => task.title === "rejected task"), false);
	assert.throws(() => runner.apply([{ op: "add", title: " " }], true), /could not admit/);
	assert.equal(runner.queue.tasks.some(task => task.title === "rejected task"), false);
});

test("image prompt size includes later edits, without replacing an executable task on rejection", t => {
	const h = setup(t);
	h.host.idle = () => false;
	const runner = new QueueRunner("image-edit", h.file, { ...h.host, inputLimit: 1024 });
	const image = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=" };
	runner.apply([{ op: "add", title: "Inspect screenshot", images: [image] }], true);
	const before = readQueueFile(h.file);
	const id = before.tasks[1].id;
	const edit = { op: "update" as const, id, notes: "x".repeat(800) };
	assert.throws(() => runner.apply([edit], true), /size limit/);
	assert.throws(() => runner.apply([edit, { op: "duplicate", id }, { op: "remove", id }], true), /size limit/);
	assert.deepEqual(readQueueFile(h.file), before);
});

test("a damaged inline file stops the task before opening a fresh conversation", async t => {
	const h = setup(t);
	const runner = new QueueRunner("damaged-file", h.file, h.host);
	const content = ["Review this", ""].join("\n");
	const files = [{ name: "instructions.txt", data: Buffer.from(content).toString("base64") }];
	runner.apply([{ op: "remove", id: "task" }, { op: "add", title: "Inspect file", files, options: { freshContext: true } }]);
	const name = fs.readdirSync(h.home).find(name => name.endsWith("instructions.txt"));
	assert.ok(name);
	fs.writeFileSync(path.join(h.home, name), Buffer.alloc(Buffer.byteLength(content)));
	const failed = Promise.withResolvers<void>();
	h.host.changed = queue => { if (queue.tasks[0]?.status === "failed") failed.resolve(); };
	runner.schedule(0);
	await failed.promise;
	const queue = readQueueFile(h.file);
	assert.match(queue.tasks[0].summary ?? "", /file is missing or damaged/);
	assert.equal(queue.autoRun, false);
	assert.deepEqual(h.commands, []);
});

for (const damage of ["missing", "corrupt"]) {
	test(`a ${damage} queued image fails the task before context changes or prompting`, async t => {
		const h = setup(t);
		const runner = new QueueRunner("damaged-image", h.file, h.host);
		const image = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=" };
		runner.apply([{ op: "remove", id: "task" }, { op: "add", title: "Inspect screenshot", images: [image], options: { freshContext: true } }]);
		const ref = readQueueFile(h.file).tasks[0].images?.[0];
		assert.ok(ref);
		const file = `${h.file}.image-${ref.sha256}`;
		if (damage === "missing") fs.unlinkSync(file);
		else fs.writeFileSync(file, Buffer.alloc(ref.size));
		const failed = Promise.withResolvers<void>();
		h.host.changed = queue => { if (queue.tasks[0]?.status === "failed") failed.resolve(); };
		runner.schedule(0);
		await failed.promise;
		const queue = readQueueFile(h.file);
		assert.match(queue.tasks[0].summary ?? "", /image is missing or damaged/);
		assert.equal(queue.autoRun, false);
		assert.deepEqual(h.commands, []);
	});
}

test("queue move receipts follow durable holds and releases on an armed queue", t => {
	const h = setup(t);
	h.host.idle = () => false;
	const runner = new QueueRunner("move-admission", h.file, h.host);
	const added = { id: "moved", title: "keep metadata", status: "failed" as const, createdAt: Date.now(), notes: "criteria", subtasks: [{ id: "check", title: "verify", done: true }], options: { model: "fake/model", retries: 2 } };
	const receipt = runner.moveQueue({ op: "admitHeld", tasks: [added], before: "task" });
	assert.ok(receipt.kind === "admitted");
	const persisted = readQueueFile(h.file);
	const admitted = persisted.tasks[0];
	assert.deepEqual(receipt.ids, [admitted.id]);
	assert.notEqual(admitted.id, added.id);
	assert.equal(admitted.status, "pending");
	assert.equal(admitted.notes, added.notes);
	assert.deepEqual(admitted.subtasks.map(({ title, done }) => ({ title, done })), added.subtasks.map(({ title, done }) => ({ title, done })));
	assert.deepEqual(admitted.options, added.options);
	assert.equal(hasQueuedWork(persisted), true);
	assert.equal(hasRunnableWork(persisted), false, "armed destination cannot dispatch a held task");
	assert.equal(runner.hasInterrupted, false, "admission is not a crashed queued turn");
	assert.equal(runner.moveQueue({ op: "inspect", ids: receipt.ids }).kind, "rejected");
	assert.deepEqual(runner.moveQueue({ op: "release", ids: receipt.ids }), { kind: "released" });
	const released = readQueueFile(h.file);
	assert.equal(hasRunnableWork(released), true);
	assert.equal(released.tasks[0].interrupted, undefined);
	assert.equal(released.tasks[0].summary, undefined);
	assert.deepEqual(released.tasks[0].options, added.options);
	const held = runner.moveQueue({ op: "admitHeld", tasks: [added] });
	assert.ok(held.kind === "admitted");
	fs.renameSync(h.file, `${h.file}.saved`);
	fs.mkdirSync(h.file);
	const failed = runner.moveQueue({ op: "release", ids: held.ids });
	assert.equal(failed.kind, "unknown");
	assert.equal(runner.queue.autoRun, false);
	const notAdmitted = "work that could not be saved";
	assert.equal(runner.moveQueue({ op: "admitHeld", tasks: [{ ...added, title: notAdmitted }] }).kind, "unknown");
	for (const queue of [runner.queue, readQueueFile(`${h.file}.saved`)]) {
		assert.ok(queue.tasks.find(task => task.id === held.ids[0])?.interrupted, "unconfirmed release did not clear the hold");
		assert.equal(queue.tasks.some(task => task.title === notAdmitted), false);
	}
});


test("failed durable running transition pauses before fresh context, model, or prompt dispatch", async t => {
	const h = setup(t);
	const runner = new QueueRunner("durability", h.file, h.host);
	fs.renameSync(h.file, `${h.file}.saved`);
	fs.mkdirSync(h.file);
	runner.schedule(0);
	await until(() => h.notices.length > 0);
	assert.deepEqual(h.commands, []);
	assert.equal(runner.queue.autoRun, false);
	assert.match(h.notices[0], /Queue paused.*durably save.*Repair storage/);
	assert.equal(fs.readdirSync(h.home).some(name => name.endsWith(".tmp")), false);
	runner.schedule(0);
	await sleep(20);
	assert.deepEqual(h.commands, [], "a later scheduling tick cannot bypass the failure");
});

test("slot storage failure never bypasses the global gate or dispatches preparation", async t => {
	const h = setup(t);
	fs.writeFileSync(path.join(h.home, "slots"), ["not a directory"].join("\n"));
	const runner = new QueueRunner("slots", h.file, h.host);
	runner.schedule(0);
	await until(() => h.notices.length > 0);
	assert.deepEqual(h.commands, []);
	assert.equal(readQueueFile(h.file).autoRun, false);
	assert.match(h.notices[0], /Queue paused.*global concurrency slot.*Repair scheduler storage/);
});

test("failed outcome persistence survives restart without automatic retry or replay", async t => {
	const h = setup(t);
	const runner = new QueueRunner("outcome", h.file, h.host, 1);
	runner.schedule(0);
	await until(() => h.commands.some(command => command.type === "prompt"));
	const prompt = h.commands.find(command => command.type === "prompt");
	fs.renameSync(h.file, `${h.file}.saved`);
	fs.mkdirSync(h.file);
	runner.onPromptResult({ type: "prompt_result", id: prompt?.id, status: "error", sessionSettled: true });
	await until(() => h.notices.some(message => message.includes("durably save")));
	assert.equal(runner.queue.tasks[0].interrupted !== undefined, true);
	fs.rmdirSync(h.file);
	fs.renameSync(`${h.file}.saved`, h.file);
	const restarted = new QueueRunner("outcome-restarted", h.file, h.host, 1);
	assert.equal(restarted.hasInterrupted, true);
	assert.equal(restarted.queue.autoRun, false);
	const count = h.commands.length;
	restarted.apply([{ op: "autoRun", value: true }]);
	restarted.schedule(0);
	await sleep(30);
	assert.equal(h.commands.length, count, "enabling the queue does not replay uncertain work");
	restarted.apply([{ op: "run", id: "task" }]);
	restarted.schedule(0);
	await until(() => h.commands.filter(command => command.type === "prompt").length === 2);
	const repeated = h.commands.filter(command => command.type === "prompt")[1];
	restarted.onPromptResult({ type: "prompt_result", id: repeated.id, status: "completed", sessionSettled: true });
	await until(() => restarted.queue.tasks[0].status === "done");
	restarted.schedule(0);
	await sleep(10);
});

test("unreadable recovery state is actionable and cannot be overwritten by queue edits", async t => {
	const h = setup(t);
	fs.writeFileSync(`${h.file}.running`, ["{broken"].join("\n"));
	const runner = new QueueRunner("unreadable", h.file, h.host);
	runner.apply([{ op: "run" }]);
	runner.schedule(0);
	await until(() => h.notices.length > 0);
	assert.deepEqual(h.commands, []);
	assert.match(h.notices[0], /Queue paused.*running-task marker/);
	assert.equal(fs.readFileSync(`${h.file}.running`, "utf8"), "{broken");
});

test("a prompt admission throw pauses uncertain work instead of retrying it", async t => {
	const h = setup(t);
	let prompts = 0;
	h.host.sendOmp = command => {
		if (command.type === "prompt") {
			prompts++;
			throw new Error("native policy is not ready");
		}
	};
	const runner = new QueueRunner("rejected", h.file, h.host, 1);
	runner.schedule(0);
	await until(() => runner.hasInterrupted);
	await sleep(20);
	assert.equal(prompts, 1);
	assert.equal(runner.queue.autoRun, false);
	assert.match(h.notices.at(-1) ?? "", /Queue paused.*native policy is not ready.*explicitly requeueing/);
	assert.equal(readQueueFile(h.file).tasks[0].interrupted !== undefined, true);
});

test("corrupt scheduler configuration pauses preparation instead of assuming unlimited slots", async t => {
	const h = setup(t);
	fs.writeFileSync(path.join(h.home, "scheduler.json"), ["{broken"].join("\n"));
	const runner = new QueueRunner("corrupt-config", h.file, h.host);
	runner.schedule(0);
	await until(() => h.notices.length > 0);
	assert.deepEqual(h.commands, []);
	assert.equal(runner.queue.autoRun, false);
	assert.match(h.notices[0], /Queue paused.*Cannot read scheduler configuration/);
});

test("failed queue edits cannot arm dispatch until storage is repaired and the queue is explicitly restarted", async t => {
	const h = setup(t);
	const runner = new QueueRunner("edit-failure", h.file, h.host);
	fs.renameSync(h.file, `${h.file}.saved`);
	fs.mkdirSync(h.file);
	runner.apply([{ op: "autoRun", value: true }]);
	runner.schedule(0);
	await sleep(20);
	assert.deepEqual(h.commands, []);
	assert.equal(runner.queue.autoRun, false);
	assert.match(h.notices[0], /Queue paused.*durably save/);
});

test("unavailable main queue cannot be replaced by a marker-only recovery", async t => {
	const h = setup(t);
	const original = readQueueFile(h.file);
	original.tasks[0].status = "running";
	original.tasks.push({ id: "later", title: "preserve later work", status: "pending", subtasks: [], createdAt: Date.now() });
	writeQueueFile(h.file, original);
	fs.renameSync(h.file, `${h.file}.saved`);
	fs.mkdirSync(h.file);
	const runner = new QueueRunner("unavailable-main", h.file, h.host);
	assert.equal(runner.snapshotQueue, null);
	assert.match(runner.queueError ?? "", /Cannot read queue/);
	runner.apply([{ op: "autoRun", value: true }]);
	runner.schedule(0);
	await until(() => h.notices.length > 0);
	assert.deepEqual(h.commands, []);
	assert.equal(fs.statSync(h.file).isDirectory(), true);
	assert.match(h.notices[0], /Cannot read queue.*Repair queue storage/);
	fs.rmdirSync(h.file);
	fs.renameSync(`${h.file}.saved`, h.file);
	assert.deepEqual(readQueueFile(h.file).tasks.map(task => task.id), ["task", "later"]);
});

test("interrupted queues remain armed for stop detection but are not eligible to dispatch", () => {
	const queue: TaskQueue = {
		autoRun: true,
		tasks: [
			{ id: "interrupted", title: "review effects", status: "pending", interrupted: Date.now(), subtasks: [], createdAt: Date.now() },
			{ id: "later", title: "later work", status: "pending", subtasks: [], createdAt: Date.now() },
		],
	};
	assert.equal(hasQueuedWork(queue), true, "stop must disarm even blocked pending work");
	assert.equal(hasRunnableWork(queue), false, "interrupted work remains ineligible");
	queue.autoRun = false;
	queue.tasks[0].status = "done";
	assert.equal(hasRunnableWork(queue), false, "settling the interruption cannot undo stop");
});

test("stop disarms an interrupted queue before reviewing its task outcome", async t => {
	const h = setup(t);
	const directory = path.join(h.home, "sessions", "stopped");
	fs.mkdirSync(directory, { recursive: true });
	const now = Date.now();
	fs.writeFileSync(path.join(directory, "meta.json"), JSON.stringify({ id: "stopped", title: "stopped queue", cwd: h.home, status: "stopped", pid: 0, socket: "", createdAt: now, updatedAt: now, changedFiles: 0 }));
	const file = path.join(directory, "queue.json");
	const queue = readQueueFile(h.file);
	queue.tasks[0].interrupted = now;
	queue.tasks.push({ id: "later", title: "later work", status: "pending", subtasks: [], createdAt: now });
	writeQueueFile(file, queue);
	const control = new Control({ launcher() { throw new Error("must not launch"); }, serverUp() { return true; }, clientName: "test" });
	assert.deepEqual(await control.stop({ id: "stopped" }), { stopped: false, unqueued: true });
	assert.equal(readQueueFile(file).autoRun, false);
	await control.queue({ id: "stopped", ops: [{ op: "update", id: "task", status: "done" }] });
	assert.equal(hasRunnableWork(readQueueFile(file)), false);
});
