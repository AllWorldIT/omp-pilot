// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// omp-pilot server/CLI decisions: which queued sessions to launch (slots, priority, waiters,
// crash leftovers), how typed session names resolve, and list columns.
import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { Control, hasRunnableWork, launchQueue, planLaunches, readListContext, resolveSession, sessionInfos } from "../../src/shared/control";
import { hostLockPath, writeMetaFile } from "../../src/shared/launch";
import { type OrgData, emptyOrgData, schedulingOrder } from "../../src/shared/organize";
import { processStamp } from "../../src/shared/process-lock";
import { type QueueMoveResult, type QueueTask, type SessionMeta, type TaskQueue, sessionDir } from "../../src/shared/protocol";
import { readQueueFile, taskInput, writeQueueFile } from "../../src/shared/queue";
import { MAX_RPC_FRAME_BYTES } from "../../src/shared/rpc-frame";
import { moveStoppedQueue, queueFilePath } from "../../src/shared/stopped-queue";

const task = (status: QueueTask["status"], id: string = status): QueueTask => ({ id, title: id, subtasks: [], status, createdAt: 1 });
const queue = (tasks: QueueTask[], extra: Partial<TaskQueue> = {}): TaskQueue => ({ tasks, autoRun: true, ...extra });

function meta(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
	return { id, cwd: os.tmpdir(), title: id, status: "stopped", pid: 0, socket: "", createdAt: 1, updatedAt: 1, changedFiles: 0, ...extra };
}

function org(priorities: Record<string, "urgent" | "high" | "normal" | "low">, extra: Partial<Record<string, { archived?: boolean }>> = {}): OrgData {
	const data = emptyOrgData();
	for (const [id, priority] of Object.entries(priorities)) data.sessions[id] = { priority, ...extra[id] };
	return data;
}

test("hasRunnableWork: pending + auto-run or a due start; never with a task left running", () => {
	const now = 1_000_000;
	assert.equal(hasRunnableWork(queue([task("pending")]), now), true);
	assert.equal(hasRunnableWork(queue([task("pending")], { autoRun: false }), now), false);
	assert.equal(hasRunnableWork(queue([task("pending")], { autoRun: false, startAt: now }), now), true);
	assert.equal(hasRunnableWork(queue([task("pending")], { autoRun: false, startAt: now + 1 }), now), false);
	assert.equal(hasRunnableWork(queue([task("done"), task("failed")]), now), false);
	// A host crash leaves a task "running": rerunning it unattended is the user's call.
	assert.equal(hasRunnableWork(queue([task("running"), task("pending", "p2")]), now), false);
});

test("planLaunches: only candidates ranked within the free slots start", () => {
	const data = org({ hi: "urgent", lo: "low", w: "high" });
	const order = (ids: string[]) => schedulingOrder(data, ids);
	const base = { order, waiters: [] as string[], maxConcurrent: 2, running: 0, launching: 0, maxPerPass: 10 };
	assert.deepEqual(planLaunches({ ...base, candidates: ["lo", "hi"] }), ["hi", "lo"]);
	assert.deepEqual(planLaunches({ ...base, candidates: ["lo", "hi"], running: 1 }), ["hi"]);
	// Launches in flight hold their slot until the host takes a lease or starts waiting.
	assert.deepEqual(planLaunches({ ...base, candidates: ["lo", "hi"], running: 1, launching: 1 }), []);
	// A running host waiting for a slot outranks a low-priority candidate: no pointless launch…
	assert.deepEqual(planLaunches({ ...base, maxConcurrent: 1, candidates: ["lo"], waiters: ["w"] }), []);
	// …but an urgent candidate goes ahead of it.
	assert.deepEqual(planLaunches({ ...base, maxConcurrent: 1, candidates: ["hi", "lo"], waiters: ["w"] }), ["hi"]);
	assert.deepEqual(planLaunches({ ...base, candidates: ["hi"], paused: true }), []);
	// Unlimited: everything, but spread over passes.
	assert.deepEqual(planLaunches({ ...base, maxConcurrent: 0, candidates: ["a", "b", "c"], maxPerPass: 2 }).length, 2);
});

