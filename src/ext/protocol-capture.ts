// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as vscode from "vscode";

/** Window-scoped OMP tracing follows the native Output channel log level. */
export class ProtocolCapture implements vscode.Disposable {
	private readonly levelSubscription: vscode.Disposable;
	private generation = 0;
	private armedOwner: string | undefined;

	constructor(private readonly log: vscode.LogOutputChannel, readonly windowClientName: string) {
		if (log.logLevel === vscode.LogLevel.Trace) this.armedOwner = `${windowClientName}/${++this.generation}`;
		this.levelSubscription = log.onDidChangeLogLevel(level => {
			const enabled = level === vscode.LogLevel.Trace;
			if (enabled === (this.armedOwner !== undefined)) return;
			this.armedOwner = enabled ? `${windowClientName}/${++this.generation}` : undefined;
		});
	}

	/** Distinguishes startup frames from previous Trace periods in the same window. */
	get owner(): string | undefined {
		return this.log.logLevel === vscode.LogLevel.Trace ? this.armedOwner : undefined;
	}

	dispose(): void {
		this.levelSubscription.dispose();
	}
}
