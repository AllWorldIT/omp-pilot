// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { installRuntime } from "../../src/ext/runtime-bundle";
import { readHostVersion } from "../../src/shared/launch";

function fixture(t: { after(fn: () => void): void }): { home: string; out: string } {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-runtime-"));
	const previous = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	const out = path.join(home, "out");
	fs.mkdirSync(out);
	fs.writeFileSync(path.join(out, "host.js"), ["// host one", ""].join("\n"));
	fs.writeFileSync(path.join(out, "server.js"), ["// server one", ""].join("\n"));
	fs.writeFileSync(path.join(out, "omp-policy.mjs"), ["// policy one", ""].join("\n"));
	fs.writeFileSync(path.join(out, "mcp.js"), ["// bridge one", ""].join("\n"));
	return { home, out };
}

if (isMainThread) {
	test("changed host or scheduler bytes publish new paths without changing earlier runtimes", t => {
		const { out } = fixture(t);
		const first = installRuntime(out, "0.1.0");
		assert.equal(installRuntime(out, "0.1.0"), first);
		assert.equal(readHostVersion(path.join(first, "host.js")), "0.1.0");
		fs.writeFileSync(path.join(out, "host.js"), ["// host two", ""].join("\n"));
		const changedHost = installRuntime(out, "0.1.0");
		assert.notEqual(changedHost, first);
		fs.writeFileSync(path.join(out, "server.js"), ["// server two", ""].join("\n"));
		const changedServer = installRuntime(out, "0.1.0");
		assert.notEqual(changedServer, changedHost);
		assert.notEqual(changedServer, first);
		fs.writeFileSync(path.join(out, "omp-policy.mjs"), ["// policy two", ""].join("\n"));
		const changedPolicy = installRuntime(out, "0.1.0");
		assert.notEqual(changedPolicy, changedServer);
		assert.equal(fs.readFileSync(path.join(first, "omp-policy.mjs"), "utf8"), ["// policy one", ""].join("\n"));
		fs.writeFileSync(path.join(out, "mcp.js"), ["// bridge two", ""].join("\n"));
		const changedBridge = installRuntime(out, "0.1.0");
		assert.notEqual(changedBridge, changedPolicy);
		assert.equal(fs.readFileSync(path.join(first, "mcp.js"), "utf8"), ["// bridge one", ""].join("\n"));
		assert.notEqual(installRuntime(out, "0.2.0"), changedServer);
		assert.equal(fs.readFileSync(path.join(first, "host.js"), "utf8"), ["// host one", ""].join("\n"));
		assert.equal(fs.readFileSync(path.join(first, "server.js"), "utf8"), ["// server one", ""].join("\n"));
		assert.equal(fs.readFileSync(path.join(changedHost, "server.js"), "utf8"), ["// server one", ""].join("\n"));
	});

	test("file boundaries distinguish otherwise identical concatenated bundle bytes", t => {
		const { out } = fixture(t);
		fs.writeFileSync(path.join(out, "host.js"), ["ab"].join("\n"));
		fs.writeFileSync(path.join(out, "server.js"), ["c"].join("\n"));
		const first = installRuntime(out, "0.1.0");
		fs.writeFileSync(path.join(out, "host.js"), ["a"].join("\n"));
		fs.writeFileSync(path.join(out, "server.js"), ["bc"].join("\n"));
		assert.notEqual(installRuntime(out, "0.1.0"), first);
	});

	test("a conflicting published runtime fails without repairing or deleting live files", t => {
		const { out } = fixture(t);
		const installed = installRuntime(out, "0.1.0");
		const changed = ["// externally modified live runtime", ""].join("\n");
		fs.writeFileSync(path.join(installed, "server.js"), changed);
		assert.throws(() => installRuntime(out, "0.1.0"));
		assert.equal(fs.readFileSync(path.join(installed, "server.js"), "utf8"), changed);
		assert.equal(fs.readFileSync(path.join(installed, "host.js"), "utf8"), ["// host one", ""].join("\n"));
		assert.deepEqual(fs.readdirSync(path.dirname(installed)), [path.basename(installed)]);
	});

	test("parallel installers converge on one complete immutable runtime", async t => {
		const { home, out } = fixture(t);
		// Larger bundles keep the real publication operations overlapping without filesystem mocks.
		fs.writeFileSync(path.join(out, "host.js"), ["// host", "//" + "h".repeat(1024 * 1024), ""].join("\n"));
		fs.writeFileSync(path.join(out, "server.js"), ["// server", "//" + "s".repeat(1024 * 1024), ""].join("\n"));
		const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
		const workers = Array.from({ length: 4 }, () => new Worker(new URL(import.meta.url), { workerData: { out, barrier } }));
		t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); });
		await Promise.all(workers.map(worker => once(worker, "message")));
		const results = Promise.all(workers.map(async worker => {
			const [dir] = await once(worker, "message");
			assert.equal(typeof dir, "string");
			return dir as string;
		}));
		Atomics.store(new Int32Array(barrier), 0, 1);
		Atomics.notify(new Int32Array(barrier), 0);
		const dirs = await results;
		assert.equal(new Set(dirs).size, 1);
		assert.deepEqual(fs.readdirSync(path.join(home, "runtime")), [path.basename(dirs[0])]);
		for (const file of ["host.js", "server.js", "omp-policy.mjs"]) {
			assert.deepEqual(fs.readFileSync(path.join(dirs[0], file)), fs.readFileSync(path.join(out, file)));
		}
		assert.equal(readHostVersion(path.join(dirs[0], "host.js")), "0.1.0");
	});
} else {
	const { out, barrier } = workerData as { out: string; barrier: SharedArrayBuffer };
	parentPort?.postMessage("ready");
	Atomics.wait(new Int32Array(barrier), 0, 0);
	parentPort?.postMessage(installRuntime(out, "0.1.0"));
}
