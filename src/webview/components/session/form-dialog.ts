// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { boundedString, validFormData, WEBVIEW_LIMITS } from "../../../shared/webview-message";
import { h } from "../../dom";
import type { VscodeButton } from "../../controls";
import type { QuestionSummary } from "../../../shared/question-summary";


type Answer = string | number | string[];
type AnswerData = Record<string, Answer>;
type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
type TextControl = HTMLInputElement | HTMLTextAreaElement;
type TextField = { kind: "text"; name: string; label: string; control: TextControl };
type SelectField = { kind: "select"; name: string; label: string; control: HTMLSelectElement; multiple: boolean };
type ChoiceOption = { control: HTMLInputElement; label: string; required: boolean; row: HTMLElement };
type ChoiceField = {
	kind: "choice";
	name: string;
	label: string;
	type: "checkbox" | "radio";
	multiple: boolean;
	group: string;
	options: ChoiceOption[];
	other?: { choice: HTMLInputElement; text: HTMLInputElement };
};
type Field = TextField | SelectField | ChoiceField;

const MAX_HTML = 128 * 1024;
const MAX_NODES = 2048;
const MAX_DEPTH = 40;
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const CONTEXT_TAGS = {
	address: true, article: true, aside: true, b: true, blockquote: true, br: true, caption: true, code: true, dd: true, div: true,
	dl: true, dt: true, em: true, fieldset: true, figcaption: true, figure: true, footer: true, h1: true, h2: true, h3: true,
	h4: true, h5: true, h6: true, header: true, hr: true, i: true, kbd: true, legend: true, li: true, main: true, ol: true, p: true,
	pre: true, s: true, samp: true, section: true, small: true, span: true, strong: true, sub: true, sup: true, table: true,
	tbody: true, td: true, tfoot: true, th: true, thead: true, tr: true, ul: true,
} as const;
const INPUT_TYPES: Readonly<Partial<Record<string, true>>> = {
	text: true, password: true, number: true, range: true, email: true, url: true, search: true, tel: true, hidden: true, checkbox: true, radio: true,
};
const CONTROL_TAGS: Readonly<Partial<Record<string, true>>> = { input: true, textarea: true, select: true };
let nextFormId = 0;

function contextTag(tag: string): keyof typeof CONTEXT_TAGS | undefined {
	if (tag === "a" || tag === "label") return "span"; // Show text, not model-directed links or label bindings.
	if (tag === "details") return "section";
	if (tag === "summary") return "h4";
	return Object.hasOwn(CONTEXT_TAGS, tag) ? tag as keyof typeof CONTEXT_TAGS : undefined;
}

function sourceControlType(control: Element): string | undefined {
	const tag = control.localName;
	if (tag !== "input") return Object.hasOwn(CONTROL_TAGS, tag) ? tag : undefined;
	const type = (control.getAttribute("type") ?? "text").toLowerCase();
	return Object.hasOwn(INPUT_TYPES, type) ? type : undefined;
}

/** The only HTML sink is a detached template. Its inert nodes are never moved into the page. */
function parseSource(html: string): { root: DocumentFragment | Element; elements: Element[] } | undefined {
	if (html.length > MAX_HTML || !html.trim()) return;
	const template = document.createElement("template");
	template.innerHTML = html;
	let root: DocumentFragment | Element = template.content;
	for (const form of template.content.querySelectorAll("form")) {
		if (form.namespaceURI !== HTML_NAMESPACE) continue;
		root = form;
		break;
	}
	const elements: Element[] = [];
	let nodes = 0;
	function visit(parent: Node, depth: number, retained: boolean): boolean {
		for (const child of parent.childNodes) {
			if (++nodes > MAX_NODES || depth > MAX_DEPTH) return false;
			const element = child instanceof Element && child.namespaceURI === HTML_NAMESPACE ? child : undefined;
			const tag = element?.localName ?? "";
			if (retained && element && (tag === "label" || Object.hasOwn(CONTROL_TAGS, tag))) elements.push(element);
			if (!visit(child, depth + 1, retained && contextTag(tag) !== undefined)) return false;
		}
		return true;
	}
	return visit(root, 1, true) ? { root, elements } : undefined;
}

