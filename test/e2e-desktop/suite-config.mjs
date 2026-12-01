// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

const files = {
	default: ["welcome.test", "session.test", "native-menus.test", "native-context.test", "native-queue.test", "native-worktree.test", "webview-workflows.test", "composer-streaming.test"],
	live: ["welcome.test", "live-model.test"],
	perf: ["history-benchmark.test", "composer-benchmark.test"],
};

export function desktopTestFiles(mode) {
	switch (mode) {
		case "default":
		case "live":
		case "perf": return files[mode];
		default: throw new Error(`Invalid desktop suite: ${mode}`);
	}
}

export function configureDesktopRun(args, inheritedEnv) {
	const live = args.includes("--live");
	const perf = args.includes("--perf");
	if (live && perf) throw new Error("Choose either --live or --perf, not both");
	const mode = live ? "live" : perf ? "perf" : "default";
	const env = { ...inheritedEnv, OMP_E2E_SUITE: mode };
	delete env.OMP_E2E_LIVE;
	delete env.OMP_E2E_PERF;
	delete env.OMP_E2E_BENCHMARK_ROWS;
	if (perf) {
		const rows = Number(env.OMP_E2E_HISTORY_ROWS ?? 100_000);
		if (!Number.isSafeInteger(rows) || rows < 1) throw new Error("OMP_E2E_HISTORY_ROWS must be a positive safe integer");
		env.OMP_E2E_BENCHMARK_ROWS = String(rows);
	}
	return { mode, env };
}