test("launchQueue: stopped sessions with runnable work, by priority; skips archived, gone folders, backoff, running hosts", () => {
	const metas = [
		meta("normal"),
		meta("urgent"),
		meta("archived"),
		meta("gone", { cwd: path.join(os.tmpdir(), "omp-pilot-no-such-dir-xyz") }),
		meta("blocked"),
		meta("running", { status: "idle" }),
		meta("paused"),
	];
	const queues = new Map(metas.map(m => [m.id, queue([task("pending")], m.id === "paused" ? { autoRun: false } : {})]));
	const data = org({ urgent: "urgent", archived: "normal" }, { archived: { archived: true } });
	assert.deepEqual(
		launchQueue(metas, queues, data, Date.now(), id => id === "blocked"),
		["urgent", "normal"],
	);
});

test("sessionInfos: queued stopped sessions are in the waiting column, ranked with waiting hosts", () => {
	const metas = [meta("q-low"), meta("host", { status: "idle", pid: 1 }), meta("done")];
	const queues = new Map([
		["q-low", queue([task("pending")])],
		["host", queue([task("pending")])],
		["done", queue([task("done")])],
	]);
	const data = org({ "q-low": "low", host: "normal" });
	const infos = sessionInfos({ metas, queues, org: data, waiters: [{ sessionId: "host", pid: 1, since: 5, seq: 1 }], launches: ["q-low"] });
	const by = new Map(infos.map(i => [i.meta.id, i]));
	assert.equal(by.get("host")?.column, "waiting");
	assert.deepEqual(by.get("host")?.waiting, { position: 1, since: 5 });
	assert.equal(by.get("q-low")?.column, "waiting");
	assert.deepEqual(by.get("q-low")?.waiting, { position: 2, launch: true });
	assert.equal(by.get("done")?.column, "stopped");
	assert.equal(by.get("done")?.waiting, undefined);
	assert.equal(by.get("q-low")?.priority, "low");
});

test("resolveSession: . for this folder, id prefixes, title words; ambiguity is an error", () => {
	const metas = [
		meta("mw01aaaa", { title: "Fix login bug", cwd: "/repo/a", updatedAt: 10 }),
		meta("mw01bbbb", { title: "Refactor login", cwd: "/repo/a", status: "idle", updatedAt: 5 }),
		meta("mw02cccc", { title: "Docs", cwd: "/repo/b", updatedAt: 20 }),
	];
	// Running sessions win over more recently updated stopped ones.
	assert.deepEqual(resolveSession(".", metas, "/repo/a/src"), { id: "mw01bbbb" });
	assert.ok("error" in resolveSession(".", metas, "/elsewhere"));
	assert.deepEqual(resolveSession("mw02", metas, "/"), { id: "mw02cccc" });
	assert.match(String(Object.values(resolveSession("mw01", metas, "/"))[0]), /matches 2 sessions/);
	assert.deepEqual(resolveSession("docs", metas, "/"), { id: "mw02cccc" });
	assert.match(String(Object.values(resolveSession("login", metas, "/"))[0]), /matches 2 sessions/);
	assert.deepEqual(resolveSession("fix login", metas, "/"), { id: "mw01aaaa" });
	assert.ok("error" in resolveSession("nothing", metas, "/"));
});

test("a scheduled session shows as scheduled (not finished); stop cancels its start so the server won't launch it", async t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-control-"));
	const prev = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (prev === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = prev;
		fs.rmSync(home, { recursive: true, force: true });
	});
	const dir = path.join(home, "sessions", "later");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta("later")));
	fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify(queue([task("pending")], { autoRun: false, startAt: Date.now() + 3_600_000 })));
	const control = new Control({
		launcher: () => {
			throw new Error("nothing may launch");
		},
		serverUp: () => true,
		clientName: "test",
	});
	const [info] = control.list({});
	assert.equal(info.column, "scheduled");
	assert.equal(info.state, "scheduled");
	assert.equal(control.scheduler({}).scheduled, 1);

	assert.deepEqual(await control.stop({ id: "later" }), { stopped: false, unqueued: true });
	const after: TaskQueue = JSON.parse(fs.readFileSync(path.join(dir, "queue.json"), "utf8"));
	assert.equal(after.startAt, undefined);
	assert.equal(after.autoRun, false);
	assert.equal(control.list({})[0].state, "stopped");
});

