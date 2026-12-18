// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Host-owned task queue driving the fake omp: dispatch order, completion, abort, failure, restart.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { TaskQueue } from "../../src/shared/protocol";
import type { FileAttachment } from "../../src/shared/webview";
import { type Client, Host, alive, isRecord, launch, until } from "./harness";

const screenshot = { name: "clipboard.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=" };
const statuses = (q: TaskQueue): string[] => q.tasks.map(t => t.status);
async function queueWhere(c: Client, pred: (q: TaskQueue) => boolean, from = 0, timeout = 8000): Promise<TaskQueue> {
	const { queue } = await c.waitFor("queue", m => m.queue !== null && pred(m.queue), from, timeout);
	assert.ok(queue, "expected an available queue");
	return queue;
}

test("autoRun feeds pending tasks to omp in order; each finishes done with its summary", async t => {
	const h = await launch(t);
	const { client: c, snapshot } = await h.connect();
	assert.deepEqual(snapshot.queue, { tasks: [], autoRun: false });

	c.send({
		t: "queue",
		ops: [
			{ op: "add", title: "echo one", subtasks: ["a", "b"] },
			{ op: "add", title: "echo two" },
		],
	});
	const added = await queueWhere(c, q => q.tasks.length === 2);
	assert.deepEqual(statuses(added), ["pending", "pending"]);
	assert.equal(added.autoRun, false);

	c.send({ t: "queue", ops: [{ op: "autoRun", value: true }] });
	const done = await queueWhere(c, q => q.tasks.every(x => x.status === "done"), 0, 15000);
	assert.deepEqual(
		done.tasks.map(x => [x.title, x.summary]),
		[
			["echo one", "one"],
			["echo two", "two"],
		],
	);
	assert.ok(done.tasks[0].subtasks.every(s => s.done), "subtasks completed with the task");
	// Order from the host's own queue broadcasts, not wall-clock stamps (the clock can step back, e.g. WSL2).
	const queues = c.msgs.flatMap(m => (m.t === "queue" && m.queue !== null ? [m.queue] : []));
	assert.ok(queues.every(q => statuses(q).filter(s => s === "running").length <= 1), "one task at a time");
	assert.equal(queues.find(q => q.tasks[1]?.status === "running")?.tasks[0].status, "done", "the second started after the first finished");
	assert.equal(done.autoRun, true);

	const prompts = h.fakeCommands("prompt");
	assert.equal(prompts.length, 2);
	assert.match(String(prompts[0].id), new RegExp(`^q:${done.tasks[0].id}:`));
	assert.match(String(prompts[0].message), /^\[Task 1\/2 from the queue\] echo one\n/);
	assert.match(String(prompts[0].message), /- \[ \] a\n- \[ \] b/);
	assert.match(String(prompts[1].message), /^\[Task 2\/2 from the queue\] echo two\n/);

	const meta = await c.waitFor("meta", m => m.meta.queue?.done === 2 && m.meta.status === "idle");
	assert.deepEqual(meta.meta.queue, { pending: 0, running: 0, done: 2, total: 2, autoRun: true });
	const onDisk = await until(() => {
		const q: TaskQueue = JSON.parse(fs.readFileSync(path.join(h.dir, "queue.json"), "utf8"));
		return statuses(q).every(s => s === "done") ? q : undefined;
	}, "queue.json");
	assert.deepEqual(
		onDisk.tasks.map(x => x.id),
		done.tasks.map(x => x.id),
	);
	const { snapshot: late } = await h.connect("late");
	assert.deepEqual(statuses(late.queue ?? { tasks: [], autoRun: false }), ["done", "done"]);
});

