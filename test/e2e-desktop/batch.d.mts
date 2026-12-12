// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

interface BatchReceipt {
	product: string;
	batch: string;
	passed: boolean;
	selected: number;
	editor?: { name: string; version: string; executable: string };
	error?: string;
	teardownError?: string;
}

export function runDesktopBatch(options: {
	root: string;
	repo: string;
	installed: string;
	executable: string;
	product: string;
	mode: string;
	batch: string;
	display: { env: NodeJS.ProcessEnv; headless: boolean; wayland: boolean };
	env: NodeJS.ProcessEnv;
	liveModel?: { id: string; selector: string; baseUrl: string };
	timeoutMs: number;
	signal: AbortSignal;
}): Promise<BatchReceipt>;

export function finishBatchFiles(root: string, artifacts: string | undefined, receipt: BatchReceipt, failed?: boolean): void;
