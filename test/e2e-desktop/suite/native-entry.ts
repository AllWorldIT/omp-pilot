// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as vscode from "vscode";
import { run } from "./index";
import { env } from "./util";

const extension = createRequire(__filename)("../out/extension.js") as {
	activate(context: vscode.ExtensionContext): Promise<unknown>;
	deactivate?: () => unknown;
};

// VS Code deliberately suppresses modal dialogs under --extensionTestsPath. The disposable
// manifest loads this entry instead so the real workbench can show those dialogs normally.
export async function activate(context: vscode.ExtensionContext): Promise<unknown> {
	const api = await extension.activate(context);
	// Worktree actions can open another development window. Only the original
	// test workspace may run the suite, write its result or quit the app.
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (!folder || fs.realpathSync(folder.uri.fsPath) !== fs.realpathSync(env("OMP_E2E_WORKSPACE"))) return api;
	process.env.OMP_E2E_PILOT_LOG = path.join(context.logUri.fsPath, "OMP Pilot.log");
	setImmediate(() => void runAndQuit());
	return api;
}

export const deactivate = extension.deactivate;

async function runAndQuit(): Promise<void> {
	const editor = { name: vscode.env.appName, version: vscode.version, executable: process.execPath };
	console.log(`Running desktop editor: ${editor.name} ${editor.version} (${editor.executable})`);
	try {
		await run();
		fs.writeFileSync(env("OMP_E2E_RESULT"), JSON.stringify({ passed: true, editor }));
	} catch (error) {
		console.error(error);
		fs.writeFileSync(env("OMP_E2E_RESULT"), JSON.stringify({ passed: false, editor, error: String(error) }));
	} finally {
		await vscode.commands.executeCommand("workbench.action.quit");
	}
}
