// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as path from "node:path";
import * as vscode from "vscode";
import { resolveArtifactPath } from "../shared/link-policy";

export const DIRTY_CONTEXT_LIMITS = { documents: 20, documentChars: 32_000, totalChars: 128_000 } as const;

/** Structural editor API seam: no save/write operation is available to context preparation. */
export interface DirtyContextSource {
	textDocuments: readonly { uri: { scheme: string; fsPath: string }; isDirty: boolean; getText(): string }[];
	notebookDocuments: readonly { uri: { scheme: string; fsPath: string }; isDirty: boolean; getCells(): readonly { kind: number; document: { languageId: string; getText(): string } }[] }[];
}

/** Capture scoped current text and notebook cells without persisting any editor buffer. */
export async function dirtyContextFrom(source: DirtyContextSource, cwd: string | undefined): Promise<string> {
	if (!cwd) return "";
	const sections: string[] = [];
	let remaining: number = DIRTY_CONTEXT_LIMITS.totalChars;
	let count = 0;
	let omitted = false;
	const dirtyNotebooks = new Set(source.notebookDocuments.filter(n => n.isDirty && n.uri.scheme === "file").map(n => n.uri.fsPath));
	const append = (label: string, content: string) => {
		if (count >= DIRTY_CONTEXT_LIMITS.documents || remaining < 512) { omitted = true; return; }
		const allowance = Math.min(DIRTY_CONTEXT_LIMITS.documentChars, remaining - label.length - 160);
		if (allowance < 0) { omitted = true; return; }
		const shortened = content.length > allowance;
		const block = `--- UNSAVED ${JSON.stringify(label)} (current editor contents; not written to disk) ---\n${content.slice(0, allowance)}${shortened ? "\n[unsaved contents truncated]" : ""}\n--- END UNSAVED ---`;
		sections.push(block);
		remaining -= block.length;
		count++;
	};
	for (const doc of source.textDocuments) {
		if (!doc.isDirty || doc.uri.scheme !== "file" || dirtyNotebooks.has(doc.uri.fsPath)) continue;
		if (count >= DIRTY_CONTEXT_LIMITS.documents || remaining < 512) { omitted = true; continue; }
		const relative = path.relative(cwd, doc.uri.fsPath);
		try { await resolveArtifactPath(cwd, relative.split(path.sep).map(encodeURIComponent).join("/")); } catch { continue; }
		append(relative, doc.getText());
	}
	for (const notebook of source.notebookDocuments) {
		if (!notebook.isDirty || notebook.uri.scheme !== "file") continue;
		if (count >= DIRTY_CONTEXT_LIMITS.documents || remaining < 512) { omitted = true; continue; }
		const relative = path.relative(cwd, notebook.uri.fsPath);
		try { await resolveArtifactPath(cwd, relative.split(path.sep).map(encodeURIComponent).join("/")); } catch { continue; }
		const cells: string[] = [];
		let chars = 0;
		for (const [i, cell] of notebook.getCells().entries()) {
			const label = `Cell ${i + 1} (${cell.kind === 1 ? "markup" : "code"}, ${cell.document.languageId})`;
			const text = cell.document.getText();
			cells.push(`${label}\n${text.slice(0, DIRTY_CONTEXT_LIMITS.documentChars)}`);
			chars += label.length + text.length;
			if (chars > DIRTY_CONTEXT_LIMITS.documentChars) { cells.push("[remaining notebook contents truncated]"); break; }
		}
		append(`${relative} [notebook backing cells]`, cells.join("\n\n"));
	}
	if (!sections.length) return "";
	return `[Unsaved editor context: current buffers scoped to this session; source files were NOT saved.]\n${sections.join("\n\n")}${omitted ? "\n[additional unsaved buffers omitted by context limits]" : ""}\n`;
}

export async function prepareDirtyContext(cwd: string | undefined): Promise<string> {
	if (!cwd) return "";
	if (!vscode.workspace.getConfiguration("ompPilot", vscode.Uri.file(cwd)).get<boolean>("attachDirtyBuffers", true)) return "";
	return dirtyContextFrom(vscode.workspace, cwd);
}
