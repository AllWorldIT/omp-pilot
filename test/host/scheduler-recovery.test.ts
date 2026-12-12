// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ServerClient } from "../../src/shared/server-client";
import type { SessionMeta, TaskQueue } from "../../src/shared/protocol";
import { until } from "./harness";
import { fixtureProcessEnv } from "../fixture-env.mjs";

test("scheduler remains available after queue recovery becomes unreadable during a sessions subscription", async t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-scheduler-publication-"));
	const previous = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	const directory = path.join(home, "sessions", "broken");
	fs.mkdirSync(directory, { recursive: true });
	const now = Date.now();
	const meta: SessionMeta = { id: "broken", title: "recoverable", cwd: home, status: "stopped", socket: "", pid: 0, createdAt: now, updatedAt: now, changedFiles: 0 };
	const queue: TaskQueue = { autoRun: false, tasks: [{ id: "pending", title: "pending work", status: "pending", createdAt: now, subtasks: [] }] };
	fs.writeFileSync(path.join(directory, "meta.json"), JSON.stringify(meta));
	fs.writeFileSync(path.join(directory, "queue.json"), JSON.stringify(queue));
	const server = spawn(process.execPath, [process.env.OMP_TEST_SERVER_JS ?? ""], { env: fixtureProcessEnv(home, { OMP_PILOT_HOME: home }), stdio: "ignore" });
	let client: ServerClient | undefined;
	t.after(async () => {
		client?.close();
		server.kill("SIGTERM");
		await until(() => server.exitCode !== null, "server exit", 5000).catch(() => { server.kill("SIGKILL"); });
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	for (let attempt = 0; attempt < 100 && !client; attempt++) {
		client = await ServerClient.connect();
		if (!client) await sleep(20);
	}
	assert.ok(client);
	let published = false;
	let unavailable = "";
	await client.subscribe({ topic: "sessions" }, event => {
		if (event.event === "sessions") published = true;
		if (event.event === "end") unavailable = event.reason;
	});
	await until(() => published, "initial session list");
	fs.writeFileSync(path.join(directory, "queue.json.running"), ["{broken"].join("\n"));
	await until(() => unavailable || undefined, "actionable subscription failure", 10000);
	assert.match(unavailable, /Session queues unavailable.*Repair the running-task marker/);
	await assert.rejects(client.request("list", {}), /Repair the running-task marker/);
	fs.unlinkSync(path.join(directory, "queue.json.running"));
	assert.equal((await client.request("list", {}))[0].meta.id, "broken");
	published = false;
	await client.subscribe({ topic: "sessions" }, event => { if (event.event === "sessions") published = true; });
	await until(() => published, "publication recovers");
	assert.equal(server.exitCode, null);
});
