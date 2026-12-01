// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import type { OmpFrame } from "../shared/protocol";
import { REVIEW_MAX_TEXT_BYTES, type ReviewEntry, type ReviewPair } from "../shared/review";
import type { HostClient } from "./client";
import { type SnapshotProvider, targetColumn } from "./diff";
import { plain } from "./plain";
import { projectReview, type ReviewDiskStamp, type ReviewProjection, verifyReviewDisk } from "./recorded-review-content";

const PREVIEW_LIFETIME_MS = 2 * 60_000;
const STATUS_TIMEOUT_MS = 5000;
const CONFIRM = "Confirm Restore…";

interface ReviewRead {
	pair: ReviewPair | undefined;
	revision?: number;
	restore: boolean;
	restoredHunks: ReadonlySet<string>;
}

interface ModelState {
	version: number;
	eol: vscode.EndOfLine;
	encoding: string | undefined;
	dirty: boolean;
	text: string;
}

interface RestoreLineage {
	client: HostClient;
	entryId: string;
	state: ModelState;
	disk: ReviewDiskStamp;
	hunks: ReadonlySet<string>;
}

interface RestorePreview {
	client: HostClient;
	entryId: string;
	hunkId?: string;
	revision: number;
	requestId: string;
	expires: number;
	file: string;
	label: string;
	editor: vscode.TextEditor;
	document: vscode.TextDocument;
	model: ModelState;
	disk: ReviewDiskStamp;
	baseline: Buffer;
	next: string;
	range: vscode.Range;
	replacement: string;
	restoredHunks: ReadonlySet<string>;
	left: vscode.Uri;
	right: vscode.Uri;
	lease: vscode.Disposable[];
}

type ReviewItem = vscode.QuickPickItem & { id: string };

function recordedPair(data: unknown): ReviewPair | undefined {
	if (!data || typeof data !== "object" || !("before" in data) || !("after" in data) || !("hunks" in data)) return;
	const { before, after, hunks } = data;
	if ((before !== null && typeof before !== "string") || (after !== null && typeof after !== "string") ||
		(before === null && after === null) || !Array.isArray(hunks)) return;
	if (!hunks.every((hunk: unknown) => hunk && typeof hunk === "object" && "id" in hunk && typeof hunk.id === "string" &&
		"beforeStart" in hunk && typeof hunk.beforeStart === "number" && "afterStart" in hunk && typeof hunk.afterStart === "number" &&
		"before" in hunk && typeof hunk.before === "string" && "after" in hunk && typeof hunk.after === "string")) return;
	return { before, after, hunks };
}

function restoreStatus(response: OmpFrame): string | undefined {
	const { data } = response;
	if (response.success === true && data && typeof data === "object" && "status" in data && typeof data.status === "string") return data.status;
}

function normalEditor(editor: vscode.TextEditor): boolean {
	return vscode.window.visibleTextEditors.includes(editor) && vscode.window.tabGroups.all.some(group => {
		const input = group.activeTab?.input;
		return group.viewColumn === editor.viewColumn && input instanceof vscode.TabInputText && input.uri.toString() === editor.document.uri.toString();
	});
}

function previewTab(input: unknown, preview: RestorePreview): boolean {
	return input instanceof vscode.TabInputTextDiff && input.original.toString() === preview.left.toString() && input.modified.toString() === preview.right.toString();
}

function sameModel(document: vscode.TextDocument, state: ModelState): boolean {
	return !document.isClosed && document.version === state.version && document.eol === state.eol &&
		document.encoding === state.encoding && document.isDirty === state.dirty && document.getText() === state.text;
}

function textFitsDocument(text: string, eol: vscode.EndOfLine): boolean {
	// TextEditorEdit normalizes inserted newlines. Refuse replacements that would be normalized.
	return eol === vscode.EndOfLine.CRLF ? !/(?<!\r)\n|\r(?!\n)/.test(text) : !text.includes("\r");
}

export class RecordedReview {
	private readonly lineage = new WeakMap<vscode.TextDocument, RestoreLineage>();
	private pending: RestorePreview | undefined;
	private busy = false;

	constructor(private readonly snapshots: SnapshotProvider) {}