function sourceConcealed(element: Element): boolean {
	return element.hasAttribute("hidden") || element.getAttribute("aria-hidden")?.trim().toLowerCase() === "true";
}

function sourceVisible(element: Element): boolean {
	for (let node: Element | null = element; node; node = node.parentElement) {
		if (sourceConcealed(node)) return false;
	}
	return true;
}

function sourceDisabled(element: Element): boolean {
	return element.matches(":disabled") || element.closest("[inert]") !== null;
}

function labelText(element: Element, suppressedLabels?: ReadonlySet<Element>): string {
	let text = "";
	function visit(node: Node): void {
		for (const child of node.childNodes) {
			if (child instanceof Text) text += child.data;
			else if (child instanceof Element && !suppressedLabels?.has(child) && child.namespaceURI === HTML_NAMESPACE && contextTag(child.localName) && sourceVisible(child)) {
				if (child.localName === "br") text += " ";
				else visit(child);
			}
		}
	}
	visit(element);
	return text.replace(/\s+/g, " ").trim();
}

function sourceLabels(elements: Element[]): { labels: Map<Element, string>; used: Set<Element>; concealedChoices: Map<string, Set<string>> } {
	const labelable = elements.filter(element => {
		const type = sourceControlType(element);
		return type && type !== "hidden" && sourceVisible(element) && element.getAttribute("name");
	});
	const concealedControls = elements.filter(element => sourceControlType(element) && !sourceVisible(element));
	const concealedIds = new Set(concealedControls.flatMap(element => element.id ? [element.id] : []));
	const concealedLabels = new Set<Element>(concealedControls.flatMap(element => {
		const label = element.closest("label");
		return label ? [label] : [];
	}));
	const concealedChoices = new Map<string, Set<string>>();
	for (const control of concealedControls) {
		const type = sourceControlType(control);
		const name = control.getAttribute("name");
		if ((type !== "radio" && type !== "checkbox") || !name) continue;
		const label = control.closest("label") ?? elements.find(element => element.localName === "label" && element.getAttribute("for") === control.id);
		const text = (label ? labelText(label) : "") || control.getAttribute("aria-label")?.trim() || control.getAttribute("title")?.trim() || control.getAttribute("value") || name;
		let choices = concealedChoices.get(name);
		if (!choices) concealedChoices.set(name, choices = new Set());
		choices.add(text);
	}
	const controlsById = new Map<string, Element>();
	for (const element of labelable) {
		if (element.id && !controlsById.has(element.id)) controlsById.set(element.id, element);
	}
	const labels = new Map<Element, string>();
	const used = new Set<Element>();
	const wrapping = new Map<Element, string>();
	for (const element of elements) {
		if (element.localName !== "label" || !sourceVisible(element)) continue;
		const id = element.getAttribute("for");
		if (id !== null && concealedIds.has(id)) { used.add(element); continue; }
		const text = labelText(element);
		if (id !== null) {
			const control = controlsById.get(id);
			if (control && !labels.has(control) && text) {
				labels.set(control, text);
				used.add(element);
			}
		} else {
			wrapping.set(element, text);
			if (concealedLabels.has(element)) used.add(element);
		}
	}
	for (const control of labelable) {
		const label = control.closest("label");
		const text = label ? wrapping.get(label) : undefined;
		if (label && text) {
			labels.set(control, text);
			used.add(label);
		}
	}
	return { labels, used, concealedChoices };
}
/** Reuse the dialog's inert parser and label association to retain only safe display text. */
export function projectFormQuestions(html: string, answers?: ReadonlyMap<string, { question: string; answer: string }>): QuestionSummary[] {
	const parsed = parseSource(html);
	if (!parsed) return [];
	const { labels, used, concealedChoices } = sourceLabels(parsed.elements);
	const context = Array.from(parsed.root.querySelectorAll("h1, h2, h3, h4, h5, h6, p"))
		.filter(element => element.namespaceURI === HTML_NAMESPACE && contextTag(element.localName) && sourceVisible(element))
		.map(element => labelText(element, used)).filter(Boolean);
	const questions: QuestionSummary[] = [];
	const groups = new Map<Element | string, QuestionSummary & { name: string; choices: string[]; choice: boolean; allowsOther: boolean; concealedChoices: Set<string> }>();
	const privateNames = new Set<string>();
	for (const control of parsed.elements) {
		const visible = sourceVisible(control);
		const type = sourceControlType(control);
		const name = control.getAttribute("name");
		if (!type || !name) continue;
		if (!visible || type === "hidden" || type === "password") {
			if (type !== "radio" && type !== "checkbox") privateNames.add(name);
			continue;
		}
		const choice = type === "radio" || type === "checkbox";
		const label = labels.get(control) || control.getAttribute("aria-label")?.trim() || control.getAttribute("title")?.trim() || "";
		const fieldset = control.closest("fieldset");
		const key = choice ? name : control;
		let group = groups.get(key);
		if (!group) {
			const legend = fieldset?.querySelector("legend");
			group = { name, heading: legend && sourceVisible(legend) ? labelText(legend, used) : "", prompt: choice ? "" : label, choices: [], choice: choice || type === "select", allowsOther: choice, concealedChoices: new Set(concealedChoices.get(name)) };
			groups.set(key, group);
		}
		if (choice) {
			if (label) group.choices.push(label);
			else group.allowsOther = false;
		} else if (type === "select") {
			for (const option of control.querySelectorAll("option")) {
				const text = labelText(option);
				if (!sourceVisible(option)) { if (text) group.concealedChoices.add(text); continue; }
				if (text) group.choices.push(text);
			}
		}
	}
	const fieldPrompts = new Set<string>();
	for (const { name, heading, prompt: fieldPrompt, choices, choice, allowsOther, concealedChoices } of groups.values()) {
		const submitted = privateNames.has(name) ? undefined : answers?.get(name);
		const answer = submitted?.answer && (!choice || isDisplayChoiceAnswer(submitted.answer, choices, allowsOther, concealedChoices)) ? submitted.answer : undefined;
		// The native result can name a field using concealed source text. Only reuse a prompt we projected locally.
		const reportedQuestion = submitted?.question;
		const question = fieldPrompt || (!heading && reportedQuestion && (context.includes(reportedQuestion) || choices.includes(reportedQuestion)) ? reportedQuestion : undefined);
		if (heading) fieldPrompts.add(heading);
		if (question) fieldPrompts.add(question);
		if (question || heading || choices.length || answer) questions.push({ heading, prompt: question || "", choices, answer });
	}
	const prompt = context.filter(text => !fieldPrompts.has(text)).join(" ");
	if (prompt) questions.unshift({ prompt, choices: [] });
	return questions;
}

