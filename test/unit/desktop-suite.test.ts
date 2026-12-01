// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { configureDesktopRun, desktopTestFiles } from "../e2e-desktop/suite-config.mjs";

const inheritedEnv = {
	OMP_E2E_SUITE: "perf",
	OMP_E2E_LIVE: "1",
	OMP_E2E_PERF: "1",
	OMP_E2E_BENCHMARK_ROWS: "99999",
	OMP_E2E_HISTORY_ROWS: "1200",
	OMP_E2E_GREP: "benchmark|streaming",
};

for (const [args, expectedFiles, benchmarkRows] of [
	[[], ["welcome.test", "session.test", "native-menus.test", "native-context.test", "native-queue.test", "native-worktree.test", "webview-workflows.test", "composer-streaming.test"], undefined],
	[["--live"], ["welcome.test", "live-model.test"], undefined],
	[["--perf"], ["history-benchmark.test", "composer-benchmark.test"], "1200"],
] as const) {
	test(`desktop suite registration follows ${args[0] ?? "the default command"}, not inherited benchmark settings`, () => {
		const { mode, env } = configureDesktopRun(args, inheritedEnv);
		assert.deepEqual(desktopTestFiles(mode), expectedFiles, "files bundled by the launcher");
		assert.deepEqual(desktopTestFiles(env.OMP_E2E_SUITE), expectedFiles, "files registered by the extension host");
		assert.equal(env.OMP_E2E_BENCHMARK_ROWS, benchmarkRows);
		assert.equal(env.OMP_E2E_PERF, undefined);
		assert.equal(env.OMP_E2E_LIVE, undefined);
		assert.equal(env.OMP_E2E_GREP, inheritedEnv.OMP_E2E_GREP);
	});
}

test("a stale benchmark row count cannot override the perf default", () => {
	const { env } = configureDesktopRun(["--perf"], { OMP_E2E_BENCHMARK_ROWS: "1" });
	assert.equal(env.OMP_E2E_BENCHMARK_ROWS, "100000");
});
