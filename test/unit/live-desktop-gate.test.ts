// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const credentials = {
	PLEXUS_API_KEY: "test-key-not-for-network-use",
	PLEXUS_API_URL: "https://example.invalid",
	PI_SLOW_MODEL: "test-model",
};

function liveDesktop(overrides: NodeJS.ProcessEnv) {
	return spawnSync(process.execPath, ["test/e2e-desktop/run.mjs", "--live"], {
		env: { ...process.env, ...credentials, ...overrides }, encoding: "utf8", timeout: 3_000,
	});
}

for (const variable of Object.keys(credentials)) {
	test(`live desktop skips before launch when ${variable} is blank`, () => {
		const result = liveDesktop({ [variable]: " " });
		assert.equal(result.status, 0, result.stderr || String(result.error));
		assert.match(result.stdout, new RegExp(`Skipping live AI desktop tests: missing ${variable}\\b`));
	});
}

test("live desktop rejects a non-HTTPS API base before launching", () => {
	const result = liveDesktop({ PLEXUS_API_URL: "http://example.invalid" });
	assert.equal(result.status, 1, result.stderr || String(result.error));
	assert.match(result.stderr, /PLEXUS_API_URL must be an HTTPS API base URL/);
});
