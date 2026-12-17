// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { CONTEXT_MENTIONS, formatPathMention } from "../../../shared/mentions";
import { SNIPPET_PREFIX } from "../../../shared/snippets";
import { slashCompletions, type CompletionItem } from "./completion";
import { CONTEXT_DISPLAY } from "./context-pill";
import { h, post } from "../../dom";
import type { VscodeTextarea } from "../../controls";
import type { SlashCommand } from "../../../shared/webview";
import { createPopupPosition, revealPopupItem } from "./popup-position";

const PICK_FILE: CompletionItem = { label: "@File…", detail: "Search files to attach", insert: "" };
const CONTEXT_ITEMS: CompletionItem[] = [PICK_FILE, ...CONTEXT_MENTIONS.map(c => ({
	label: `@${CONTEXT_DISPLAY[c.name].label}`, detail: `@${c.name} · ${c.description}`, insert: c.name, badge: "context",
}))];

export function createComposerCompletion({ input, getCommands, replaceComposerRange, autosize, pickFiles, notice }: {
	input: VscodeTextarea;
	getCommands: () => SlashCommand[];
	replaceComposerRange: (start: number, end: number, text: string) => void;
	autosize: () => void;
	pickFiles: () => boolean;
	notice: (message: string) => void;
}) {
	const popup = h("div", { class: "popup hidden", id: "composer-completion", role: "listbox", "aria-label": "Completions", onmousedown: e => {
		// Keep the draft focused during pointer interaction with the list.
		if (e instanceof MouseEvent && e.button === 0) e.preventDefault();
	} });

	let popupKind: "slash" | "file" | null = null;
	let popupItems: CompletionItem[] = [];
	let popupIndex = 0;
	const positioning = createPopupPosition(popup, () => popup.children[popupIndex], hidePopup, { widthAnchor: input });
	let fileReq = 0;
	let fileTimer: number | undefined;
	let mentionItems: CompletionItem[] = [];
	let slashQuery: { text: string; selectionStart: number; selectionEnd: number } | undefined;
	let fileQuery: { text: string; start: number; end: number; selectionStart: number } | undefined;

	function currentFileQuery(): typeof fileQuery {
		const field = input.wrappedElement;
		return fileQuery?.text === input.value && fileQuery.selectionStart === field?.selectionStart && fileQuery.end === field?.selectionEnd ? fileQuery : undefined;
	}

	function resetQueries(): void {
		clearTimeout(fileTimer);
		fileReq++;
		fileQuery = undefined;
		slashQuery = undefined;
	}

	function closePopup(): void {
		if (!popupKind) return;
		positioning.close();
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

	function hidePopup(): void {
		resetQueries();
		closePopup();
	}

	function showPopup(kind: "slash" | "file", items: typeof popupItems, anchor: HTMLElement = input): void {
		if (!items.length) {
			hidePopup();
			return;
		}
		popupKind = kind;
		popupItems = items;
		popupIndex = Math.min(popupIndex, items.length - 1);
		popup.classList.remove("hidden");
		input.setAttribute("aria-expanded", "true");
		popup.replaceChildren(
			...items.map((it, i) =>
				h(
					"div",
					{
						id: `completion-${i}`, class: "pitem", role: "option", "aria-selected": "false",
						onmousedown: e => {
							if (popupItems[i] !== it || !(e instanceof MouseEvent) || e.button !== 0) return;
							e.preventDefault();
							acceptPopup(i);
						},
						onclick: () => { if (popupItems[i] === it) acceptPopup(i); },
					},
					h("span", { class: "plabel" }, it.label),
					it.badge ? h("span", { class: "pbadge" }, it.badge) : "",
					it.detail ? h("span", { class: "pdetail" }, it.detail) : "",
				),
			),
		);
		input.wrappedElement?.setAttribute("aria-expanded", "true");
		positioning.open(anchor);
		if (popupKind) setActiveItem(popupIndex);
	}

	function setActiveItem(index: number): void {
		if (index !== popupIndex) {
			const previous = popup.children[popupIndex];
			previous.classList.remove("active");
			previous.setAttribute("aria-selected", "false");
			popupIndex = index;
		}
		const active = popup.children[index];
		active.classList.add("active");
		active.setAttribute("aria-selected", "true");
		input.setAttribute("aria-activedescendant", active.id);
		const field = input.wrappedElement;
		// The textarea's shadow root cannot resolve an external ID reference.
		if (field) field.ariaActiveDescendantElement = active;
		revealPopupItem(popup, active);
	}

	function acceptPopup(i = popupIndex): void {
		const it = popupItems[i];
		if (!it) return;
		const file = popupKind === "file" ? currentFileQuery() : undefined;
		if (popupKind === "file" && !file) { hidePopup(); return; }
		if (popupKind === "slash") {
			const field = input.wrappedElement;
			if (!slashQuery || !field || slashQuery.text !== input.value || slashQuery.selectionStart !== field.selectionStart || slashQuery.selectionEnd !== field.selectionEnd) {
				hidePopup();
				return;
			}
			const after = slashQuery.text.slice(slashQuery.selectionStart);
			if (it.insert.startsWith(`/${SNIPPET_PREFIX}`)) {
				// Snippets replace the command with their text (placeholders filled by the extension).
				replaceComposerRange(0, slashQuery.text.length - after.trimStart().length, "");
				field.setSelectionRange(0, 0);
				post({ type: "expandSnippet", name: it.insert.slice(SNIPPET_PREFIX.length + 1) });
			} else {
				replaceComposerRange(0, slashQuery.selectionStart, `${it.insert}${/^\s/.test(after) ? "" : " "}`);
				field.setSelectionRange(it.insert.length + 1, it.insert.length + 1);
			}
		} else if (file) {
			const fromButton = file.start === file.end;
			const prefix = input.value.slice(0, file.start);
			const suffix = input.value.slice(file.end);
			if (it === PICK_FILE) {
				if (!pickFiles()) return;
				if (!fromButton) {
					replaceComposerRange(file.start, file.end, "");
					input.wrappedElement?.setSelectionRange(prefix.length, prefix.length);
				}
			} else {
				const token = it.badge === "context" ? `@${it.insert}` : formatPathMention(it.insert);
				if (token === undefined) {
					hidePopup();
					notice("This path cannot be inserted as a mention. Attach it by path instead.");
					return;
				}
				const spaceBefore = fromButton && /\S$/.test(prefix) ? " " : "";
				const spaceAfter = fromButton && /^\s/.test(suffix) ? "" : " ";
				const replacement = `${spaceBefore}${token}${spaceAfter}`;
				replaceComposerRange(file.start, file.end, replacement);
				const caret = file.start + replacement.length;
				input.wrappedElement?.setSelectionRange(caret, caret);
			}
		}
		hidePopup();
		autosize();
		input.focus();
	}

	function updateCompletion(): void {
		const field = input.wrappedElement;
		resetQueries();
		if (!field) { closePopup(); return; }
		popupIndex = 0;
		const { selectionStart: pos, selectionEnd } = field;
		const text = input.value;
		const before = text.slice(0, pos);
		const slash = /^\/([\w:.-]*(?:\s+[\w:.-]*)?)$/.exec(before);
		if (slash) {
			slashQuery = { text, selectionStart: pos, selectionEnd };
			showPopup("slash", slashCompletions(getCommands(), slash[1]));
			return;
		}
		const at = /(?:^|\s)@([\p{L}\p{M}\p{N}_./-]*)$/u.exec(before);
		if (!at || pos !== selectionEnd) { closePopup(); return; }
		const q = at[1].toLowerCase();
		fileQuery = { text, start: pos - at[1].length - 1, end: pos, selectionStart: pos };
		mentionItems = q ? CONTEXT_ITEMS.filter(item => (item === PICK_FILE ? "file" : item.insert).startsWith(q)) : CONTEXT_ITEMS;
		if (mentionItems.length) showPopup("file", mentionItems);
		else closePopup();
		if (q && fileQuery) {
			const reqId = fileReq;
			fileTimer = window.setTimeout(() => post({ type: "suggestFiles", reqId, query: at[1] }), 120);
		}
	}

	function openContext(anchor: HTMLElement): void {
		input.focus();
		const field = input.wrappedElement;
		if (!field) return;
		hidePopup();
		// Use an insertion point after the selection without putting a temporary @ in the draft.
		fileQuery = { text: input.value, start: field.selectionEnd, end: field.selectionEnd, selectionStart: field.selectionStart };
		showPopup("file", CONTEXT_ITEMS, anchor);
	}

	function onKeydown(e: KeyboardEvent): boolean {
		if (e.isComposing) { hidePopup(); return false; }
		if (!popupKind || !popupItems.length) return false;
		if (e.key === "Escape") {
			e.preventDefault();
			hidePopup();
			return true;
		}
		if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) {
			e.preventDefault();
			if (!e.repeat) acceptPopup();
			return true;
		}
		if (popupKind === "file" && !currentFileQuery()) { hidePopup(); return false; }
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			setActiveItem((popupIndex + (e.key === "ArrowDown" ? 1 : -1) + popupItems.length) % popupItems.length);
			return true;
		}
		return false;
	}

	function showFileSuggestions(reqId: number, files: string[]): void {
		if (reqId !== fileReq || !currentFileQuery()) return;
		showPopup("file", [...mentionItems, ...files.map(f => ({ label: `@${f}`, insert: f }))]);
	}

	return { el: popup, hide: hidePopup, update: updateCompletion, openContext, onKeydown, showFileSuggestions };
}
