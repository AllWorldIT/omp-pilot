// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

/** Reload only after the development builder publishes a complete bundle generation. */
export function registerDevReload(context: vscode.ExtensionContext): void {
	if (context.extensionMode !== vscode.ExtensionMode.Development || process.env.OMP_PILOT_DEV_RELOAD !== "1") return;

	const outDir = vscode.Uri.joinPath(context.extensionUri, "out").fsPath;
	const tokenFile = path.join(outDir, "dev-build.json");
	let generation: string | undefined;
	let watcher: fs.FSWatcher | undefined;
	let timer: NodeJS.Timeout | undefined;
	let disposed = false;
	let reloadPending = false;
	const subscription = {
		dispose(): void {
			disposed = true;
			clearTimeout(timer);
			timer = undefined;
			watcher?.close();
			watcher = undefined;
		},
	};
	context.subscriptions.push(subscription);

	function report(action: string, error: unknown): void {
		if (disposed) return;
		void vscode.window.showErrorMessage(`OMP Pilot development reload: could not ${action}: ${error instanceof Error ? error.message : String(error)}`);
	}

	function readGeneration(): string {
		const token: unknown = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
		if (!token || typeof token !== "object" || !("generation" in token) || typeof token.generation !== "string" || !token.generation.trim()) {
			throw new Error(`${tokenFile} must contain a non-empty generation string.`);
		}
		return token.generation;
	}

	async function reload(): Promise<void> {
		if (disposed || reloadPending) return;
		let next: string;
		try {
			next = readGeneration();
		} catch (error) {
			report(`read ${tokenFile}`, error);
			return;
		}
		if (next === generation) return;
		generation = next;
		reloadPending = true;
		try {
			await vscode.commands.executeCommand("workbench.action.reloadWindow");
		} catch (error) {
			reloadPending = false;
			report("reload the window", error);
		}
	}

	try {
		// Watch the directory: the builder atomically replaces the token's inode.
		watcher = fs.watch(outDir, (_event, filename) => {
			if (disposed || reloadPending || (filename !== null && filename !== "dev-build.json")) return;
			clearTimeout(timer);
			timer = setTimeout(() => {
				timer = undefined;
				void reload();
			}, 100);
		});
		watcher.on("error", error => {
			report(`watch ${outDir}`, error);
			subscription.dispose();
		});
	} catch (error) {
		report(`watch ${outDir}`, error);
		subscription.dispose();
		return;
	}

	// Capture the already-built generation synchronously before any watcher callbacks.
	// Otherwise every activation would reload itself on the existing token.
	try {
		generation = readGeneration();
	} catch (error) {
		// The first successful watch build may not have published a token yet.
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) report(`read ${tokenFile}`, error);
	}
}
