// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { UiRequest } from "../../../shared/protocol";
import { isAnswerRequestMethod } from "../../../shared/transcript-output";
import { h, icon, post, rec, str } from "../../dom";
import { VscodeButton, VscodeCheckbox, VscodeRadio, VscodeTextarea, VscodeTextfield } from "../../controls";
import { renderQuestionSummary } from "../transcript/question-summary-view";
import { projectFormQuestions, renderFormDialog } from "./form-dialog";

type DialogControl = VscodeButton | VscodeCheckbox | VscodeRadio | VscodeTextarea | VscodeTextfield;
const CONTROL_SELECTOR = "vscode-button, vscode-checkbox, vscode-radio, vscode-textarea, vscode-textfield";

type AskAnswer = { id: string; selectedOptions: string[]; customInput?: string };
type Step = { el: HTMLElement; accepted?: AskAnswer };
type Entry = { steps: Step[]; pending: boolean; inline: boolean; formHtml?: string; askCallId?: string };
type AskCall = { id: string; html: string; started: boolean; preview?: Step; requestId?: string };

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" };

/** Mirrors OMP's recoverAskHtml: formDialog receives the raw HTML or this exact legacy conversion. */
function askHtml(args: unknown): string | undefined {
	if (typeof args === "string") return args;
	const call = rec(args);
	if (typeof call?.html === "string") return call.html;
	if (!Array.isArray(call?.questions) || !call.questions.length) return;
	const escape = (value: string) => value.replace(/[&<>"']/g, char => HTML_ESCAPES[char]);
	let html = "<form>";
	for (const [index, raw] of call.questions.entries()) {
		const question = rec(raw);
		if (typeof question?.question !== "string") return;
		const name = escape(str(question.id) || `q${index + 1}`);
		const type = question.multi === true ? "checkbox" : "radio";
		html += `<fieldset><legend>${escape(question.question)}</legend>`;
		const options = Array.isArray(question.options) ? question.options : [];
		for (const [at, rawOption] of options.entries()) {
			const option = rec(rawOption);
			const label = option ? option.label : rawOption;
			if (typeof label !== "string") return;
			const text = escape(label);
			const description = typeof option?.description === "string" ? ` — ${escape(option.description)}` : "";
			const checked = question.recommended === at ? " checked" : "";
			html += `<label><input type="${type}" name="${name}" value="${text}"${checked}> ${text}${description}</label>`;
		}
		if (!options.length) html += `<textarea name="${name}"></textarea>`;
		html += "</fieldset>";
	}
	return html + "</form>";
}

function focusControl(control: HTMLElement | null): void {
	if (!control || !document.hasFocus()) return;
	const focus = () => {
		if (document.hasFocus() && control.isConnected && !control.closest("[hidden]")) control.focus();
	};
	if (control instanceof VscodeButton || control instanceof VscodeCheckbox || control instanceof VscodeRadio || control instanceof VscodeTextarea || control instanceof VscodeTextfield) {
		if (!control.hasUpdated || control instanceof VscodeTextarea || control instanceof VscodeTextfield) {
			const active = document.activeElement;
			void control.updateComplete.then(() => {
				if (!control.disabled && (document.activeElement === active || document.activeElement === document.body)) focus();
			});
		} else if (!control.disabled) focus();
	} else focus();
}

function initialControl(dialog: HTMLElement): HTMLElement | null {
	return dialog.querySelector<HTMLElement>("[data-initial-focus]:not([disabled]):not(:disabled)")
		?? dialog.querySelector<HTMLElement>(CONTROL_SELECTOR) ?? dialog;
}

function setControlsDisabled(dialog: HTMLElement, disabled: boolean): void {
	for (const control of dialog.querySelectorAll<DialogControl>(CONTROL_SELECTOR)) control.disabled = disabled;
	const form = dialog.querySelector<HTMLFieldSetElement>(".dform-fields");
	if (form) form.disabled = disabled;
}

function clearPasswords(dialog: HTMLElement): void {
	// Secret values live only in this DOM, never in persisted webview state.
	for (const field of dialog.querySelectorAll<VscodeTextfield>('vscode-textfield[type="password"]')) {
		field.value = "";
		if (field.hasUpdated) field.wrappedElement.value = "";
	}
	for (const field of dialog.querySelectorAll<HTMLInputElement>('input[type="password"]')) field.value = "";
}

function updateAnswerStatus(step: Step, waiting: boolean): void {
	const badge = step.el.querySelector<HTMLElement>(".dwaiting");
	if (!badge) return;
	badge.hidden = !waiting;
	badge.textContent = step.accepted ? "Answer accepted" : "Awaiting answer";
	badge.classList.toggle("success", !!step.accepted);
	badge.classList.toggle("waiting", !step.accepted);
	if (waiting) step.el.setAttribute("aria-describedby", badge.id);
	else step.el.removeAttribute("aria-describedby");
}

/** Assigned requests own their DOM until the host resolves or withdraws them. */
export class Dialogs {
	readonly el = h("div", { class: "dialogs" });
	private readonly panel = h("div", { class: "question-panel", id: "questions-panel", hidden: true });
	private readonly previous = h("button", { class: "icon-btn question-prev", title: "Previous question", "aria-label": "Previous question", onclick: () => this.navigate(-1) }, icon("chevron"));
	private readonly next = h("button", { class: "icon-btn question-next", title: "Next question", "aria-label": "Next question", onclick: () => this.navigate(1) }, icon("chevron"));
	private readonly countLabel = h("span");
	private readonly toggle = h("button", { class: "question-toggle", "aria-controls": this.panel.id, "aria-expanded": "false", onclick: () => {
		const opening = this.panel.hidden === true;
		const focused = this.panel.contains(document.activeElement);
		this.setExpanded(opening);
		if (opening) {
			this.hasChosenStep = true;
			this.focusCurrent();
		} else if (focused) focusControl(this.toggle);
	} }, h("span", { class: "question-disclosure", "aria-hidden": "true" }, icon("chevron")), this.countLabel);
	private readonly position = h("span", { class: "question-position", role: "status" });
	private readonly pagination = h("div", { class: "questions-pagination", hidden: true }, this.position, this.previous, this.next);
	readonly questions = h("div", { class: "questions", hidden: true },
		h("div", { class: "questions-nav", role: "group", "aria-label": "Question navigation" }, this.toggle, this.pagination), this.panel);
	private readonly entries = new Map<string, Entry>();
	private readonly asks = new Map<string, AskCall>();
	private steps: Step[] = [];
	private index = 0;
	private hasChosenStep = false;
	private nextDialogId = 0;

	constructor(private readonly composer: HTMLElement) {
		this.questions.addEventListener("keydown", event => {
			if (event.key !== "Escape" || event.isComposing || this.panel.hidden) return;
			event.preventDefault();
			event.stopPropagation();
			this.setExpanded(false);
			focusControl(this.toggle);
		});
	}

	get hasPending(): boolean {
		return this.entries.size > 0;
	}

	reviewPending(): void {
		if (!this.hasPending) return;
		if (this.steps[this.index]) {
			focusControl(this.toggle);
		} else {
			const generic = this.el.querySelector<HTMLElement>(".dialog");
			if (generic) focusControl(initialControl(generic));
		}
	}

	matchesAssignedAskForm(args: unknown): boolean {
		const html = askHtml(args);
		if (!html) return false;
		for (const entry of this.entries.values()) if (entry.formHtml === html) return true;
		return false;
	}

	announceAsk(id: string, args: unknown, started = false): void {
		if (!id) return;
		const existing = this.asks.get(id);
		if (existing?.requestId || (existing?.started && !started)) return;
		const html = askHtml(args) || existing?.html;
		if (!html || (existing?.html === html && (!started || existing.started))) return;
		const previous = this.steps[this.index];
		const focused = document.activeElement;
		const call: AskCall = existing ?? { id, html, started };
		const oldPreview = call.preview;
		if (html !== call.html) {
			call.html = html;
			oldPreview?.el.remove();
			call.preview = undefined;
		}
		call.started ||= started;
		this.asks.set(id, call);
		const preferred = this.reconcileAsks(previous);
		const request = call.requestId ? this.entries.get(call.requestId) : undefined;
		this.refresh(previous, focused, oldPreview && oldPreview === previous ? request?.steps[0] ?? call.preview : preferred);
	}

	finishAsk(id: string): void {
		const call = this.asks.get(id);
		if (!call) return;
		const focused = document.activeElement;
		this.asks.delete(id);
		if (!call.preview) return;
		call.preview.el.remove();
		this.refresh(this.steps[this.index], focused);
	}

	clearAskPreviews(): void {
		for (const entry of this.entries.values()) entry.askCallId = undefined;
		if (!this.asks.size) return;
		const focused = document.activeElement;
		for (const call of this.asks.values()) call.preview?.el.remove();
		this.asks.clear();
		this.refresh(this.steps[this.index], focused);
	}

	private reconcileAsks(previous: Step | undefined): Step | undefined {
		let preferred: Step | undefined;
		if (!this.asks.size) return;
		const claim = (call: AskCall, id: string, entry: Entry): void => {
			entry.askCallId = call.id;
			call.requestId = id;
			if (call.preview && call.preview === previous) preferred = entry.steps[0];
			call.preview?.el.remove();
			call.preview = undefined;
		};
		for (const [id, entry] of this.entries) {
			const call = entry.askCallId ? this.asks.get(entry.askCallId) : undefined;
			if (call && !call.requestId && call.html === entry.formHtml) claim(call, id, entry);
		}
		const claims = new Set<string>();
		const candidates = new Map<string, AskCall | null>();
		for (const call of this.asks.values()) {
			if (call.requestId) claims.add(call.requestId);
			else {
				const candidate = candidates.get(call.html);
				if (candidate === undefined || (candidate && !candidate.started && call.started)) candidates.set(call.html, call);
				else if (candidate?.started && call.started) candidates.set(call.html, null);
			}
		}
		const forms = new Map<string, string | null>();
		for (const [id, entry] of this.entries) {
			const html = entry.formHtml;
			if (html !== undefined && !entry.askCallId && !claims.has(id) && candidates.get(html)) forms.set(html, forms.has(html) ? null : id);
		}
		// The RPC form may be assigned before its tool-start event reaches the webview. Match
		// the complete HTML; for identical exclusive calls, use their stable announcement order
		// unless a known start identifies the running call. Never choose between identical requests.
		for (const [html, id] of forms) {
			const call = candidates.get(html);
			const entry = id ? this.entries.get(id) : undefined;
			if (id && call && entry) claim(call, id, entry);
		}
		for (const [id, call] of this.asks) {
			if (call.preview || call.requestId) continue;
			const summary = renderQuestionSummary(projectFormQuestions(call.html));
			const preview = h("section", { class: "dialog queued-ask", hidden: true, tabindex: "-1", "data-tool-call-id": id },
				h("div", { class: "dheader" }, h("div", { class: "dtitle" }, "Form from omp"), h("span", { class: "status-pill waiting" }, "Queued")),
				summary, h("div", { class: "dim small" }, "You can answer when omp opens this form."));
			call.preview = { el: preview };
			this.panel.append(preview);
		}
		return preferred;
	}

	replace(requests: UiRequest[]): void {
		const previous = this.steps[this.index];
		const focused = document.activeElement;
		const assigned = new Set(requests.map(request => request.id));
		let changed = false;
		let removedFocus = false;
		for (const id of this.entries.keys()) if (!assigned.has(id)) {
			const entry = this.entries.get(id);
			removedFocus ||= !!entry?.steps.some(step => step.el.contains(focused));
			this.deleteEntry(id);
			changed = true;
		}
		for (const request of requests) {
			if (this.entries.has(request.id)) continue;
			const inline = isAnswerRequestMethod(request.method);
			const questions = inline && request.method === "ask" && Array.isArray(request.questions) ? request.questions : [];
			const steps = questions.length
				? Array.from(questions, (question, index) => this.render(request, inline, { question: rec(question) ?? {}, index }))
				: [this.render(request, inline)];
			const formHtml = request.method === "form" && typeof request.html === "string" ? request.html
				: request.method === "ask" ? askHtml({ questions: request.questions }) : undefined;
			this.entries.set(request.id, { steps, pending: false, inline, formHtml });
			for (const step of steps) {
				if (inline) this.panel.append(step.el);
				else { step.el.hidden = false; this.el.append(step.el); }
			}
			if (!inline && document.activeElement === document.body) focusControl(initialControl(steps[0].el));
			changed = true;
		}
		if (changed) this.refresh(previous, focused, this.reconcileAsks(previous));
		if (removedFocus) this.restoreFocus();
	}

	remove(id: string): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		const removedFocus = entry.steps.some(step => step.el.contains(document.activeElement));
		const previous = this.steps[this.index];
		const focused = document.activeElement;
		this.deleteEntry(id);
		this.refresh(previous, focused);
		if (removedFocus) this.restoreFocus();
	}

	private deleteEntry(id: string): boolean {
		const entry = this.entries.get(id);
		if (!entry) return false;
		for (const step of entry.steps) {
			clearPasswords(step.el);
			step.el.remove();
		}
		return this.entries.delete(id);
	}

	private restoreFocus(): void {
		if (!this.questions.hidden) this.focusCurrent();
		else {
			const generic = this.el.querySelector<HTMLElement>(".dialog:not([aria-busy])");
			focusControl(generic ? initialControl(generic) : this.composer);
		}
	}

	private refresh(previous: Step | undefined, focused: Element | null, preferred = previous): void {
		this.steps = [...this.entries.values()].filter(entry => entry.inline).flatMap(entry => entry.steps);
		for (const call of this.asks.values()) if (call.preview) this.steps.push(call.preview);
		// An implicitly shown queued preview can become a later step when requests arrive.
		// Keep the first step selected until the user opens the bar or navigates.
		const retainedIndex = this.hasChosenStep && preferred ? this.steps.indexOf(preferred) : -1;
		const fallback = this.hasChosenStep ? Math.min(this.index, Math.max(0, this.steps.length - 1)) : 0;
		this.show(retainedIndex >= 0 ? retainedIndex : fallback, previous);
		if ((this.questions.hidden && this.questions.contains(focused)) || (previous !== this.steps[this.index] && previous?.el.contains(focused))) this.restoreFocus();
		else if ((focused === this.previous && this.previous.disabled) || (focused === this.next && this.next.disabled)) focusControl(this.toggle);
	}

	private show(index: number, previous: Step | undefined): void {
		this.index = index;
		const current = this.steps[index];
		if (previous && previous !== current) previous.el.hidden = true;
		if (current && previous !== current) {
			current.el.hidden = false;
			this.panel.scrollTop = 0;
		}
		this.questions.hidden = !current;
		if (!current) {
			this.hasChosenStep = false;
			this.setExpanded(false);
		}
		const count = this.steps.length;
		this.countLabel.textContent = `Questions (${count})`;
		this.position.textContent = `${index + 1} of ${count}`;
		this.pagination.hidden = count < 2;
		this.previous.disabled = index <= 0;
		this.next.disabled = index + 1 >= count;
	}

	private setExpanded(expanded: boolean): void {
		this.panel.hidden = !expanded;
		this.toggle.setAttribute("aria-expanded", String(expanded));
	}

	private navigate(delta: number): void {
		const index = this.index + delta;
		if (index < 0 || index >= this.steps.length) return;
		this.hasChosenStep = true;
		const previous = this.steps[this.index];
		const focused = document.activeElement;
		this.show(index, previous);
		if (previous.el.contains(focused)) this.focusCurrent();
		else if ((focused === this.previous && this.previous.disabled) || (focused === this.next && this.next.disabled)) focusControl(this.toggle);
	}

	private focusCurrent(): void {
		const step = this.steps[this.index];
		focusControl(step && !this.panel.hidden ? initialControl(step.el) : this.toggle);
	}

	reject(id: string, message: string): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		entry.pending = false;
		const current = this.steps[this.index];
		for (const step of entry.steps) {
			step.el.removeAttribute("aria-busy");
			updateAnswerStatus(step, true);
			step.el.querySelector(".dpending")?.remove();
			step.el.querySelector(".derror")?.remove();
			setControlsDisabled(step.el, false);
			step.el.append(h("div", { class: "derror", role: "alert" }, message));
			if ((!entry.inline || (step === current && !this.panel.hidden)) && document.activeElement === step.el) focusControl(initialControl(step.el));
		}
	}

	private accept(id: string, step: Step, answer: AskAnswer): void {
		const entry = this.entries.get(id);
		if (!entry || entry.pending || this.panel.hidden || this.steps[this.index] !== step) return;
		step.accepted = answer;
		updateAnswerStatus(step, true);
		const at = entry.steps.indexOf(step);
		const unanswered = entry.steps.findIndex((candidate, index) => index > at && !candidate.accepted);
		const next = unanswered >= 0 ? unanswered : entry.steps.findIndex(candidate => !candidate.accepted);
		if (next >= 0) {
			step.el.querySelector(".derror")?.remove();
			this.show(this.index + next - at, step);
			this.focusCurrent();
		} else {
			// The RPC settles the request, not individual questions. Keep protocol order even after revisiting steps.
			this.respond(id, step, { answers: entry.steps.map(candidate => candidate.accepted) });
		}
	}

	private respond(id: string, step: Step, response: Record<string, unknown>): void {
		const entry = this.entries.get(id);
		if (!entry || entry.pending || (entry.inline && (this.panel.hidden || this.steps[this.index] !== step))) return;
		const focused = step.el.contains(document.activeElement);
		entry.pending = true;
		for (const candidate of entry.steps) {
			candidate.el.setAttribute("aria-busy", "true");
			updateAnswerStatus(candidate, false);
			candidate.el.querySelector(".derror")?.remove();
			setControlsDisabled(candidate.el, true);
			candidate.el.append(h("div", { class: "dpending dim", role: "status" }, "Submitting…"));
			clearPasswords(candidate.el);
		}
		if (focused) step.el.focus();
		post({ type: "uiResponse", res: { id, ...response } });
	}

	private render(req: UiRequest, inline: boolean, ask?: { question: Record<string, unknown>; index: number }): Step {
		const titleId = `dialog-title-${++this.nextDialogId}`;
		const questionId = `${titleId}-question`;
		const box = h("section", { class: "dialog", role: "dialog", hidden: inline, "aria-labelledby": ask ? `${titleId} ${questionId}` : titleId,
			tabindex: "-1", "data-request-id": req.id, "data-question-index": ask ? String(ask.index) : undefined });
		const step: Step = { el: box };
		const title = h("div", { class: "dtitle", id: titleId }, str(req.title) || (req.method === "form" ? "Form from omp" : req.method === "ask" ? "Questions from omp" : req.method));
		const respond = (response: Record<string, unknown>) => this.respond(req.id, step, response);
		const cancel = h("button", { class: "secondary", onclick: () => respond({ cancelled: true }) }, "Dismiss");
		if (isAnswerRequestMethod(req.method)) {
			box.append(h("div", { class: "dheader" }, title, h("span", { class: "dwaiting status-pill waiting", id: `${titleId}-status` }, "Awaiting answer")));
			updateAnswerStatus(step, true);
		} else box.append(title);
		if (!inline) box.addEventListener("keydown", event => {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			event.stopPropagation();
			respond({ cancelled: true });
		});
		switch (req.method) {
			case "select": {
				const options = Array.isArray(req.options) ? req.options.map(String) : [];
				const details = Array.isArray(req.optionDetails) ? req.optionDetails : [];
				const initial = typeof req.initialIndex === "number" && req.initialIndex >= 0 && req.initialIndex < options.length ? req.initialIndex : 0;
				const count = typeof req.markableCount === "number" ? req.markableCount : options.length;
				const checked = Array.isArray(req.checkedIndices) ? req.checkedIndices : [];
				const list = h(req.selectionMarker === "radio" ? "vscode-radio-group" : req.selectionMarker === "checkbox" ? "vscode-checkbox-group" : "div", { class: "options", role: req.selectionMarker === "radio" ? "radiogroup" : "group", "aria-label": str(req.title) || "Options" });
				const controls: Array<VscodeButton | VscodeCheckbox | VscodeRadio> = [];
				options.forEach((option, index) => {
					const marked = index < count && (req.selectionMarker === "radio" || req.selectionMarker === "checkbox");
					const selected = req.selectionMarker === "checkbox" ? checked.includes(index) : index === initial;
					const description = str(rec(details[index])?.description);
					const control = h(marked ? req.selectionMarker === "radio" ? "vscode-radio" : "vscode-checkbox" : "button", { class: `option${marked && selected ? " selected" : ""}`, "data-initial-focus": index === initial, name: `${titleId}-selection`, value: option, onclick: () => respond({ value: option }) }, h("span", { class: "olabel" }, option), description ? h("span", { class: "odesc" }, description) : "");
					if (control instanceof VscodeCheckbox || control instanceof VscodeRadio) control.checked = selected;
					control.addEventListener("keydown", event => {
						if (control instanceof VscodeButton || (event.key !== "Enter" && event.key !== " ")) return;
						event.preventDefault();
						respond({ value: option });
					});
					controls.push(control);
					list.append(control);
				});
				list.addEventListener("focusin", event => {
					if (req.selectionMarker !== "radio") return;
					controls.forEach(control => {
						if (!(control instanceof VscodeRadio)) return;
						const selected = event.target === control;
						control.classList.toggle("selected", selected);
						control.checked = selected;
					});
				});
				list.addEventListener("keydown", event => {
					if (!(event instanceof KeyboardEvent)) return;
					const at = controls.findIndex(control => control === document.activeElement);
					const next = event.key === "ArrowDown" ? (at + 1) % controls.length : event.key === "ArrowUp" ? (at - 1 + controls.length) % controls.length : event.key === "Home" ? 0 : event.key === "End" ? controls.length - 1 : null;
					if (next === null || !controls.length) return;
					event.preventDefault();
					event.stopImmediatePropagation();
					controls[next].focus();
				}, { capture: true });
				box.append(list, h("div", { class: "dactions" }, cancel));
				break;
			}
			case "confirm":
				box.append(h("div", { class: "dmsg" }, str(req.message)), h("div", { class: "dactions" }, h("button", { onclick: () => respond({ confirmed: true }) }, "Yes"), h("button", { class: "secondary", onclick: () => respond({ confirmed: false }) }, "No"), cancel));
				break;
			case "input":
			case "editor": {
				const field = req.method === "editor" ? h("vscode-textarea", { class: "dinput", rows: "6", "aria-labelledby": titleId }) : h("vscode-textfield", { class: "dinput", type: req.secret ? "password" : "text", autocomplete: "off", "aria-labelledby": titleId, placeholder: str(req.placeholder) });
				field.value = req.method === "editor" ? str(req.prefill) : "";
				const submit = () => respond({ value: field.value });
				field.addEventListener("keydown", rawEvent => {
					const event = rawEvent as KeyboardEvent;
					if (event.key === "Enter" && !event.isComposing && (req.method === "input" || event.metaKey || event.ctrlKey || (req.promptStyle === true && !event.shiftKey))) {
						event.preventDefault();
						submit();
					}
				});
				box.append(field, h("div", { class: "dactions" }, h("button", { onclick: submit }, "Submit"), cancel));
				break;
			}
			case "form":
				renderFormDialog(box, str(req.html), cancel, respond);
				break;
			case "ask":
				if (ask) this.renderAsk(req.id, step, ask.question, questionId, ask.index, cancel);
				else box.append(h("div", { class: "dmsg" }, "This request contains no questions."),
					h("div", { class: "dactions" }, h("button", { onclick: () => respond({ answers: [] }) }, "Accept answer"), cancel));
				break;
			default:
				box.append(cancel);
		}
		return step;
	}

	private renderAsk(id: string, step: Step, question: Record<string, unknown>, questionId: string, index: number, cancel: VscodeButton): void {
		const options = Array.isArray(question.options) ? question.options.map(option => rec(option) ?? {}) : [];
		const selected = new Set<number>();
		const multi = question.multi === true;
		const prompt = str(question.question);
		const wrap = h("div", { class: "question", role: "group", "aria-labelledby": questionId, "data-question-index": String(index) }, question.header ? h("span", { class: "chip" }, str(question.header)) : "", h("div", { class: "dtitle", id: questionId }, prompt));
		const list = h(multi ? "vscode-checkbox-group" : "vscode-radio-group", { class: "options", "aria-labelledby": questionId });
		const other = h("vscode-textfield", { class: "dinput", type: "text", placeholder: "Other (type your own)…", "aria-label": `Other answer: ${prompt}` });
		const controls: Array<VscodeCheckbox | VscodeRadio> = [];
		const refresh = () => {
			for (const [optionIndex, control] of controls.entries()) {
				const checked = selected.has(optionIndex);
				control.classList.toggle("selected", checked);
				control.checked = checked;
			}
			if (step.accepted) {
				step.accepted = undefined;
				updateAnswerStatus(step, true);
			}
		};
		const clearOther = () => {
			other.value = "";
			if (other.hasUpdated) other.wrappedElement.value = "";
		};
		const accept = () => {
			const customInput = other.value.trim();
			const selectedOptions = options.filter((_, optionIndex) => selected.has(optionIndex)).map(option => str(option.label));
			this.accept(id, step, { id: str(question.id), selectedOptions, ...(customInput ? { customInput } : {}) });
		};
		options.forEach((option, optionIndex) => {
			const control = h(multi ? "vscode-checkbox" : "vscode-radio", { class: "option", name: questionId, value: str(option.label) }, h("span", { class: "olabel" }, str(option.label), question.recommended === optionIndex ? h("span", { class: "rec" }, "recommended") : ""), option.description ? h("span", { class: "odesc" }, str(option.description)) : "", option.preview ? h("pre", { class: "opreview" }, str(option.preview)) : "");
			control.addEventListener("change", () => {
				if (multi) {
					if (control.checked) selected.add(optionIndex);
					else selected.delete(optionIndex);
				} else if (control.checked) {
					selected.clear();
					selected.add(optionIndex);
					clearOther();
				}
				refresh();
			});
			control.addEventListener("keydown", event => {
				if (event.key !== "Enter" || event.isComposing) return;
				event.preventDefault();
				control.click();
			});
			controls.push(control);
			list.append(control);
		});
		list.addEventListener("keydown", event => {
			if (multi || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
			selected.clear();
			controls.forEach((control, optionIndex) => { if (control.checked) selected.add(optionIndex); });
			clearOther();
			refresh();
		});
		other.addEventListener("input", () => {
			if (!multi && other.value.trim()) selected.clear();
			refresh();
		});
		other.addEventListener("keydown", event => {
			if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); accept(); }
		});
		wrap.append(list, other);
		step.el.append(wrap, h("div", { class: "dactions" }, h("button", { onclick: accept }, "Accept answer"), cancel));
	}
}
