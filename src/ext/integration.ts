// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as path from "node:path";
import * as vscode from "vscode";
import { formatPathMention } from "../shared/mentions";
import type { ReviewEntry, ReviewPair } from "../shared/review";
import { terminalSelection } from "./chat-context";
import type { ChatPanel } from "./panel";
import { retainedReview } from "./retained-review";
import type { SessionManager } from "./sessions";

export interface IntegrationApi {
	sessions: SessionManager;
	/** Presentation-only mapping against the exact recorded or tracked post-restore image. */
	reviewAnchors(sessionId: string, doc: vscode.TextDocument, entry: ReviewEntry, pair: ReviewPair): ReadonlyMap<string, number> | undefined;
	targetPanel(cwdHint?: string): Promise<ChatPanel | undefined>;
}

const SNIPPET_CONTEXT = 3;

function decorationsEnabled(): boolean {
	return vscode.workspace.getConfiguration("ompPilot").get<boolean>("showChangeDecorations", true);
}

/** Path as the session sees it: relative to its cwd when inside it, else absolute. */
function sessionPath(file: string, cwd: string | undefined): string {
	if (!cwd) return file;
	const rel = path.relative(cwd, file);
	if (rel === "") return ".";
	return rel.startsWith("..") || path.isAbsolute(rel) ? file : rel;
}

function fence(text: string, lang = ""): string {
	const ticks = text.includes("```") ? "````" : "```";
	return `${ticks}${lang}\n${text.replace(/\n$/, "")}\n${ticks}`;
}

