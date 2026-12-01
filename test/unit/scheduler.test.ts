// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Global concurrency slots (src/shared/scheduler.ts) in a temp OMP_PILOT_HOME.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { listLeases, listWaiting, readScheduler, tryAcquireSlot, writeScheduler } from "../../src/shared/scheduler";

test("waiters are served first come, first served, even when the wall clock stepped back between arrivals", t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-slots-"));
	const prev = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (prev === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = prev;
		fs.rmSync(home, { recursive: true, force: true });
	});
	writeScheduler({ maxConcurrent: 1 });
	assert.deepEqual(tryAcquireSlot("running", "t0"), { acquired: true });
	// Mocked near the real clock: lease liveness compares against boot time, which a 1970 "now" would break.
	const base = Date.now();
	let now = base;
	t.mock.method(Date, "now", () => now);
	assert.deepEqual(tryAcquireSlot("first", "t1"), { acquired: false, position: 1, since: base });
	// The clock steps back (WSL2 does, ~3 s at a time): the later arrival still queues behind.
	now = base - 3000;
	assert.deepEqual(tryAcquireSlot("second", "t2"), { acquired: false, position: 2, since: base - 3000 });
	assert.deepEqual(tryAcquireSlot("first", "t1"), { acquired: false, position: 1, since: base });
	assert.deepEqual(listWaiting().map(w => w.sessionId), ["first", "second"]);
});

test("missing scheduler config defaults normally; corrupt, invalid, and unreadable config cannot acquire a slot", t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-slots-errors-"));
	const previous = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	assert.deepEqual(readScheduler(), { maxConcurrent: 0 });
	const file = path.join(home, "scheduler.json");
	for (const contents of ["{broken", "null", JSON.stringify({ maxConcurrent: "unlimited" }), JSON.stringify({ maxConcurrent: 1, paused: "yes" })]) {
		fs.writeFileSync(file, contents);
		assert.throws(() => tryAcquireSlot("blocked", "task"), /Cannot read scheduler configuration.*Queued work is paused/);
		assert.equal(listLeases().length, 0);
	}
	fs.unlinkSync(file);
	fs.mkdirSync(file);
	assert.throws(() => tryAcquireSlot("blocked", "task"), /Cannot read scheduler configuration/);
	assert.equal(listLeases().length, 0);
});

test("unreadable lease directories and malformed lease identities never become free capacity", t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-lease-errors-"));
	const previous = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	writeScheduler({ maxConcurrent: 1 });
	const slots = path.join(home, "slots");
	fs.writeFileSync(slots, ["not a directory"].join("\n"));
	assert.throws(() => listLeases(), /Cannot inspect scheduler leases.*Repair scheduler storage/);
	fs.unlinkSync(slots);
	fs.mkdirSync(slots);
	const lease = path.join(slots, "existing.json");
	for (const contents of ["{broken", JSON.stringify({ pid: "unknown" }), JSON.stringify({ pid: 0 })]) {
		fs.writeFileSync(lease, contents);
		assert.throws(() => tryAcquireSlot("new", "task"), /Cannot inspect scheduler lease.*Repair scheduler storage/);
		assert.equal(fs.readFileSync(lease, "utf8"), contents, "unknown lease remains available for repair, not deleted as stale");
		assert.equal(fs.existsSync(path.join(slots, "new.json")), false);
	}
	fs.unlinkSync(lease);
	fs.mkdirSync(lease);
	assert.throws(() => tryAcquireSlot("new", "task"), /Cannot inspect scheduler lease/);
	assert.equal(fs.statSync(lease).isDirectory(), true);
});
