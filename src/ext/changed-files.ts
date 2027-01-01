// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as path from "node:path";
import * as vscode from "vscode";
import type { RetainedReview } from "../host/review-journal";
import { HOST_CRASHED, HOST_DIED } from "../shared/health";
import type { ViewNode } from "../shared/organize-view";
import type { SessionMeta } from "../shared/protocol";
import type { OmpApi } from "./api";
import { retainedReview } from "./retained-review";
import type { SessionManager } from "./sessions";

interface FileRow {
	kind: "file";
	sessionId: string;
	cwd: string;
	file: string;
	op: string;
	count: number;
	entryId?: string;
}

interface FileCounts { recorded: number; history: number; total: number }

// A retained review changes identity when its ledger changes. Session history is
// append-only: its set of paths changes only when the distinct path count grows.
const countsByReview = new WeakMap<RetainedReview, FileCounts>();

/** Count each path once, even when it offers both a recording and a history diff. */
export function fileCounts(sessions: SessionManager, meta: SessionMeta): FileCounts {
	const review = retainedReview(meta);
	// The host appends changes before flushing metadata. A dead host can leave even a zero count stale.
	const recover = meta.status === "stopped" && (meta.exitReason === HOST_CRASHED || meta.exitReason === HOST_DIED);
	let history = meta.changedFiles;
	if (!recover && !review?.snapshot.entries.length) return { recorded: 0, history, total: history };
	const cached = review && countsByReview.get(review);
	if (!recover && cached?.history === history) return cached;
	const paths = new Set<string>();
	for (const row of review?.snapshot.entries ?? []) paths.add(row.path);
	const recorded = paths.size;
	if (history || recover) {
		const historyPaths = recover && recorded ? new Set<string>() : undefined;
		for (const change of sessions.changes(meta.id)) {
			for (const file of change.files) {
				paths.add(file.path);
				historyPaths?.add(file.path);
			}
		}
		if (recover) history = historyPaths?.size ?? paths.size;
	}
	const counts = { recorded, history, total: paths.size };
	if (review && !recover) countsByReview.set(review, counts);
	return counts;
}

/** Independent of the active editor: only a single Sessions selection owns the list. */
export class ChangedFiles implements vscode.TreeDataProvider<FileRow>, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.emitter.event;
	private readonly subscription: vscode.Disposable;
	private selected?: { meta: SessionMeta; counts: FileCounts };

	constructor(private readonly sessions: SessionManager) {
		this.subscription = sessions.onDidChange(change => {
			const id = this.sessionId;
			if (!id) return;
			if ("recordedReviewId" in change ? change.recordedReviewId !== id : !change.force && !change.ids.has(id)) return;
			this.refresh(sessions.get(id));
		});
	}

	dispose(): void {
		this.subscription.dispose();
		this.emitter.dispose();
	}

	get sessionId(): string | undefined { return this.selected?.meta.id; }

	get description(): string | undefined {
		return this.selected ? `${this.selected.meta.title} (${this.selected.counts.total})` : undefined;
	}

	get message(): string | undefined {
		if (!this.selected) return "Select one session in Sessions to see its changed files.";
		return this.selected.counts.total ? undefined : "No changed files for this session.";
	}

	select(selection: readonly ViewNode[]): void {
		const node = selection.length === 1 ? selection[0] : undefined;
		const meta = node?.kind === "session" ? this.sessions.get(node.meta.id) : undefined;
		if (this.sessionId !== meta?.id) this.refresh(meta);
	}

	private refresh(meta: SessionMeta | undefined): void {
		this.selected = meta && { meta, counts: fileCounts(this.sessions, meta) };
		this.emitter.fire();
	}

	getChildren(node?: FileRow): FileRow[] {
		if (node || !this.selected?.counts.total) return [];
		const { meta, counts } = this.selected;
		const { id: sessionId, cwd } = meta;
		const recorded = new Map<string, FileRow>();
		for (const row of retainedReview(meta)?.snapshot.entries ?? []) {
			const prev = recorded.get(row.path);
			if (prev) {
				prev.count++;
				if (row.latest) prev.entryId = row.id;
			} else recorded.set(row.path, { kind: "file", sessionId, cwd, file: row.path, op: "recorded", count: 1, entryId: row.id });
		}
		// These rows compare against the live file, not the recorded before/after pair.
		const history = new Map<string, FileRow>();
		if (counts.history) {
			for (const change of this.sessions.changes(sessionId)) {
				for (const { path: file, op } of change.files) {
					const prev = history.get(file);
					if (!prev) history.set(file, { kind: "file", sessionId, cwd, file, op, count: 1 });
					else {
						prev.count++;
						if (op === "delete") prev.op = prev.op === "create" ? "created+deleted" : "delete";
					}
				}
			}
		}
		return [...recorded.values(), ...history.values()];
	}

	getTreeItem(node: FileRow): vscode.TreeItem {
		const item = new vscode.TreeItem(vscode.Uri.file(node.file), vscode.TreeItemCollapsibleState.None);
		const dir = path.relative(node.cwd, path.dirname(node.file));
		item.description = `${dir.startsWith("..") ? path.dirname(node.file) : dir || "."} · ${node.op}${node.count > 1 ? ` ×${node.count}` : ""}`;
		item.id = JSON.stringify([node.entryId ? "recorded-file" : "file", node.sessionId, node.file]);
		if (node.entryId) {
			item.tooltip = `${node.file}\nOpen the live file, or inspect its recorded change if no live file is available.`;
			item.command = { command: "ompPilot.recordedReviewAction", title: "Open Recorded File", arguments: [node.sessionId, node.entryId, "open"] };
			item.contextValue = "file.recorded";
		} else {
			item.description = `${item.description} · session history`;
			item.tooltip = `${node.file}\nSession Start vs. Current (historical comparison).`;
			item.command = { command: "ompPilot.openSessionFileDiff", title: "Session Start vs. Current", arguments: [node.sessionId, node.file] };
			item.contextValue = "file";
		}
		return item;
	}
}

export function registerChangedFiles({ context, sessions, sessionsView, sessionTree }: OmpApi): void {
	const provider = new ChangedFiles(sessions);
	const view = vscode.window.createTreeView("ompPilot.changedFiles", { treeDataProvider: provider });
	view.title = "Changed Files";
	const updateHeader = () => {
		const { description, message } = provider;
		if (view.description !== description) view.description = description;
		if (view.message !== message) view.message = message;
	};
	// An open file list still needs selection invalidation when Sessions is collapsed.
	const updateVisibility = () => sessionTree.setVisible(sessionsView.visible || view.visible);
	provider.select(sessionsView.selection);
	updateHeader();
	updateVisibility();
	context.subscriptions.push(
		provider, view,
		sessionsView.onDidChangeVisibility(updateVisibility), view.onDidChangeVisibility(updateVisibility),
		provider.onDidChangeTreeData(updateHeader),
		sessionsView.onDidChangeSelection(({ selection }) => provider.select(selection)),
		sessionTree.onDidChangeTreeData(() => {
			// Filtering or regrouping can remove a selected row before VS Code reports a new selection.
			if (provider.sessionId && !sessionTree.findSession(provider.sessionId)) provider.select([]);
		}),
	);
}