export function registerEditorIntegration(context: vscode.ExtensionContext, api: IntegrationApi): void {
	const { sessions } = api;
	const reg = (name: string, fn: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(name, fn));

	async function panelFor(uri: vscode.Uri | undefined): Promise<ChatPanel | undefined> {
		const panel = await api.targetPanel(uri ? vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath : undefined);
		if (!panel) void vscode.window.showInformationMessage("Open or start an omp session first.");
		return panel;
	}

	// ---------- code actions ----------
	function snippet(doc: vscode.TextDocument, range: vscode.Range, cwd: string | undefined): string {
		const first = Math.max(0, range.start.line - SNIPPET_CONTEXT);
		const last = Math.min(doc.lineCount - 1, range.end.line + SNIPPET_CONTEXT);
		const text = doc.getText(new vscode.Range(first, 0, last, doc.lineAt(last).text.length));
		return `${sessionPath(doc.uri.fsPath, cwd)}:${first + 1}-${last + 1}\n${fence(text, doc.languageId)}`;
	}

	function selectionRef(doc: vscode.TextDocument, range: vscode.Range, cwd: string | undefined): string {
		const a = range.start.line + 1;
		const b = range.end.character === 0 && range.end.line > range.start.line ? range.end.line : range.end.line + 1;
		return `${sessionPath(doc.uri.fsPath, cwd)}:${b !== a ? `${a}-${b}` : a}\n${fence(doc.getText(range), doc.languageId)}`;
	}

	function describeDiagnostic(d: vscode.Diagnostic): string {
		const code = typeof d.code === "object" ? d.code.value : d.code;
		const origin = [d.source, code !== undefined ? String(code) : ""].filter(Boolean).join(" ");
		const severity = vscode.DiagnosticSeverity[d.severity].toLowerCase();
		return `- line ${d.range.start.line + 1}: ${severity}${origin ? ` (${origin})` : ""}: ${d.message}`;
	}

	context.subscriptions.push(
		vscode.languages.registerCodeActionsProvider(
			{ scheme: "file" },
			{
				provideCodeActions(doc, range, ctx) {
					const actions: vscode.CodeAction[] = [];
					if (ctx.diagnostics.length > 0) {
						const fix = new vscode.CodeAction(`Fix with omp${ctx.diagnostics.length > 1 ? ` (${ctx.diagnostics.length} problems)` : ""}`, vscode.CodeActionKind.QuickFix);
						fix.diagnostics = [...ctx.diagnostics];
						fix.isPreferred = false;
						fix.command = { command: "ompPilot.fixDiagnostics", title: "Fix with omp", arguments: [doc.uri, range, [...ctx.diagnostics]] };
						actions.push(fix);
					}
					if (!range.isEmpty) {
						const explain = new vscode.CodeAction("Explain with omp", vscode.CodeActionKind.Empty);
						explain.command = { command: "ompPilot.explainSelection", title: "Explain with omp", arguments: [doc.uri, range] };
						const ask = new vscode.CodeAction("Ask omp about this…", vscode.CodeActionKind.Empty);
						ask.command = { command: "ompPilot.askAboutSelection", title: "Ask omp about this…", arguments: [doc.uri, range] };
						actions.push(explain, ask);
					}
					return actions;
				},
			},
			{ providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Empty] },
		),
	);

	/** Command args from a code action, or the active editor's selection when run from the palette/menu. */
	async function resolveTarget(uriArg: unknown, rangeArg: unknown): Promise<{ doc: vscode.TextDocument; range: vscode.Range } | undefined> {
		if (uriArg instanceof vscode.Uri && rangeArg instanceof vscode.Range) return { doc: await vscode.workspace.openTextDocument(uriArg), range: rangeArg };
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document.uri.scheme !== "file") return undefined;
		return { doc: editor.document, range: editor.selection };
	}

	reg("ompPilot.fixDiagnostics", async (uriArg?: unknown, rangeArg?: unknown, diagArg?: unknown) => {
		const target = await resolveTarget(uriArg, rangeArg);
		if (!target) return;
		const { doc, range } = target;
		const diagnostics = Array.isArray(diagArg)
			? diagArg.filter((d): d is vscode.Diagnostic => d instanceof vscode.Diagnostic)
			: vscode.languages.getDiagnostics(doc.uri).filter(d => d.range.intersection(range) !== undefined);
		if (diagnostics.length === 0) {
			void vscode.window.showInformationMessage("No problems at the cursor.");
			return;
		}
		const panel = await panelFor(doc.uri);
		if (!panel) return;
		const cwd = panel.meta?.cwd;
		const span = diagnostics.reduce((acc, d) => acc.union(d.range), diagnostics[0].range);
		const where = `${sessionPath(doc.uri.fsPath, cwd)}:${span.start.line + 1}`;
		const text = `Fix ${diagnostics.length === 1 ? "this problem" : "these problems"} in ${where}:\n${diagnostics.map(describeDiagnostic).join("\n")}\n\n${snippet(doc, span, cwd)}`;
		await panel.sendPrompt(text);
	});

	reg("ompPilot.explainSelection", async (uriArg?: unknown, rangeArg?: unknown) => {
		const target = await resolveTarget(uriArg, rangeArg);
		if (!target || target.range.isEmpty) return;
		const panel = await panelFor(target.doc.uri);
		if (!panel) return;
		await panel.sendPrompt(`Explain this code:\n${selectionRef(target.doc, target.range, panel.meta?.cwd)}`);
	});

	reg("ompPilot.askAboutSelection", async (uriArg?: unknown, rangeArg?: unknown) => {
		const target = await resolveTarget(uriArg, rangeArg);
		if (!target || target.range.isEmpty) return;
		const panel = await panelFor(target.doc.uri);
		if (!panel) return;
		panel.reveal();
		panel.insertText(`${selectionRef(target.doc, target.range, panel.meta?.cwd)}\n`);
		panel.focusComposer();
	});

	// ---------- add to chat ----------
	reg("ompPilot.addToChat", async (uriArg?: unknown, urisArg?: unknown) => {
		let uris: vscode.Uri[] = [];
		if (Array.isArray(urisArg)) uris = urisArg.filter((u): u is vscode.Uri => u instanceof vscode.Uri);
		if (uris.length === 0 && uriArg instanceof vscode.Uri) uris = [uriArg];
		if (uris.length === 0) {
			const active = vscode.window.activeTextEditor?.document.uri;
			if (active) uris = [active];
		}
		uris = uris.filter(u => u.scheme === "file");
		if (uris.length === 0) return;
		const panel = await panelFor(uris[0]);
		if (!panel) return;
		const cwd = panel.meta?.cwd;
		const refs = await Promise.all(
			uris.map(async u => {
				let dir = false;
				try {
					dir = ((await vscode.workspace.fs.stat(u)).type & vscode.FileType.Directory) !== 0;
				} catch {
					/* treat as file */
				}
				const p = sessionPath(u.fsPath, cwd);
				return formatPathMention(dir && !p.endsWith("/") ? `${p}/` : p);
			}),
		);
		if (refs.includes(undefined)) {
			void vscode.window.showWarningMessage("A selected path cannot be inserted as an @ reference. The draft was not changed. Use Add context to attach files by path.");
			return;
		}
		panel.reveal();
		panel.insertText(`${refs.join(" ")} `);
		panel.focusComposer();
	});

	// ---------- terminal selection ----------
	reg("ompPilot.sendTerminalSelection", async () => {
		const selection = await terminalSelection();
		if (!selection?.trim()) {
			void vscode.window.showInformationMessage("Select some terminal output first.");
			return;
		}
		const cwd = vscode.window.activeTerminal?.shellIntegration?.cwd;
		const panel = await panelFor(cwd?.scheme === "file" ? cwd : vscode.window.activeTextEditor?.document.uri);
		if (!panel) return;
		panel.reveal();
		panel.insertText(`${fence(selection, "text")}\n`);
		panel.focusComposer();
	});

	// ---------- exact recorded changes ----------
	const reviewCommand = "ompPilot.recordedReviewAction";
	const ignoreHunkCommand = "ompPilot.ignoreChangeHunk";
	const lensEmitter = new vscode.EventEmitter<void>();
	const badgeEmitter = new vscode.EventEmitter<vscode.Uri[]>();
	const stripe = (style: string, width = "0 0 0 3px") => vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		borderColor: new vscode.ThemeColor("charts.purple"),
		borderStyle: style,
		borderWidth: width,
		overviewRulerColor: new vscode.ThemeColor("charts.purple"),
		overviewRulerLane: vscode.OverviewRulerLane.Left,
	});
	const stripes = { added: stripe("solid"), modified: stripe("double"), deleted: stripe("dotted", "1px 0 0 0") };

	interface Recording {
		sessionId: string;
		title: string;
		entry: ReviewEntry;
		read(entryId: string): ReviewPair | undefined;
	}
	interface Marker {
		id: string;
		line: number;
		endLine: number;
		kind: keyof typeof stripes;
		reviewed: boolean;
	}
	interface EditorChanges {
		version: number;
		recording: Recording;
		markers: Marker[];
	}
	const recordings = new Map<string, Recording | undefined>();
	const editorChanges = new Map<vscode.TextDocument, EditorChanges>();
	/** Window-local mask; no offsets, file writes, or changes to Reviewed state. */
	const ignoredHunks = new Map<string, Set<string>>();
	const pending = new Map<vscode.TextDocument, NodeJS.Timeout>();
	let badged = new Map<string, string>();

	function refreshRecordings(): void {
		recordings.clear();
		if (!decorationsEnabled()) return;
		for (const meta of sessions.all()) {
			if (!sessions.inScope(meta)) continue;
			const retained = retainedReview(meta);
			if (!retained) continue;
			for (const entry of retained.snapshot.entries) {
				if (!entry.latest) continue;
				// Several sessions recorded this path. Do not infer a binding from chat or recency.
				recordings.set(entry.path, recordings.has(entry.path) ? undefined : { sessionId: meta.id, title: meta.title, entry, read: retained.read });
			}
		}
	}

	function isNormalEditor(editor: vscode.TextEditor): boolean {
		const tab = vscode.window.tabGroups.all.find(group => group.viewColumn === editor.viewColumn)?.activeTab;
		return tab?.input instanceof vscode.TabInputText && tab.input.uri.toString() === editor.document.uri.toString();
	}

	function visibleInDiff(doc: vscode.TextDocument): boolean {
		const uri = doc.uri.toString();
		return vscode.window.tabGroups.all.some(({ activeTab }) => {
			const input = activeTab?.input;
			return input instanceof vscode.TabInputTextDiff && [input.original.toString(), input.modified.toString()].includes(uri);
		});
	}

	function ignored(recording: Recording, id: string): boolean {
		return ignoredHunks.get(recording.sessionId)?.has(`${recording.entry.id}:${id}`) ?? false;
	}

	function mapDocument(doc: vscode.TextDocument): EditorChanges | undefined {
		const recording = doc.uri.scheme === "file" ? recordings.get(doc.uri.fsPath) : undefined;
		if (!recording) return;
		const { entry } = recording;
		const markers: Marker[] = [];
		const pair = entry.available ? recording.read(entry.id) : undefined;
		const anchors = pair && api.reviewAnchors(recording.sessionId, doc, entry, pair);
		if (pair && anchors) {
			const reviewed = new Set(entry.reviewedHunks);
			for (const hunk of pair.hunks) {
				const offset = anchors.get(hunk.id);
				if (offset === undefined) continue;
				const line = doc.positionAt(offset).line;
				const endLine = hunk.after.length ? doc.positionAt(offset + hunk.after.length - 1).line : line;
				const kind = !hunk.after.length ? "deleted" : hunk.before.length ? "modified" : "added";
				markers.push({ id: hunk.id, line, endLine, kind, reviewed: entry.reviewed || reviewed.has(hunk.id) });
			}
		}
		return { version: doc.version, recording, markers };
	}

	function decorateEditor(editor: vscode.TextEditor, changes?: EditorChanges): void {
		const marks: Record<keyof typeof stripes, vscode.DecorationOptions[]> = { added: [], modified: [], deleted: [] };
		if (changes) for (const marker of changes.markers) {
			if (ignored(changes.recording, marker.id)) continue;
			const kind = { added: "addition", modified: "replacement", deleted: "deletion" }[marker.kind];
			const hoverMessage = new vscode.MarkdownString().appendText(`OMP Pilot recorded ${kind}${marker.reviewed ? " · Reviewed" : ""} — ${changes.recording.title}`);
			const doc = editor.document;
			marks[marker.kind].push({ range: new vscode.Range(doc.lineAt(marker.line).range.start, doc.lineAt(marker.endLine).range.end), hoverMessage });
		}
		for (const kind of ["added", "modified", "deleted"] as const) editor.setDecorations(stripes[kind], marks[kind]);
	}

	function refreshBadges(): void {
		const next = new Map<string, string>();
		for (const [doc, changes] of editorChanges) if (changes.markers.length) next.set(doc.uri.fsPath, changes.recording.title);
		const changed: vscode.Uri[] = [];
		for (const [file, title] of next) if (badged.get(file) !== title) changed.push(vscode.Uri.file(file));
		for (const file of badged.keys()) if (!next.has(file)) changed.push(vscode.Uri.file(file));
		badged = next;
		if (changed.length) badgeEmitter.fire(changed);
	}

	function cancelScheduled(doc: vscode.TextDocument): void {
		clearTimeout(pending.get(doc));
		pending.delete(doc);
	}

	function decorateVisible(): void {
		for (const doc of pending.keys()) cancelScheduled(doc);
		editorChanges.clear();
		const mapped = new Map<vscode.TextDocument, EditorChanges | undefined>();
		for (const editor of vscode.window.visibleTextEditors) {
			const doc = editor.document;
			if (!isNormalEditor(editor)) {
				decorateEditor(editor);
				continue;
			}
			if (!mapped.has(doc)) mapped.set(doc, mapDocument(doc));
			const changes = mapped.get(doc);
			if (changes) editorChanges.set(doc, changes);
			decorateEditor(editor, changes);
		}
		refreshBadges();
		lensEmitter.fire();
	}

	reg(ignoreHunkCommand, (uri, version, sessionId, entryId, id) => {
		if (typeof uri !== "string" || typeof sessionId !== "string" || typeof entryId !== "string" || typeof id !== "string" || !decorationsEnabled()) return;
		for (const [doc, changes] of editorChanges) {
			if (doc.uri.toString() !== uri || doc.version !== version || changes.version !== version || visibleInDiff(doc)) continue;
			const { recording } = changes;
			if (recording.sessionId !== sessionId || recording.entry.id !== entryId || !changes.markers.some(marker => marker.id === id)) return;
			const editors = vscode.window.visibleTextEditors.filter(editor => editor.document === doc && isNormalEditor(editor));
			if (!editors.length) return;
			let mask = ignoredHunks.get(sessionId);
			if (!mask) ignoredHunks.set(sessionId, mask = new Set());
			mask.add(`${entryId}:${id}`);
			for (const editor of editors) decorateEditor(editor, changes);
			lensEmitter.fire();
			return;
		}
	});

	function onTextChange(doc: vscode.TextDocument): void {
		// Remove anchors and hunk commands immediately. Debounce only reading/diffing the pair.
		if (editorChanges.delete(doc)) {
			for (const editor of vscode.window.visibleTextEditors) if (editor.document === doc) decorateEditor(editor);
			refreshBadges();
			lensEmitter.fire();
		}
		cancelScheduled(doc);
		if (!recordings.get(doc.uri.fsPath) || !vscode.window.visibleTextEditors.some(editor => editor.document === doc && isNormalEditor(editor))) return;
		pending.set(doc, setTimeout(() => {
			pending.delete(doc);
			const editors = vscode.window.visibleTextEditors.filter(editor => editor.document === doc && isNormalEditor(editor));
			if (!editors.length) return;
			const changes = mapDocument(doc);
			if (changes) editorChanges.set(doc, changes);
			for (const editor of editors) decorateEditor(editor, changes);
			refreshBadges();
			lensEmitter.fire();
		}, 250));
	}

	function refreshReview(): void {
		refreshRecordings();
		decorateVisible();
	}

	context.subscriptions.push(
		stripes.added, stripes.modified, stripes.deleted, lensEmitter, badgeEmitter,
		vscode.window.registerFileDecorationProvider({
			onDidChangeFileDecorations: badgeEmitter.event,
			provideFileDecoration(uri) {
				const title = uri.scheme === "file" ? badged.get(uri.fsPath) : undefined;
				if (title !== undefined) return { badge: "P", color: new vscode.ThemeColor("charts.purple"), tooltip: `Live file matches recorded changes — ${title}` };
			},
		}),
		vscode.languages.registerCodeLensProvider({ scheme: "file" }, {
			onDidChangeCodeLenses: lensEmitter.event,
			provideCodeLenses(doc) {
				const changes = editorChanges.get(doc);
				if (!changes || changes.version !== doc.version || !decorationsEnabled() || visibleInDiff(doc)) return [];
				const { recording, markers } = changes;
				const args = [recording.sessionId, recording.entry.id, "review"];
				const lenses = [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), { title: "Review Recorded File…", command: reviewCommand, arguments: args })];
				const anchored = new Set<number>();
				const duplicates = new Set<number>();
				for (const { line } of markers) {
					if (anchored.has(line)) duplicates.add(line);
					anchored.add(line);
				}
				for (const { id, line, reviewed } of markers) {
					if (duplicates.has(line) || ignored(recording, id)) continue;
					const range = new vscode.Range(line, 0, line, 0);
					lenses.push(
						new vscode.CodeLens(range, { title: reviewed ? "Reviewed Hunk…" : "Review Hunk…", command: reviewCommand, arguments: [...args, id] }),
						new vscode.CodeLens(range, {
							title: "Ignore hunk",
							tooltip: "Hide Pilot’s markers for this hunk without changing the file",
							command: ignoreHunkCommand,
							arguments: [doc.uri.toString(), changes.version, recording.sessionId, recording.entry.id, id],
						}),
					);
				}
				return lenses;
			},
		}),
		vscode.window.onDidChangeVisibleTextEditors(decorateVisible),
		vscode.window.tabGroups.onDidChangeTabs(decorateVisible),
		vscode.window.tabGroups.onDidChangeTabGroups(decorateVisible),
		vscode.workspace.onDidChangeTextDocument(e => { if (e.contentChanges.length) onTextChange(e.document); }),
		vscode.workspace.onDidSaveTextDocument(onTextChange),
		vscode.workspace.onDidCloseTextDocument(doc => {
			cancelScheduled(doc);
			if (editorChanges.delete(doc)) refreshBadges();
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(refreshReview),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration("ompPilot.showChangeDecorations") || e.affectsConfiguration("ompPilot.sessionScope")) refreshReview();
		}),
		sessions.onDidChange(refreshReview),
		sessions.onDidRemove(id => { ignoredHunks.delete(id); }),
		{ dispose: () => { for (const doc of pending.keys()) cancelScheduled(doc); } },
	);
	refreshReview();
}
