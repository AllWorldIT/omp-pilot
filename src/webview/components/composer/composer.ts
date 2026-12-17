// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { CONTEXT_MENTIONS, type DraftMention, findDraftMentions, formatPathMention } from "../../../shared/mentions";
import { PERMISSION_MODES, type PermissionMode } from "../../../shared/permissions";
import { finishScaleTiming, getScaleWork, startScaleTiming } from "../../../shared/scale-stats";
import type { BusySendAction, ComposerContext, DraftAttachments, SlashCommand, StoredDraft, ToWebview } from "../../../shared/webview";
import { sameReceived as sameValue } from "../../../shared/tool-result";
import { AttachmentTray, prepareTaskImages, taskImagesNeedFitting } from "./attachments";
import { readComposerDraft, writeComposerDraft } from "../../composer-drafts";
import { consumeButtonActivation, h, icon, post, vscode } from "../../dom";
import type { SessionState } from "../../session-state";
import { createComposerCompletion } from "./composer-completion";
import { CONTEXT_DISPLAY, contextPill, filePillLabel } from "./context-pill";
import { createComposerHelp } from "./composer-help";
import { createDeliveryChooser, type DeliveryMode } from "./delivery-chooser";

type ReplacementTarget = { kind: "attachment"; id: string } | { kind: "reference"; draft: string; version: number; mentions: DraftMention[] };

/** Local replacements in ascending, nonoverlapping ranges of the draft before the edit. */
type ComposerEdit = { start: number; end: number; insertedLength: number };
export type ComposerDraftChange = "input" | "replace" | readonly ComposerEdit[];

const uriListType = "application/vnd.code.uri-list";
const dropTypes = new Set(["files", uriListType, "text/uri-list", "resourceurls", "codefiles"]);

/** Undefined leaves prose to the textarea; null is an invalid Explorer payload. */
function droppedPaths(data: DataTransfer): string[] | null | undefined {
	const list = data.getData(uriListType) || data.getData("text/uri-list");
	const json = !list && (data.getData("ResourceURLs") || data.getData("CodeFiles"));
	let entries: string[];
	if (json) {
		let decoded: unknown;
		try { decoded = JSON.parse(json); } catch { return null; }
		if (!Array.isArray(decoded) || !decoded.every((value): value is string => typeof value === "string")) return null;
		entries = decoded;
	} else entries = (list || data.getData("text/plain")).split(/\r?\n/).filter(entry => entry && !(list && entry.startsWith("#")));
	const paths: string[] = [];
	for (const entry of entries) {
		if (/^(?:file|vscode-remote):\/\//i.test(entry)) {
			try {
				const uri = new URL(entry);
				let path = decodeURIComponent(uri.pathname);
				if (uri.protocol === "file:" && uri.hostname) path = `//${uri.hostname}${path}`;
				else if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
				paths.push(path);
			} catch { return null; }
		} else if (/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(entry)) paths.push(entry);
		else return json ? null : undefined;
	}
	return paths.length ? paths : undefined;
}