test("mixed task attachments survive restart, duplication and automatic retries", async t => {
	const h = await launch(t, { env: { OMP_PILOT_RETRY_BASE_MS: "200" } });
	const { client, snapshot } = await h.connect();
	assert.equal(snapshot.queueAttachments, true);
	const pickedPath = path.join(h.cwd, "picked report.txt");
	const pickedBefore = Buffer.from(["before", ""].join("\n"));
	fs.writeFileSync(pickedPath, pickedBefore);
	// The raw file alone exceeds OMP's 1 MiB command limit, but only its reference goes to OMP.
	const inline = Buffer.alloc(1024 * 1024 + 1, 0xab);
	inline[0] = 0;
	const inlineData = inline.toString("base64");
	const inlineMarker = inlineData.slice(0, 64);
	const files = [
		{ name: "picked report.txt", path: pickedPath, mimeType: "text/plain", size: pickedBefore.length },
		{ name: "capture.bin", data: inlineData, mimeType: "application/octet-stream", size: inline.length },
		{ name: "empty.txt", data: "", mimeType: "text/plain", size: 0 },
	];
	const images = [screenshot, { mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" }];
	const admitted = client.waitFor("response", m => m.res.id === "queue-mixed");
	client.send({ t: "queue", requestId: "queue-mixed", ops: [{ op: "add", title: "echo screenshot", files, images, options: { retries: 1 } }] });
	const { res } = await admitted;
	assert.equal(res.success, true, String(res.error));
	const pending = await queueWhere(client, q => q.tasks[0]?.status === "pending");
	assert.equal(pending.autoRun, false);
	const broadcast = JSON.stringify(pending);
	assert.ok(!broadcast.includes(screenshot.data), "image bytes should not be broadcast with task edits");
	assert.ok(!broadcast.includes(inlineMarker), "inline file bytes should not be broadcast with task edits");
	const stopped = client.waitFor("meta", m => m.meta.status === "stopped");
	client.send({ t: "stop" });
	await stopped;
	await until(() => !fs.existsSync(h.socket) && !alive(h.meta().pid), "host exit");
	await h.start();
	const { client: resumed, snapshot: restored } = await h.connect("resumed");
	assert.deepEqual(restored.queue, pending);
	const pickedAfter = Buffer.from(["after!", ""].join("\n"));
	fs.writeFileSync(pickedPath, pickedAfter);
	const id = pending.tasks[0].id;
	const copied = queueWhere(resumed, q => q.tasks.length === 2);
	resumed.send({ t: "queue", ops: [{ op: "duplicate", id }] });
	const copy = (await copied).tasks[1];
	const failed = queueWhere(resumed, q => q.tasks[1]?.status === "failed", resumed.mark(), 15000);
	resumed.send({ t: "queue", ops: [{ op: "update", id: copy.id, title: "fail retry image" }, { op: "run" }] });
	const result = await failed;
	assert.deepEqual(statuses(result), ["done", "failed"]);
	const prompts = h.fakeCommands("prompt");
	assert.equal(prompts.length, 3);
	assert.match(String(prompts[0].message), /echo screenshot/);
	const expected = images.map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
	const inlineFiles = [
		{ metadata: /\bapplication\/octet-stream, 1\.0 MB$/, bytes: inline },
		{ metadata: /\btext\/plain, 1 KB$/, bytes: Buffer.alloc(0) },
	];
	for (const [index, prompt] of prompts.entries()) {
		assert.match(String(prompt.id), new RegExp(`^q:${index === 0 ? id : copy.id}:`));
		assert.deepEqual(prompt.images, expected);
		const message = String(prompt.message);
		const lines = message.split("\n");
		const header = lines.indexOf("Attached files (read them with your read tool):");
		assert.ok(header > 0, "expected the chat attachment section");
		const picked = /^- (.+) \(text\/plain, 1 KB\)$/.exec(lines[header + 1] ?? "");
		assert.ok(picked, "expected the picked file path with chat metadata");
		assert.equal(picked[1], pickedPath);
		assert.deepEqual(fs.readFileSync(picked[1]), pickedAfter);
		for (const [fileIndex, { metadata, bytes }] of inlineFiles.entries()) {
			const listed = /^- (.+) \((.+)\)$/.exec(lines[header + 2 + fileIndex] ?? "");
			assert.ok(listed && path.isAbsolute(listed[1]), "expected a readable inline file path with chat metadata");
			assert.match(listed[2], metadata);
			assert.deepEqual(fs.readFileSync(listed[1]), bytes);
		}
		assert.ok(!message.includes(inlineMarker), "inline file bytes should not appear in the prompt text");
	}
});

test("a queued file-only task dispatches a readable attachment without a vision input", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const bytes = Buffer.from(["\tindented", "trailing space ", "", "last line", ""].join("\n"));
	client.send({ t: "queue", ops: [
		{ op: "add", title: "(see attached file)", files: [{ name: "notes.txt", data: bytes.toString("base64"), mimeType: "text/plain", size: bytes.length }] },
		{ op: "run" },
	] });
	await queueWhere(client, q => q.tasks[0]?.status === "done");
	const prompts = h.fakeCommands("prompt");
	assert.equal(prompts.length, 1);
	assert.deepEqual(prompts[0].images ?? [], []);
	const listed = /^Attached files \(read them with your read tool\):\n- (.+) \([^\r\n]+\)$/m.exec(String(prompts[0].message));
	assert.ok(listed && path.isAbsolute(listed[1]), "expected a readable file-only attachment path");
	assert.deepEqual(fs.readFileSync(listed[1]), bytes);
});

test("invalid or oversized attachments reject mixed queue edits atomically", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const bytes = Buffer.from(["notes", ""].join("\n"));
	const file = { name: "notes.txt", data: bytes.toString("base64"), size: bytes.length };
	for (const { requestId, files, images, error } of [
		{ requestId: "invalid-image", files: [file], images: [screenshot, { ...screenshot, data: "not base64" }], error: /images/ },
		{ requestId: "unsupported-image", files: [file], images: [screenshot, { ...screenshot, mimeType: "image/svg+xml" }], error: /images/ },
		{ requestId: "oversized-image", files: [file], images: [screenshot, { ...screenshot, data: Buffer.alloc(800 * 1024).toString("base64") }], error: /size limit/ },
		// The socket can carry a malformed batch even though the typed client cannot produce one.
		{ requestId: "malformed-file-batch", files: file as unknown as FileAttachment[], images: [screenshot], error: /attachments/ },
		{ requestId: "invalid-file", files: [file, { ...file, data: "not base64" }], images: [screenshot], error: /attachments/ },
		{ requestId: "incorrect-file-size", files: [file, { ...file, size: 0 }], images: [screenshot], error: /attachments/ },
		{ requestId: "relative-picked-path", files: [file, { name: file.name, path: file.name }], images: [screenshot], error: /attachments/ },
		{ requestId: "file-with-path-and-bytes", files: [file, { ...file, path: path.join(h.cwd, file.name) }], images: [screenshot], error: /attachments/ },
		{ requestId: "too-many-mixed-attachments", files: Array.from({ length: 20 }, () => file), images: [screenshot], error: /attachments/ },
	]) {
		const answer = client.waitFor("response", m => m.res.id === requestId);
		client.send({ t: "queue", requestId, ops: [
			{ op: "add", title: "echo partial", files: [file], images: [screenshot] },
			{ op: "add", title: "echo mixed", files, images },
			{ op: "run" },
		] });
		const { res } = await answer;
		assert.equal(res.success, false, requestId);
		assert.match(String(res.error), error, requestId);
	}
	const { snapshot } = await h.connect("after-rejection");
	assert.deepEqual(snapshot.queue, { tasks: [], autoRun: false });
	assert.ok(!client.msgs.some(m => m.t === "queue" && m.queue && (m.queue.tasks.length !== 0 || m.queue.autoRun)), "partial edits must never be published");
	assert.deepEqual(h.fakeCommands("prompt"), []);
});