function isDisplayChoiceAnswer(answer: string, choices: readonly string[], allowsOther: boolean, concealedChoices: ReadonlySet<string>): boolean {
	const starts = new Set([0]);
	for (const start of starts) {
		// A concealed option can collide with free-text answers, so only accept Other when none exist.
		if (allowsOther && choices.length > 1 && concealedChoices.size === 0 && answer.startsWith("Other: ", start)) return true;
		for (const label of choices) {
			if (!answer.startsWith(label, start)) continue;
			const end = start + label.length;
			if (end === answer.length) return true;
			if (answer.startsWith(", ", end)) starts.add(end + 2);
		}
	}
	return false;
}

function intAttr(source: Element, attr: string, max: number, min = 0): number | undefined {
	const value = source.getAttribute(attr)?.trim() ?? "";
	if (!/^\d+$/.test(value)) return;
	const number = Number(value);
	return number >= min && number <= max ? number : undefined;
}

/** Allow one variable-width repetition of a single atom, not arbitrary model-authored regex code. */
function safePattern(pattern: string): boolean {
	if (!pattern || pattern.length > 128) return false;
	// No groups, alternation, backreferences or nested classes; fixed repeats are bounded.
	const atom = /(?:\[(?:\\[^1-9kpP]|[^\\[\]])+\]|\\[^1-9kpP]|[^\\[\](){}|*+?])(?:(\{(\d{1,3})(?:,(\d{0,3}))?\})|([+*?]))?/gy;
	let end = 0;
	let variable = false;
	let fixedWidth = 0;
	for (let match = atom.exec(pattern); match; match = atom.exec(pattern)) {
		const [, repeat, min, max, shorthand] = match;
		if (Number(max) > 128) return false;
		fixedWidth += repeat ? Number(min) : 1;
		if (fixedWidth > 128) return false;
		if (shorthand || (max !== undefined && min !== max)) {
			if (variable) return false;
			variable = true;
		}
		end = atom.lastIndex;
	}
	return end === pattern.length;
}

