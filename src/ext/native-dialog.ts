// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as crypto from "node:crypto";
import * as vscode from "vscode";
import type { UiRequest } from "../shared/protocol";
import type { NativeDialog } from "./dialogs";

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";
const htmlEntities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, char => htmlEntities[char]);

interface Choice extends vscode.QuickPickItem { value: string; other?: boolean; radioLabel?: string; radioDescription?: string }

async function pick(items: Choice[], title: string, signal: AbortSignal, multi = false, initial?: number): Promise<readonly Choice[] | undefined> {
	if (signal.aborted) return undefined;
	const { promise, resolve } = Promise.withResolvers<readonly Choice[] | undefined>();
	const picker = vscode.window.createQuickPick<Choice>();
	picker.title = title;
	picker.ignoreFocusOut = true;
	picker.canSelectMany = multi;
	picker.items = items;
	picker.selectedItems = multi ? items.filter(item => item.picked) : [];
	if (initial !== undefined && items[initial]) picker.activeItems = [items[initial]];
	let settled = false;
	const finish = (value: readonly Choice[] | undefined) => {
		if (settled) return;
		settled = true;
		signal.removeEventListener("abort", withdraw);
		for (const sub of subs) sub.dispose();
		picker.dispose();
		resolve(value);
	};
	const withdraw = () => finish(undefined);
	const subs = [picker.onDidAccept(() => {
		const selected = picker.selectedItems;
		if (multi || selected.length > 0) finish(selected);
	}), picker.onDidHide(() => finish(undefined))];
	if (items.some(item => item.radioLabel !== undefined)) {
		let activeIndex = initial ?? 0;
		subs.push(picker.onDidChangeActive(active => {
			const index = items.indexOf(active[0]);
			if (index < 0 || index === activeIndex) return;
			activeIndex = index;
			items.forEach((item, at) => {
				if (item.radioLabel === undefined) return;
				item.label = `${at === index ? "◉" : "○"} ${item.radioLabel}`;
				item.description = [item.radioDescription, at === index ? "checked" : "not checked"].filter(Boolean).join(" · ");
			});
			picker.items = items;
			picker.activeItems = [items[index]];
		}));
	}
	signal.addEventListener("abort", withdraw, { once: true });
	picker.show();
	return promise;
}

async function input(title: string, signal: AbortSignal, options: { value?: string; password?: boolean; placeHolder?: string } = {}): Promise<string | undefined> {
	if (signal.aborted) return undefined;
	const cancellation = new vscode.CancellationTokenSource();
	const abort = () => cancellation.cancel();
	signal.addEventListener("abort", abort, { once: true });
	try { return await vscode.window.showInputBox({ title, ignoreFocusOut: true, ...options }, cancellation.token); }
	finally { signal.removeEventListener("abort", abort); cancellation.dispose(); }
}