function stoppedQueue(t: TestContext, tasks: QueueTask[]) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-queue-owner-"));
	const prev = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (prev === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = prev;
		fs.rmSync(home, { recursive: true, force: true });
	});
	const id = "target";
	const session = meta(id, { cwd: home });
	const file = queueFilePath(id);
	fs.mkdirSync(sessionDir(id), { recursive: true });
	writeMetaFile(id, session);
	writeQueueFile(file, queue(tasks));
	const control = new Control({ launcher: () => { throw new Error("must not launch"); }, serverUp: () => false, clientName: "test" });
	return { id, file, session, control };
}

test("moving a mixed task copies owned bytes, keeps selected paths and removes only the last owned copy", async t => {
	const { id, file, control } = stoppedQueue(t, []);
	const source = "source";
	fs.mkdirSync(sessionDir(source));
	writeMetaFile(source, meta(source));
	const image = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=" };
	const selected = path.join(path.dirname(sessionDir(id)), "picked.txt");
	const content = ["\tReview this  ", ""].join("\n");
	fs.writeFileSync(selected, content);
	const files = [{ name: "report.txt", data: Buffer.from(content).toString("base64") }, { name: "picked.txt", path: selected }];
	const notes = "Review all sections. ".repeat(1000) + "Keep this last instruction.";
	const original = await control.queue({ id: source, ops: [{ op: "add", title: "Review", notes, images: [image], files }] });
	const input = (file: string, task: QueueTask) => taskInput(file, task, MAX_RPC_FRAME_BYTES, { index: 1, total: 1 });
	const snapshot = original.tasks[0];
	const refused = moveStoppedQueue(id, { op: "admitHeld", tasks: [{ ...snapshot, attachmentSource: "../source" }] });
	assert.equal(refused.kind, "rejected");
	assert.deepEqual(readQueueFile(file).tasks, []);
	const partial = moveStoppedQueue(id, { op: "admitHeld", tasks: [
		{ ...snapshot, attachmentSource: source },
		{ ...snapshot, id: "missing", attachmentSource: "missing", images: [{ ...snapshot.images![0], sha256: "b".repeat(64) }] },
	] });
	assert.equal(partial.kind, "rejected");
	assert.throws(() => input(file, snapshot), /file is missing/, "a failed move must not leave the first file at the destination");
	assert.throws(() => input(file, { ...snapshot, files: undefined }), /image is missing/, "a failed move must not leave the screenshot at the destination");
	const held = moveStoppedQueue(id, { op: "admitHeld", tasks: [{ ...snapshot, attachmentSource: source }] });
	assert.ok(held.kind === "admitted");
	assert.equal(hasRunnableWork(readQueueFile(file)), false);
	assert.deepEqual(moveStoppedQueue(source, { op: "remove", tasks: [snapshot] }), { kind: "removed", count: 1 });
	assert.throws(() => input(queueFilePath(source), snapshot), /file is missing/);
	assert.throws(() => input(queueFilePath(source), { ...snapshot, files: undefined }), /image is missing/);
	assert.deepEqual(moveStoppedQueue(id, { op: "release", ids: held.ids }), { kind: "released" });
	const moved = readQueueFile(file).tasks[0];
	const prompt = input(file, moved);
	assert.deepEqual(prompt.images, [{ type: "image", ...image }]);
	assert.ok(prompt.message.includes(notes));
	assert.ok(prompt.message.includes(`- ${selected}\n`));
	const location = prompt.message.split("\n").find(line => line.startsWith(`- ${sessionDir(id)}${path.sep}`))?.slice(2).split(" (report.txt")[0];
	assert.ok(location);
	assert.equal(fs.readFileSync(location, "utf8"), content);
	await control.queue({ id, ops: [{ op: "duplicate", id: moved.id }, { op: "remove", id: moved.id }] });
	const remaining = readQueueFile(file).tasks[0];
	assert.deepEqual(input(file, remaining), prompt);
	await control.queue({ id, ops: [{ op: "update", id: remaining.id, status: "done" }, { op: "clearDone" }] });
	assert.equal(fs.existsSync(location), false);
	assert.throws(() => input(file, { ...remaining, files: undefined }), /image is missing/);
	assert.equal(fs.readFileSync(selected, "utf8"), content);
});

