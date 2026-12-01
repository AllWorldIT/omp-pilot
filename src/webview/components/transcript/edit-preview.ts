// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { parseOmpDiff, type FileDiff } from "../../../shared/diff";
import { sameReceived } from "../../../shared/tool-result";
import { h, icon, rec, str } from "../../dom";
import { languageFor } from "../../highlight";
import { renderFileDiff } from "./diffview";

interface ProposedFile {
	path: string;
	rename: string;
	diff: string;
	error: string;
}

/** A final diff replaces the proposed patch for that file, not its diagnostics. */
export function proposedFiles(files: readonly unknown[], replacedPaths: ReadonlySet<string>, resolvePath: (path: string) => string): ProposedFile[] {
	const proposed: ProposedFile[] = [];
	for (const value of files) {
		const file = rec(value);
		const path = str(file?.path);
		if (!path) continue;
		const diff = replacedPaths.has(resolvePath(path)) ? "" : str(file?.diff);
		const error = str(file?.error);
		if (diff || error) proposed.push({ path, rename: str(file?.rename), diff, error });
	}
	return proposed;
}

/** Preserve the entire patch as text when the numbered renderer cannot represent it. */
export function numberedEditDiff(patch: string): FileDiff | undefined {
	if (patch.includes("\r") || !/^[+\- ] *\d+\|/m.test(patch) || !patch.split("\n").every(line => /^(?:[+\- ] *\d+\|[^\n]*|…|)$/.test(line))) return;
	return parseOmpDiff(patch);
}

export function rawEditDiff(patch: string): HTMLElement {
	return h("pre", { class: "out edit-patch", tabindex: "0", "aria-label": "Patch" }, patch);
}

const rendered = new WeakMap<HTMLElement, { file: ProposedFile; element: HTMLElement }[]>();

/** Update the contents, never the native disclosure or its open state. */
export function renderProposedFiles(host: HTMLElement, files: readonly ProposedFile[], onChange: () => void): boolean {
	const previous = rendered.get(host) ?? [];
	let changed = host.childElementCount !== previous.length || previous.length !== files.length;
	if (host.childElementCount !== previous.length) host.replaceChildren();
	const next = files.map((file, index) => {
		const old = previous[index];
		if (old?.element.parentElement === host && sameReceived(old.file, file)) return old;
		const name = file.rename ? `${file.path} → ${file.rename}` : file.path;
		const element = h("section", { class: "file-block proposed-file", "aria-label": name },
			h("div", { class: "file-head" }, icon("file", "dim"), h("span", {}, name)));
		if (file.diff) {
			const numbered = numberedEditDiff(file.diff);
			element.append(numbered ? renderFileDiff(numbered, { language: languageFor(file.path), onExpand: onChange }) : rawEditDiff(file.diff));
		}
		if (file.error) element.append(h("pre", { class: "out error", tabindex: "0" }, `Preview error: ${file.error}`));
		if (old?.element.parentElement === host) old.element.replaceWith(element);
		else host.append(element);
		changed = true;
		return { file, element };
	});
	for (let i = files.length; i < previous.length; i++) previous[i].element.remove();
	rendered.set(host, next);
	return changed;
}