function dialogPanel<T>(viewType: string, title: string, signal: AbortSignal, render: (nonce: string) => string, answer: (message: Record<string, unknown>) => T | undefined): Promise<T | undefined> {
	if (signal.aborted) return Promise.resolve(undefined);
	const { promise, resolve } = Promise.withResolvers<T | undefined>();
	const panel = vscode.window.createWebviewPanel(viewType, title, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
	let settled = false;
	const finish = (value: T | undefined, close = true) => {
		if (settled) return;
		settled = true;
		signal.removeEventListener("abort", withdraw);
		for (const sub of subs) sub.dispose();
		if (close) { panel.webview.html = ""; panel.dispose(); }
		resolve(value);
	};
	const withdraw = () => finish(undefined);
	const subs = [panel.onDidDispose(() => finish(undefined, false)), panel.webview.onDidReceiveMessage((raw: unknown) => {
		const message = record(raw);
		if (message.type === "cancel") finish(undefined);
		else {
			const value = answer(message);
			if (value !== undefined) finish(value);
		}
	})];
	signal.addEventListener("abort", withdraw, { once: true });
	panel.webview.html = render(crypto.randomBytes(18).toString("base64"));
	return promise;
}

function dialogPage(title: string, nonce: string, styles: string, body: string, script: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}${styles}</style></head><body>${body}<script nonce="${nonce}">${script}</script></body></html>`;
}

// Request focus at startup: some editors rely on the control to activate the frame.
// Others activate it later, or clear activeElement while the workbench has focus.
function focusOnActivation(id: "content" | "message"): string {
	return [
		`let focusTarget=document.getElementById('${id}');`,
		"window.addEventListener('focusin',()=>{focusTarget=document.activeElement;});",
		"window.addEventListener('focus',()=>queueMicrotask(()=>{",
		"if(document.hasFocus()&&document.activeElement===document.body)focusTarget.focus();",
		"}));",
		"focusTarget.focus();",
	].join("");
}

/** Isolated editor: content never becomes a workspace document or enters VS Code backups. */
function editor(request: UiRequest, signal: AbortSignal): Promise<string | undefined> {
	const title = text(request.title) || "OMP editor";
	return dialogPanel("ompPilot.nativeEditor", title, signal, nonce => {
		const prefill = text(request.prefill);
		const script = [
			"const api=acquireVsCodeApi(),field=document.getElementById('content');",
			`field.value=${JSON.stringify(prefill).replace(/</g, "\\u003c")};`,
			"const submit=()=>{const value=field.value;field.value='';api.postMessage({type:'submit',value});};",
			"const cancel=()=>{field.value='';api.postMessage({type:'cancel'});};",
			"document.getElementById('submit').onclick=submit;document.getElementById('cancel').onclick=cancel;",
			`field.onkeydown=event=>{if(event.key==='Enter'&&!event.isComposing&&(event.ctrlKey||event.metaKey||(${request.promptStyle === true}&&!event.shiftKey))){event.preventDefault();submit();}};`,
			"document.onkeydown=event=>{if(event.key==='Escape'&&!event.isComposing){event.preventDefault();cancel();}};",
			focusOnActivation("content"),
		].join("");
		return dialogPage("OMP editor", nonce,
			"textarea{display:block;width:95%;height:70vh;color:inherit;background:var(--vscode-input-background)}button{margin:12px 8px 0 0}",
			`<label for="content">${escapeHtml(title)}</label><textarea id="content">${escapeHtml(prefill)}</textarea><button id="submit">Submit</button><button id="cancel">Cancel</button>`, script);
	}, message => message.type === "submit" && typeof message.value === "string" ? message.value : undefined);
}

function confirm(request: UiRequest, signal: AbortSignal): Promise<boolean | undefined> {
	const title = text(request.title) || "Confirm";
	return dialogPanel("ompPilot.nativeConfirm", title, signal, nonce => {
		const script = [
			"const api=acquireVsCodeApi(),get=id=>document.getElementById(id);",
			"get('yes').onclick=()=>api.postMessage({type:'confirm',confirmed:true});",
			"get('no').onclick=()=>api.postMessage({type:'confirm',confirmed:false});",
			"const dismiss=()=>api.postMessage({type:'cancel'});get('dismiss').onclick=dismiss;",
			"document.onkeydown=event=>{if(event.key==='Escape'&&!event.isComposing){event.preventDefault();dismiss();}};",
			focusOnActivation("message"),
		].join("");
		const styles = [
			"body{margin:0;padding:0}main{box-sizing:border-box;height:100vh;padding:12px;display:flex;flex-direction:column;gap:12px}",
			"#message{min-height:0;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap}h1,p{margin:0}h1{font-size:1.25em}p{margin-top:8px}",
			".actions{display:flex;flex:none;flex-wrap:wrap;gap:8px}",
			"button{font:inherit;padding:4px 12px;border:1px solid var(--vscode-button-secondaryBorder,var(--vscode-button-border,transparent));border-radius:2px;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground,transparent)}",
			"button:hover{background:var(--vscode-button-secondaryHoverBackground,var(--vscode-button-secondaryBackground,transparent))}:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}",
		].join("");
		const message = text(request.message);
		const body = `<main><section id="message" aria-labelledby="prompt-title" tabindex="0"><h1 id="prompt-title">${escapeHtml(title)}</h1>${message ? `<p>${escapeHtml(message)}</p>` : ""}</section><div class="actions"><button id="yes">Yes</button><button id="no">No</button><button id="dismiss">Dismiss</button></div></main>`;
		return dialogPage("Confirm", nonce, styles, body, script);
	}, message => message.type === "confirm" && typeof message.confirmed === "boolean" ? message.confirmed : undefined);
}

export const presentNativeDialog: NativeDialog = async (request, signal) => {
	let response: Record<string, unknown> | undefined;
	switch (request.method) {
		case "select": {
			const details = Array.isArray(request.optionDetails) ? request.optionDetails.map(record) : [];
			const options = Array.isArray(request.options) ? request.options.filter((value): value is string => typeof value === "string") : [];
			const checked = new Set(Array.isArray(request.checkedIndices) ? request.checkedIndices : []);
			const initial = typeof request.initialIndex === "number" && Number.isInteger(request.initialIndex) && request.initialIndex >= 0 && request.initialIndex < options.length ? request.initialIndex : 0;
			const count = typeof request.markableCount === "number" ? request.markableCount : options.length;
			const chosen = await pick(options.map((value, index) => {
				const markable = index < count && (request.selectionMarker === "checkbox" || request.selectionMarker === "radio");
				const marked = request.selectionMarker === "checkbox" ? checked.has(index) : index === initial;
				const marker = request.selectionMarker === "checkbox" ? marked ? "☑" : "☐" : marked ? "◉" : "○";
				return { label: markable ? `${marker} ${value}` : value, value, description: [text(details[index]?.description), markable ? marked ? "checked" : "not checked" : ""].filter(Boolean).join(" · "), ...(markable && request.selectionMarker === "radio" ? { radioLabel: value, radioDescription: text(details[index]?.description) } : {}) };
			}), text(request.title), signal, false, initial);
			if (chosen?.[0]) response = { value: chosen[0].value };
			break;
		}
		case "confirm": {
			const confirmed = await confirm(request, signal);
			if (confirmed !== undefined) response = { confirmed };
			break;
		}
		case "input": {
			const value = await input(text(request.title), signal, { placeHolder: text(request.placeholder), password: request.secret === true });
			if (value !== undefined) response = { value };
			break;
		}
		case "editor": {
			const value = await editor(request, signal);
			if (value !== undefined) response = { value };
			break;
		}
		case "ask": {
			const answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> = [];
			for (const raw of Array.isArray(request.questions) ? request.questions : []) {
				const question = record(raw);
				const options = Array.isArray(question.options) ? question.options.map(record) : [];
				const chosen = await pick([...options.map((option, index) => ({ label: text(option.label), value: text(option.label), description: [text(option.description), question.recommended === index ? "recommended" : ""].filter(Boolean).join(" · "), detail: text(option.preview) })), { label: "Other…", value: "", other: true }], [text(question.header), text(question.question)].filter(Boolean).join(" — "), signal, question.multi === true);
				if (!chosen || signal.aborted) return signal.aborted ? undefined : { cancelled: true };
				const selected = options.map(option => text(option.label)).filter(label => chosen.some(choice => !choice.other && choice.value === label));
				if (chosen.some(choice => choice.other)) {
					const value = await input(text(question.question), signal);
					if (value === undefined) return signal.aborted ? undefined : { cancelled: true };
					answers.push({ id: text(question.id), selectedOptions: question.multi === true ? selected : [], customInput: value });
				} else answers.push({ id: text(question.id), selectedOptions: selected });
			}
			response = { answers };
		}
	}
	return signal.aborted ? undefined : response ?? { cancelled: true };
};
