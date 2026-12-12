// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { parseArgs } from "node:util";

const files = {
	default: {
		sessions: ["welcome.test", "session.test"],
		"native-ui": ["native-menus.test", "native-context.test", "native-queue.test"],
		worktrees: ["native-worktree.test"],
		chat: ["webview-workflows.test", "composer-streaming.test"],
	},
	live: { live: ["welcome.test", "live-model.test"] },
	perf: { perf: ["history-benchmark.test", "composer-benchmark.test"] },
};

export function desktopTestFiles(mode, batch) {
	if (!Object.hasOwn(files, mode)) throw new Error(`Invalid desktop suite: ${mode}`);
	const batches = files[mode];
	if (!Object.hasOwn(batches, batch)) {
		const choice = batch ? `Invalid desktop batch "${batch}"` : "Missing desktop batch";
		throw new Error(`${choice} for suite "${mode}"; choose ${Object.keys(batches).join(", ")}`);
	}
	return batches[batch];
}

export function configureDesktopRun(args, inheritedEnv) {
	const { values, tokens } = parseArgs({
		args,
		tokens: true,
		options: {
			editor: { type: "string", default: "vscode" },
			batch: { type: "string" },
			live: { type: "boolean" },
			perf: { type: "boolean" },
			watch: { type: "boolean" },
			interactive: { type: "boolean" },
		},
	});
	const seen = new Set();
	for (const token of tokens) {
		if (token.kind !== "option") continue;
		if (seen.has(token.name)) throw new Error(`Duplicate option ${token.rawName}`);
		seen.add(token.name);
	}
	const { editor, batch, live, perf, watch, interactive } = values;
	if (live && perf) throw new Error("Choose either --live or --perf, not both");
	if (editor !== "vscode" && editor !== "vscodium" && editor !== "both") {
		throw new Error(`Invalid --editor value "${editor}"; choose vscode, vscodium, or both`);
	}
	const physicalDisplay = interactive || inheritedEnv.USE_HEADLESS_TESTS === "no";
	if (watch && physicalDisplay) throw new Error("--watch cannot be combined with --interactive or USE_HEADLESS_TESTS=no");
	const mode = live ? "live" : perf ? "perf" : "default";
	if (batch !== undefined) desktopTestFiles(mode, batch);
	const batches = batch === undefined ? Object.keys(files[mode]) : [batch];
	const editors = editor === "both" ? ["vscode", "vscodium"] : [editor];
	const displayMode = watch ? "watch" : physicalDisplay ? "interactive" : "isolated";
	const env = { OMP_E2E_SUITE: mode, OMP_E2E_GREP: inheritedEnv.OMP_E2E_GREP };
	if (perf) {
		const rows = Number(inheritedEnv.OMP_E2E_HISTORY_ROWS ?? 100_000);
		if (!Number.isSafeInteger(rows) || rows < 1) throw new Error("OMP_E2E_HISTORY_ROWS must be a positive safe integer");
		env.OMP_E2E_BENCHMARK_ROWS = String(rows);
	}
	return { mode, env, editors, batches, displayMode };
}
