// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export function resolveDesktopEditor(product: "vscode" | "vscodium", options: {
	repo: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}): Promise<string>;
