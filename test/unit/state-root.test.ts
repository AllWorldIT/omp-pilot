// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { stateRoot } from "../../src/shared/protocol";

const ABSOLUTE_ROOT_REQUIRED = /OMP_PILOT_HOME[^\r\n]*\babsolute\b/i;

function isolateHome(t: TestContext): string {
	const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-root-"));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMP_PILOT_HOME: process.env.OMP_PILOT_HOME };
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(sandbox, { recursive: true, force: true });
	});
	process.env.HOME = process.env.USERPROFILE = path.join(sandbox, "home");
	return sandbox;
}

test("state root defaults to .omp/pilot under the user's home", t => {
	const sandbox = isolateHome(t);
	delete process.env.OMP_PILOT_HOME;
	assert.equal(stateRoot(), path.join(sandbox, "home", ".omp", "pilot"));
});

test("state root honors an absolute override outside the user's home", t => {
	const sandbox = isolateHome(t);
	const root = path.join(sandbox, "chosen-state");
	process.env.OMP_PILOT_HOME = root;
	assert.equal(stateRoot(), root);
});

test("state root rejects a relative override and tells the user to use an absolute path", t => {
	isolateHome(t);
	process.env.OMP_PILOT_HOME = path.join("chosen-state", "pilot");
	assert.throws(stateRoot, ABSOLUTE_ROOT_REQUIRED);
});

test("state root rejects Windows overrides that depend on the current drive", { skip: process.platform !== "win32" }, t => {
	isolateHome(t);
	for (const override of ["C:chosen-state", "\\chosen-state", "/chosen-state"]) {
		process.env.OMP_PILOT_HOME = override;
		assert.throws(stateRoot, ABSOLUTE_ROOT_REQUIRED, override);
	}
});

test("state root accepts a fully qualified Windows network path", { skip: process.platform !== "win32" }, t => {
	isolateHome(t);
	const root = "\\\\pilot-host\\share\\chosen-state";
	process.env.OMP_PILOT_HOME = root;
	assert.equal(stateRoot(), root);
});