function makeText(source: Element, type: string, name: string, label: string, id: string): TextField {
	const disabled = sourceDisabled(source);
	const attrs = { id, required: !disabled && source.hasAttribute("required"), disabled, readonly: source.hasAttribute("readonly"), autocomplete: "off", placeholder: source.getAttribute("placeholder") ?? undefined };
	const control = source.localName === "textarea"
		? h("textarea", { ...attrs, rows: String(intAttr(source, "rows", 12, 1) ?? 4) })
		: h("input", { ...attrs, type });
	if (control instanceof HTMLInputElement && (type === "number" || type === "range")) {
		for (const attr of ["min", "max", "step"] as const) {
			const value = source.getAttribute(attr)?.trim() ?? "";
			if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value)) && (attr !== "step" || Number(value) > 0)) control.setAttribute(attr, value);
		}
		if (source.getAttribute("step") === "any" || (type === "number" && !control.step)) control.step = "any";
	} else {
		control.maxLength = intAttr(source, "maxlength", WEBVIEW_LIMITS.text) ?? WEBVIEW_LIMITS.text;
		const minLength = intAttr(source, "minlength", WEBVIEW_LIMITS.text);
		if (minLength !== undefined) control.minLength = minLength;
		if (control instanceof HTMLInputElement) {
			const pattern = source.getAttribute("pattern");
			if (pattern && safePattern(pattern)) {
				control.pattern = pattern;
				control.maxLength = Math.min(control.maxLength, 4096);
			}
		}
	}
	const value = source.localName === "textarea" ? source.textContent ?? "" : source.getAttribute("value");
	if (value !== null) control.value = value;
	return { kind: "text", name, label, control };
}

function makeSelect(source: Element, options: NodeListOf<HTMLOptionElement>, name: string, label: string, id: string): SelectField {
	const disabled = sourceDisabled(source);
	const control = h("select", { id, multiple: source.hasAttribute("multiple"), disabled, required: !disabled && source.hasAttribute("required") });
	let firstEnabled = -1;
	let firstSelected = -1;
	let firstMarked = -1;
	for (const option of options) {
		if (!sourceVisible(option)) continue;
		const text = labelText(option);
		const disabled = sourceDisabled(option);
		const selected = option.hasAttribute("selected");
		const index = control.options.length;
		const item = h("option", { value: option.getAttribute("value") ?? text, disabled }, text);
		control.append(item);
		if (control.multiple) item.selected = selected;
		if (!disabled && firstEnabled < 0) firstEnabled = index;
		if (selected && !disabled && firstSelected < 0) firstSelected = index;
		if (selected && firstMarked < 0) firstMarked = index;
	}
	if (!control.multiple) control.selectedIndex = firstMarked < 0 ? firstEnabled : firstSelected >= 0 ? firstSelected : firstMarked;
	if (options.length && !control.options.length) control.disabled = true;
	return { kind: "select", name, label, control, multiple: control.multiple && options.length > 1 };
}

