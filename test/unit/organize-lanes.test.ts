// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_LANES, OrganizeStore } from "../../src/shared/organize";

function openStore(t: TestContext): OrganizeStore {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-lanes-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	return new OrganizeStore(path.join(home, "organize.json"));
}

test("refuses stale deletion of the last lane without restoring defaults or clearing its assignment", t => {
	const store = openStore(t);
	assert.deepEqual(store.lanes(), DEFAULT_LANES);
	const [survivor, ...others] = store.lanes();
	const stale = new OrganizeStore(store.file);
	store.setLane(["retained"], survivor.id);
	for (const lane of others) store.deleteLane(lane.id, 0);

	assert.throws(() => stale.deleteLane(survivor.id, 1), /last lane cannot be deleted/);
	const reopened = new OrganizeStore(store.file);
	assert.deepEqual(reopened.lanes(), [survivor]);
	assert.equal(reopened.session("retained").lane, survivor.id);
});

test("deletes a lane only when its saved assignment count still matches the confirmation", t => {
	const store = openStore(t);
	const [target, other] = store.lanes();
	store.setLane(["unrelated"], other.id);
	new OrganizeStore(store.file).setLane(["assigned"], target.id);

	assert.throws(() => store.deleteLane(target.id, 0), /number of sessions assigned to this lane changed/);
	const reopened = new OrganizeStore(store.file);
	assert.deepEqual(reopened.lanes(), DEFAULT_LANES);
	assert.equal(reopened.session("assigned").lane, target.id);

	store.deleteLane(target.id, 1);
	const deleted = new OrganizeStore(store.file);
	assert.ok(!deleted.lanes().some(lane => lane.id === target.id));
	assert.equal(deleted.session("assigned").lane, undefined);
	assert.equal(deleted.session("unrelated").lane, other.id);
});
