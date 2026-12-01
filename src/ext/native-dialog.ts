// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as crypto from "node:crypto";
import * as vscode from "vscode";
import type { UiRequest } from "../shared/protocol";
import type { NativeDialog } from "./dialogs";

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";

interface Choice extends vscode.QuickPickItem { value: string; other?: boolean; radioLabel?: string; radioDescription?: string }

async function pick(items: Choice[], title: string, signal: AbortSignal, multi = false, initial?: number): Promise<Choice[] | undefined> {
	if (signal.aborted) return undefined;
	const { promise, resolve } = Promise.withResolvers<Choice[] | undefined>();
	const picker = vscode.window.createQuickPick<Choice>();
	picker.title = title;
	picker.ignoreFocusOut = true;
	picker.canSelectMany = multi;
	picker.items = items;
	picker.selectedItems = multi ? items.filter(item => item.picked) : [];
	if (initial !== undefined && items[initial]) picker.activeItems = [items[initial]];
	let settled = false;
	const finish = (value: Choice[] | undefined) => {
		if (settled) return;
		settled = true;
		signal.removeEventListener("abort", withdraw);
		for (const sub of subs) sub.dispose();
		picker.dispose();
		resolve(value);
	};
	const withdraw = () => finish(undefined);
	const subs = [picker.onDidAccept(() => finish([...picker.selectedItems])), picker.onDidHide(() => finish(undefined))];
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

/** Isolated editor: content never becomes a workspace document or enters VS Code backups. */
async function editor(request: UiRequest, signal: AbortSignal): Promise<string | undefined> {
	if (signal.aborted) return undefined;
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	const panel = vscode.window.createWebviewPanel("ompPilot.nativeEditor", text(request.title) || "OMP editor", vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
	const nonce = crypto.randomBytes(18).toString("base64");
	const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
	const script = [
		"const api=acquireVsCodeApi(),field=document.getElementById('content');",
		`field.value=${JSON.stringify(text(request.prefill)).replace(/</g, "\\u003c")};`,
		"const submit=()=>{const value=field.value;field.value='';api.postMessage({type:'submit',value});};",
		"const cancel=()=>{field.value='';api.postMessage({type:'cancel'});};",
		"document.getElementById('submit').onclick=submit;document.getElementById('cancel').onclick=cancel;",
		`field.onkeydown=event=>{if(event.key==='Enter'&&!event.isComposing&&(event.ctrlKey||event.metaKey||(${request.promptStyle === true}&&!event.shiftKey))){event.preventDefault();submit();}};`,
		"document.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();cancel();}};field.focus();",
	].join("");
	panel.webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OMP editor</title><style>body{color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}textarea{display:block;width:95%;height:70vh;color:inherit;background:var(--vscode-input-background)}button{margin:12px 8px 0 0}</style></head><body><label for="content">${escape(text(request.title) || "OMP editor")}</label><textarea id="content">${escape(text(request.prefill))}</textarea><button id="submit">Submit</button><button id="cancel">Cancel</button><script nonce="${nonce}">${script}</script></body></html>`;
	let settled = false;
	const finish = (value: string | undefined, close = true) => {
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
		if (message.type === "submit" && typeof message.value === "string") finish(message.value);
		else if (message.type === "cancel") finish(undefined);
	})];
	signal.addEventListener("abort", withdraw, { once: true });
	return promise;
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
			const chosen = await pick([{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], [text(request.title), text(request.message)].filter(Boolean).join(" — "), signal);
			if (chosen?.[0]) response = { confirmed: chosen[0].value === "yes" };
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