function choiceRow(control: HTMLInputElement, label: string): HTMLElement {
	return h("div", { class: "dform-choice" }, h("label", { for: control.id }, control, h("span", {}, label)));
}

function addOther(field: ChoiceField): void {
	if (field.options.length < 2 || field.options.some(option => /^other\b/i.test(option.label))) return;
	const last = field.options.findLast(option => !option.control.matches(":disabled"));
	if (!last) return;
	const choice = h("input", { type: field.type, name: field.group, id: `${field.group}-other` });
	const text = h("input", { type: "text", id: `${choice.id}-text`, autocomplete: "off", maxlength: String(WEBVIEW_LIMITS.text) });
	const detail = h("div", { class: "dform-field", hidden: true }, h("label", { for: text.id }, "Other answer"), text);
	const row = choiceRow(choice, "Other");
	row.append(detail);
	last.row.after(row);
	const refresh = () => { detail.hidden = !choice.checked; };
	choice.addEventListener("change", refresh);
	if (field.type === "radio") for (const option of field.options) option.control.addEventListener("change", refresh);
	field.other = { choice, text };
}

function formContents(html: string, body: HTMLElement): { fields: Field[]; defaults: Map<string, string> } | undefined {
	const parsed = parseSource(html);
	if (!parsed) return;
	const { labels, used } = sourceLabels(parsed.elements);
	const fields: Field[] = [];
	const defaults = new Map<string, string>();
	const groups = new Map<string, ChoiceField>();
	const checkboxCounts = new Map<string, number>();
	const names = new Set<string>();
	const prefix = `pilot-form-${++nextFormId}`;
	let nextId = 0;
	let overLimit = false;

	function drawControl(source: Element, parent: HTMLElement, concealed: boolean): void {
		const name = source.getAttribute("name") ?? "";
		if (!name) return;
		const type = sourceControlType(source);
		if (!type) return;
		// Concealment must not change the wire format of a checkbox group.
		if (type === "checkbox") checkboxCounts.set(name, (checkboxCounts.get(name) ?? 0) + 1);
		if (concealed && type !== "hidden") return;
		const choice = type === "checkbox" || type === "radio";
		names.add(name);
		if (!boundedString(name, 512, 1) || names.size > WEBVIEW_LIMITS.items) { overLimit = true; return; }
		if (type === "hidden") {
			if (!sourceDisabled(source)) defaults.set(name, source.getAttribute("value") ?? "");
			return;
		}
		const label = labels.get(source) || source.getAttribute("aria-label")?.trim() || source.getAttribute("title")?.trim();
		const id = `${prefix}-${++nextId}`;
		const nameLabel = name.replace(/[_-]+/g, " ").trim() || name.trim() || "Answer";
		if (choice) {
			const key = `${type}\0${name}`;
			let field = groups.get(key);
			if (!field) {
				field = { kind: "choice", type, name, label: nameLabel, group: `${id}-group`, options: [], multiple: false };
				groups.set(key, field);
				fields.push(field);
			}
			const value = source.getAttribute("value");
			const optionLabel = label || value || name;
			const control = h("input", { type, id, name: field.group, value: value ?? "on", disabled: sourceDisabled(source) });
			const row = choiceRow(control, optionLabel);
			field.options.push({ control, label: optionLabel, required: source.hasAttribute("required"), row });
			if (field.options.length > WEBVIEW_LIMITS.items) overLimit = true;
			// OMP starts a radio on the first enabled checked option in document order.
			if (source.hasAttribute("checked") && (type === "checkbox" || (!sourceDisabled(source) && !field.options.some(option => option.control.checked)))) control.checked = true;
			parent.append(row);
			return;
		}
		const fieldLabel = label || nameLabel;
		let field: TextField | SelectField;
		if (type === "select") {
			const options = source.querySelectorAll("option");
			if (options.length > WEBVIEW_LIMITS.items) { overLimit = true; return; }
			field = makeSelect(source, options, name, fieldLabel, id);
		} else field = makeText(source, type, name, fieldLabel, id);
		fields.push(field);
		const requirement = field.control.required ? h("span", { class: "dform-required", "aria-hidden": "true" }, " (required)") : null;
		parent.append(h("div", { class: "dform-field" }, h("div", {}, h("label", { for: id }, fieldLabel), requirement), field.control));
	}

	function draw(parent: HTMLElement, source: Node, controlsOnly = false, concealed = false): void {
		for (const node of source.childNodes) {
			if (node instanceof Text) {
				if (!controlsOnly && !concealed) parent.append(node.data);
				continue;
			}
			if (!(node instanceof Element) || node.namespaceURI !== HTML_NAMESPACE) continue;
			const hide = concealed || sourceConcealed(node);
			if (Object.hasOwn(CONTROL_TAGS, node.localName)) { drawControl(node, parent, hide); continue; }
			const tag = contextTag(node.localName);
			if (!tag) continue;
			if (hide || controlsOnly || used.has(node)) { draw(parent, node, true, hide); continue; }
			const element = h(tag);
			if (element instanceof HTMLFieldSetElement) element.disabled = node.hasAttribute("disabled");
			if (element instanceof HTMLTableCellElement) {
				element.colSpan = intAttr(node, "colspan", 30, 1) ?? 1;
				element.rowSpan = intAttr(node, "rowspan", 100, 1) ?? 1;
				const scope = node.getAttribute("scope");
				if (tag === "th" && (scope === "col" || scope === "row" || scope === "colgroup" || scope === "rowgroup")) element.scope = scope;
			}
			draw(element, node);
			parent.append(element);
		}
	}

	draw(body, parsed.root, false, parsed.root instanceof Element && !sourceVisible(parsed.root));
	if (overLimit || (!fields.length && !defaults.size && !body.textContent?.trim())) return;
	for (const group of groups.values()) {
		group.multiple = group.type === "checkbox" && (checkboxCounts.get(group.name) ?? 0) > 1;
		addOther(group);
		const requirement = group.options.find(option => option.required && !option.control.matches(":disabled"));
		if (!requirement) continue;
		if (group.type === "radio" || group.options.length === 1) requirement.control.required = true;
		const hint = group.options.length === 1 ? "Required" : group.type === "checkbox" ? "Choose at least one (required)" : "Choose an option (required)";
		requirement.row.prepend(h("div", { class: "dform-required" }, hint));
	}
	return { fields, defaults };
}

