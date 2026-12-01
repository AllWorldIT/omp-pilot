// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Direct local session handoff: vscode://allworldit.omp-pilot/open?session=<id>.
import * as vscode from "vscode";
import { isSessionId } from "../shared/vscode-open";
import type { OmpApi } from "./api";

export function registerVscodeOpen(api: OmpApi): void {
	const open = (id: string) => api.openPanel(id)?.focusComposer();
	api.context.subscriptions.push(
		vscode.window.registerUriHandler({
			handleUri(uri) {
				if (uri.path !== "/open") return;
				const query = new URLSearchParams(uri.query).get("session")?.trim() ?? "";
				if (!isSessionId(query)) {
					void vscode.window.showWarningMessage("That OMP Pilot link names no valid session id.");
					return;
				}
				const all = api.sessions.all();
				const prefixed = query.length >= 4 ? all.filter(m => m.id.startsWith(query)) : [];
				const meta = all.find(m => m.id === query) ?? (prefixed.length === 1 ? prefixed[0] : undefined);
				if (!meta) {
					const here = vscode.env.remoteName ? "the machine this window is connected to" : "this computer";
					void vscode.window.showWarningMessage(`No omp session ${query} on ${here}: it runs on another machine. Open it from a VS Code window connected there.`);
					return;
				}
				open(meta.id);
			},
		}),
	);
}
