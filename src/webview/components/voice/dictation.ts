// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { OmpFrame } from "../../../shared/protocol";
import { str } from "../../dom";
import type { VscodeTextarea } from "../../controls";

export function createDictation({ input, setComposer, runtimeStatuses, renderFooter }: {
	input: VscodeTextarea;
	setComposer: (text: string) => void;
	runtimeStatuses: Map<string, string>;
	renderFooter: () => void;
}) {
	const dictationCaptures = new Map<string, { base: string; preview: string; done: boolean }>();
	let activeDictation: string | undefined;

	function handleDictation(ev: OmpFrame): void {
		const id = str(ev.captureId);
		if (!id) return;
		let capture = dictationCaptures.get(id);
		if (capture?.done) return;
		if (ev.type === "dictation_state") {
			capture ??= { base: input.value, preview: "", done: false };
			dictationCaptures.set(id, capture);
			activeDictation = id;
			runtimeStatuses.set("dictation", `Dictation: ${str(ev.state)}`);
			renderFooter();
			return;
		}
		if (!capture || activeDictation !== id) return;
		const expected = `${capture.base}${capture.base && capture.preview ? " " : ""}${capture.preview}`;
		const text = str(ev.text);
		if (input.value === expected || input.value === capture.base) setComposer(`${capture.base}${capture.base && text ? " " : ""}${text}`);
		else if (ev.type === "dictation_end" && text) setComposer(`${input.value}${input.value ? " " : ""}${text}`);
		capture.preview = text;
		if (ev.type === "dictation_end") {
			capture.done = true;
			activeDictation = undefined;
			runtimeStatuses.delete("dictation");
			renderFooter();
		}
	}

	function reset(): void {
		dictationCaptures.clear();
		activeDictation = undefined;
	}

	return { onEvent: handleDictation, reset };
}