function firstControl(field: Field): Control | undefined {
	if (field.kind !== "choice") return field.control.matches(":disabled") ? undefined : field.control;
	let first: HTMLInputElement | undefined;
	for (const { control } of field.options) {
		if (control.matches(":disabled")) continue;
		if (field.type === "radio" && control.checked) return control;
		first ??= control;
	}
	return first;
}

function readAnswer(field: Field): { value?: Answer; error?: string; invalid?: Control } {
	if (field.kind === "choice") {
		const multi = field.multiple;
		const control = firstControl(field);
		if (!control) return {};
		const values = field.options.filter(option => option.control.checked && !option.control.matches(":disabled")).map(option => option.control.value);
		const other = field.other?.choice.checked && !field.other.choice.matches(":disabled") ? field.other.text : undefined;
		const typed = other?.value.trim();
		if (typed) values.push(typed);
		if (!values.length && field.options.some(option => option.required && !option.control.matches(":disabled"))) {
			return { error: other ? "Enter an Other answer or choose an option." : "Choose at least one option.", invalid: other ?? control };
		}
		return { value: multi ? values : values[0] };
	}
	if (field.kind === "select") {
		const control = field.control;
		if (control.matches(":disabled")) return {};
		const values = Array.from(field.control.selectedOptions).filter(option => !option.disabled).map(option => option.value);
		if (field.control.required && (!values.length || field.control.validity.valueMissing)) return { error: "Choose an option.", invalid: control };
		return { value: field.multiple ? values : values[0] };
	}
	const control = field.control;
	if (control.matches(":disabled")) return {};
	const text = control.value;
	if (control.validity.badInput) return { error: "Enter a number.", invalid: control };
	if (!text.trim() && control.required) return { error: "Enter a value.", invalid: control };
	if (text.trim() && control.minLength >= 0 && text.length < control.minLength) return { error: `Enter at least ${control.minLength} characters.`, invalid: control };
	if (control.maxLength >= 0 && text.length > control.maxLength) return { error: `Enter no more than ${control.maxLength} characters.`, invalid: control };
	if (control.validity.patternMismatch) return { error: `Enter a value matching ${control.getAttribute("pattern")}.`, invalid: control };
	if (!control.validity.valid) return { error: control.validationMessage, invalid: control };
	const value = control instanceof HTMLInputElement && (control.type === "number" || control.type === "range") && text !== "" ? control.valueAsNumber : text;
	return { value };
}