	/** Resolve a single explicitly selected recording. No action infers scope from the cursor. */
	async action(client: HostClient | undefined, entry: ReviewEntry, action: "compare" | "open" | "review", chatColumn?: vscode.ViewColumn, stoppedPair?: ReviewPair, hunkId?: string): Promise<void> {
		try {
			const read = await this.read(client, entry, stoppedPair, action === "compare");
			if (action === "compare") await this.compare(entry, read.pair, chatColumn);
			else if (action === "open") await this.open(entry, read, client, chatColumn, hunkId);
			else if (hunkId === undefined) await this.pick(entry, read, client, chatColumn);
			else await this.pickHunk(entry, read, client, chatColumn, hunkId);
		} catch (error) {
			void vscode.window.showWarningMessage(plain(error instanceof Error ? error.message : String(error)));
		}
	}

	/** Exact UTF-16 anchors for the normal editor, not permission to restore. */
	projectedAnchors(document: vscode.TextDocument, client: HostClient | undefined, entry: ReviewEntry, pair: ReviewPair): ReadonlyMap<string, number> | undefined {
		const lineage = this.lineage.get(document);
		const restoredHunks = lineage?.entryId === entry.id ? lineage.hunks : new Set<string>();
		const mapped = this.projection(document, entry, { pair, restoredHunks, restore: false }, client);
		if (mapped) return new Map([...mapped.projection.hunks].map(([id, hunk]) => [id, Math.max(0, hunk.start - mapped.bom)]));
	}

	private async read(client: HostClient | undefined, entry: ReviewEntry, stoppedPair: ReviewPair | undefined, strict: boolean): Promise<ReviewRead> {
		const unavailable = { pair: undefined, restore: false, restoredHunks: new Set<string>() };
		if (!client?.connected) return { ...unavailable, pair: stoppedPair };
		const response = await client.rpc({ type: "pilot_review", op: "read", entryId: entry.id });
		if (response.success !== true) {
			if (strict) throw new Error(typeof response.error === "string" ? response.error : "Recorded pair is unavailable.");
			return unavailable;
		}
		const data = response.data;
		if (!data || typeof data !== "object") return unavailable;
		const revision = "revision" in data && typeof data.revision === "number" && Number.isSafeInteger(data.revision) ? data.revision : undefined;
		const pair = "pair" in data ? recordedPair(data.pair) : undefined;
		const restored = "restoredHunks" in data && Array.isArray(data.restoredHunks) && data.restoredHunks.every((id: unknown) => typeof id === "string") ? data.restoredHunks as string[] : undefined;
		return {
			revision,
			pair,
			restore: revision !== undefined && !!restored && "restore" in data && data.restore === true,
			restoredHunks: new Set(restored),
		};
	}