test("a live starting host keeps its lock despite older stopped metadata", async t => {
	const { id, file, control } = stoppedQueue(t, [task("running"), task("pending")]);
	const lock = hostLockPath(id);
	const owner = JSON.stringify({ ...processStamp(process.ppid), id });
	fs.writeFileSync(lock, owner);
	const initial = fs.readFileSync(file, "utf8");

	const admission = moveStoppedQueue(id, { op: "admitHeld", tasks: [task("pending", "moved")] });
	assert.equal(admission.kind, "unknown");
	await assert.rejects(control.queue({ id, ops: [{ op: "add", title: "CLI edit" }] }), /busy/);
	await assert.rejects(control.stop({ id }), /busy/);
	assert.equal(readListContext().queues.get(id)?.tasks[0]?.status, "running");
	assert.equal(fs.readFileSync(file, "utf8"), initial);
	assert.equal(fs.readFileSync(lock, "utf8"), owner);
});

test("scheduler recovery retains a move admitted after the initial queue read", t => {
	const { id, file } = stoppedQueue(t, [task("running")]);
	const read = fsDefault.readFileSync;
	let intercepted = false;
	let admission: QueueMoveResult | undefined;
	const mocked = t.mock.method(fsDefault, "readFileSync", (...args: Parameters<typeof read>) => {
		const snapshot = read(...args);
		if (!intercepted && args[0] === file) {
			intercepted = true;
			admission = moveStoppedQueue(id, { op: "admitHeld", tasks: [task("pending", "moved")] });
		}
		return snapshot;
	});
	syncBuiltinESMExports();
	t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });

	const listed = readListContext().queues.get(id);
	assert.equal(admission?.kind, "admitted");
	assert.deepEqual(listed?.tasks.map(task => task.title), ["running", "moved"]);
	const saved = readQueueFile(file);
	assert.deepEqual(saved.tasks.map(task => task.title), ["running", "moved"]);
	assert.equal(saved.autoRun, false);
	assert.equal(saved.tasks[0]?.status, "pending");
	assert.ok(saved.tasks[0]?.interrupted);
	assert.ok(saved.tasks[1]?.interrupted, "recovery must preserve the admitted copy's dispatch hold");
});

test("CLI does not write to disk when a live host cannot receive a queue edit", async t => {
	const { id, file, session, control } = stoppedQueue(t, [task("pending")]);
	writeMetaFile(id, { ...session, status: "idle", pid: process.ppid, socket: path.join(sessionDir(id), "missing.sock"), updatedAt: Date.now() });
	fs.writeFileSync(hostLockPath(id), JSON.stringify(processStamp(process.ppid)));

	await assert.rejects(control.queue({ id, ops: [{ op: "add", title: "unconfirmed edit" }] }), /running host/);
	assert.deepEqual(readQueueFile(file).tasks.map(task => task.title), ["pending"]);
});

for (const referenceKind of ["direct path", "external symlink"] as const) {
	const useSymlink = referenceKind === "external symlink";
	test(`CLI removal preserves another record's historical transcript referenced by ${referenceKind}`, { skip: useSymlink && process.platform === "win32" }, async t => {
		const { id, file, session, control } = stoppedQueue(t, [task("pending")]);
		const historical = path.join(sessionDir(id), "historical.session");
		const reference = useSymlink ? path.join(session.cwd, "history-link") : historical;
		const owner = meta("another-record", { cwd: session.cwd, ompSessionFile: reference });
		const saved = [JSON.stringify({ type: "session", version: 3, id: owner.id, cwd: owner.cwd, timestamp: "2026-01-01T00:00:00.000Z" }), ""].join("\n");
		fs.mkdirSync(sessionDir(owner.id));
		writeMetaFile(owner.id, owner);
		fs.writeFileSync(historical, saved);
		if (useSymlink) fs.symlinkSync(historical, reference, "file");
		const record = path.join(sessionDir(id), "meta.json");
		const before = [fs.readFileSync(record), fs.readFileSync(file)];

		await assert.rejects(control.remove({ id }), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.ok(error.message.includes(reference) || error.message.includes(historical), error.message);
			assert.match(error.message, /\b(?:move|back up)\b/i);
			return true;
		});

		assert.deepEqual([fs.readFileSync(record), fs.readFileSync(file)], before);
		assert.equal(fs.readFileSync(reference, "utf8"), saved);
	});
}

