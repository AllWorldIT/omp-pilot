// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { sameReceived as sameValue } from "../../../shared/tool-result";
import type { BusySendAction, ComposerContext } from "../../../shared/webview";
import type { VscodeTextarea } from "../../controls";
import { consumeButtonActivation, h, icon, post } from "../../dom";
import type { SessionState } from "../../session-state";
import { createPopupPosition, revealPopupItem } from "./popup-position";

export type DeliveryMode = "idle" | "busy";

const BUSY_SEND_ACTIONS: ReadonlyArray<{ action: BusySendAction; label: string; detail: string }> = [
	{ action: "steer", label: "Steer current turn", detail: "Guide the agent at its next opportunity." },
	{ action: "followUp", label: "Queue follow-up", detail: "Send when the agent would otherwise stop." },
	{ action: "task", label: "Queue background task", detail: "Add each message as a separate task." },
	{ action: "interrupt", label: "Interrupt and send", detail: "Request a stop before sending the message." },
];

function optionRow(radio: HTMLInputElement, label: string, detail: string) {
	const description = `${radio.id}-description`;
	radio.setAttribute("aria-describedby", description);
	return h("div", { class: radio.name === "draft-send-action" ? "draft-send-option" : "busy-send-option" },
		h("label", { for: radio.id }, radio, label), h("p", { id: description }, detail));
}