	private async compare(entry: ReviewEntry, pair: ReviewPair | undefined, chatColumn?: vscode.ViewColumn): Promise<void> {
		if (!pair) throw new Error(entry.reason ?? "Recorded before and after are not available for comparison.");
		const left = this.snapshots.textUri(entry.path, pair.before ?? "", pair.before === null ? "recorded-before-absent" : "recorded-before");
		const right = this.snapshots.textUri(entry.path, pair.after ?? "", pair.after === null ? "recorded-after-absent" : "recorded-after");
		const absent = pair.before === null ? " (Created — before absent)" : pair.after === null ? " (Deleted — after absent)" : "";
		await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(entry.path)} — Recorded Change${absent} · ${entry.id}`, {
			preview: false, viewColumn: targetColumn(chatColumn), preserveFocus: false,
		});
	}

	private projection(document: vscode.TextDocument, entry: ReviewEntry, read: ReviewRead, client: HostClient | undefined): { projection: ReviewProjection; bom: number } | undefined {
		const pair = read.pair;
		if (!entry.latest || !pair || pair.before === null || pair.after === null || document.isClosed || document.uri.toString() !== vscode.Uri.file(entry.path).toString()) return;
		const lineage = this.lineage.get(document);
		if (read.restoredHunks.size) {
			if (!lineage || lineage.entryId !== entry.id || lineage.client !== client || !sameModel(document, lineage.state) ||
				lineage.hunks.size !== read.restoredHunks.size || [...lineage.hunks].some(id => !read.restoredHunks.has(id))) return;
		} else if (document.isDirty || lineage?.entryId === entry.id) return;
		const projection = projectReview(pair.before, pair.after, pair.hunks, read.restoredHunks);
		const bom = pair.after.startsWith("\uFEFF") ? 1 : 0;
		if (projection && document.getText() === projection.text.slice(bom)) return { projection, bom };
	}

	private async open(entry: ReviewEntry, read: ReviewRead, client: HostClient | undefined, chatColumn?: vscode.ViewColumn, hunkId?: string): Promise<void> {
		const uri = vscode.Uri.file(entry.path);
		let document: vscode.TextDocument;
		try {
			if (!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.File)) throw new Error("Not a file");
			document = await vscode.workspace.openTextDocument(uri);
		} catch {
			if (read.pair) {
				void vscode.window.showInformationMessage(plain(`No live text file to open for ${entry.path}; showing the recorded pair.`));
				await this.compare(entry, read.pair, chatColumn);
				return;
			}
			throw new Error(entry.reason ?? `No live text file or recorded pair is available for ${entry.path}.`);
		}
		const mapped = this.projection(document, entry, read, client);
		const hunk = hunkId === undefined ? mapped?.projection.hunks.values().next().value : mapped?.projection.hunks.get(hunkId);
		const anchor = mapped && hunk ? document.positionAt(Math.max(0, hunk.start - mapped.bom)) : undefined;
		if (hunkId !== undefined && !anchor) {
			if (read.pair) {
				void vscode.window.showWarningMessage("The selected hunk has no exact live anchor. Showing the recorded comparison instead.");
				await this.compare(entry, read.pair, chatColumn);
				return;
			}
			throw new Error("The selected hunk has no exact live anchor and its recorded comparison is unavailable.");
		}
		await vscode.window.showTextDocument(document, {
			preview: false, viewColumn: targetColumn(chatColumn), preserveFocus: false,
			selection: anchor ? new vscode.Range(anchor, anchor) : undefined,
		});
	}

	private async pick(entry: ReviewEntry, read: ReviewRead, client: HostClient | undefined, chatColumn?: vscode.ViewColumn): Promise<void> {
		const items: ReviewItem[] = [];
		const pair = read.pair;
		if (pair) items.push({ id: "compare", label: "Compare Recorded Change", detail: "Recorded before vs. recorded after — not the live file" });
		items.push({ id: "open", label: "Open File" });
		if (client?.connected && read.revision !== undefined && !entry.reviewed) items.push({ id: "mark", label: "Mark File Reviewed", detail: "Metadata only — does not change the file" });
		if (read.restore && pair && pair.before !== null && pair.after !== null) {
			items.push({ id: "restore", label: "Restore File…", detail: "Preview the exact recorded before, including Reviewed hunks" });
		}
		const hunks = pair?.hunks ?? [];
		for (const [index, hunk] of hunks.entries()) {
			const kind = !hunk.before ? "Addition" : !hunk.after ? "Deletion" : "Replacement";
			const status = read.restoredHunks.has(hunk.id) ? "Restored in editor" : undefined;
			const marked = entry.reviewedHunks.includes(hunk.id) ? "Reviewed" : undefined;
			items.push({ id: `hunk:${index}`, label: `Hunk ${index + 1} of ${hunks.length} — ${kind}`, description: [status, marked].filter(Boolean).join(" · ") });
		}
		const title = `Review Recorded File — ${entry.path} · ${entry.id}`;
		const choice = await vscode.window.showQuickPick(items, {
			title, placeHolder: read.restore ? "Choose a file or hunk action" : entry.reason ?? (pair ? "Recorded evidence — restore unavailable" : "Recorded pair unavailable"),
		});
		if (!choice) return;
		if (choice.id === "compare") await this.compare(entry, pair, chatColumn);
		else if (choice.id === "open") await this.open(entry, read, client, chatColumn);
		else if (choice.id === "mark" && client && read.revision !== undefined) await this.mark(client, entry.id, read.revision);
		else if (choice.id === "restore" && client) await this.prepare(client, entry, read, chatColumn);
		else if (choice.id.startsWith("hunk:")) {
			const hunk = hunks[Number(choice.id.slice(5))];
			if (hunk) await this.pickHunk(entry, read, client, chatColumn, hunk.id);
		}
	}

	private async pickHunk(entry: ReviewEntry, read: ReviewRead, client: HostClient | undefined, chatColumn: vscode.ViewColumn | undefined, hunkId: string): Promise<void> {
		const pair = read.pair;
		const index = pair?.hunks.findIndex(hunk => hunk.id === hunkId) ?? -1;
		if (!pair || index < 0) throw new Error("The selected recorded hunk is no longer available.");
		const actions: ReviewItem[] = [
			{ id: "compare", label: "Compare Recorded Change" },
			{ id: "open", label: "Go to Recorded Hunk", detail: "Reveal the hunk if the live editor still matches" },
		];
		if (client?.connected && read.revision !== undefined && !entry.reviewedHunks.includes(hunkId)) actions.push({ id: "mark", label: "Mark Hunk Reviewed" });
		if (read.restore && !read.restoredHunks.has(hunkId)) actions.push({ id: "restore", label: "Restore Hunk…", detail: "Preview reversing only this hunk" });
		const selected = await vscode.window.showQuickPick(actions, { title: `Hunk ${index + 1} of ${pair.hunks.length} — ${entry.path} · ${entry.id}` });
		if (selected?.id === "compare") await this.compare(entry, pair, chatColumn);
		else if (selected?.id === "open") await this.open(entry, read, client, chatColumn, hunkId);
		else if (selected?.id === "mark" && client && read.revision !== undefined) await this.mark(client, entry.id, read.revision, hunkId);
		else if (selected?.id === "restore" && client) await this.prepare(client, entry, read, chatColumn, hunkId);
	}

	private async mark(client: HostClient, entryId: string, revision: number, hunkId?: string): Promise<void> {
		const response = await client.rpc({ type: "pilot_review", op: "mark", entryId, revision, ...(hunkId === undefined ? {} : { hunkId }) });
		if (response.success !== true) throw new Error(typeof response.error === "string" ? response.error : "Could not mark this recording reviewed.");
		void vscode.window.showInformationMessage(hunkId === undefined ? "Recorded file marked Reviewed." : "Recorded hunk marked Reviewed.");
	}

	private async prepare(client: HostClient, entry: ReviewEntry, read: ReviewRead, chatColumn: vscode.ViewColumn | undefined, hunkId?: string): Promise<void> {
		if (this.busy) throw new Error("Another recorded restore is being checked.");
		const pair = read.pair;
		if (!client.connected || !read.restore || read.revision === undefined || !pair || pair.before === null || pair.after === null) {
			throw new Error("Restore is unavailable for this recording.");
		}
		const uri = vscode.Uri.file(entry.path);
		if (uri.authority || uri.fsPath !== entry.path || !path.isAbsolute(entry.path)) throw new Error("The canonical local file could not be verified.");
		const editors = vscode.window.visibleTextEditors.filter(editor => editor.document.uri.toString() === uri.toString() && normalEditor(editor));
		const editor = editors.length === 1 ? editors[0] : editors.find(candidate => candidate === vscode.window.activeTextEditor);
		if (!editor) throw new Error("Open the live file in a visible normal text editor, then select Restore again.");
		const document = editor.document;
		const mapped = this.projection(document, entry, read, client);
		if (!mapped) throw new Error("The live editor no longer matches the tracked recorded projection.");
		const { projection, bom } = mapped;
		const hunk = hunkId === undefined ? undefined : projection.hunks.get(hunkId);
		if (hunkId !== undefined && !hunk) throw new Error("That hunk no longer has an exact restore range.");
		const model: ModelState = { version: document.version, dirty: document.isDirty, eol: document.eol, encoding: document.encoding, text: document.getText() };
		const expectedEncoding = bom ? "utf8bom" : "utf8";
		if ((model.encoding !== undefined && model.encoding !== expectedEncoding) || (bom && model.encoding === undefined) ||
			pair.before.startsWith("\uFEFF") !== Boolean(bom) || !textFitsDocument(model.text, model.eol)) {
			throw new Error("An exact UTF-8 editor encoding and line endings could not be verified.");
		}
		if (Buffer.byteLength(pair.before) > REVIEW_MAX_TEXT_BYTES || Buffer.byteLength(pair.after) > REVIEW_MAX_TEXT_BYTES) throw new Error("The recorded file exceeds the restore limit.");
		const start = hunk ? Math.max(0, hunk.start - bom) : 0;
		const end = hunk ? Math.max(0, hunk.end - bom) : model.text.length;
		const proposed = hunk ? projection.text.slice(0, hunk.start) + hunk.replacement + projection.text.slice(hunk.end) : pair.before;
		const next = proposed.slice(bom);
		const replacement = next.slice(start, next.length - (model.text.length - end));
		if (proposed.startsWith("\uFEFF") !== Boolean(bom) || !textFitsDocument(replacement, model.eol) ||
			model.text.slice(0, start) + replacement + model.text.slice(end) !== next) throw new Error("This restore cannot preserve exact editor text and line endings.");
		if (next === model.text) throw new Error("The live editor is already at the selected recorded content.");
		const from = document.positionAt(start);
		const to = document.positionAt(end);
		if (document.offsetAt(from) !== start || document.offsetAt(to) !== end) throw new Error("The exact hunk boundaries cannot be represented in this editor.");
		const range = new vscode.Range(from, to);
		this.busy = true;
		try {
			const baseline = Buffer.from(pair.after, "utf8");
			const previous = read.restoredHunks.size ? this.lineage.get(document)?.disk : undefined;
			const disk = await verifyReviewDisk(entry.path, baseline, previous);
			if (!disk || !sameModel(document, model) || !normalEditor(editor) || !client.connected) throw new Error("The on-disk baseline or live editor could not be verified.");
			const viewColumn = this.previewColumn(editor.viewColumn, chatColumn);
			const label = hunkId === undefined ? "File" : `Hunk ${pair.hunks.findIndex(item => item.id === hunkId) + 1} (line ${from.line + 1})`;
			const left = this.snapshots.textUri(entry.path, model.text, "restore-preview-current");
			const right = this.snapshots.textUri(entry.path, next, "restore-preview-proposed");
			const requestId = randomUUID();
			this.cancelRestore();
			await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(entry.path)} — Preview Restore ${label} · ${entry.id}`, {
				preview: false, viewColumn, preserveFocus: false,
			});
			if (!sameModel(document, model) || !normalEditor(editor) || !client.connected) throw new Error("The live editor changed while the restore preview was opening.");
			const preview: RestorePreview = { client, entryId: entry.id, hunkId, revision: read.revision, requestId, expires: performance.now() + PREVIEW_LIFETIME_MS,
				file: entry.path, label, editor, document, model, disk, baseline, next, range, replacement, restoredHunks: read.restoredHunks, left, right, lease: [] };
			this.pending = preview;
			const expire = () => { if (this.pending === preview) this.cancelRestore(); };
			const timeout = setTimeout(expire, PREVIEW_LIFETIME_MS);
			preview.lease.push(
				{ dispose: () => clearTimeout(timeout) },
				vscode.workspace.onDidChangeTextDocument(event => { if (event.document === document && !sameModel(document, model)) expire(); }),
				vscode.workspace.onDidSaveTextDocument(saved => { if (saved === document) expire(); }),
				vscode.workspace.onDidCloseTextDocument(closed => { if (closed === document) expire(); }),
				client.onConnection(connected => { if (!connected) expire(); }),
				vscode.window.tabGroups.onDidChangeTabs(event => { if (event.closed.some(tab => previewTab(tab.input, preview))) expire(); }),
			);
			void vscode.window.showInformationMessage("Inspect the restore preview. Nothing has been changed.", CONFIRM).then(choice => {
				if (choice === CONFIRM) return this.confirm(requestId);
			});
		} finally {
			this.busy = false;
		}
	}

	private previewColumn(live: vscode.ViewColumn | undefined, chat: vscode.ViewColumn | undefined): vscode.ViewColumn {
		const groups = vscode.window.tabGroups.all;
		const use = groups.find(group => group.viewColumn !== live && group.viewColumn !== chat);
		return use?.viewColumn ?? (Math.max(...groups.map(group => group.viewColumn)) + 1) as vscode.ViewColumn;
	}

	/** Confirm only the exact, still-bound preview. Suitable for a native command. */
	async confirmRestore(): Promise<void> {
		await this.confirm();
	}

	/** Abandon the current preview without touching the editor or ledger. */
	cancelRestore(): void {
		const pending = this.pending;
		this.pending = undefined;
		for (const disposable of pending?.lease ?? []) disposable.dispose();
	}

	private valid(preview: RestorePreview): boolean {
		return this.pending === preview && performance.now() < preview.expires && preview.client.connected &&
			preview.editor.document === preview.document && normalEditor(preview.editor) &&
			previewTab(vscode.window.tabGroups.activeTabGroup.activeTab?.input, preview) && sameModel(preview.document, preview.model);
	}

	private async confirm(requestId?: string): Promise<void> {
		if (this.busy) return;
		const preview = this.pending;
		if (!preview || (requestId !== undefined && requestId !== preview.requestId) || !this.valid(preview)) {
			void vscode.window.showWarningMessage("No active, current recorded restore preview. Open the preview or select Restore again.");
			return;
		}
		this.busy = true;
		try {
			const scope = preview.hunkId === undefined ? "the entire recorded before, including Reviewed hunks" : "only this hunk; other hunks will be left unchanged";
			const confirmed = await vscode.window.showWarningMessage(`Restore ${preview.label} for ${preview.file}?`, {
				modal: true,
				detail: `Recording ${preview.entryId}. Restore ${scope}. This edits the live editor and does not save the file. Use ordinary Undo to undo the edit.`,
			}, "Restore in Editor");
			if (!confirmed) return;
			if (!this.valid(preview) || !await verifyReviewDisk(preview.file, preview.baseline, preview.disk) || !this.valid(preview)) {
				throw new Error("Restore refused: the preview, live editor, or on-disk baseline changed.");
			}
			await this.apply(preview);
		} catch (error) {
			void vscode.window.showWarningMessage(plain(error instanceof Error ? error.message : String(error)));
		} finally {
			if (this.pending === preview) this.cancelRestore();
			this.busy = false;
		}
	}

	private async queryRestoreStatus(preview: RestorePreview): Promise<string | undefined> {
		const { client, entryId, hunkId, revision, requestId } = preview;
		if (!client.connected) {
			const { promise, resolve } = Promise.withResolvers<void>();
			const reconnect = client.onConnection(connected => { if (connected) resolve(); });
			const timeout = setTimeout(resolve, STATUS_TIMEOUT_MS);
			try { await promise; }
			finally { clearTimeout(timeout); reconnect.dispose(); }
		}
		return restoreStatus(await client.rpc({ type: "pilot_review", op: "status", entryId, hunkId, revision, requestId }, STATUS_TIMEOUT_MS));
	}

	private async apply(preview: RestorePreview): Promise<void> {
		const { client, entryId, requestId, revision, hunkId, editor, document, file, baseline, disk, model, next, range, replacement } = preview;
		const request = { type: "pilot_review", entryId, revision, requestId, hunkId };
		const permit = await client.rpc({ ...request, op: "permit" });
		if (restoreStatus(permit) !== "granted") {
			if (permit.success === true) throw new Error("No new restore permit was issued. Pilot did not retry the edit.");
			// This invocation did not dispatch an edit. An ACK may have been lost while the permit was held.
			const cleanup = await client.rpc({ ...request, op: "outcome", restored: false }, STATUS_TIMEOUT_MS);
			const status = restoreStatus(cleanup) ?? await this.queryRestoreStatus(preview);
			if (status !== "refused" && status !== "unknown") {
				throw new Error("Pilot did not dispatch this edit, but the restore request could not be cleared. Inspect the live editor and disk; Pilot will not retry the edit.");
			}
			throw new Error(typeof permit.error === "string" ? permit.error : "The host refused the restore permit.");
		}
		let restored: boolean | undefined = false;
		const nextState: ModelState = { ...model, text: next, dirty: true, version: model.version + 1 };
		try {
			if (await verifyReviewDisk(file, baseline, disk) && this.valid(preview)) {
				// Do not yield between the exact model/version check above and the versioned editor edit.
				restored = undefined;
				const accepted = await editor.edit(edit => edit.replace(range, replacement), { undoStopBefore: true, undoStopAfter: true });
				if (!accepted) restored = false;
				else if (await verifyReviewDisk(file, baseline, disk) && sameModel(document, nextState)) restored = true;
			}
		} catch {
			// After dispatch, an exception is not evidence that no edit happened.
		}
		const outcome = await client.rpc({ ...request, op: "outcome", restored }, STATUS_TIMEOUT_MS);
		const status = restoreStatus(outcome) ?? await this.queryRestoreStatus(preview);
		if (restored === undefined || status !== (restored ? "restored" : "refused")) {
			throw new Error("Restore outcome could not be verified. Inspect the live editor and disk; Pilot will not retry the edit.");
		}
		if (!restored) throw new Error("Restore refused: the preview or live editor changed, or the editor rejected the edit. No edit was applied.");
		if (hunkId !== undefined && sameModel(document, nextState)) {
			this.lineage.set(document, { client, entryId, state: nextState, disk, hunks: new Set([...preview.restoredHunks, hunkId]) });
		}
		void vscode.window.showInformationMessage(plain(`${path.basename(file)} — Restored ${preview.label} in editor; not saved by Pilot.`));
	}
}