test("CLI removal does not follow a symlink from Pilot state to an external transcript directory", { skip: process.platform === "win32" }, async t => {
	const { id, session, control } = stoppedQueue(t, []);
	const external = path.join(session.cwd, "native-history");
	const transcript = path.join(external, "kept.jsonl");
	const saved = [JSON.stringify({ type: "session", version: 3, id, cwd: session.cwd, timestamp: "2026-01-01T00:00:00.000Z" }), ""].join("\n");
	fs.mkdirSync(external);
	fs.writeFileSync(transcript, saved);
	fs.symlinkSync(external, path.join(sessionDir(id), "linked-history"), "dir");
	writeMetaFile(id, { ...session, ompSessionFile: transcript });

	await control.remove({ id });

	assert.equal(fs.existsSync(sessionDir(id)), false);
	assert.equal(fs.readFileSync(transcript, "utf8"), saved);
});

test("CLI removal refuses a configured transcript root linked into Pilot state", { skip: process.platform === "win32" }, async t => {
	const { id, file, session, control } = stoppedQueue(t, [task("pending")]);
	const nativeRoot = path.join(sessionDir(id), "configured-history");
	const alias = path.join(session.cwd, "native-alias");
	fs.mkdirSync(nativeRoot);
	fs.symlinkSync(nativeRoot, alias, "dir");
	const key = "PI_CODING_AGENT_SESSION_DIR";
	const previous = process.env[key];
	process.env[key] = alias;
	t.after(() => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	});
	const before = fs.readFileSync(file);

	await assert.rejects(control.remove({ id }), (error: unknown) => error instanceof Error &&
		(error.message.includes(alias) || error.message.includes(nativeRoot)));

	assert.deepEqual(fs.readFileSync(file), before);
	assert.ok(fs.statSync(alias).isDirectory());
});

test("CLI removal keeps an unreferenced native transcript with a custom filename", async t => {
	const { id, file, session, control } = stoppedQueue(t, []);
	const history = path.join(sessionDir(id), "old.session");
	const lines = [JSON.stringify({ type: "session", version: 3, id, cwd: session.cwd, timestamp: "2026-03-01T10:00:00Z" }), ""];
	fs.writeFileSync(history, lines.join("\n"));
	await assert.rejects(control.remove({ id }), /transcript/i);
	assert.equal(fs.readFileSync(history, "utf8"), lines.join("\n"));
	assert.ok(fs.existsSync(file));
});

test("CLI removal refuses a redirected managed sessions directory", { skip: process.platform === "win32" }, async t => {
	const { id, file, session, control } = stoppedQueue(t, []);
	const managed = path.dirname(sessionDir(id)), external = path.join(session.cwd, "relocated-records");
	fs.renameSync(managed, external);
	fs.symlinkSync(external, managed, "dir");
	await assert.rejects(control.remove({ id }), /link|redirect/i);
	assert.ok(fs.existsSync(path.join(external, id, path.basename(file))));
});

test("CLI removal preserves the record when resume begins during the history scan", async t => {
	const { id, file, control } = stoppedQueue(t, []);
	const launchFile = path.join(sessionDir(id), "launch.json");
	const removing = control.remove({ id });
	// Resume records launch arguments synchronously, before its child publishes live metadata.
	fs.writeFileSync(launchFile, JSON.stringify({ ompArgs: [], reviewRestore: false }));
	await assert.rejects(removing, /launch changed/i);
	assert.ok(fs.existsSync(file));
	assert.ok(fs.existsSync(launchFile));
});

test("a noninteractive Pilot prompt cannot resume a stopped session to publish it", async t => {
	const { control, id } = stoppedQueue(t, []);
	await assert.rejects(control.prompt({ id, text: "/share:example" }), /Share Session/);
	assert.equal(control.list({})[0].meta.status, "stopped");
});
