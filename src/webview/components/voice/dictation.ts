// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { OmpFrame } from "../../../shared/protocol";
import { str } from "../../dom";
import type { VscodeTextarea } from "../../controls";
import type { ComposerDraftChange } from "../composer/composer";

type DraftRange = { start: number; end: number };
type DictationSpan = DraftRange & { ownsSeparator: boolean };

/** Without a native selection, cover every equivalent minimal edit position (e.g. repeated text). */
function changedRange(previous: string, next: string): DraftRange {
	const limit = Math.min(previous.length, next.length);
	let prefix = 0;
	let suffix = 0;
	while (prefix < limit && previous[prefix] === next[prefix]) prefix++;
	while (suffix < limit && previous[previous.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
	const unchanged = Math.min(limit, prefix + suffix);
	return { start: unchanged - suffix, end: previous.length - (unchanged - prefix) };
}

function trackEdit(span: DictationSpan, edit: DraftRange, delta: number): boolean {
	if (edit.start >= span.end || edit.start === edit.end && delta === 0) return true;
	if (edit.end > span.start) return false;
	// Spoken text and its joining space have separate ownership. A note can touch the latter.
	if (span.ownsSeparator && edit.end === span.start && (edit.start !== edit.end || delta !== 0)) span.ownsSeparator = false;
	span.start += delta;
	span.end += delta;
	return true;
}

export function createDictation({ input, setComposer, runtimeStatuses, renderFooter }: {
	input: VscodeTextarea;
	setComposer: (text: string) => void;
	runtimeStatuses: Map<string, string>;
	renderFooter: () => void;
}) {
	const retired = new Set<string>();
	let active: { id: string; span: DictationSpan | undefined } | undefined;
	let beforeEdit: (DraftRange & { event: InputEvent }) | undefined;
	let applyingDictation = false;

	input.addEventListener("beforeinput", event => {
		const field = input.wrappedElement;
		beforeEdit = active?.span && field && event instanceof InputEvent
			? { start: field.selectionStart, end: field.selectionEnd, event }
			: undefined;
	});

	function onDraftChange(previous: string, next: string, change: ComposerDraftChange): void {
		const intent = beforeEdit;
		beforeEdit = undefined;
		const span = active?.span;
		if (applyingDictation || !active || !span) return;
		if (change === "replace") {
			// Whole-draft programmatic replacements carry no ownership for the old span.
			active.span = undefined;
			return;
		}
		if (change !== "input") {
			// Apply from right to left so earlier edit coordinates still refer to the original draft.
			for (let i = change.length - 1; i >= 0; i--) {
				const edit = change[i];
				if (!trackEdit(span, edit, edit.insertedLength - (edit.end - edit.start))) {
					active.span = undefined;
					break;
				}
			}
			return;
		}
		const delta = next.length - previous.length;
		let edit: DraftRange | undefined;
		if (intent && !intent.event.defaultPrevented) {
			const type = intent.event.inputType;
			const { start, end } = intent;
			// An IME may replace its composition even when the exposed selection is a caret.
			const composing = type === "insertCompositionText" && start === end;
			const selectsInsertion = type.startsWith("insert") && !composing && type !== "insertReplacementText" && type !== "insertFromDrop";
			if (selectsInsertion || type.startsWith("delete") && start !== end) edit = intent;
			else if (type.startsWith("delete") && delta < 0) {
				if (type.endsWith("Backward")) edit = { start: start + delta, end };
				if (type.endsWith("Forward")) edit = { start, end: end - delta };
			}
			// History actions report the current caret, not the range they will undo or redo.
			if (!edit && !composing && type !== "historyUndo" && type !== "historyRedo") {
				active.span = undefined;
				return;
			}
		}
		if (edit && (edit.start < 0 || edit.end > previous.length || edit.end + delta < edit.start ||
			!next.startsWith(previous.slice(0, edit.start)) || !next.endsWith(previous.slice(edit.end)))) {
			active.span = undefined;
			return;
		}
		if (!edit && previous === next) return;
		if (!trackEdit(span, edit ?? changedRange(previous, next), delta)) active.span = undefined;
	}

	function replaceSpan(span: DictationSpan, text: string): void {
		const current = input.value;
		const inserting = span.start === span.end;
		let start = span.start;
		const end = span.end;
		const separator = inserting && text && start > 0 && !/\s/.test(current[start - 1]) ? " " : "";
		if (!text && span.ownsSeparator) start--;
		const replacement = separator + text;
		if (current.slice(start, end) === replacement) return;
		const next = current.slice(0, start) + replacement + current.slice(end);
		const field = document.activeElement === input ? input.wrappedElement : undefined;
		const selectionStart = field?.selectionStart ?? 0;
		const selectionEnd = field?.selectionEnd ?? 0;
		const direction = field?.selectionDirection;
		span.start = start + separator.length;
		span.end = start + replacement.length;
		if (inserting || !text) span.ownsSeparator = separator !== "";
		applyingDictation = true;
		try { setComposer(next); }
		finally { applyingDictation = false; }
		if (field) {
			const adjust = (offset: number): number => offset >= end ? offset + span.end - end : Math.min(offset, span.end);
			field.setSelectionRange(adjust(selectionStart), adjust(selectionEnd), direction);
		}
	}

	function handleDictation(ev: OmpFrame): void {
		const id = str(ev.captureId);
		if (!id || retired.has(id)) return;
		if (ev.type === "dictation_state") {
			if (active?.id !== id) {
				if (active) retired.add(active.id);
				beforeEdit = undefined;
				const start = input.value.length;
				active = { id, span: { start, end: start, ownsSeparator: false } };
			}
			runtimeStatuses.set("dictation", `Dictation: ${str(ev.state)}`);
			renderFooter();
			return;
		}
		if (active?.id !== id) return;
		if (active.span) replaceSpan(active.span, str(ev.text));
		if (ev.type === "dictation_end") {
			reset();
			renderFooter();
		}
	}

	function reset(): void {
		if (active) retired.add(active.id);
		active = undefined;
		beforeEdit = undefined;
		runtimeStatuses.delete("dictation");
	}

	return { onEvent: handleDictation, onDraftChange, reset };
}
