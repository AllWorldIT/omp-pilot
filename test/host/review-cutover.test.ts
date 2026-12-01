// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { createWorktree } from "../../src/ext/worktree-git";
import { recordedRestorePlatformSupported } from "../../src/shared/review-platform";
import { alive, type Client, Host, isRecord, until } from "./harness";

// The native v19 gzip vectors used by review-journal.test.ts, including CRLF and UTF-8.
const before = { key: "v-1wybgxhyybuig", text: [" anchor ", "  café old  ", "tail", ""].join("\r\n") };
const after = { key: "v-282kzdrip1n74", text: [" anchor ", "  café new  ", "tail", ""].join("\r\n") };

async function fixture(t: TestContext, opts: { env?: Record<string, string>; reviewRestore?: boolean } = {}) {
	const host = new Host(`review-${process.pid}-${randomUUID().slice(0, 8)}`, opts.env);
	t.after(() => host.dispose());
	const main = path.join(host.root, "main");
	fs.mkdirSync(main);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: main, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-qm", "init", "--allow-empty");
	const checkout = await createWorktree({ from: main, slug: "review", base: "HEAD" });
	// The host has its own OMP_PILOT_HOME; install the creation record there, not in the test process's home.
	fs.mkdirSync(host.dir, { recursive: true });
	fs.writeFileSync(path.join(host.dir, "worktree.json"), JSON.stringify(checkout));
	const cwd = fs.realpathSync.native(checkout.cwd);
	const file = path.join(cwd, "recorded.txt");
	const late = path.join(cwd, "late.txt");
	for (const target of [file, late]) fs.writeFileSync(target, after.text);

	const args = ["--cwd", cwd];
	if (opts.reviewRestore) args.push("--review-restore", "1");
	await host.start(args);
	const { client, snapshot } = await host.connect();
	const { ompSessionFile: sessionFile, ompSessionId: sessionId } = snapshot.meta;
	assert.ok(sessionFile && sessionId);
	assert.equal(snapshot.meta.reviewRestore, opts.reviewRestore && recordedRestorePlatformSupported ? true : undefined);
	assert.equal(snapshot.meta.permissionState?.status, "ready");
	assert.equal(snapshot.review?.status, "empty", "catch up before appending live observations");
	const artifact = path.join(path.dirname(sessionFile), path.basename(sessionFile, ".jsonl"));
	const journal = path.join(artifact, "changes.jsonl");
	const blobs = path.join(artifact, "blobs");
	fs.mkdirSync(blobs, { recursive: true });
	for (const { key, text } of [before, after]) fs.writeFileSync(path.join(blobs, key), gzipSync(text));
	function record(target: string): void {
		const row = { type: "change", agent: "root", tool: "edit", at: Date.now(), path: target, before: before.key, after: after.key };
		fs.appendFileSync(journal, [JSON.stringify(row), ""].join("\n"));
	}
	function assertNoWrites(): void {
		for (const target of [file, late]) assert.equal(fs.readFileSync(target, "utf8"), after.text);
		assert.deepEqual(host.fakeCommands("pilot_review"), [], "review RPCs belong to the host, not OMP");
	}
	return { host, args, client, sessionFile, sessionId, file, late, journal, record, assertNoWrites };
}

function review(client: Client, op: string, fields: Record<string, unknown> = {}) {
	return client.rpc({ type: "pilot_review", id: randomUUID(), op, ...fields });
}

async function observed(client: Client, target: string, from: number) {
	const { review } = await client.waitFor("recorded_review", m => m.review.entries.some(row => row.path === target && row.available), from);
	const entry = review.entries.find(row => row.path === target && row.available);
	assert.ok(entry);
	return entry;
}

async function readPair(client: Client, entryId: string, canRestore: boolean) {
	const result = await review(client, "read", { entryId });
	assert.equal(result.success, true, String(result.error));
	assert.ok(isRecord(result.data));
	const { pair, revision, restore, restoredHunks } = result.data;
	assert.ok(isRecord(pair) && typeof revision === "number");
	assert.equal(pair.before, before.text);
	assert.equal(pair.after, after.text);
	assert.equal(restore, canRestore);
	assert.deepEqual(restoredHunks, []);
	const hunk: unknown = Array.isArray(pair.hunks) ? pair.hunks[0] : undefined;
	assert.ok(isRecord(hunk) && typeof hunk.id === "string");
	return { pair, revision, hunkId: hunk.id };
}

type Confirmation = { entryId: string; revision: number; hunkId?: string; requestId: string };

function confirmation(entryId: string, revision: number, hunkId?: string): Confirmation {
	return { entryId, revision, hunkId, requestId: randomUUID() };
}

async function expectStatus(client: Client, op: string, request: Record<string, unknown>, status: string): Promise<void> {
	const reply = await review(client, op, request);
	assert.equal(reply.success, true, String(reply.error));
	assert.deepEqual(reply.data, { status });
}