export function createDeliveryChooser({ input, session, getContext, isInterrupted, isWorking, deliveryMode, hasDraft, isPreparing, sendDraft, busySendAction, sendsCommand, selectAction }: {
	input: VscodeTextarea;
	session: SessionState;
	getContext: () => ComposerContext | undefined;
	isInterrupted: () => boolean;
	isWorking: () => boolean;
	deliveryMode: () => DeliveryMode | undefined;
	hasDraft: () => boolean;
	isPreparing: () => boolean;
	sendDraft: () => void;
	busySendAction: () => BusySendAction;
	sendsCommand: () => boolean;
	selectAction: (action: BusySendAction) => boolean;
}) {
	const sendPrimary = h("button", { class: "send", disabled: true, "aria-label": "Send immediately", onkeydown: consumeButtonActivation, onclick: sendFromButton }, icon("send"));
	const sendToggle = h("button", { class: "send-options", disabled: true, "aria-label": "Send options", "aria-expanded": "false", "aria-controls": "busy-send-chooser", onkeydown: consumeButtonActivation, onclick: () => {
		if (openMode) closeBusyChooser("toggle");
		else openBusyChooser();
	} }, icon("chevron", "send-chevron"));
	const sendSplit = h("div", { class: "send-split" }, sendPrimary, sendToggle);
	const sendNow = h("input", { type: "radio", name: "draft-send-action", class: "send-now", id: "send-now", checked: true });
	const queueTask = h("input", { type: "radio", name: "draft-send-action", class: "queue-new-task", id: "queue-new-task" });
	const draftOptions = h("fieldset", { class: "draft-send-options", onchange: updateBusySend },
		h("legend", {}, "This draft"),
		optionRow(sendNow, "Send immediately", "Send this draft to the conversation."),
		optionRow(queueTask, "Queue new task", "Queue this draft and its attachments once."));
	const busyOptions = h("fieldset", { class: "busy-send-options" },
		h("legend", {}, "Send while working", h("span", {}, "Session default")),
		...BUSY_SEND_ACTIONS.map(({ action, label, detail }) => {
			const select = () => {
				if (openMode === "busy" && currentChooser() && selectAction(action)) updateBusySend();
			};
			return optionRow(h("input", { type: "radio", name: "busy-send-action", id: `busy-send-${action}`, "data-delivery": action, onclick: select, onchange: select }), label, detail);
		}));
	const settings = h("button", { class: "delivery-settings secondary", onclick: () => {
		if (openMode === "busy" && currentChooser() && busyChooserContext) post({ type: "deliverySettings", context: busyChooserContext });
	} }, "Delivery settings…");
	const planNotice = h("p", { class: "dim small" }, "Delivery settings are unavailable in Plan mode.");
	const sendButton = h("button", { class: "send-draft", onkeydown: consumeButtonActivation, onclick: submit });
	const choices = h("div", { class: "send-choices", onfocusin: () => {
		const item = focusedItem();
		if (item) revealPopupItem(choices, item);
	}, onkeydown: event => {
		if (!(event instanceof KeyboardEvent) || event.key !== "Enter" || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		event.preventDefault();
		if (!event.repeat) submit();
	} });
	const busyChooser = h("div", { class: "busy-send-chooser hidden", id: "busy-send-chooser", tabindex: "-1", role: "group", "aria-label": "Send actions" },
		choices, h("div", { class: "send-actions" }, settings, sendButton));
	function focusedItem(): Element | null | undefined {
		return document.activeElement?.closest(".draft-send-option, .busy-send-option");
	}
	const positioning = createPopupPosition(busyChooser, focusedItem, closeBusyChooser, { scrollport: choices });
	const deliveryHint = h("span", { class: "busy-send-hint hidden" });
	const deliveryStatus = h("div", { class: "delivery-status hidden", role: "status", "aria-live": "polite" });

	let openMode: DeliveryMode | undefined;
	let busyChooserContext: ComposerContext | undefined;

	function showDeliveryStatus(text: string): void {
		deliveryStatus.textContent = text;
		deliveryStatus.classList.toggle("hidden", !text);
	}

	function openBusyChooser(): void {
		openMode = deliveryMode();
		if (!openMode) return;
		busyChooserContext = getContext();
		choices.replaceChildren(openMode === "busy" ? busyOptions : draftOptions, planNotice);
		settings.hidden = openMode !== "busy";
		busyChooser.classList.remove("hidden");
		choices.scrollTop = 0;
		sendToggle.setAttribute("aria-expanded", "true");
		updateBusySend();
		positioning.open(sendToggle);
		if (!openMode) return;
		const focus = busyChooser.querySelector<HTMLInputElement>("input:checked:enabled") ?? busyChooser;
		focus.focus({ preventScroll: true });
	}

	function closeBusyChooser(restoreFocus?: "toggle" | "composer"): void {
		// Closing the popup or disabling Send can move document.activeElement to the body.
		const active = document.activeElement;
		const ownedFocus = busyChooser.contains(active) || sendSplit.contains(active);
		const native = ownedFocus && restoreFocus === "composer" ? input.wrappedElement : undefined;
		const selection = native && [native.selectionStart, native.selectionEnd, native.selectionDirection] as const;
		openMode = undefined;
		positioning.close();
		busyChooser.classList.add("hidden");
		sendToggle.setAttribute("aria-expanded", "false");
		if (!ownedFocus) return;
		if (restoreFocus === "toggle") sendToggle.focus();
		else if (restoreFocus === "composer") {
			input.focus();
			if (selection) native?.setSelectionRange(...selection);
		}
	}

	function invalidate(): void {
		sendNow.checked = true;
		closeBusyChooser("composer");
	}

	function currentChooser(): boolean {
		if (openMode && openMode === deliveryMode() && sameValue(busyChooserContext, getContext())) return true;
		showDeliveryStatus("Session changed. Choose delivery again on the current session. Nothing was sent.");
		invalidate();
		return false;
	}

	function submit(): void {
		if (openMode && currentChooser()) sendFromButton();
	}

	function sendFromButton(): void {
		if (!deliveryMode() || isPreparing() || !hasDraft()) return;
		closeBusyChooser("composer");
		sendDraft();
	}

	function sendDestination(): string {
		if (!isWorking()) return queueTask.checked ? "Queue new task" : "Send immediately";
		return sendsCommand() ? "Send command" : BUSY_SEND_ACTIONS.find(({ action }) => action === busySendAction())!.label;
	}

	function updateBusySend(): void {
		const mode = deliveryMode();
		if ((openMode && openMode !== mode) || (!mode && !sendToggle.disabled)) invalidate();
		const nonempty = !!mode && hasDraft();
		// An idle choice belongs to this draft, not to the next turn or session.
		if (queueTask.checked && (mode !== "idle" || !nonempty)) sendNow.checked = true;
		const ready = nonempty && !isPreparing();
		sendPrimary.disabled = !ready;
		sendToggle.disabled = !mode;
		const primaryLabel = sendDestination();
		const destination = mode === "busy" || queueTask.checked ? primaryLabel : undefined;
		if (sendPrimary.title !== primaryLabel) {
			sendPrimary.title = primaryLabel;
			sendPrimary.setAttribute("aria-label", primaryLabel);
		}
		deliveryHint.classList.toggle("hidden", !destination);
		if (destination) deliveryHint.textContent = `Enter: ${destination}`;
		sendToggle.title = destination ? `Send options · ${destination} (Enter)` : isInterrupted() ? "Awaiting reported interruption outcome" : !session.connected ? "Connection unavailable" : "Send options";
		if (!openMode) return;
		const confirm = openMode === "busy" ? primaryLabel : queueTask.checked ? "Queue task" : "Send";
		const plan = openMode === "busy" && session.meta?.permissionMode === "plan";
		sendButton.disabled = !ready;
		if (openMode === "busy") {
			const selected = busyOptions.querySelector<HTMLInputElement>(`[data-delivery="${busySendAction()}"]`)!;
			if (!selected.checked) selected.checked = true;
		} else sendNow.disabled = queueTask.disabled = !ready;
		if (sendButton.textContent === confirm && planNotice.hidden === !plan) return;
		sendButton.textContent = confirm;
		settings.disabled = plan;
		planNotice.hidden = !plan;
		positioning.position();
	}

	function bindDeliveryDismissal(): void {
		document.addEventListener("pointerdown", event => {
			if (openMode && !busyChooser.contains(event.target as Node) && !sendSplit.contains(event.target as Node)) closeBusyChooser();
		});
	}

	function dismissOnEscape(event: KeyboardEvent): boolean {
		if (event.isComposing || event.key !== "Escape" || !openMode) return false;
		event.preventDefault();
		event.stopPropagation();
		closeBusyChooser("toggle");
		if (queueTask.checked) {
			sendNow.checked = true;
			updateBusySend();
		}
		return true;
	}

	return { controls: sendSplit, el: busyChooser, hint: deliveryHint, status: deliveryStatus,
		get queueIdleDraft() { return queueTask.checked && !isWorking(); },
		close: closeBusyChooser, invalidate, updateBusySend, showDeliveryStatus, bindDeliveryDismissal, dismissOnEscape, sendDestination };
}