/** Draw a passive form preview and submit only locally collected answers through Dialogs. */
export function renderFormDialog(box: HTMLElement, html: string, cancel: VscodeButton, respond: (response: { data: AnswerData }) => void): void {
	box.classList.add("dform");
	// A disabled fieldset handles pending state without erasing source-disabled controls on retry.
	const fieldsRegion = h("fieldset", { class: "dform-fields", "aria-label": "Form questions" });
	const body = h("div", { class: "dform-body" }, fieldsRegion);
	const form = formContents(html, fieldsRegion);
	box.append(body);
	if (!form) {
		fieldsRegion.replaceChildren(h("p", {}, "This form is empty, unsupported, or too large to display. Dismiss it and ask OMP for a simpler form."));
		box.append(h("div", { class: "dactions" }, cancel));
		return;
	}
	const error = h("div", { class: "dform-error", id: `pilot-form-error-${nextFormId}`, role: "alert" });
	let invalid: Control | undefined;
	const clearError = () => {
		invalid?.removeAttribute("aria-invalid");
		invalid?.removeAttribute("aria-describedby");
		invalid = undefined;
		error.textContent = "";
	};
	const submit = () => {
		if (fieldsRegion.disabled) return;
		clearError();
		const data: AnswerData = Object.create(null);
		for (const [name, value] of form.defaults) data[name] = value;
		for (const field of form.fields) {
			const result = readAnswer(field);
			if (result.error) {
				invalid = result.invalid;
				const label = field.label.length > 120 ? `${field.label.slice(0, 119)}…` : field.label;
				error.textContent = `${label}: ${result.error}`;
				invalid?.setAttribute("aria-invalid", "true");
				invalid?.setAttribute("aria-describedby", error.id);
				invalid?.focus();
				return;
			}
			if (result.value !== undefined) data[field.name] = result.value;
		}
		if (!validFormData(data)) {
			error.textContent = "These answers are too large or contain unsupported characters. Shorten your answers or select fewer options, then try again.";
			return;
		}
		respond({ data });
	};
	for (const field of form.fields) {
		const control = firstControl(field);
		if (!control) continue;
		control.setAttribute("data-initial-focus", "");
		break;
	}
	fieldsRegion.addEventListener("input", clearError);
	fieldsRegion.addEventListener("keydown", event => {
		if (event.key !== "Enter" || event.isComposing) return;
		const target = event.target;
		if (target instanceof HTMLTextAreaElement ? event.ctrlKey || event.metaKey : target instanceof HTMLInputElement && !["radio", "checkbox", "range"].includes(target.type)) {
			event.preventDefault();
			submit();
		}
	});
	box.append(error, h("div", { class: "dactions" }, h("button", { onclick: submit }, "Submit"), cancel));
}
