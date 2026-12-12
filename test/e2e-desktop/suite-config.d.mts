// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

type DesktopSuite = "default" | "live" | "perf";
type DesktopEditor = "vscode" | "vscodium";
type DesktopDisplayMode = "isolated" | "watch" | "interactive";

export function desktopTestFiles(mode: string | undefined, batch: string | undefined): readonly string[];
export function configureDesktopRun(args: readonly string[], inheritedEnv: NodeJS.ProcessEnv): {
	mode: DesktopSuite;
	env: NodeJS.ProcessEnv;
	editors: DesktopEditor[];
	batches: string[];
	displayMode: DesktopDisplayMode;
};
