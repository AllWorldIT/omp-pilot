// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { CONTEXT_MENTIONS, type DraftMention, findDraftMentions, formatPathMention } from "../../../shared/mentions";
import { PERMISSION_MODES, type PermissionMode } from "../../../shared/permissions";
import { finishScaleTiming, getScaleWork, startScaleTiming } from "../../../shared/scale-stats";
import type { BusySendAction, ComposerContext, FileAttachment, SlashCommand, ToWebview } from "../../../shared/webview";
import { sameReceived as sameValue } from "../../../shared/tool-result";
import { AttachmentTray } from "./attachments";
import { readComposerDraft, writeComposerDraft } from "../../composer-drafts";
import { h, icon, post, vscode } from "../../dom";
import type { SessionState } from "../../session-state";
import { createComposerCompletion } from "./composer-completion";
import { CONTEXT_DISPLAY, contextPill, filePillLabel } from "./context-pill";
import { createComposerHelp } from "./composer-help";
import { createDeliveryChooser } from "./delivery-chooser";

type ReplacementTarget = { kind: "attachment"; file: FileAttachment } | { kind: "reference"; draft: string; version: number; mentions: DraftMention[] };

export function createComposer({ session, getCommands, voiceBtn, renderFooter, getSessionMenu, setMode, appendNotice, shortPath, queueScroll, onPromptSent }: {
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
}) {
	let composerRevision: string | undefined;
	let initialDraftVersion: number | undefined;
	let draftSessionId: string | undefined;

	const promptHistory: string[] = [];

	const input = h("vscode-textarea", { class: "input", rows: "1", resize: "none", label: "Message omp", "aria-label": "Message omp", "aria-controls": "composer-completion", "aria-autocomplete": "list", "aria-expanded": "false", "aria-describedby": "composer-shortcut-description", placeholder: "Ask omp…   / commands · @ files & context · ! shell · paste images or files" });
	const mentionChips = h("div", { class: "mention-chips hidden", role: "group", "aria-label": "Context and file references" });
	const attachBtn = h("button", { class: "icon-btn attach", title: "Add context", "aria-label": "Add context", "aria-haspopup": "listbox", "aria-controls": "composer-completion" }, icon("clip"));

	const sendBtn = h("button", { class: "send", title: "Send (Enter)", "aria-label": "Send message" }, icon("send"));
	const stopBtn = h("button", { class: "stop hidden", title: "Interrupt (Esc)", "aria-label": "Stop current turn" }, icon("stop"));
	const deliveryChooser = createDeliveryChooser({
		input, sendBtn, session, getContext: () => composerContext, isInterrupted: () => !!interruption,
		deliveryAvailable, busySendAction, selectAction: action => {
			if (selectedBusySendAction === action) return false;
			selectedBusySendAction = action;
			saveDraft();
			return true;
		},
	});
	const { setBusyChooser, updateBusySend, showDeliveryStatus, bindDeliveryDismissal } = deliveryChooser;

	const tray = new AttachmentTray(
		() => updateSendState(),
		msg => appendNotice(msg, "warning"),
		shortPath,
		() => input.focus(),
		(file, button) => reselect({ kind: "attachment", file }, button),
	);
	const inputBox = h("div", { class: "input-box" }, h("div", { class: "draft-context-pills" }, tray.el, mentionChips), input, h("div", { class: "input-actions" }, attachBtn, voiceBtn, h("span", { class: "spacer" }), deliveryChooser.hint, stopBtn, sendBtn, deliveryChooser.toggle));

	let composerContext: ComposerContext | undefined;
	let initialBusySendAction: "steer" | "followUp" = "steer";
	let selectedBusySendAction: BusySendAction | undefined;
	let requestSequence = 0;
	let draftVersion = 0;
	let pendingReplacement: { operationId: number; target: ReplacementTarget; button: HTMLElement } | undefined;
	let pendingPrompt: { requestId: number; context: ComposerContext; text: string; version: number; attachments: number; delivery?: BusySendAction; taskShortcut: boolean } | undefined;
	let interruption: { requestId: number; context: ComposerContext } | undefined;
	let providerFailed = false;

	function busySendAction(): BusySendAction { return selectedBusySendAction ?? initialBusySendAction; }

	function isWorking(): boolean { return session.agentBusy || !!session.state?.isStreaming; }
	function deliveryAvailable(): boolean {
		return !!composerContext && composerContext.sessionId === draftSessionId && session.connected && session.meta?.status !== "stopped" && session.meta?.permissionState?.status === "ready" && isWorking() && !providerFailed && !interruption && !pendingPrompt;
	}

	function requestInterruption(): void {
		if (!composerContext || !session.connected || !isWorking() || interruption) return;
		interruption = { requestId: ++requestSequence, context: composerContext };
		post({ type: "abort", requestId: interruption.requestId, context: composerContext });
		showDeliveryStatus("Interruption requested — awaiting reported outcome. Retained output and unfinished Todos remain available.");
		stopBtn.disabled = true; updateBusySend(); renderFooter();
	}

	/** Every programmatic edit updates the same draft and composer-derived controls. */
	function setComposer(text: string): void {
		input.value = text;
		draftVersion++;
		if (input.wrappedElement) input.wrappedElement.value = text;
		autosize();
		saveDraft();
	}

	function fillComposer(text: string): void {
		setComposer(text);
		input.focus();
		input.wrappedElement?.setSelectionRange(input.value.length, input.value.length);
	}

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
			const display = "kind" in first ? CONTEXT_DISPLAY[first.kind] : { ...filePillLabel(first.path), glyph: "clip" };
			const reference = "kind" in first ? first.kind : first.path;
			const title = "kind" in first ? `@${reference} · ${CONTEXT_MENTIONS.find(c => c.name === first.kind)?.description ?? ""}` : first.path;
			return contextPill({
				...display, className: "mchip", title, removeLabel: `Remove @${reference}`,
				reselect: "path" in first ? button => reselect({ kind: "reference", draft, version, mentions: group }, button) : undefined,
				remove: () => {
					let text = draft;
					for (let i = group.length - 1; i >= 0; i--) {
						const { start, end } = group[i];
						text = text.slice(0, start) + text.slice(end + (draft[end] === " " ? 1 : 0));
					}
					setComposer(text);
					input.focus();
				},
			});
		}));
	}

	function updateSendState(): void {
		const stopped = session.meta?.status === "stopped";
		const policyBlocked = !!session.meta?.permissionState && session.meta.permissionState.status !== "ready";
		sendBtn.disabled = stopped || policyBlocked || !session.connected || !composerContext || composerContext.sessionId !== draftSessionId || !!pendingPrompt || !!interruption || (!input.value.trim() && tray.count === 0);
		voiceBtn.disabled = stopped || policyBlocked;
		attachBtn.disabled = stopped;
		updateBusySend();
	}

	function queueComposer(): void {
		if (tray.count) { showDeliveryStatus("Background tasks are text-only. Your draft and attachments are retained; remove attachments before queuing."); return; }
		send(true);
	}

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

	function send(taskShortcut = false): void {
		const text = input.value.trim();
		if ((!text && tray.count === 0) || session.meta?.status === "stopped" || !session.connected || !composerContext || composerContext.sessionId !== draftSessionId || pendingPrompt || interruption || session.meta?.permissionState?.status !== "ready") { showDeliveryStatus("Message not sent: session, policy or admission state is unavailable. Your draft and attachments are retained."); return; }
		// Commands retain their existing parser and safety policy; selection only routes busy messages.
		const delivery = !taskShortcut && isWorking() && !/^[!/$]/.test(text) ? busySendAction() : undefined;
		if (delivery && (!deliveryAvailable() || delivery === "task" && tray.count)) {
			showDeliveryStatus(delivery === "task" && tray.count ? "Background tasks are text-only. Your draft and attachments are retained; remove attachments or select another delivery." : "Selected delivery is unavailable. Your draft and attachments are retained; nothing was sent.");
			return;
		}
		const requestId = ++requestSequence;
		pendingPrompt = { requestId, context: composerContext, text: input.value, version: draftVersion, attachments: tray.revision, delivery, taskShortcut };
		const { images, files } = tray.peek();
		post({ type: "prompt", requestId, context: composerContext, text: taskShortcut ? `/queue ${text}` : text, images, files, ...(delivery ? { delivery } : {}) });
		pendingReplacement = undefined;
		onPromptSent();
		setBusyChooser(false, false); completion.hide();
		showDeliveryStatus("Awaiting message admission. Your draft and attachments are retained until acknowledged."); updateSendState();
		if (delivery) input.focus();
	}

	let historyIndex = -1;
	function saveDraft(): void {
		if (!draftSessionId) return;
		vscode.setState(writeComposerDraft(vscode.getState(), draftSessionId, { text: input.value, revision: composerRevision, selectedBusySendAction }));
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
		pendingReplacement = undefined;
		post({ type: "pickFiles" });
		return true;
	}
	const completion = createComposerCompletion({ input, getCommands, setComposer, autosize, pickFiles });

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
		let replacement = formatPathMention(displayPath);
		// Keep an explicit boundary where the original quoted reference abuts other text.
		if (!/["']/.test(replacement[1]) && target.mentions.some(({ start, end }) =>
			/["']/.test(target.draft[start + 1]) && /\S/.test(target.draft[end] ?? ""))) {
			const quote = displayPath.includes('"') ? "'" : '"';
			replacement = `@${quote}${displayPath}${quote}`;
		}
		const [parsed] = findDraftMentions(replacement);
		if (!parsed || !("path" in parsed) || parsed.path !== displayPath || parsed.end !== replacement.length) {
			appendNotice("The selected path cannot be written as an inline reference. The draft was not changed.", "warning");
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
		setComposer(text);
		if (selection) native?.setSelectionRange(...selection);
	}
	const help = createComposerHelp(helpMode, getSessionMenu);
	const el = h("div", { class: "composer" });

	function mount(queueBox: HTMLElement, voiceBar: HTMLElement, widgetBox: HTMLElement, belowWidgetBox: HTMLElement, footer: HTMLElement): void {
		el.append(help.description, completion.el, queueBox, voiceBar, widgetBox, deliveryChooser.el, deliveryChooser.status, inputBox, belowWidgetBox, footer);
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
			draftVersion++;
			historyIndex = -1;
			saveDraft();
			autosize();
			completion.update();
		});
		input.addEventListener("blur", completion.hide);
		input.addEventListener("keydown", e => {
			// Chromium uses the renderer's monotonic time origin for trusted DOM event timestamps.
			if (e.isTrusted && Number.isFinite(e.timeStamp) && e.timeStamp > 0) finishScaleTiming("composerKeyDispatch", e.timeStamp);
			if (deliveryChooser.dismissOnEscape(e)) return;
			if (completion.onKeydown(e)) return;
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
				queueComposer();
			} else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				send();
			} else if (e.key === "Escape" && (session.agentBusy || session.state?.isStreaming)) {
				e.preventDefault();
				requestInterruption();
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
				e.preventDefault();
				inputBox.classList.add("drop");
			});
			target.addEventListener("dragleave", () => inputBox.classList.remove("drop"));
			target.addEventListener("drop", e => {
				e.preventDefault();
				inputBox.classList.remove("drop");
				const dt = e.dataTransfer;
				if (!dt) return;
				if (dt.files.length) {
					void tray.addFiles([...dt.files]);
					return;
				}
				// Files dragged from VS Code's explorer arrive as URIs on the remote.
				const refs: string[] = [];
				for (const entry of (dt.getData("text/uri-list") || dt.getData("text/plain")).split(/\r?\n/)) {
					const uri = entry.trim();
					const prefix = /^(?:file|vscode-remote):\/\/[^/]*/i.exec(uri);
					if (prefix) {
						try {
							const path = decodeURIComponent(uri.slice(prefix[0].length));
							if (path) refs.push(formatPathMention(shortPath(path)));
						} catch { /* Ignore malformed URI entries. */ }
					} else if (/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(uri)) {
						refs.push(formatPathMention(shortPath(uri)));
					}
				}
				if (refs.length) {
					setComposer(`${input.value}${input.value && !input.value.endsWith(" ") ? " " : ""}${refs.join(" ")} `);
					input.focus();
				}
			});
		}
		attachBtn.addEventListener("click", completion.openContext);
		sendBtn.addEventListener("click", () => send());
		stopBtn.addEventListener("click", requestInterruption);
		document.addEventListener("keydown", e => {
			if (deliveryChooser.dismissOnEscape(e)) return;
			if (e.key === "Escape" && closeOpenMenu(e)) {
				input.focus();
			} else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
				e.preventDefault();
				openFind();
			} else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyT") {
				e.preventDefault();
				toggleAllCards();
			}
		});
	}

	function helpMode(): string {
		return !session.connected ? "Connection lost: current remote activity and interruption outcome are unknown." : interruption ? "Interruption requested — awaiting reported outcome." : providerFailed ? "Session connected; provider request failed. Retained partial output is not streaming. Sending a new message is not retrying the failed request." : isWorking() ? `Working. Enter: ${deliveryChooser.labelForAction()}.` : session.meta?.status === "stopped" ? "Session stopped; transcript is read-only." : "Enter sends a new message when ready.";
	}

	function beginSession(sessionId: string): void {
		if (draftSessionId && draftSessionId !== sessionId) saveDraft();
		if (draftSessionId !== sessionId) {
			// The host sends admission context before init, including on a restored surface.
			if (composerContext?.sessionId !== sessionId) composerContext = undefined;
			pendingReplacement = undefined;
			pendingPrompt = undefined; interruption = undefined; providerFailed = false; setBusyChooser(false, false);
		}
	}

	function restoreDraft(sessionId: string): void {
		if (draftSessionId !== sessionId) {
			draftSessionId = sessionId;
			const saved = readComposerDraft(vscode.getState(), sessionId);
			composerRevision = saved?.revision;
			selectedBusySendAction = saved?.selectedBusySendAction;
			setComposer(saved?.text ?? "");
			initialDraftVersion = draftVersion;
		}
	}

	function applyEditorText(revision: string, text: string): void {
		if (revision !== composerRevision) {
			composerRevision = revision;
			setComposer(text);
			// A live host replacement is not a local edit to preserve over a later startup snapshot.
			if (initialDraftVersion !== undefined) initialDraftVersion = draftVersion;
		}
	}

	function restoreSnapshotEditorText(revision: string | undefined, text: string | undefined): void {
		const keepLocalDraft = initialDraftVersion !== undefined && initialDraftVersion !== draftVersion;
		initialDraftVersion = undefined;
		if (!revision || revision === composerRevision) return;
		if (keepLocalDraft) {
			// An initial snapshot supplies historical editor state; consume its revision without replacing newer local edits.
			composerRevision = revision;
			saveDraft();
		} else applyEditorText(revision, text ?? "");
	}

	function onContext(msg: Extract<ToWebview, { type: "composerContext" }>): void {
		if (!sameValue(composerContext, msg.context)) {
			if (pendingPrompt) showDeliveryStatus("Session context changed before admission was reconciled. Your draft and attachments are retained; inspect the transcript before resending.");
			pendingReplacement = undefined;
			pendingPrompt = undefined; interruption = undefined; setBusyChooser(false, false);
		}
		composerContext = msg.context; updateSendState();
	}

	function onPromptResult(msg: Extract<ToWebview, { type: "promptResult" }>): void {
		const pending = pendingPrompt;
		if (!pending || pending.requestId !== msg.requestId) return;
		pendingPrompt = undefined;
		if (msg.accepted) {
			if (sameValue(pending.context, composerContext)) {
				if (pending.version === draftVersion && input.value === pending.text) setComposer("");
				if (pending.attachments === tray.revision) tray.take();
			}
			promptHistory.push(pending.text.trim()); historyIndex = -1;
			const acknowledged = pending.taskShortcut || pending.delivery === "task" ? "Background task queued." : pending.delivery === "steer" ? "Steering sent to the current turn." : pending.delivery === "followUp" ? "Follow-up queued." : "Message sent.";
			showDeliveryStatus(`${acknowledged} Admission is not completion.`); queueScroll();
		} else showDeliveryStatus(msg.message || "Message was not admitted. Your draft and attachments are retained; no alternate delivery was attempted.");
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
		setComposer(`${input.value.slice(0, pos)}${sep}${text}${input.value.slice(pos)}`);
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
			if (target.kind === "attachment") tray.replace(target.file, msg);
			else if (msg.images.length === 0 && msg.files.length === 1 && msg.files[0].path) replaceDraftReferences(target, msg.files[0].path);
			if (focused === button || focused === document.body) input.focus();
			return;
		}
		tray.add({ images: msg.images, files: msg.files });
		input.focus();
	}

	return { el, input, help, mount, connectInput, bindDeliveryDismissal, bindInput,
		fillComposer, setComposer, updateBusySend, updateSendState, beginSession, restoreDraft, applyEditorText,
		restoreSnapshotEditorText,
		onContext, onPromptResult, onAbortResult, setDefaultDelivery, onTurnStarted, onProviderStopped, reportInterruption,
		get interruptRequested() { return !!interruption; }, get providerFailed() { return providerFailed; },
		renderActivity, renderWarnings, insertText, attachFiles, showFileSuggestions: completion.showFileSuggestions,
		rememberPrompt: (text: string) => { promptHistory.push(text); }, clearPromptHistory: () => { promptHistory.length = 0; } };
}
