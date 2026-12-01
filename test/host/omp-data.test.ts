// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Resuming a session whose omp transcript `omp gc` archived (or that vanished).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import * as zlib from "node:zlib";
import { alive, isRecord, launch, tempDir, textOf, until } from "./harness";

test("resume restores an archived transcript; a vanished one fails without starting a conversation", async t => {
	// omp's layout: <agent>/sessions/<slug>/<file>.jsonl, archived to <agent>/archive/sessions/<slug>/<file>.jsonl.gz.
	const agent = tempDir(t, "omp-agent-");
	const slug = "--work--";
	const h = await launch(t, { env: { FAKE_OMP_SESSIONS: path.join(agent, "sessions", slug) } });
	const { client: c } = await h.connect();
	await c.prompt("echo keep this");
	const before = await until(() => {
		const m = h.meta();
		return m.lastText === "keep this" && m.ompSessionFile ? m : undefined;
	}, "meta.json flush");
	const file = before.ompSessionFile ?? "";
	const stop = async () => {
		const pid = h.meta().pid;
		const ompPid = h.meta().ompPid;
		const { client } = await h.connect("stopper");
		client.send({ t: "stop" });
		await until(() => !alive(pid) && !alive(ompPid), "host and omp exit");
	};
	await stop();

	const archived = path.join(agent, "archive", "sessions", slug, `${path.basename(file)}.gz`);
	fs.mkdirSync(path.dirname(archived), { recursive: true });
	fs.writeFileSync(archived, zlib.gzipSync(fs.readFileSync(file)));
	fs.unlinkSync(file);

	await h.start();
	const { snapshot } = await h.connect("after-gc");
	assert.ok(fs.existsSync(file) && !fs.existsSync(archived), "transcript restored to where omp wrote it");
	const argvs = h.fakeEntries().flatMap(e => (e.kind === "argv" && e.argv ? [e.argv] : []));
	assert.equal(argvs[1][argvs[1].indexOf("--resume") + 1], file);
	assert.equal(snapshot.meta.ompSessionFile, file);
	const texts = snapshot.messages.map(m => (isRecord(m) && m.role === "notice" ? `notice: ${String(m.message)}` : textOf(m)));
	assert.ok(texts.includes("keep this"), texts.join(" | "));
	assert.ok(texts.some(x => x.startsWith("notice: Restored the omp transcript from omp's archive")), texts.join(" | "));

	await stop();
	fs.unlinkSync(file);
	const oldPid = h.meta().pid;
	await h.spawnLauncher();
	const stopped = await until(() => {
		const meta = h.meta();
		return meta.pid !== oldPid && meta.status === "stopped" ? meta : undefined;
	}, "missing resume rejected");
	assert.equal(stopped.ompSessionFile, file);
	assert.match(stopped.exitReason ?? "", /Could not resume.*No new conversation was started/);
	assert.equal(h.fakeEntries().filter(e => e.kind === "argv").length, 2, "no replacement OMP process");
});

for (const [description, corrupted] of [["malformed", ["{broken transcript header}", ""].join("\n")], ["empty", ""]]) {
test(`${description} resume header fails stopped without starting a new conversation`, async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.prompt("echo retained");
	client.send({ t: "stop" });
	await until(() => !alive(h.meta().pid), "host exit");
	const previous = h.meta();
	assert.ok(previous.ompSessionFile);
	fs.writeFileSync(previous.ompSessionFile, corrupted);
	await h.spawnLauncher();
	const stopped = await until(() => {
		const meta = h.meta();
		return meta.pid !== previous.pid && meta.status === "stopped" ? meta : undefined;
	}, "corrupt resume rejected");
	assert.match(stopped.exitReason ?? "", /before ready/);
	assert.equal(fs.readFileSync(previous.ompSessionFile, "utf8"), corrupted);
	assert.equal(h.fakeEntries().filter(e => e.kind === "argv").length, 2);
});
}

test("startup drains chronological history pages without a monolithic snapshot", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	client.send({ t: "stop" });
	await until(() => !alive(h.meta().pid), "host exit");
	const file = h.meta().ompSessionFile;
	assert.ok(file);
	const entries = Array.from({ length: 205 }, (_, index) => JSON.stringify({ type: "message", id: `m${index}`, message: { role: "user", content: `message ${index}` } }));
	fs.appendFileSync(file, [...entries, ""].join("\n"));
	await h.start();
	const { snapshot } = await h.connect("paged-resume");
	assert.deepEqual(snapshot.messages.map(textOf), Array.from({ length: 205 }, (_, index) => `message ${index}`));
	assert.equal(h.fakeCommands("get_messages_page").length, 4);
	assert.deepEqual(h.fakeCommands("get_messages"), []);
});

test("a stale cursor discards partial pages before the supported snapshot fallback", async t => {
	const h = await launch(t, { env: { FAKE_OMP_STALE_CURSOR: "1" } });
	const { client } = await h.connect();
	client.send({ t: "stop" });
	await until(() => !alive(h.meta().pid), "host exit");
	const file = h.meta().ompSessionFile;
	assert.ok(file);
	const expected = Array.from({ length: 105 }, (_, index) => `entry ${index}`);
	fs.appendFileSync(file, [...expected.map((text, index) => JSON.stringify({ type: "message", id: `m${index}`, message: { role: "user", content: text } })), ""].join("\n"));
	await h.start();
	const { snapshot } = await h.connect("stale-cursor");
	assert.deepEqual(snapshot.messages.map(textOf), expected);
	assert.equal(h.fakeCommands("get_messages").length, 1);
});
