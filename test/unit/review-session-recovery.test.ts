// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { ReviewSession } from "../../src/host/review-session";
import { reviewHunks } from "../../src/shared/review";

function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "omp-review-recovery-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const cwd = path.join(dir, "checkout");
	const artifacts = path.join(dir, "native");
	const source = `${artifacts}.jsonl`;
	fs.mkdirSync(cwd);
	fs.mkdirSync(path.join(artifacts, "blobs"), { recursive: true });
	fs.writeFileSync(source, [JSON.stringify({ type: "session", version: 3, id: "fixture", cwd }), ""].join("\n"));
	const journal = path.join(artifacts, "changes.jsonl");
	fs.writeFileSync(journal, "");
	const before = ["head", "before", "tail", ""].join("\n");
	const after = ["head", "after", "tail", ""].join("\n");
	// Native v19 blob keys for these exact UTF-8 strings (length and Wyhash in base 36).
	const oldKey = "h-16l52gmxvxs63";
	const newKey = "g-rbicg5sku2qd";
	fs.writeFileSync(path.join(artifacts, "blobs", oldKey), gzipSync(before));
	fs.writeFileSync(path.join(artifacts, "blobs", newKey), gzipSync(after));
	let acquisitions = 0;
	let releases = 0;
	const snapshot = (session: ReviewSession) => session.snapshot(source, true, "fixture");
	function revive(): ReviewSession {
		const session = new ReviewSession(dir, cwd);
		snapshot(session);
		return session;
	}
	function writeCommitHistory(): void {
		const record = JSON.stringify({ type: "commit", agent: "root", at: 1, sha: "fixture", paths: [] });
		fs.appendFileSync(journal, [...Array<string>(256).fill(record), ""].join("\n"));
	}
	function writeEntry(name: string): string {
		const file = path.join(cwd, name);
		fs.writeFileSync(file, after);
		fs.appendFileSync(journal, [JSON.stringify({ type: "change", agent: "root", at: 1, tool: "edit", path: file, before: oldKey, after: newKey }), ""].join("\n"));
		return file;
	}
	function append(session: ReviewSession, name: string) {
		const file = writeEntry(name);
		const { revision, entries } = snapshot(session);
		const entry = entries.find(row => row.path === file);
		assert.ok(entry?.eligible);
		return { entryId: entry.id, revision, requestId: randomUUID() };
	}
	function command(session: ReviewSession, cmd: Record<string, unknown>, owner = 1): unknown {
		return session.command(cmd, owner, snapshot(session), true, () => {
			acquisitions++;
			return () => { releases++; };
		});
	}
	return { revive, append, command, snapshot, writeEntry, writeCommitHistory, hunkId: reviewHunks(before, after)[0].id, counts: () => ({ acquisitions, releases }) };
}

test("restore retries return the same receipt without issuing another editor permit", t => {
	const { revive, append, command, hunkId, counts } = fixture(t);
	const host = revive();
	const scope = { ...append(host, "file.txt"), hunkId };
	assert.deepEqual(command(host, { ...scope, op: "permit" }), { status: "granted" });
	assert.deepEqual(command(host, { ...scope, op: "permit" }), { status: "issued" });
	assert.throws(() => command(host, { ...scope, op: "outcome", restored: true }, 2), /does not match an issued permit/);
	assert.deepEqual(command(host, { ...scope, op: "outcome", restored: true }), { status: "restored" });
	assert.deepEqual(counts(), { acquisitions: 1, releases: 1 });

	// Lose the outcome reply and attach to a new host; the original editor lineage cannot be assumed.
	const revived = revive();
	assert.deepEqual(command(revived, { ...scope, op: "status" }, 2), { status: "restored" });
	assert.deepEqual(command(revived, { ...scope, op: "permit" }, 2), { status: "restored" });
	assert.deepEqual(command(revived, { ...scope, op: "outcome", restored: true }, 2), { status: "restored" });
	assert.throws(() => command(revived, { ...scope, op: "outcome", restored: false }, 2), /does not match an issued permit/);
	assert.throws(() => command(revived, { ...scope, op: "permit", hunkId: undefined }), /different confirmation/);
	assert.throws(() => command(revived, { ...scope, op: "status", revision: scope.revision + 1 }), /different confirmation/);
	assert.deepEqual(counts(), { acquisitions: 1, releases: 1 });
	const read = command(revived, { op: "read", entryId: scope.entryId });
	assert.ok(read && typeof read === "object");
	assert.ok("restoredHunks" in read);
	assert.deepEqual(read.restoredHunks, [hunkId]);
	assert.ok("restore" in read && read.restore === false);
});

test("a durably refused edit stays refused without fencing new confirmations", t => {
	const { revive, append, command } = fixture(t);
	const host = revive();
	const scope = append(host, "file.txt");
	assert.deepEqual(command(host, { ...scope, op: "permit" }), { status: "granted" });
	assert.deepEqual(command(host, { ...scope, op: "outcome", restored: false }), { status: "refused" });
	const revived = revive();
	assert.deepEqual(command(revived, { ...scope, op: "status" }), { status: "refused" });
	const fresh = append(revived, "other.txt");
	assert.deepEqual(command(revived, { ...fresh, op: "permit" }), { status: "granted" });
	command(revived, { ...fresh, op: "outcome", restored: false });
});

for (const disconnect of [false, true]) {
	test(`unresolved issued permit fences even fresh recordings after ${disconnect ? "disconnect" : "host crash"}`, t => {
		const { revive, append, command, counts } = fixture(t);
		const host = revive();
		const scope = append(host, "file.txt");
		assert.deepEqual(command(host, { ...scope, op: "permit" }), { status: "granted" });
		if (disconnect) {
			host.disconnect(1);
			assert.deepEqual(command(host, { ...scope, op: "status" }, 2), { status: "uncertain" });
			assert.deepEqual(counts(), { acquisitions: 1, releases: 1 });
		}
		const revived = revive();
		assert.deepEqual(command(revived, { ...scope, op: "status" }), { status: "uncertain" });
		assert.deepEqual(command(revived, { ...scope, op: "permit" }), { status: "uncertain" });
		const fresh = append(revived, "other.txt");
		assert.throws(() => command(revived, { ...fresh, op: "permit" }), /Restore is unavailable/);
		assert.equal(counts().acquisitions, 1);
	});
}

test("opaque source invalidation survives revive without losing inspection", t => {
	const { revive, append, command } = fixture(t);
	const host = revive();
	assert.equal(host.invalidate(true), true);
	const revived = revive();
	const fresh = append(revived, "late.txt");
	const read = command(revived, { op: "read", entryId: fresh.entryId });
	assert.ok(read && typeof read === "object" && "pair" in read && read.pair);
	assert.throws(() => command(revived, { ...fresh, op: "permit" }), /Restore is unavailable/);
});

test("rows caught up after the first bounded import stay inspect-only", t => {
	const { revive, snapshot, writeEntry, writeCommitHistory, append, command } = fixture(t);
	writeCommitHistory();
	const late = writeEntry("last-existing.txt");
	const host = revive();
	const historical = snapshot(host).entries.find(row => row.path === late);
	assert.ok(historical);
	const prior = command(host, { op: "read", entryId: historical.id });
	assert.ok(prior && typeof prior === "object" && "restore" in prior && prior.restore === false);
	const fresh = append(host, "observed-live.txt");
	assert.deepEqual(command(host, { ...fresh, op: "permit" }), { status: "granted" });
	assert.deepEqual(command(host, { ...fresh, op: "outcome", restored: false }), { status: "refused" });
});