async function denyPermit(client: Client, request: Confirmation): Promise<void> {
	const reply = await review(client, "permit", request);
	assert.equal(reply.success, false, "no editor permit when restore is unavailable");
	assert.match(String(reply.error), /Restore is unavailable or the review changed/);
	await expectStatus(client, "status", request, "unknown");
}

test("a worktree session that does not opt in refuses restore but retains the recorded pair", async t => {
	const { client, file, record, assertNoWrites } = await fixture(t);
	const from = client.mark();
	record(file);
	const entry = await observed(client, file, from);
	const read = await readPair(client, entry.id, false);
	const request = confirmation(entry.id, read.revision);
	await denyPermit(client, request);
	assert.equal((await review(client, "mark", { entryId: entry.id })).success, true);
	assertNoWrites();
});

test("an unsupported host ignores a fresh restore opt-in and keeps recorded review", { skip: recordedRestorePlatformSupported }, async t => {
	const { client, file, record, assertNoWrites } = await fixture(t, { reviewRestore: true });
	const from = client.mark();
	record(file);
	const entry = await observed(client, file, from);
	const { revision } = await readPair(client, entry.id, false);
	await denyPermit(client, confirmation(entry.id, revision));
	assertNoWrites();
});

test("an opted-in branch A → B → A does not rearm an old preview or a late observation", { skip: !recordedRestorePlatformSupported }, async t => {
	const f = await fixture(t, { reviewRestore: true });
	const { client } = f;
	let from = client.mark();
	f.record(f.file);
	const original = await observed(client, f.file, from);
	const preview = await readPair(client, original.id, true);
	const issued = confirmation(original.id, preview.revision, preview.hunkId);
	await expectStatus(client, "permit", issued, "granted");
	await expectStatus(client, "outcome", { ...issued, restored: false }, "refused");
	const stale = confirmation(original.id, (await readPair(client, original.id, true)).revision, preview.hunkId);
	const transcript = fs.readFileSync(f.sessionFile, "utf8");

	from = client.mark();
	const branch = await client.rpc({ type: "branch", id: "branch-to-b" });
	assert.equal(branch.success, true, String(branch.error));
	const b = await client.waitFor("reset", m => !!m.conversationId && m.conversationId !== f.sessionId, from);
	const { meta } = await client.waitFor("meta", m => m.meta.ompSessionId === b.conversationId && m.meta.permissionState?.status === "ready", from);
	assert.ok(meta.ompSessionFile && meta.ompSessionFile !== f.sessionFile);
	await denyPermit(client, stale);

	// A's native journal can flush after B is already active. B must not import that row as its own.
	f.record(f.late);
	const inB = await review(client, "snapshot");
	assert.equal(inB.success, true, String(inB.error));
	assert.ok(isRecord(inB.data) && Array.isArray(inB.data.entries));
	assert.deepEqual(inB.data.entries.map(row => row.path), [f.file]);

	from = client.mark();
	const back = await client.rpc({ type: "switch_session", id: "return-to-a", sessionPath: f.sessionFile });
	assert.equal(back.success, true, String(back.error));
	await client.waitFor("reset", m => m.conversationId === f.sessionId, from);
	await client.waitFor("meta", m => m.meta.ompSessionFile === f.sessionFile && m.meta.permissionState?.status === "ready", from);
	const late = await observed(client, f.late, from);
	const retained = await readPair(client, original.id, false);
	assert.deepEqual(retained.pair, preview.pair);
	assert.notEqual(retained.revision, stale.revision);
	await denyPermit(client, stale);
	const current = await readPair(client, late.id, false);
	await denyPermit(client, confirmation(late.id, current.revision));
	assert.equal(fs.readFileSync(f.sessionFile, "utf8"), transcript);
	f.assertNoWrites();
});

test("a cancelled opaque new_session fences rows arriving on the unchanged binding", { skip: !recordedRestorePlatformSupported }, async t => {
	const f = await fixture(t, { reviewRestore: true, env: { FAKE_OMP_CANCEL_NEW_SESSION: "1" } });
	const { client } = f;
	let from = client.mark();
	f.record(f.file);
	const original = await observed(client, f.file, from);
	await readPair(client, original.id, true);

	from = client.mark();
	const cancelled = await client.rpc({ id: "cancelled-new-session", type: "new_session" });
	assert.equal(cancelled.success, true, String(cancelled.error));
	assert.deepEqual(cancelled.data, { cancelled: true });
	await client.waitFor("reset", m => m.conversationId === f.sessionId, from);
	await client.waitFor("meta", m => m.meta.ompSessionFile === f.sessionFile && m.meta.permissionState?.status === "ready", from);

	from = client.mark();
	f.record(f.late);
	const late = await observed(client, f.late, from);
	assert.equal(late.eligible, true, "the unchanged journal still supplies a complete live pair");
	const current = await readPair(client, late.id, false);
	await denyPermit(client, confirmation(late.id, current.revision));
	f.assertNoWrites();
});

