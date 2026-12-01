// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { LAUNCHD_LABEL, SYSTEMD_UNIT, serviceKind, serviceServesHome, serviceUnitPaths, serviceUnitText } from "../../src/shared/server-client";
import { serviceState } from "../../src/shared/server-status";

const env = (home?: string): string[] => ["ELECTRON_RUN_AS_NODE=1", ...(home ? [`OMP_PILOT_HOME=${home}`] : []), "PATH=/usr/bin"];

for (const kind of ["systemd", "launchd"] as const) {
	test(`an installed ${kind} service is started only for the state folder it serves`, () => {
		const defaultUnit = serviceUnitText(kind, "/usr/bin/node", "/x/server.js", env());
		const tempUnit = serviceUnitText(kind, "/usr/bin/node", "/x/server.js", env("/tmp/omp a&b"));
		assert.ok(serviceServesHome(defaultUnit, kind, undefined), "default folder, default unit");
		assert.ok(!serviceServesHome(defaultUnit, kind, "/tmp/omp a&b"), "a temp folder (tests) must not start the user's service");
		assert.ok(serviceServesHome(tempUnit, kind, "/tmp/omp a&b"));
		assert.ok(!serviceServesHome(tempUnit, kind, undefined), "the default folder must not start a temp-folder service");
		assert.ok(!serviceServesHome(tempUnit, kind, "/tmp/omp a"), "no prefix matches");
	});
}

test("service units use the Pilot namespace", () => {
	assert.equal(SYSTEMD_UNIT, "omp-pilot.service");
	assert.equal(LAUNCHD_LABEL, "dev.omp.pilot-server");
	const files = serviceUnitPaths("/home/pilot");
	assert.equal(path.basename(files.systemd), SYSTEMD_UNIT);
	assert.equal(path.basename(files.launchd), `${LAUNCHD_LABEL}.plist`);
});

test("service health reports an absent opt-in service and broken installed executable", { skip: !serviceKind() }, t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-service-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const kind = serviceKind();
	assert.ok(kind);
	assert.deepEqual(serviceState(home, {}), { kind, installed: false });
	const file = serviceUnitPaths(home)[kind];
	const missingNode = path.join(home, "missing-node");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, serviceUnitText(kind, missingNode, process.execPath, env()));
	const health = serviceState(home, {});
	assert.equal(health.installed, true);
	assert.equal(health.home, path.join(home, ".omp", "pilot"));
	assert.equal(health.servesThisHome, true);
	assert.equal(health.node, missingNode);
	assert.equal(health.nodeExists, false);
	assert.equal(health.scriptExists, true);
});