test("aborting a running task puts it back to pending and disarms autoRun", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	c.send({ t: "queue", ops: [{ op: "add", title: "slow 10000" }, { op: "add", title: "echo after" }, { op: "run" }] });
	await queueWhere(c, q => q.tasks[0]?.status === "running");
	await c.waitFor("meta", m => m.meta.status === "working");
	await c.event("tool_execution_update");
	const from = c.mark();
	await c.rpc({ id: "abort", type: "abort" });
	const q = await queueWhere(c, x => x.tasks[0].status === "pending", from);
	assert.equal(q.autoRun, false);
	assert.equal(q.tasks[0].summary, "Interrupted.");
	assert.equal(q.tasks[0].startedAt, undefined);
	assert.equal(q.tasks[1].status, "pending");
	await c.waitFor("meta", m => m.meta.status === "idle", from);
	// Proving an absence: outlast the host's real 800 ms post-task dispatch timer (separate process).
	await sleep(1300);
	assert.equal(h.fakeCommands("prompt").length, 1);
});

test("a model error fails the task and disarms autoRun", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	c.send({ t: "queue", ops: [{ op: "add", title: "fail quota exceeded" }, { op: "add", title: "echo never" }, { op: "autoRun", value: true }] });
	const q = await queueWhere(c, x => x.tasks[0]?.status === "failed");
	assert.equal(q.tasks[0].summary, "quota exceeded");
	assert.equal(q.autoRun, false);
	assert.equal(q.tasks[1].status, "pending");
	await sleep(1300); // outlast the host's 800 ms dispatch timer, as above
	assert.equal(h.fakeCommands("prompt").length, 1);
});

