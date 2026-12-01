// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { filterSessions } from "../../src/shared/list-filter";
import type { SessionInfo } from "../../src/shared/server-protocol";

test("filterSessions: project, folder, group, tags and state", () => {
	const info = (id: string, cwd: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
		meta: { id, cwd, title: id, status: "idle", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 },
		column: "idle",
		state: "idle",
		queue: { pending: 0, running: 0, done: 0, total: 0, autoRun: false },
		priority: "normal",
		order: 0,
		...extra,
	});
	const all = [info("a", "/w/app"), info("b", "/w/app/sub", { group: "Ops", tags: ["x", "y"] }), info("c", "/w/other", { column: "input", meta: { id: "c", cwd: "/w/other", title: "c", status: "waiting", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 } })];
	const ids = (f: Parameters<typeof filterSessions>[1]) => filterSessions(all, f).map(i => i.meta.id);
	assert.deepEqual(ids({}), ["a", "b", "c"]);
	assert.deepEqual(ids({ project: "app" }), ["a"]);
	assert.deepEqual(ids({ cwd: "/w/app" }), ["a", "b"]);
	assert.deepEqual(ids({ group: "ops" }), ["b"]);
	assert.deepEqual(ids({ tags: ["x", "y"] }), ["b"]);
	assert.deepEqual(ids({ tags: ["x", "z"] }), []);
	assert.deepEqual(ids({ state: "needs_input" }), ["c"]);
	assert.deepEqual(ids({ state: "input" }), ["c"]);
});

test("filterSessions: a state name matches the state only; --project matches the project root too", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-filter-"));
	try {
		fs.mkdirSync(path.join(root, "app", ".git"), { recursive: true });
		fs.mkdirSync(path.join(root, "app", "pkg"));
		const stopped = (id: string, state: SessionInfo["state"], cwd = path.join(root, "app", "pkg")): SessionInfo => ({
			meta: { id, cwd, title: id, status: "stopped", pid: 0, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 },
			column: "stopped",
			state,
			queue: { pending: 1, running: 0, done: 0, total: 1, autoRun: false, ...(state === "scheduled" ? { startAt: Date.now() + 3_600_000 } : {}), ...(state === "interrupted" ? { interrupted: 1 } : {}) },
			priority: "normal",
			order: 0,
		});
		const all = [stopped("done", "stopped"), stopped("later", "scheduled"), stopped("cut", "interrupted"), stopped("there", "stopped", root)];
		const ids = (f: Parameters<typeof filterSessions>[1]) => filterSessions(all, f).map(i => i.meta.id);
		assert.deepEqual(ids({ state: "stopped" }), ["done", "there"], "scheduled and interrupted sessions are stopped by status only");
		assert.deepEqual(ids({ state: "scheduled" }), ["later"]);
		assert.deepEqual(ids({ state: "interrupted" }), ["cut"]);
		assert.deepEqual(ids({ project: "app" }), ["done", "later", "cut"], "pkg's project root is app");
		assert.deepEqual(ids({ project: path.join(root, "app") }), ["done", "later", "cut"]);
		assert.deepEqual(ids({ project: "pkg" }), ["done", "later", "cut"]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