export function createComposer({ session, getCommands, voiceBtn, renderFooter, getSessionMenu, setMode, appendNotice, shortPath, queueScroll, onPromptSent, onDraftChange }: {
	session: SessionState;
	getCommands: () => SlashCommand[];
	voiceBtn: HTMLElement & { disabled: boolean };
	renderFooter: () => void;
	getSessionMenu: () => HTMLDetailsElement | null;
	setMode: (mode: PermissionMode) => void;
	appendNotice: (text: string, level: "warning") => void;
	shortPath: (path: string) => string;
	queueScroll: () => void;
	onPromptSent: () => void;
	onDraftChange?: (previous: string, next: string, change: ComposerDraftChange) => void;
}) {
	let composerRevision: string | undefined;
	let initialDraftVersion: number | undefined;
	let draftSessionId: string | undefined;
	// Undefined leaves drafts in webview state only; null enables disk saves without a predecessor.
	let storedDraftId: string | null | undefined;

	const promptHistory: string[] = [];

	const input = h("vscode-textarea", { class: "input", rows: "1", resize: "none", label: "Message omp", "aria-label": "Message omp", "aria-controls": "composer-completion", "aria-autocomplete": "list", "aria-expanded": "false", "aria-describedby": "composer-shortcut-description", placeholder: "Ask omp…   / commands · @ files & context · ! shell · paste images or files" });
	const starterDialog = h("dialog", { class: "starter-confirmation", "aria-labelledby": "starter-confirmation-title", "aria-describedby": "starter-confirmation-description", onkeydown: consumeButtonActivation },
		h("h2", { id: "starter-confirmation-title" }, "Replace draft?"),
		h("p", { id: "starter-confirmation-description" }, "Replace your current draft with this starter?"),
		h("div", { class: "dactions" },
			h("button", { class: "secondary", onclick: () => cancelStarter() }, "Cancel"),
			h("button", { onclick: () => replaceStarter() }, "Replace"),
		),
	);
	const mentionChips = h("div", { class: "mention-chips hidden", role: "group", "aria-label": "Context and file references" });
	const attachBtn = h("button", { class: "icon-btn attach", title: "Add context", "aria-label": "Add context", "aria-haspopup": "listbox", "aria-controls": "composer-completion" }, icon("clip"));

	const stopBtn = h("button", { class: "stop hidden", title: "Stop current turn", "aria-label": "Stop current turn" }, icon("stop"));
	const deliveryChooser = createDeliveryChooser({
		input, session, getContext: () => composerContext, isInterrupted: () => !!interruption, deliveryMode,
		draftReady: () => !tray.readingFiles && !preparingTaskRequest && (tray.count > 0 || !!input.value.trim()),
		sendDraft: send, queueComposer, busySendAction, sendsCommand: () => isBusyCommand(input.value), selectAction: action => {
			if (selectedBusySendAction === action) return false;
			selectedBusySendAction = action;
			saveDraftState();
			return true;
		},
	});
	const { updateBusySend, showDeliveryStatus, bindDeliveryDismissal } = deliveryChooser;

	const tray = new AttachmentTray(
		() => updateSendState(),
		saveDraftAttachments,
		msg => appendNotice(msg, "warning"),
		shortPath,
		() => input.focus(),
		(id, button) => reselect({ kind: "attachment", id }, button),
	);
	const inputBox = h("div", { class: "input-box", onkeydown: event => {
		if (event.target === attachBtn || event.target === deliveryChooser.toggle) consumeButtonActivation(event);
	} }, h("div", { class: "draft-context-pills" }, tray.el, mentionChips), input, h("div", { class: "input-actions" }, attachBtn, voiceBtn, h("span", { class: "spacer" }), deliveryChooser.hint, stopBtn, deliveryChooser.toggle));
	const attachmentReadStatus = h("div", { class: "attachment-read-status hidden", role: "status", "aria-live": "polite" }, "Reading attachments… Send or queue again when they are ready.");
	const promptStatus = h("div", { class: "prompt-status sr-only", role: "status", "aria-live": "polite" });

	let composerContext: ComposerContext | undefined;
	let initialBusySendAction: "steer" | "followUp" = "steer";
	let selectedBusySendAction: BusySendAction | undefined;
	let requestSequence = 0;
	let draftVersion = 0;
	let historyIndex = -1;
	let lastDraftText = input.value;
	let pendingReplacement: { operationId: number; target: ReplacementTarget; button: HTMLElement } | undefined;
	let preparingTaskRequest = false;
	let pendingPrompt: { requestId: number; context: ComposerContext; text: string; version: number; attachmentIds: string[]; delivery?: BusySendAction; taskRequest: boolean } | undefined;
	let interruption: { requestId: number; context: ComposerContext } | undefined;
	let providerFailed = false;

	function busySendAction(): BusySendAction { return selectedBusySendAction ?? initialBusySendAction; }
	function isBusyCommand(text: string): boolean { return /^\s*[!/$]/.test(text); }

	function isWorking(): boolean { return session.agentBusy || !!session.state?.isStreaming; }
	function deliveryMode(): DeliveryMode | undefined {
		if (!composerContext || composerContext.sessionId !== draftSessionId || !session.connected || session.meta?.status === "stopped" || session.meta?.permissionState?.status !== "ready" || interruption || pendingPrompt) return;
		if (!isWorking()) return "idle";
		if (!providerFailed) return "busy";
	}

	function requestInterruption(): void {
		if (!composerContext || !session.connected || !isWorking() || interruption) return;
		interruption = { requestId: ++requestSequence, context: composerContext };
		post({ type: "abort", requestId: interruption.requestId, context: composerContext });
		showDeliveryStatus("Interruption requested — awaiting reported outcome. Retained output and unfinished Todos remain available.");
		stopBtn.disabled = true; updateBusySend(); renderFooter();
	}

	/** Every programmatic edit updates the same draft and composer-derived controls. */
	function setComposer(text: string, change: "replace" | readonly ComposerEdit[] = "replace"): void {
		const changed = text !== input.value;
		replaceComposer(text, change);
		if (changed) saveDraft();
	}

	function replaceComposer(text: string, change: "replace" | readonly ComposerEdit[] = "replace"): void {
		if (pendingStarter && text !== input.value) {
			pendingStarter = undefined;
			starterDialog.close();
		}
		const previous = input.value;
		input.value = text;
		draftVersion++;
		if (input.wrappedElement) input.wrappedElement.value = text;
		lastDraftText = text;
		onDraftChange?.(previous, text, change);
		autosize();
	}

	function replaceComposerRange(start: number, end: number, text: string): void {
		const draft = input.value;
		setComposer(draft.slice(0, start) + text + draft.slice(end), [{ start, end, insertedLength: text.length }]);
	}

	let pendingStarter: { text: string; selectionStart: number; selectionEnd: number; selectionDirection: "forward" | "backward" | "none" } | undefined;
	function cancelStarter(): void {
		const starter = pendingStarter;
		pendingStarter = undefined;
		starterDialog.close();
		input.focus();
		if (starter) input.wrappedElement?.setSelectionRange(starter.selectionStart, starter.selectionEnd, starter.selectionDirection);
	}
	function replaceStarter(): void {
		const starter = pendingStarter;
		if (!starter) return;
		pendingStarter = undefined;
		starterDialog.close();
		setComposer(starter.text);
		input.focus();
		input.wrappedElement?.setSelectionRange(starter.text.length, starter.text.length);
	}

	function fillComposer(text: string): void {
		if (input.value === "") {
			setComposer(text);
			input.focus();
			input.wrappedElement?.setSelectionRange(text.length, text.length);
			return;
		}
		const native = input.wrappedElement;
		pendingStarter = { text, selectionStart: native?.selectionStart ?? 0, selectionEnd: native?.selectionEnd ?? 0, selectionDirection: native?.selectionDirection ?? "none" };
		starterDialog.showModal();
		starterDialog.querySelector("vscode-button")?.focus();
	}
	starterDialog.addEventListener("cancel", event => {
		event.preventDefault();
		cancelStarter();
	});

	/** Draft references stay editable; the pills project the same text sent to OMP. */
	function renderMentionChips(): void {
		const draft = input.value;
		const version = draftVersion;
		const groups = new Map<string, DraftMention[]>();
		for (const mention of findDraftMentions(draft)) {
			const key = "kind" in mention ? `context:${mention.kind}` : `path:${mention.path}`;
			const group = groups.get(key);
			if (group) group.push(mention);
			else groups.set(key, [mention]);
		}
		mentionChips.classList.toggle("hidden", groups.size === 0);
		mentionChips.replaceChildren(...Array.from(groups.values(), group => {
			const first = group[0];
			const display = "kind" in first ? CONTEXT_DISPLAY[first.kind] : { ...filePillLabel(first.path), glyph: first.path.endsWith("/") ? "folder" : "clip" };
			const reference = "kind" in first ? first.kind : first.path;
			const title = "kind" in first ? `@${reference} · ${CONTEXT_MENTIONS.find(c => c.name === first.kind)?.description ?? ""}` : first.path;
			return contextPill({
				...display, className: "mchip", title, removeLabel: `Remove @${reference}`,
				reselect: "path" in first ? button => reselect({ kind: "reference", draft, version, mentions: group }, button) : undefined,
				remove: () => {
					const edits = group.map(({ start, end }) => ({ start, end: end + (draft[end] === " " ? 1 : 0), insertedLength: 0 }));
					let text = "";
					let offset = 0;
					for (const { start, end } of edits) {
						text += draft.slice(offset, start);
						offset = end;
					}
					setComposer(text + draft.slice(offset), edits);
					input.focus();
				},
			});
		}));
	}

	function updateSendState(): void {
		const reading = tray.readingFiles;
		attachmentReadStatus.classList.toggle("hidden", !reading);
		const stopped = session.meta?.status === "stopped";
		const policyBlocked = !!session.meta?.permissionState && session.meta.permissionState.status !== "ready";
		voiceBtn.disabled = stopped || policyBlocked || !session.connected;
		attachBtn.disabled = stopped;
		updateBusySend();
	}

	function queueComposer(): void { send(true); }

	function autosize(): void {
		const native = input.wrappedElement;
		if (native) {
			native.style.height = "auto";
			// scrollHeight excludes borders, while Elements uses a border-box textarea.
			const height = native.scrollHeight + native.offsetHeight - native.clientHeight;
			const limit = Math.round(window.innerHeight * 0.4);
			native.style.height = `${Math.min(height, limit)}px`;
			native.style.overflowY = height > limit ? "auto" : "hidden";
		}
		updateSendState();
		renderMentionChips();
	}

	function setPromptStatus(text: string, announceOnly = false): void {
		promptStatus.classList.toggle("sr-only", !text || announceOnly);
		promptStatus.textContent = text;
	}

	function send(taskShortcut = false): void {
		const text = input.value.trim();
		if (tray.readingFiles || pendingPrompt || preparingTaskRequest) return;
		if ((!text && tray.count === 0) || session.meta?.status === "stopped" || !session.connected || !composerContext || composerContext.sessionId !== draftSessionId || interruption || session.meta?.permissionState?.status !== "ready") { showDeliveryStatus("Message not sent: session, policy or admission state is unavailable. Your draft and attachments are retained."); return; }
		const delivery = !taskShortcut && isWorking() && !isBusyCommand(text) ? busySendAction() : undefined;
		const taskCommand = /^\s*\/(?:queue|task)(?:\s|$)/.test(text);
		const taskRequest = taskShortcut || delivery === "task" || taskCommand;
		if (delivery && deliveryMode() !== "busy") {
			showDeliveryStatus("Selected delivery is unavailable. Your draft and attachments are retained; nothing was sent.");
			return;
		}
		const context = composerContext;
		const requestText = input.value;
		const version = draftVersion;
		const { images, files, ids } = tray.peek();
		const submit = (submittedImages: typeof images): void => {
			const requestId = ++requestSequence;
			pendingPrompt = { requestId, context, text: requestText, version, attachmentIds: ids, delivery, taskRequest };
			post({
				type: "prompt", requestId, context, text: taskShortcut ? `/queue ${text}` : text, images: submittedImages, files,
				...(delivery ? { delivery } : {}), ...(storedDraftId ? { draftId: storedDraftId } : {}),
				...(storedDraftId !== undefined && ids.length ? { attachmentIds: ids } : {}),
			});
			onPromptSent();
			pendingReplacement = undefined;
			showDeliveryStatus("");
			setPromptStatus("Sending…");
			updateSendState();
			deliveryChooser.close(); completion.hide();
			if (delivery) input.focus();
		};
		if (!taskRequest || !taskImagesNeedFitting(images)) { submit(images); return; }
		preparingTaskRequest = true;
		updateSendState();
		void prepareTaskImages(images).then(submittedImages => {
			preparingTaskRequest = false;
			if (pendingPrompt) { updateSendState(); return; }
			if (interruption || tray.readingFiles || !session.connected || session.meta?.status === "stopped" || session.meta?.permissionState?.status !== "ready"
				|| !sameValue(context, composerContext) || context.sessionId !== draftSessionId || draftVersion !== version || input.value !== requestText || !tray.matches(ids)) {
				showDeliveryStatus("Session, policy, or draft changed while preparing images. Nothing was queued; submit the updated draft again.");
				updateSendState();
				return;
			}
			if (delivery === "task" && deliveryMode() !== "busy") {
				showDeliveryStatus("Background task delivery is no longer available. Your draft and attachments are retained; nothing was sent.");
				updateSendState();
				return;
			}
			submit(submittedImages);
		}).catch(error => {
			preparingTaskRequest = false;
			showDeliveryStatus(error instanceof Error ? error.message : "Images could not be prepared for the queue. Reduce or split them and try again.");
			updateSendState();
		});
	}
	function saveDraftState(): void {
		if (!draftSessionId) return;
		vscode.setState(writeComposerDraft(vscode.getState(), draftSessionId, { text: input.value, revision: composerRevision, selectedBusySendAction }));
	}

	function saveDraft(nativeEditId?: string): void {
		saveDraftState();
		if (!draftSessionId || storedDraftId === undefined) return;
		const previousId = storedDraftId;
		const draft = { id: nativeEditId ?? crypto.randomUUID(), text: input.value, revision: composerRevision };
		storedDraftId = draft.id;
		post({ type: "saveDraft", sessionId: draftSessionId, ...(previousId === null ? {} : { previousId }), draft });
	}

	function saveDraftAttachments(previousIds: string[]): void {
		if (!draftSessionId || storedDraftId === undefined) return;
		post({ type: "saveDraftAttachments", sessionId: draftSessionId, previousIds, attachments: tray.peek() });
	}

	/** ↑/↓ walk previous prompts when the caret is on the first/last line (like a shell). */
	function recallHistory(dir: -1 | 1): boolean {
		if (!promptHistory.length) return false;
		const before = input.value.slice(0, input.wrappedElement?.selectionStart ?? 0);
		const after = input.value.slice(input.wrappedElement?.selectionEnd ?? 0);
		if (dir === -1 && before.includes("\n")) return false;
		if (dir === 1 && (after.includes("\n") || historyIndex === -1)) return false;
		if (historyIndex === -1 && input.value.trim() && dir === -1 && !promptHistory.includes(input.value)) return false;
		const next = historyIndex === -1 ? promptHistory.length - 1 : historyIndex + dir;
		if (next < 0) return true;
		if (next >= promptHistory.length) {
			historyIndex = -1;
			setComposer("");
		} else {
			historyIndex = next;
			setComposer(promptHistory[next]);
		}
		autosize();
		input.wrappedElement?.setSelectionRange(input.value.length, input.value.length);
		return true;
	}

	function pickFiles(): boolean {
		if (attachBtn.disabled) return false;
		post({ type: "pickFiles" });
		return true;
	}
	const completion = createComposerCompletion({ input, getCommands, replaceComposerRange, autosize, pickFiles, notice: message => appendNotice(message, "warning") });

	function reselect(target: ReplacementTarget, button: HTMLElement): void {
		if (attachBtn.disabled) return;
		completion.hide();
		const operationId = ++requestSequence;
		pendingReplacement = { operationId, target, button };
		post({ type: "pickFiles", operationId, target: target.kind });
	}

	function replaceDraftReferences(target: Extract<ReplacementTarget, { kind: "reference" }>, path: string): void {
		if (target.version !== draftVersion || target.draft !== input.value) return;
		const displayPath = shortPath(path);
		const previouslyQuoted = target.mentions.some(({ start }) => /["']/.test(target.draft[start + 1]));
		const replacement = formatPathMention(displayPath, previouslyQuoted);
		if (!replacement) {
			appendNotice("This path cannot be inserted as a mention. Attach it by path instead.", "warning");
			return;
		}
		let text = "";
		let offset = 0;
		for (const { start, end } of target.mentions) {
			text += target.draft.slice(offset, start) + replacement;
			offset = end;
		}
		text += target.draft.slice(offset);
		if (text === target.draft) return;
		const native = input.wrappedElement;
		const mapPosition = (position: number): number => {
			let shift = 0;
			for (const { start, end } of target.mentions) {
				if (position <= start) break;
				if (position < end) return start + shift + Math.min(position - start, replacement.length);
				shift += replacement.length - (end - start);
			}
			return position + shift;
		};
		const selection = native && [mapPosition(native.selectionStart), mapPosition(native.selectionEnd), native.selectionDirection] as const;
		setComposer(text, target.mentions.map(({ start, end }) => ({ start, end, insertedLength: replacement.length })));
		if (selection) native?.setSelectionRange(...selection);
	}
	const help = createComposerHelp(helpMode, getSessionMenu);
	const el = h("div", { class: "composer" });

	function mount(queueBox: HTMLElement, voiceBar: HTMLElement, widgetBox: HTMLElement, belowWidgetBox: HTMLElement, footer: HTMLElement): void {
		el.append(help.description, completion.el, starterDialog, queueBox, voiceBar, widgetBox, deliveryChooser.el, deliveryChooser.status, promptStatus, attachmentReadStatus, inputBox, belowWidgetBox, footer);
	}

	function connectInput(): void {
		void input.updateComplete.then(() => {
			const native = input.wrappedElement;
			if (native) {
				native.value = input.value;
				native.ariaControlsElements = [completion.el];
				// Elements 2.5.1 has no textarea part; the surrounding input box owns chrome.
				native.style.border = "0";
				native.style.padding = "0";
				native.style.lineHeight = "inherit";
				native.style.overflowX = "hidden";
			}
			autosize();
		});
	}

	function bindInput({ transcript, closeOpenMenu, openFind, toggleAllCards }: { transcript: HTMLElement; closeOpenMenu: (event: KeyboardEvent) => boolean; openFind: () => void; toggleAllCards: () => void }): void {
		window.addEventListener("resize", autosize);
		let inputFramePending = false;
		input.addEventListener("input", () => {
			// Coalesce input before the next frame; retain the first handler's start, not the input.
			const work = getScaleWork();
			if (work && !inputFramePending && !document.hidden) {
				const startedAt = startScaleTiming();
				inputFramePending = true;
				requestAnimationFrame(() => {
					inputFramePending = false;
					if (work === getScaleWork()) finishScaleTiming("composerInputToFrame", startedAt);
				});
			}
			historyIndex = -1;
			const previous = lastDraftText;
			const next = input.value;
			lastDraftText = next;
			onDraftChange?.(previous, next, "input");
			if (previous !== next) {
				draftVersion++;
				saveDraft();
			}
			autosize();
			completion.update();
		});
		input.addEventListener("blur", completion.hide);
		input.addEventListener("keydown", e => {
			// Chromium uses the renderer's monotonic time origin for trusted DOM event timestamps.
			if (e.isTrusted && Number.isFinite(e.timeStamp) && e.timeStamp > 0) finishScaleTiming("composerKeyDispatch", e.timeStamp);
			if (e.isComposing) return;
			if (deliveryChooser.dismissOnEscape(e)) return;
			if (completion.onKeydown(e)) return;
			if (e.key === "Escape" && closeOpenMenu(e)) {
				const native = input.wrappedElement;
				const selection = native && [native.selectionStart, native.selectionEnd, native.selectionDirection] as const;
				input.focus();
				if (selection) native.setSelectionRange(...selection);
				return;
			}
			if (e.key === "Tab" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && session.meta?.permissionMode && session.meta.status !== "stopped") {
				// Shift+Tab cycles the permission mode (Tab still moves focus on).
				e.preventDefault();
				setMode(PERMISSION_MODES[(PERMISSION_MODES.indexOf(session.meta.permissionMode) + 1) % PERMISSION_MODES.length]);
				return;
			}
			if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && recallHistory(e.key === "ArrowUp" ? -1 : 1)) {
				e.preventDefault();
				return;
			}
			if (e.key === "Enter" && (e.altKey || ((e.metaKey || e.ctrlKey) && e.shiftKey)) && !e.isComposing) {
				// Alt+Enter / Cmd+Shift+Enter: queue instead of sending now.
				e.preventDefault();
				if (!e.repeat) queueComposer();
			} else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				if (!e.repeat) send();
			}
		});
		input.addEventListener("paste", e => {
			const files = [...(e.clipboardData?.files ?? [])];
			if (!files.length) return;
			e.preventDefault();
			void tray.addFiles(files);
		});
		for (const target of [inputBox, transcript]) {
			target.addEventListener("dragover", e => {
				const dt = e.dataTransfer;
				if (!dt) return;
				// The browser protects payloads during dragover; only declared formats are reliable here.
				if (!dt.types.some(type => dropTypes.has(type.toLowerCase()))) return;
				e.preventDefault();
				inputBox.classList.add("drop");
			});
			target.addEventListener("dragleave", () => inputBox.classList.remove("drop"));
			target.addEventListener("drop", e => {
				inputBox.classList.remove("drop");
				const dt = e.dataTransfer;
				if (!dt) return;
				if (dt.files.length) {
					e.preventDefault();
					void tray.addFiles([...dt.files]);
					return;
				}
				const paths = droppedPaths(dt);
				if (paths === undefined) {
					// VS Code cancels drop at the webview window. Leave textarea insertion to Chromium.
					if (dt.types.includes("text/plain") && e.composedPath().includes(input.wrappedElement)) e.stopPropagation();
					return;
				}
				e.preventDefault();
				const refs = paths?.map(path => formatPathMention(shortPath(path)));
				if (!refs || refs.some(ref => ref === undefined)) { appendNotice("This path cannot be inserted as a mention. Attach it by path instead.", "warning"); return; }
				const native = input.wrappedElement;
				const start = native?.selectionStart ?? input.value.length;
				const end = native?.selectionEnd ?? start;
				const before = input.value.slice(0, start);
				const prefixSpace = before && !/\s$/.test(before) ? " " : "";
				const text = `${refs.join(" ")} `;
				replaceComposerRange(start, end, prefixSpace + text);
				input.focus();
				const caret = before.length + prefixSpace.length + text.length;
				input.wrappedElement?.setSelectionRange(caret, caret);
			});
		}
		attachBtn.addEventListener("click", () => completion.openContext(attachBtn));
		stopBtn.addEventListener("click", requestInterruption);
		document.addEventListener("keydown", e => {
			if (e.isComposing || e.defaultPrevented) return;
			if (e.key === "Escape") {
				if (deliveryChooser.dismissOnEscape(e)) return;
				if (!closeOpenMenu(e)) return;
				if (e.composedPath().some(target => target instanceof HTMLElement && target.matches('[role="menu"]'))) {
					const native = input.wrappedElement;
					const selection = native && [native.selectionStart, native.selectionEnd, native.selectionDirection] as const;
					input.focus();
					if (selection) native.setSelectionRange(...selection);
				}
				return;
			}
			if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
				e.preventDefault();
				openFind();
			} else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyT") {
				e.preventDefault();
				toggleAllCards();
			}
		});
	}

	function helpMode(): string {
		return !session.connected ? "Connection lost: current remote activity and interruption outcome are unknown." : interruption ? "Interruption requested — awaiting reported outcome." : providerFailed ? "Session connected; provider request failed. Retained partial output is not streaming. Sending a new message is not retrying the failed request." : isWorking() ? `Working. Enter: ${deliveryChooser.sendDestination()}.` : session.meta?.status === "stopped" ? "Session stopped; transcript is read-only." : "Enter sends a new message when ready.";
	}

	function beginSession(sessionId: string): void {
		if (draftSessionId !== sessionId) {
			// The host sends admission context before init, including on a restored surface.
			if (composerContext?.sessionId !== sessionId) composerContext = undefined;
			pendingReplacement = undefined;
			pendingPrompt = undefined; interruption = undefined; providerFailed = false; deliveryChooser.invalidate();
			setPromptStatus("");
			pendingStarter = undefined; starterDialog.close();
			if (draftSessionId !== undefined) tray.clear();
		}
	}

	function restoreDraft(sessionId: string, storedDraft: StoredDraft | null | undefined, draftAttachments?: DraftAttachments): void {
		if (draftSessionId === sessionId) return;
		const firstBind = draftSessionId === undefined;
		const keepUnboundDraft = firstBind && draftVersion !== 0;
		draftSessionId = sessionId;
		storedDraftId = storedDraft ? storedDraft.id : storedDraft;
		if (storedDraft !== undefined) tray.restore(draftAttachments, firstBind);
		const saved = readComposerDraft(vscode.getState(), sessionId);
		const restored = storedDraft ?? saved;
		selectedBusySendAction = saved?.selectedBusySendAction;
		if (!keepUnboundDraft || composerRevision === undefined) composerRevision = restored?.revision;
		if (!keepUnboundDraft) replaceComposer(restored?.text ?? "");
		initialDraftVersion = keepUnboundDraft ? 0 : draftVersion;

		const changedBeforeBind = keepUnboundDraft && (input.value !== (restored?.text ?? "") || composerRevision !== restored?.revision);
		const promote = storedDraft === null && (input.value !== "" || composerRevision !== undefined);
		if (changedBeforeBind || promote) saveDraft();
		else saveDraftState();
	}

	function onDraftChanged(msg: Extract<ToWebview, { type: "draftChanged" }>): void {
		if (msg.sessionId !== draftSessionId || storedDraftId === undefined || msg.previousId !== (storedDraftId ?? undefined)) return;
		storedDraftId = msg.draft.id;
		composerRevision = msg.draft.revision;
		replaceComposer(msg.draft.text);
		saveDraftState();
	}

	function onDraftAttachmentsChanged(msg: Extract<ToWebview, { type: "draftAttachmentsChanged" }>): void {
		if (msg.sessionId === draftSessionId && storedDraftId !== undefined && tray.matches(msg.previousIds)) tray.restore(msg.attachments);
	}

	function applyEditorText(revision: string, text: string): void {
		if (revision === composerRevision) return;
		composerRevision = revision;
		replaceComposer(text);
		saveDraft(revision);
		// With webview-only drafts, a live replacement doesn't count as a local edit for startup replay.
		if (initialDraftVersion !== undefined) initialDraftVersion = draftVersion;
	}

	function restoreSnapshotEditorText(revision: string | undefined, text: string | undefined): void {
		const keepLocalDraft = initialDraftVersion !== undefined && initialDraftVersion !== draftVersion;
		initialDraftVersion = undefined;
		// Presentation is historical; a stored draft (including a clear) owns both text and revision.
		if (storedDraftId || !revision || revision === composerRevision) return;
		if (keepLocalDraft) {
			// Consume the historical revision without replacing a newer local edit.
			composerRevision = revision;
			saveDraft();
		} else applyEditorText(revision, text ?? "");
	}

	function onContext(msg: Extract<ToWebview, { type: "composerContext" }>): void {
		if (!sameValue(composerContext, msg.context)) {
			if (pendingPrompt) {
				if (pendingPrompt.requestId === msg.retainPromptId && pendingPrompt.context.sessionId === msg.context.sessionId) {
					pendingPrompt.context = msg.context;
				} else {
					const destination = pendingPrompt.taskRequest ? "Tasks" : "the transcript";
					pendingPrompt = undefined;
					setPromptStatus(`Session context changed before admission was reconciled. Your draft and attachments are retained; inspect ${destination} before resending.`);
				}
			}
			pendingReplacement = undefined;
			interruption = undefined; deliveryChooser.invalidate();
			pendingStarter = undefined; starterDialog.close();
		}
		composerContext = msg.context; updateSendState();
	}

	function onPromptResult(msg: Extract<ToWebview, { type: "promptResult" }>): void {
		const pending = pendingPrompt;
		if (!pending || pending.requestId !== msg.requestId) return;
		pendingPrompt = undefined;
		if (msg.accepted) {
			if (sameValue(pending.context, composerContext)) {
				if (pending.version === draftVersion && input.value === pending.text) {
					// The host may have kept a newer disk draft from another surface. Clear only this editor.
					replaceComposer("");
					saveDraftState();
				}
				tray.acknowledge(pending.attachmentIds);
			}
			promptHistory.push(pending.text.trim()); historyIndex = -1;
			const acknowledged = pending.taskRequest ? "Background task queued." : pending.delivery === "steer" ? "Steering sent to the current turn." : pending.delivery === "followUp" ? "Follow-up queued." : "Message sent.";
			setPromptStatus(acknowledged, true); queueScroll();
		} else setPromptStatus(msg.message || "Message was not admitted. Your draft and attachments are retained; no alternate delivery was attempted.");
		updateSendState();
	}

	function onAbortResult(msg: Extract<ToWebview, { type: "abortResult" }>): void {
		if (!interruption || interruption.requestId !== msg.requestId) return;
		if (!msg.accepted) { interruption = undefined; showDeliveryStatus(msg.message || "Interruption request failed. Current work may still be running."); }
		else showDeliveryStatus("Interruption request acknowledged — awaiting reported outcome. This is not proof that work or subprocesses stopped.");
		renderFooter(); updateSendState();
	}

	function setDefaultDelivery(action: "steer" | "followUp"): void {
		initialBusySendAction = action;
		updateBusySend();
	}

	function onTurnStarted(): void {
		interruption = undefined; providerFailed = false; showDeliveryStatus("");
	}

	function onProviderStopped(stopReason: "error" | "aborted"): void {
		providerFailed = stopReason === "error";
		if (stopReason === "aborted") reportInterruption("Runtime reported this turn interrupted. Retained partial output is not a completed answer; subprocess termination is not established.");
	}

	function reportInterruption(text: string, onlyRequested = false): void {
		if (onlyRequested && !interruption) return;
		interruption = undefined; showDeliveryStatus(text);
	}

	function renderActivity(busy: boolean): void {
		if ((!busy || !session.connected || providerFailed) && document.hasFocus() && document.activeElement === stopBtn) input.focus();
		stopBtn.classList.toggle("hidden", !busy || !session.connected || providerFailed);
		stopBtn.disabled = !!interruption;
	}

	function renderWarnings(value: unknown): void {
		let warnings = el.querySelector<HTMLElement>(":scope > .config-warnings");
		if (!warnings) {
			warnings = h("details", { class: "config-warnings" }, h("summary", {}, "Configuration warnings"), h("pre", { class: "out" }));
			el.prepend(warnings);
		}
		const warningValue = value;
		warnings.classList.toggle("hidden", !warningValue || Array.isArray(warningValue) && !warningValue.length);
		const warningText = typeof warningValue === "string" ? warningValue : JSON.stringify(warningValue, null, 2) ?? "";
		if (warnings.lastElementChild!.textContent !== warningText) warnings.lastElementChild!.textContent = warningText;
	}

	function insertText(text: string, focus: boolean): void {
		const pos = input.wrappedElement?.selectionStart ?? input.value.length;
		const sep = pos > 0 && !/\s$/.test(input.value.slice(0, pos)) ? "\n" : "";
		replaceComposerRange(pos, pos, sep + text);
		if (focus) input.focus();
	}

	function attachFiles(msg: Extract<ToWebview, { type: "attachFiles" }>): void {
		if (msg.operationId !== undefined) {
			const pending = pendingReplacement;
			if (!pending || pending.operationId !== msg.operationId) return;
			pendingReplacement = undefined;
			if (attachBtn.disabled) return;
			const { target, button } = pending;
			const focused = document.activeElement;
			if (target.kind === "attachment") tray.replace(target.id, msg);
			else if (msg.images.length === 0 && msg.files.length === 1 && msg.files[0].path) replaceDraftReferences(target, msg.files[0].path);
			if (focused === button || focused === document.body) input.focus();
			return;
		}
		tray.add({ images: msg.images, files: msg.files });
		input.focus();
	}

	return { el, input, help, mount, connectInput, bindDeliveryDismissal, bindInput,
		fillComposer, setComposer, updateBusySend, updateSendState, beginSession, restoreDraft, applyEditorText,
		restoreSnapshotEditorText, onDraftChanged, onDraftAttachmentsChanged,
		onContext, onPromptResult, onAbortResult, setDefaultDelivery, onTurnStarted, onProviderStopped, reportInterruption,
		get interruptRequested() { return !!interruption; }, get providerFailed() { return providerFailed; },
		renderActivity, renderWarnings, insertText, attachFiles, showFileSuggestions: completion.showFileSuggestions,
		rememberPrompt: (text: string) => { promptHistory.push(text); }, clearPromptHistory: () => { promptHistory.length = 0; } };
}
