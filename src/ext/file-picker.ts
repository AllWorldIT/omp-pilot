// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as path from "node:path";
import * as vscode from "vscode";

type FileItem = vscode.QuickPickItem & { uri?: vscode.Uri };
const FILE_LIMIT = 500;
const SEARCH_DELAY_MS = 120;

function searchPattern(query: string): string {
	if (!query) return "**/*";
	const parts = query.split("/").filter(Boolean).map(part => part.replace(/[{}\[\]*?!]/g, "").replace(/[A-Za-z]/g, ch => `[${ch.toLowerCase()}${ch.toUpperCase()}]`));
	if (!parts.length) return "**/*";
	const match = `**/*${parts.join("*/**/*")}*`;
	return query.endsWith("/") ? `${match}/**` : `{${match},${match}/**}`;
}

function searchExclude(root: vscode.Uri): string {
	const files = vscode.workspace.getConfiguration("files", root).get<Record<string, boolean | object>>("exclude", {});
	const search = vscode.workspace.getConfiguration("search", root).get<Record<string, boolean>>("exclude", {});
	const settings = { ...files, ...search };
	const patterns = ["**/{node_modules,.git,dist,out,build,__pycache__,.venv}/**", ...Object.keys(settings).filter(pattern => settings[pattern] === true)];
	return `{${patterns.join(",")}}`;
}

export async function pickSessionFiles(cwd: string | undefined, token: vscode.CancellationToken, single: boolean): Promise<readonly vscode.Uri[] | undefined> {
	if (token.isCancellationRequested) return;
	const root = cwd ? vscode.Uri.file(cwd) : undefined;
	const exclude = root && searchExclude(root);
	const browse: FileItem = { label: "Browse…", description: "Choose files outside this session", alwaysShow: true };
	const pick = vscode.window.createQuickPick<FileItem>();
	pick.placeholder = "Search files to attach";
	pick.matchOnDescription = true;
	pick.items = [browse];
	const choice = Promise.withResolvers<FileItem | undefined>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let search: vscode.CancellationTokenSource | undefined;
	let initial: FileItem[] | undefined;
	let truncated = false;

	function cancelSearch(): void {
		clearTimeout(timer);
		search?.cancel();
		search = undefined;
	}

	function refine(): void {
		if (!initial || !truncated) return;
		const value = pick.value.trim();
		cancelSearch();
		if (!value) {
			pick.items = initial;
			pick.busy = false;
			return;
		}
		// Only large trees need additional discovery beyond Quick Pick's own filtering.
		pick.busy = true;
		timer = setTimeout(() => void load(value), SEARCH_DELAY_MS);
	}

	async function load(query: string): Promise<void> {
		if (!root) return;
		const request = new vscode.CancellationTokenSource();
		search = request;
		pick.busy = true;
		try {
			const files = await vscode.workspace.findFiles(new vscode.RelativePattern(root, searchPattern(query)), exclude, FILE_LIMIT + 1, request.token);
			if (request.token.isCancellationRequested) return;
			const items: FileItem[] = [];
			for (const uri of files) {
				const relative = path.relative(root.fsPath, uri.fsPath);
				if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
				items.push({ label: path.basename(relative), description: relative.split(path.sep).join("/"), uri });
				if (items.length === FILE_LIMIT) break;
			}
			items.sort((a, b) => a.label.localeCompare(b.label) || (a.description ?? "").localeCompare(b.description ?? ""));
			items.push(browse);
			pick.items = items;
			if (!query) {
				initial = items;
				truncated = files.length > FILE_LIMIT;
				if (pick.value.trim()) refine();
			}
		} catch {
			// Browse remains available if file discovery fails or the directory is unavailable.
		} finally {
			if (search === request) {
				search = undefined;
				pick.busy = false;
			}
			request.dispose();
		}
	}

	const cancellation = token.onCancellationRequested(() => {
		choice.resolve(undefined);
		pick.hide();
	});
	pick.onDidAccept(() => {
		const selected = pick.selectedItems[0];
		if (selected) choice.resolve(selected);
	});
	pick.onDidHide(() => choice.resolve(undefined));
	pick.onDidChangeValue(refine);
	let selected: FileItem | undefined;
	try {
		pick.show();
		void load("");
		selected = await choice.promise;
	} finally {
		cancelSearch();
		cancellation.dispose();
		pick.dispose();
	}
	if (!selected || token.isCancellationRequested) return;
	return selected.uri ? [selected.uri] : vscode.window.showOpenDialog({ canSelectMany: !single, openLabel: "Attach", defaultUri: root });
}
