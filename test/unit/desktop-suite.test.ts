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

for (const [args, expectedBatches, benchmarkRows] of [
	[[], {
		sessions: ["welcome.test", "session.test"],
		"native-ui": ["native-menus.test", "native-context.test", "native-queue.test"],
		worktrees: ["native-worktree.test"],
		chat: ["webview-workflows.test", "composer-streaming.test"],
	}, undefined],
	[["--live"], { live: ["welcome.test", "live-model.test"] }, undefined],
	[["--perf"], { perf: ["history-benchmark.test", "composer-benchmark.test"] }, "1200"],
] as const) {
	test(`desktop suite registration follows ${args[0] ?? "the default command"}, not inherited benchmark settings`, () => {
		const { mode, env, batches } = configureDesktopRun(args, inheritedEnv);
		assert.deepEqual(batches, Object.keys(expectedBatches));
		for (const [batch, expectedFiles] of Object.entries(expectedBatches)) {
			assert.deepEqual(desktopTestFiles(mode, batch), expectedFiles, "files bundled by the launcher");
			assert.deepEqual(desktopTestFiles(env.OMP_E2E_SUITE, batch), expectedFiles, "files registered by the extension host");
		}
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

test("a batch selector narrows the run and both products retain their order", () => {
	const { editors, batches, displayMode } = configureDesktopRun(["--batch", "chat", "--editor", "both", "--watch"], {});
	assert.deepEqual(editors, ["vscode", "vscodium"]);
	assert.deepEqual(batches, ["chat"]);
	assert.equal(displayMode, "watch");
});

test("desktop runs default to isolated VS Code without inheriting product or batch selectors", () => {
	const { editors, batches, displayMode } = configureDesktopRun([], {
		OMP_E2E_EDITOR: "vscodium",
		OMP_E2E_BATCH: "worktrees",
		USE_HEADLESS_TESTS: "yes",
	});
	assert.deepEqual(editors, ["vscode"]);
	assert.deepEqual(batches, ["sessions", "native-ui", "worktrees", "chat"]);
	assert.equal(displayMode, "isolated");
});

test("only an explicit flag or the legacy opt-out requests the physical display", () => {
	const selected = configureDesktopRun(["--editor", "vscodium", "--interactive"], { USE_HEADLESS_TESTS: "yes" });
	assert.deepEqual(selected.editors, ["vscodium"]);
	assert.equal(selected.displayMode, "interactive");
	assert.equal(configureDesktopRun([], { USE_HEADLESS_TESTS: "no" }).displayMode, "interactive");
	assert.throws(() => configureDesktopRun(["--watch"], { USE_HEADLESS_TESTS: "no" }), /--watch.*USE_HEADLESS_TESTS=no/);
});

test("desktop argument errors do not fall back to another selection", () => {
	for (const [args, message] of [
		[["--batch"], /--batch.*argument missing/],
		[["--batch="], /Missing desktop batch/],
		[["--batch", "ui"], /Invalid desktop batch "ui"/],
		[["--batch", "sessions", "--batch", "chat"], /Duplicate option --batch/],
		[["--editor", "--watch"], /--editor.*argument is ambiguous/],
		[["--editor", "codium"], /Invalid --editor value "codium"/],
		[["--live", "--perf"], /Choose either --live or --perf/],
		[["--watch", "--interactive"], /--watch.*--interactive/],
		[["--unknown"], /Unknown option '--unknown'/],
		[["chat"], /does not take positional arguments/],
	] as const) {
		assert.throws(() => configureDesktopRun(args, {}), message, args.join(" "));
	}
});

test("extension-host registration requires a real suite and an explicit batch in that suite", () => {
	assert.throws(() => desktopTestFiles(undefined, "sessions"), /Invalid desktop suite/);
	assert.throws(() => desktopTestFiles("default", undefined), /Missing desktop batch/);
	assert.throws(() => desktopTestFiles("default", "constructor"), /Invalid desktop batch/);
	assert.throws(() => desktopTestFiles("default", "perf"), /Invalid desktop batch/);
});

test("perf history rows must be positive safe integers", () => {
	for (const rows of ["0", "1.5", "9007199254740992"]) {
		assert.throws(() => configureDesktopRun(["--perf"], { OMP_E2E_HISTORY_ROWS: rows }), /positive safe integer/);
	}
});
