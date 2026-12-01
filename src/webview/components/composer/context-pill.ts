// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { MentionKind } from "../../../shared/mentions";
import { h, icon } from "../../dom";

export const CONTEXT_DISPLAY: Record<MentionKind, { label: string; glyph: string }> = {
	selection: { label: "Editor Selection", glyph: "clipboard" },
	file: { label: "Active File", glyph: "clip" },
	problems: { label: "Problems", glyph: "warn" },
	git: { label: "Git Changes", glyph: "fork" },
	terminal: { label: "Terminal Output", glyph: "terminal" },
};

export function filePillLabel(displayPath: string): { label: string; location: string } {
	const trimmed = displayPath.replace(/[\\/]+$/, "") || displayPath;
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	return { label: trimmed.slice(slash + 1) || displayPath, location: slash < 0 ? "" : trimmed.slice(0, slash) || trimmed[0] };
}

export function contextPill({ className, label, location, glyph, title, removeLabel, remove, reselect }: {
	className: string;
	label: string;
	location?: string;
	glyph: string;
	title: string;
	removeLabel: string;
	remove: () => void;
	reselect?: (button: HTMLElement) => void;
}): HTMLElement {
	const body = h("span", { class: "draft-context-body" },
		icon(glyph, "draft-context-icon"),
		h("span", { class: "draft-context-label" }, label),
		location ? h("span", { class: "draft-context-location" }, location) : "",
	);
	let main: HTMLElement = body;
	if (reselect) {
		const button = h("button", { class: "draft-context-reselect", "aria-label": `Replace ${title}` }, body);
		button.addEventListener("click", () => reselect(button));
		main = button;
	}
	return h("span", { class: `draft-context-pill ${className}`, title }, main,
		h("button", { class: `draft-context-remove ${className === "mchip" ? "x" : "att-x"}`, title: removeLabel, "aria-label": removeLabel, onclick: remove }, icon("x")),
	);
}
