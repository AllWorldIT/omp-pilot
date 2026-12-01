// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { ReviewJournal, openRetainedReview } from "../../src/host/review-journal";

// Native keys are <UTF-8 byte length in base 36>-<Bun.hash(bytes) in base 36>.
// Fixed vectors keep the fixture independent of Bun, OMP, and the importer.
const BEFORE = { key: "v-1wybgxhyybuig", text: [" anchor ", "  café old  ", "tail", ""].join("\r\n") };
const AFTER = { key: "v-282kzdrip1n74", text: [" anchor ", "  café new  ", "tail", ""].join("\r\n") };
const EMPTY = { key: "0-27k1wwwhf13t", text: "" };

function jsonl(...rows: object[]): string {
	return [...rows.map(row => JSON.stringify(row)), ""].join("\n");
}

function fixture(t: TestContext) {
	const tmp = fs.mkdtempSync(path.join(tmpdir(), "pilot-review-journal-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const root = fs.realpathSync.native(tmp);
	const cwd = path.join(root, "checkout");
	const target = path.join(cwd, "notes.txt");
	const artifacts = path.join(root, "native-session");
	const session = `${artifacts}.jsonl`;
	const changes = path.join(artifacts, "changes.jsonl");
	const blobs = path.join(artifacts, "blobs");
	fs.mkdirSync(cwd);
	fs.writeFileSync(target, AFTER.text);
	fs.mkdirSync(blobs, { recursive: true });
	fs.writeFileSync(session, jsonl({ type: "session", version: 3, id: "native-session", timestamp: "2026-01-01T00:00:00.000Z", cwd }));
	for (const { key, text } of [BEFORE, AFTER, EMPTY]) fs.writeFileSync(path.join(blobs, key), gzipSync(text));
	const row = { type: "change", agent: "Main", tool: "edit", at: 200, path: target, before: BEFORE.key, after: AFTER.key };
	const pilot = path.join(root, "pilot");
	return { target, artifacts, session, changes, blobs, row, pilot, cwd, open: () => new ReviewJournal(pilot, cwd) };
}

test("imports only complete native rows and replays retained pairs from a cold journal", t => {
	const { target, artifacts, session, changes, row, pilot, cwd, open } = fixture(t);
	const live = open();
	assert.equal(live.update(session).status, "empty");

	// Source position, not timestamps, determines ordering. The second row undoes the first.
	const next = jsonl({ ...row, at: 100, before: AFTER.key, after: BEFORE.key });
	const cut = Math.floor(next.length / 2);
	fs.writeFileSync(changes, jsonl(row) + next.slice(0, cut));
	const partial = live.update(session);
	assert.equal(partial.status, "ready");
	assert.equal(partial.pending, true);
	assert.equal(partial.gap, false);
	assert.equal(partial.entries.length, 1);
	const [first] = partial.entries;
	assert.equal(first.path, target);
	assert.equal(first.latest, true);
	assert.equal(first.available, true);
	assert.equal(first.eligible, false);
	const pair = live.read(first.id);
	assert.ok(pair);
	assert.equal(pair.before, BEFORE.text);
	assert.equal(pair.after, AFTER.text);
	assert.deepEqual(pair.hunks.map(({ beforeStart, afterStart, before, after }) => ({ beforeStart, afterStart, before, after })), [
		{ beforeStart: 10, afterStart: 10, before: "  café old  \r\n", after: "  café new  \r\n" },
	]);

	const resumed = open();
	fs.appendFileSync(changes, next.slice(cut, -1));
	const unterminated = resumed.update(session);
	assert.equal(unterminated.pending, true);
	assert.deepEqual(unterminated.entries.map(entry => entry.id), [first.id]);
	fs.writeFileSync(target, BEFORE.text);
	fs.appendFileSync(changes, "\n");
	const complete = resumed.update(session);
	assert.equal(complete.pending, false);
	assert.equal(complete.gap, false);
	assert.equal(complete.entries.length, 2);
	const [older, latest] = complete.entries;
	assert.equal(older.id, first.id);
	assert.notEqual(latest.id, first.id);
	assert.deepEqual(complete.entries.map(entry => entry.timestamp), [200, 100]);
	assert.deepEqual(complete.entries.map(entry => entry.latest), [false, true]);
	assert.deepEqual(complete.entries.map(entry => entry.eligible), [false, true]);
	const latestPair = resumed.read(latest.id);
	assert.equal(latestPair?.before, AFTER.text);
	assert.equal(latestPair?.after, BEFORE.text);
	assert.deepEqual(resumed.update(session).entries, complete.entries);

	fs.rmSync(artifacts, { recursive: true });
	const replay = openRetainedReview(pilot, cwd);
	const retained = replay.snapshot;
	assert.equal(retained.status, "ready");
	assert.deepEqual(retained.entries, complete.entries.map(entry => ({ ...entry, eligible: false })));
	assert.deepEqual(replay.read(first.id), pair);
	assert.deepEqual(replay.read(latest.id), latestPair);
});

test("persists hunk and whole-entry Reviewed decisions without changing files", t => {
	const { target, session, changes, row, open } = fixture(t);
	const source = jsonl(row);
	fs.writeFileSync(changes, source);
	const journal = open();
	const [entry] = journal.update(session).entries;
	assert.ok(entry);
	assert.equal(entry.reviewed, false);
	assert.deepEqual(entry.reviewedHunks, []);
	const pair = journal.read(entry.id);
	const hunk = pair?.hunks[0];
	assert.ok(hunk);
	assert.equal(journal.read(target), undefined);
	assert.equal(journal.mark(target), false);
	assert.equal(journal.mark(entry.id, "v1:999"), false);
	assert.equal(journal.mark(entry.id, hunk.id), true);
	assert.equal(journal.mark(entry.id, hunk.id), true);

	const reopened = open();
	const [hunkReviewed] = reopened.update().entries;
	assert.equal(hunkReviewed.id, entry.id);
	assert.equal(hunkReviewed.reviewed, false);
	assert.deepEqual(hunkReviewed.reviewedHunks, [hunk.id]);
	assert.equal(reopened.mark(entry.id), true);

	const replay = open();
	const [reviewed] = replay.update(session).entries;
	assert.equal(reviewed.id, entry.id);
	assert.equal(reviewed.reviewed, true);
	assert.deepEqual(reviewed.reviewedHunks, [hunk.id]);
	assert.deepEqual(replay.read(entry.id), pair);
	assert.equal(fs.readFileSync(target, "utf8"), AFTER.text);
	assert.equal(fs.readFileSync(changes, "utf8"), source);
});

test("the latest row fences an older valid pair even when the newest snapshot was omitted", t => {
	const { session, changes, row, open } = fixture(t);
	fs.writeFileSync(changes, jsonl(row));
	const journal = open();
	const [original] = journal.update(session).entries;
	assert.equal(original.eligible, true);
	const pair = journal.read(original.id);
	assert.ok(pair);

	fs.appendFileSync(changes, jsonl({ ...row, at: 300, before: AFTER.key, after: undefined }));
	const snapshot = journal.update(session);
	assert.equal(snapshot.pending, false);
	assert.equal(snapshot.gap, false);
	assert.equal(snapshot.entries.length, 2);
	const [older, latest] = snapshot.entries;
	assert.equal(older.id, original.id);
	assert.deepEqual(snapshot.entries.map(entry => [entry.latest, entry.available, entry.eligible]), [
		[false, true, false],
		[true, false, false],
	]);
	assert.ok(latest.reason);
	assert.equal(journal.read(latest.id), undefined);
	assert.deepEqual(journal.read(older.id), pair);
});

test("replacing the native journal fences even byte-identical rows while retaining history", t => {
	const { session, changes, row, open } = fixture(t);
	const source = jsonl(row);
	fs.writeFileSync(changes, source);
	const journal = open();
	const [original] = journal.update(session).entries;
	assert.equal(original.eligible, true);
	const pair = journal.read(original.id);
	assert.ok(pair);

	const replacement = `${changes}.replacement`;
	fs.writeFileSync(replacement, source);
	fs.renameSync(replacement, changes);
	const reopened = open();
	const replaced = reopened.update(session);
	assert.equal(replaced.gap, true);
	assert.equal(replaced.pending, false);
	assert.equal(replaced.entries.length, 2);
	const [retained, newGeneration] = replaced.entries;
	assert.equal(retained.id, original.id);
	assert.notEqual(newGeneration.id, original.id);
	assert.deepEqual(replaced.entries.map(entry => [entry.latest, entry.available, entry.eligible]), [
		[false, true, false],
		[true, true, false],
	]);
	assert.deepEqual(reopened.read(retained.id), pair);
});

test("a malformed interior row creates a gap instead of admitting the later valid row", t => {
	const { session, changes, row, open } = fixture(t);
	fs.writeFileSync(changes, jsonl(row));
	const journal = open();
	const [original] = journal.update(session).entries;
	assert.equal(original.eligible, true);

	fs.appendFileSync(changes, ["not a JSON row", JSON.stringify({ ...row, at: 300 }), ""].join("\n"));
	const blocked = journal.update(session);
	assert.equal(blocked.gap, true);
	assert.deepEqual(blocked.entries.map(entry => [entry.id, entry.available, entry.eligible]), [[original.id, true, false]]);
	const reopened = open();
	const replay = reopened.update(session);
	assert.equal(replay.gap, true);
	assert.deepEqual(replay.entries, blocked.entries);
	assert.equal(reopened.read(original.id)?.before, BEFORE.text);
});

test("rejects gzip content stored under the wrong native Wyhash key", t => {
	const { session, changes, blobs, row, open } = fixture(t);
	// A valid gzip stream of the right byte length cannot pass on length alone.
	fs.writeFileSync(path.join(blobs, AFTER.key), gzipSync(BEFORE.text));
	fs.writeFileSync(changes, jsonl(row));
	const journal = open();
	const [entry] = journal.update(session).entries;
	assert.equal(entry.available, false);
	assert.equal(entry.eligible, false);
	assert.ok(entry.reason);
	assert.equal(journal.read(entry.id), undefined);
});

test("known absence and a present empty blob are distinct inspectable states", t => {
	const { target, session, changes, row, open } = fixture(t);
	fs.writeFileSync(target, EMPTY.text);
	fs.writeFileSync(changes, jsonl({ ...row, tool: "write", before: null, after: EMPTY.key }));
	const journal = open();
	const [creation] = journal.update(session).entries;
	assert.equal(creation.available, true);
	assert.equal(creation.eligible, false);
	assert.deepEqual(journal.read(creation.id), { before: null, after: "", hunks: [] });

	fs.unlinkSync(target);
	fs.appendFileSync(changes, jsonl({ ...row, at: 300, before: EMPTY.key, after: null }));
	const [, deletion] = journal.update(session).entries;
	assert.equal(deletion.latest, true);
	assert.equal(deletion.available, true);
	assert.equal(deletion.eligible, false);
	assert.deepEqual(journal.read(deletion.id), { before: "", after: null, hunks: [] });
});