test("explicit disable preserves recorded compare and refuses new permits after host restart", { skip: !recordedRestorePlatformSupported }, async t => {
	const f = await fixture(t, { reviewRestore: true });
	const { client, host } = f;
	const from = client.mark();
	f.record(f.file);
	const original = await observed(client, f.file, from);
	const preview = await readPair(client, original.id, true);
	const issued = confirmation(original.id, preview.revision);
	await expectStatus(client, "permit", issued, "granted");
	await expectStatus(client, "outcome", { ...issued, restored: false }, "refused");
	const stale = confirmation(original.id, (await readPair(client, original.id, true)).revision);
	const transcript = fs.readFileSync(f.sessionFile, "utf8");
	const journal = fs.readFileSync(f.journal, "utf8");

	const disabled = await review(client, "disable");
	assert.equal(disabled.success, true, String(disabled.error));
	const retained = await readPair(client, original.id, false);
	assert.deepEqual(retained.pair, preview.pair);
	assert.notEqual(retained.revision, stale.revision);
	await denyPermit(client, stale);

	const pid = host.meta().pid;
	client.send({ t: "stop" });
	await until(() => !alive(pid), "disabled host to exit");
	await host.start(f.args);
	const { client: resumed, snapshot } = await host.connect();
	assert.equal(snapshot.meta.reviewRestore, true, "restart still opts in at launch");
	assert.equal(snapshot.meta.ompSessionId, f.sessionId);
	assert.equal(snapshot.meta.ompSessionFile, f.sessionFile);
	assert.equal(snapshot.meta.permissionState?.status, "ready");
	assert.deepEqual((await readPair(resumed, original.id, false)).pair, preview.pair);
	await expectStatus(resumed, "permit", issued, "refused");
	assert.equal(fs.readFileSync(f.sessionFile, "utf8"), transcript);
	assert.equal(fs.readFileSync(f.journal, "utf8"), journal);

	// Append after cold catch-up so the historical-row gate cannot mask a lost disable fence.
	const reopened = resumed.mark();
	f.record(f.late);
	const late = await observed(resumed, f.late, reopened);
	assert.equal(late.eligible, true);
	const current = await readPair(resumed, late.id, false);
	await denyPermit(resumed, confirmation(late.id, current.revision));
	f.assertNoWrites();
});

test("a compatible host restart preserves unresolved restore evidence and refuses new permits", { skip: !recordedRestorePlatformSupported }, async t => {
	const f = await fixture(t, { reviewRestore: true });
	const from = f.client.mark();
	f.record(f.file);
	const original = await observed(f.client, f.file, from);
	const granted = await readPair(f.client, original.id, true);
	assert.equal((await review(f.client, "mark", { entryId: original.id, hunkId: granted.hunkId })).success, true);
	const issued = confirmation(original.id, (await readPair(f.client, original.id, true)).revision, granted.hunkId);
	await expectStatus(f.client, "permit", issued, "granted");
	await f.client.close();
	const { client: observer } = await f.host.connect();
	await expectStatus(observer, "status", issued, "uncertain");
	const evidence = [f.sessionFile, f.journal, path.join(f.host.dir, "recorded-restore.intent"), path.join(f.host.dir, "recorded-restore-outcomes-v1.jsonl")];
	const originals = evidence.map(file => fs.readFileSync(file));
	const pid = f.host.meta().pid;
	observer.send({ t: "stop" });
	await until(() => !alive(pid), "original host to exit");

	// The restarted process does not get the original opt-in flag; the saved session still owns the fence.
	await f.host.start(["--cwd", path.dirname(f.file)]);
	const { client, snapshot } = await f.host.connect();
	assert.equal(snapshot.meta.ompSessionId, f.sessionId);
	assert.equal(snapshot.meta.ompSessionFile, f.sessionFile);
	assert.equal(snapshot.meta.reviewRestore, true, "checkpoint file fence still applies");
	assert.deepEqual(snapshot.review?.entries.find(entry => entry.id === original.id)?.reviewedHunks, [granted.hunkId]);
	assert.deepEqual((await readPair(client, original.id, false)).pair, granted.pair);
	await expectStatus(client, "permit", issued, "uncertain");
	assert.deepEqual(evidence.map(file => fs.readFileSync(file)), originals);
	const reopened = client.mark();
	f.record(f.late);
	const late = await observed(client, f.late, reopened);
	assert.equal(late.eligible, true);
	await denyPermit(client, confirmation(late.id, (await readPair(client, late.id, false)).revision));
	f.assertNoWrites();
});
