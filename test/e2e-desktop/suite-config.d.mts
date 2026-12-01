// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

type DesktopSuite = "default" | "live" | "perf";

export function desktopTestFiles(mode: string | undefined): readonly string[];
export function configureDesktopRun(args: readonly string[], inheritedEnv: NodeJS.ProcessEnv): { mode: DesktopSuite; env: NodeJS.ProcessEnv };
