// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { CONTEXT_MENTIONS, formatPathMention } from "../../../shared/mentions";
import { SNIPPET_PREFIX } from "../../../shared/snippets";
import { slashCompletions, type CompletionItem } from "./completion";
import { CONTEXT_DISPLAY } from "./context-pill";
import { h, post } from "../../dom";
import type { VscodeTextarea } from "../../controls";
import type { SlashCommand } from "../../../shared/webview";

const PICK_FILE: CompletionItem = { label: "@File…", detail: "Search files to attach", insert: "" };
const CONTEXT_ITEMS: CompletionItem[] = [PICK_FILE, ...CONTEXT_MENTIONS.map(c => ({
	label: `@${CONTEXT_DISPLAY[c.name].label}`, detail: `@${c.name} · ${c.description}`, insert: c.name, badge: "context",
}))];

export function createComposerCompletion({ input, getCommands, setComposer, autosize, pickFiles }: {
	input: VscodeTextarea;
	getCommands: () => SlashCommand[];
	setComposer: (text: string) => void;
	autosize: () => void;
	pickFiles: () => boolean;
}) {
	const popup = h("div", { class: "popup hidden", id: "composer-completion", role: "listbox", "aria-label": "Completions" });

	let popupKind: "slash" | "file" | null = null;
	let popupItems: CompletionItem[] = [];
	let popupIndex = 0;
	let fileReq = 0;
	let fileTimer: number | undefined;
	let mentionItems: CompletionItem[] = [];
	let fileQuery: { text: string; start: number; end: number; selectionStart: number } | undefined;

	function currentFileQuery(): typeof fileQuery {
		const field = input.wrappedElement;
		return fileQuery?.text === input.value && fileQuery.selectionStart === field?.selectionStart && fileQuery.end === field?.selectionEnd ? fileQuery : undefined;
	}

	function hidePopup(): void {
		clearTimeout(fileTimer);
		fileReq++;
		fileQuery = undefined;
		popup.classList.add("hidden");
		input.setAttribute("aria-expanded", "false");
		input.removeAttribute("aria-activedescendant");
		const field = input.wrappedElement;
		if (field) {
			field.setAttribute("aria-expanded", "false");
			field.ariaActiveDescendantElement = null;
		}
		popupKind = null;
		popupItems = [];
		popupIndex = 0;
	}

	function showPopup(kind: "slash" | "file", items: typeof popupItems): void {
		if (!items.length) {
			hidePopup();
			return;
		}
		popupKind = kind;
		popupItems = items;
		popupIndex = Math.min(popupIndex, items.length - 1);
		popup.classList.remove("hidden");
		input.setAttribute("aria-expanded", "true");
		input.setAttribute("aria-activedescendant", `completion-${popupIndex}`);
		popup.replaceChildren(
			...items.map((it, i) =>
				h(
					"div",
					{
						id: `completion-${i}`, class: `pitem${i === popupIndex ? " active" : ""}`, role: "option", "aria-selected": String(i === popupIndex),
						onmousedown: (e: Event) => { if (e instanceof MouseEvent && e.button === 0) { e.preventDefault(); acceptPopup(i); } },
						onclick: () => { if (popupItems[i] === it) acceptPopup(i); },
					},
					h("span", { class: "plabel" }, it.label),
					it.badge ? h("span", { class: "pbadge" }, it.badge) : "",
					it.detail ? h("span", { class: "pdetail" }, it.detail) : "",
				),
			),
		);
		const active = popup.children[popupIndex];
		const field = input.wrappedElement;
		if (field) {
			field.setAttribute("aria-expanded", "true");
			// The textarea's shadow root cannot resolve an external ID reference.
			field.ariaActiveDescendantElement = active;
		}
		active.scrollIntoView({ block: "nearest" });
	}

	function acceptPopup(i = popupIndex): void {
		const it = popupItems[i];
		if (!it) return;
		const pos = input.wrappedElement?.selectionStart ?? input.value.length;
		const file = popupKind === "file" ? currentFileQuery() : undefined;
		if (popupKind === "file" && !file) { hidePopup(); return; }
		const after = input.value.slice(pos);
		if (popupKind === "slash" && it.insert.startsWith(`/${SNIPPET_PREFIX}`)) {
			// Snippets replace the command with their text (placeholders filled by the extension).
			setComposer(after.trimStart());
			input.wrappedElement?.setSelectionRange(0, 0);
			post({ type: "expandSnippet", name: it.insert.slice(SNIPPET_PREFIX.length + 1) });
		} else if (popupKind === "slash") {
			setComposer(`${it.insert} ${after.trimStart()}`);
			input.wrappedElement?.setSelectionRange(it.insert.length + 1, it.insert.length + 1);
		} else if (file) {
			const fromButton = file.start === file.end;
			const prefix = input.value.slice(0, file.start);
			const suffix = input.value.slice(file.end);
			if (it === PICK_FILE) {
				if (!pickFiles()) return;
				if (!fromButton) {
					setComposer(prefix + suffix);
					input.wrappedElement?.setSelectionRange(prefix.length, prefix.length);
				}
			} else {
				const spaceBefore = fromButton && /\S$/.test(prefix) ? " " : "";
				const spaceAfter = fromButton && /^\s/.test(suffix) ? "" : " ";
				const next = `${prefix}${spaceBefore}${it.badge === "context" ? `@${it.insert}` : formatPathMention(it.insert)}${spaceAfter}`;
				setComposer(next + suffix);
				input.wrappedElement?.setSelectionRange(next.length, next.length);
			}
		}
		hidePopup();
		autosize();
		input.focus();
	}

	function updateCompletion(): void {
		hidePopup();
		const pos = input.wrappedElement?.selectionStart ?? 0;
		const before = input.value.slice(0, pos);
		const slash = /^\/([\w:.-]*(?:\s+[\w:.-]*)?)$/.exec(before);
		if (slash) {
			showPopup("slash", slashCompletions(getCommands(), slash[1]));
			return;
		}
		const at = /(?:^|\s)@([\w./-]*)$/.exec(before);
		if (!at || pos !== input.wrappedElement?.selectionEnd) return;
		const q = at[1].toLowerCase();
		fileQuery = { text: input.value, start: pos - at[1].length - 1, end: pos, selectionStart: pos };
		mentionItems = q ? CONTEXT_ITEMS.filter(item => (item === PICK_FILE ? "file" : item.insert).startsWith(q)) : CONTEXT_ITEMS;
		if (mentionItems.length) showPopup("file", mentionItems);
		if (q) {
			const reqId = fileReq;
			fileTimer = window.setTimeout(() => post({ type: "suggestFiles", reqId, query: at[1] }), 120);
		}
	}

	function openContext(): void {
		input.focus();
		const field = input.wrappedElement;
		if (!field) return;
		hidePopup();
		// Use an insertion point after the selection without putting a temporary @ in the draft.
		fileQuery = { text: input.value, start: field.selectionEnd, end: field.selectionEnd, selectionStart: field.selectionStart };
		showPopup("file", CONTEXT_ITEMS);
	}

	function onKeydown(e: KeyboardEvent): boolean {
		if (e.isComposing || (popupKind === "file" && !currentFileQuery())) {
			hidePopup();
			return false;
		}
		if (popupKind && popupItems.length) {
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				popupIndex = (popupIndex + (e.key === "ArrowDown" ? 1 : -1) + popupItems.length) % popupItems.length;
				showPopup(popupKind, popupItems);
				return true;
			}
			if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) {
				e.preventDefault();
				acceptPopup();
				return true;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				hidePopup();
				return true;
			}
		}
		return false;
	}

	function showFileSuggestions(reqId: number, files: string[]): void {
		if (reqId !== fileReq || !currentFileQuery()) return;
		showPopup("file", [...mentionItems, ...files.map(f => ({ label: `@${f}`, insert: f }))]);
	}

	return { el: popup, hide: hidePopup, update: updateCompletion, openContext, onKeydown, showFileSuggestions };
}
