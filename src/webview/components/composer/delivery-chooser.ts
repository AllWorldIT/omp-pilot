// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { sameReceived as sameValue } from "../../../shared/tool-result";
import type { BusySendAction, ComposerContext } from "../../../shared/webview";
import type { VscodeButton, VscodeTextarea } from "../../controls";
import { h, post } from "../../dom";
import type { SessionState } from "../../session-state";

const BUSY_SEND_ACTIONS: ReadonlyArray<{ action: BusySendAction; label: string; detail: string }> = [
	{ action: "steer", label: "Steer current turn", detail: "Consumed live where supported, or at a turn/tool-batch boundary; not necessarily immediate." },
	{ action: "followUp", label: "Queue follow-up", detail: "Delivered when the agent would otherwise stop, not when all background jobs finish." },
	{ action: "task", label: "Queue background task", detail: "Separate text-only task queue; preserves existing task parsing. Attachments cannot be sent through this queue." },
	{ action: "interrupt", label: "Interrupt and send", detail: "Waits for abort before admission; not a hard kill or proof of completed work." },
];

export function createDeliveryChooser({ input, sendBtn, session, getContext, isInterrupted, deliveryAvailable, busySendAction, selectAction }: {
	input: VscodeTextarea;
	sendBtn: VscodeButton;
	session: SessionState;
	getContext: () => ComposerContext | undefined;
	isInterrupted: () => boolean;
	deliveryAvailable: () => boolean;
	busySendAction: () => BusySendAction;
	selectAction: (action: BusySendAction) => boolean;
}) {
	const busySendToggle = h("button", { class: "busy-send-toggle hidden", "aria-label": "Choose delivery for this session", "aria-expanded": "false", "aria-controls": "busy-send-chooser", onclick: () => setBusyChooser(!busyChooserOpen) }, "⌄");
	const busyChooser = h("div", { class: "busy-send-chooser hidden", id: "busy-send-chooser", tabindex: "-1", "aria-label": "Send while working" });
	const deliveryHint = h("span", { class: "busy-send-hint hidden" });
	const deliveryStatus = h("div", { class: "delivery-status hidden", role: "status", "aria-live": "polite" });

	let busyChooserOpen = false;
	let busyChooserContext: ComposerContext | undefined;
	let busyChooserSignature = "";

	function showDeliveryStatus(text: string): void {
		deliveryStatus.textContent = text;
		deliveryStatus.classList.toggle("hidden", !text);
	}

	function setBusyChooser(open: boolean, restoreFocus = true): void {
		busyChooserOpen = open;
		busyChooser.classList.toggle("hidden", !open);
		busySendToggle.setAttribute("aria-expanded", String(open));
		const context = getContext();
		if (open && context) {
			busyChooserContext = context;
			updateBusySend();
			busyChooser.querySelector<HTMLInputElement>("input:checked")?.focus();
		} else if (restoreFocus && !busySendToggle.classList.contains("hidden")) busySendToggle.focus();
	}

	function labelForAction(): string {
		return BUSY_SEND_ACTIONS.find(({ action }) => action === busySendAction())!.label;
	}

	function updateBusySend(): void {
		const available = deliveryAvailable();
		const previousFocus = busyChooser.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		busySendToggle.classList.toggle("hidden", !available);
		deliveryHint.classList.toggle("hidden", !available);
		const destination = labelForAction();
		deliveryHint.textContent = `Enter: ${destination}`;
		sendBtn.title = available ? `${destination} (Enter)` : isInterrupted() ? "Awaiting reported interruption outcome" : !session.connected ? "Connection unavailable" : "Send (Enter)";
		sendBtn.setAttribute("aria-label", available ? `${destination} (Enter)` : isInterrupted() ? "Awaiting reported interruption outcome" : "Send message");
		if (!available && busyChooserOpen) { setBusyChooser(false, false); if (busyChooser.contains(document.activeElement)) input.focus(); }
		if (!busyChooserOpen) return;
		const signature = JSON.stringify([getContext(), busySendAction(), session.meta?.permissionMode]);
		if (busyChooserSignature === signature && busyChooser.childElementCount) return;
		busyChooserSignature = signature;
		busyChooser.replaceChildren(h("fieldset", { class: "busy-send-options" }, h("legend", {}, "Send while working"), ...BUSY_SEND_ACTIONS.map(({ action, label, detail }) => {
			const id = `busy-send-${action}`;
			const select = () => {
				if (!deliveryAvailable() || !sameValue(busyChooserContext, getContext())) { showDeliveryStatus("Session changed. Choose delivery again on the current session. Nothing was sent."); setBusyChooser(false); return; }
				if (selectAction(action)) updateBusySend();
			};
			return h("div", { class: "busy-send-option" }, h("label", { for: id }, h("input", { type: "radio", name: "busy-send-action", id, "data-delivery": action, checked: action === busySendAction(), "aria-describedby": `${id}-description`, onclick: select, onchange: select }), label), h("p", { class: "dim small", id: `${id}-description` }, detail));
		})), h("p", { class: "dim small" }, "Selected delivery applies to Send and Enter for messages in this session. Choosing never sends or clears your draft; commands keep their own parsing."), h("button", { class: "delivery-settings", disabled: session.meta?.permissionMode === "plan", title: session.meta?.permissionMode === "plan" ? "Delivery settings are unavailable under the native Plan policy." : "Choose session delivery settings in VS Code", onclick: () => {
			const context = getContext();
			if (context) post({ type: "deliverySettings", context });
		} }, "Delivery settings…"), h("p", { class: "dim small" }, session.meta?.permissionMode === "plan" ? "Unavailable: the native Plan policy denies delivery setters." : "Settings affect this session only and never send or clear the draft."));
		if (previousFocus?.dataset.delivery) busyChooser.querySelector<HTMLInputElement>(`[data-delivery="${previousFocus.dataset.delivery}"]`)?.focus();
		else if (previousFocus?.classList.contains("delivery-settings")) busyChooser.querySelector<VscodeButton>(".delivery-settings")?.focus();
	}

	function bindDeliveryDismissal(): void {
		document.addEventListener("pointerdown", event => {
			if (busyChooserOpen && !busyChooser.contains(event.target as Node) && !busySendToggle.contains(event.target as Node)) setBusyChooser(false);
		});
	}

	function dismissOnEscape(event: KeyboardEvent): boolean {
		if (event.key !== "Escape" || !busyChooserOpen) return false;
		event.preventDefault();
		event.stopPropagation();
		setBusyChooser(false);
		return true;
	}

	return { toggle: busySendToggle, el: busyChooser, hint: deliveryHint, status: deliveryStatus,
		setBusyChooser, updateBusySend, showDeliveryStatus, bindDeliveryDismissal, dismissOnEscape, labelForAction };
}