test("host crash with a running task: back to pending as interrupted, autoRun disarmed, neither rerun nor continued", async t => {
	const h = await launch(t);
	const { client: c } = await h.connect();
	c.send({ t: "queue", ops: [{ op: "add", title: "slow 20000" }, { op: "run" }] });
	await queueWhere(c, q => q.tasks[0]?.status === "running");
	await until(() => {
		const q: TaskQueue = JSON.parse(fs.readFileSync(path.join(h.dir, "queue.json"), "utf8"));
		return q.tasks[0]?.status === "running";
	}, "running task persisted");
	// meta.json says working too: the crash cut a turn short, which must still not be continued (it was a queued task).
	await until(() => h.meta().status === "working", "meta says working");
	const { pid, ompPid } = h.meta();
	// A crash, not a stop: no chance to update the queue.
	process.kill(pid, "SIGKILL");
	if (ompPid) process.kill(ompPid, "SIGKILL");
	await until(() => !alive(pid) && !alive(ompPid), "processes killed");
	await c.close();

	await h.start();
	const { client: restarted, snapshot } = await h.connect("after-crash");
	assert.ok(snapshot.queue);
	assert.equal(snapshot.queue.autoRun, false);
	assert.equal(snapshot.queue.tasks[0].status, "pending");
	assert.equal(typeof snapshot.queue.tasks[0].interrupted, "number");
	assert.equal(snapshot.meta.queue?.interrupted, 1);
	await sleep(1500);
	assert.equal(h.fakeCommands("prompt").length, 1, "only the original run");
	assert.equal(h.meta().status, "idle");
	restarted.send({ t: "queue", ops: [{ op: "autoRun", value: true }] });
	await queueWhere(restarted, q => q.autoRun);
	await sleep(700);
	assert.equal(h.fakeCommands("prompt").length, 1, "auto-run cannot replay interrupted work");
	const id = snapshot.queue.tasks[0].id;
	restarted.send({ t: "queue", ops: [{ op: "update", id, title: "echo recovered" }, { op: "run", id }] });
	const done = await queueWhere(restarted, q => q.tasks[0]?.status === "done");
	assert.equal(done.tasks[0].interrupted, undefined);
	assert.equal(done.tasks[0].summary, "recovered");
	assert.equal(h.fakeCommands("prompt").length, 2);
});

test(
	"clients connected during startup get meta.queue in the ready snapshot",
	async t => {
		const h = await launch(t, { env: { FAKE_OMP_READY_DELAY: "300" } });
		const { client: c } = await h.connect();
		c.send({ t: "queue", ops: [{ op: "add", title: "echo later" }] });
		await queueWhere(c, q => q.tasks.length === 1);
		c.send({ t: "stop" });
		await c.waitFor("meta", m => m.meta.status === "stopped");
		await until(() => !fs.existsSync(h.socket) && !alive(h.meta().pid), "host exit");
		await h.start();
		// connect() says hello immediately, i.e. before the delayed `ready`.
		const { snapshot } = await h.connect("during-startup");
		assert.deepEqual(snapshot.meta.queue, { pending: 1, running: 0, done: 0, total: 1, autoRun: false });
	},
);

test("unavailable queue storage is explicit in host snapshots and rejects dispatch until repaired", async t => {
	const h = new Host(`unavailable-queue-${process.pid}`);
	t.after(() => h.dispose());
	fs.mkdirSync(h.dir, { recursive: true });
	const file = path.join(h.dir, "queue.json");
	const original: TaskQueue = { autoRun: true, tasks: [{ id: "preserved", title: "echo preserved work", status: "pending", subtasks: [], createdAt: Date.now(), options: { freshContext: true, model: "fake/fake-mini" } }] };
	fs.writeFileSync(file, JSON.stringify(original));
	fs.writeFileSync(`${file}.running`, ["{broken"].join("\n"));
	await h.start();
	const { client, snapshot } = await h.connect();
	assert.equal(snapshot.queue, null, "unavailable storage is not an empty queue");
	assert.match(snapshot.meta.queueError ?? "", /Cannot recover queue.*Repair the running-task marker/);
	assert.equal(snapshot.meta.queue, undefined, "unknown contents have no invented empty summary");
	assert.ok(snapshot.messages.some(message => isRecord(message) && message.role === "notice" && String(message.message).includes("Queue paused")));
	const before = {
		prompts: h.fakeCommands("prompt").length,
		queuedPrompts: h.fakeCommands("prompt").filter(command => String(command.id).startsWith("q:")).length,
		newSessions: h.fakeCommands("new_session").length,
		models: h.fakeCommands("set_model").length,
	};
	client.send({ t: "queue", ops: [{ op: "run", id: "preserved" }] });
	await client.rpc({ id: "queue-error-barrier", type: "get_state" });
	assert.equal(h.fakeCommands("prompt").length, before.prompts, "unavailable work sends neither queued nor policy prompts");
	assert.equal(h.fakeCommands("new_session").length, before.newSessions);
	assert.equal(h.fakeCommands("set_model").length, before.models);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), original);
	const late = await h.connect("unavailable-late");
	assert.equal(late.snapshot.queue, null);
	fs.unlinkSync(`${file}.running`);
	client.send({ t: "queue", ops: [{ op: "run", id: "preserved" }] });
	await queueWhere(client, queue => queue.tasks[0]?.status === "done");
	const repaired = await h.connect("repaired");
	assert.ok(repaired.snapshot.queue);
	assert.equal(repaired.snapshot.meta.queueError, undefined);
	assert.equal(h.fakeCommands("prompt").filter(command => String(command.id).startsWith("q:")).length - before.queuedPrompts, 1, "exactly one queued prompt; fresh context also synchronizes native policy");
	assert.equal(h.fakeCommands("new_session").length - before.newSessions, 1);
});
