// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { sameReceived as sameValue } from "../../../shared/tool-result";
import type { BusySendAction, ComposerContext } from "../../../shared/webview";
import type { VscodeButton, VscodeTextarea } from "../../controls";
import { h, post } from "../../dom";
import type { SessionState } from "../../session-state";
import { createPopupPosition, revealPopupItem } from "./popup-position";

const BUSY_SEND_ACTIONS: ReadonlyArray<{ action: BusySendAction; label: string; detail: string }> = [
	{ action: "steer", label: "Steer current turn", detail: "Consumed live where supported, or at a turn/tool-batch boundary; not necessarily immediate." },
	{ action: "followUp", label: "Queue follow-up", detail: "Delivered when the agent would otherwise stop, not when all background jobs finish." },
	{ action: "task", label: "Queue background task", detail: "Separate text-only task queue; preserves existing task parsing. Attachments cannot be sent through this queue." },
	{ action: "interrupt", label: "Interrupt and send", detail: "Waits for abort before admission; not a hard kill or proof of completed work." },
];

export function createDeliveryChooser({ input, sendBtn, session, getContext, isInterrupted, deliveryAvailable, busySendAction, sendsCommand, selectAction }: {
	input: VscodeTextarea;
	sendBtn: VscodeButton;
	session: SessionState;
	getContext: () => ComposerContext | undefined;
	isInterrupted: () => boolean;
	deliveryAvailable: () => boolean;
	busySendAction: () => BusySendAction;
	sendsCommand: () => boolean;
	selectAction: (action: BusySendAction) => boolean;
}) {
	const busySendToggle = h("button", { class: "busy-send-toggle hidden", "aria-label": "Choose delivery for this session", "aria-expanded": "false", "aria-controls": "busy-send-chooser", onclick: () => {
		if (busyChooserOpen) closeBusyChooser("toggle");
		else openBusyChooser();
	} }, "⌄");
	const busyChooser = h("div", { class: "busy-send-chooser hidden", id: "busy-send-chooser", tabindex: "-1", "aria-label": "Send while working", onfocusin: () => {
		const item = focusedItem();
		if (item) revealPopupItem(busyChooser, item);
	} });
	function focusedItem(): Element | null {
		const active = document.activeElement;
		if (!active || !busyChooser.contains(active)) return null;
		return active.closest(".busy-send-option > label") ?? active;
	}
	const positioning = createPopupPosition(busyChooser, focusedItem, closeBusyChooser);
	const deliveryHint = h("span", { class: "busy-send-hint hidden" });
	const deliveryStatus = h("div", { class: "delivery-status hidden", role: "status", "aria-live": "polite" });

	let busyChooserOpen = false;
	let busyChooserContext: ComposerContext | undefined;
	let busyChooserSignature = "";

	function showDeliveryStatus(text: string): void {
		deliveryStatus.textContent = text;
		deliveryStatus.classList.toggle("hidden", !text);
	}

	function openBusyChooser(): void {
		if (!deliveryAvailable()) return;
		busyChooserOpen = true;
		busyChooserContext = getContext();
		busyChooser.classList.remove("hidden");
		busySendToggle.setAttribute("aria-expanded", "true");
		updateBusySend();
		positioning.open(busySendToggle);
		if (!busyChooserOpen) return;
		busyChooser.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true });
	}

	function closeBusyChooser(restoreFocus?: "toggle" | "composer"): void {
		// Hiding either control can move document.activeElement to the body.
		const active = document.activeElement;
		const ownedFocus = busyChooser.contains(active) || busySendToggle.contains(active);
		const native = ownedFocus && restoreFocus === "composer" ? input.wrappedElement : undefined;
		const selection = native && [native.selectionStart, native.selectionEnd, native.selectionDirection] as const;
		busyChooserOpen = false;
		positioning.close();
		busyChooser.classList.add("hidden");
		busySendToggle.setAttribute("aria-expanded", "false");
		if (!ownedFocus) return;
		if (restoreFocus === "toggle") busySendToggle.focus();
		else if (restoreFocus === "composer") {
			input.focus();
			if (selection) native?.setSelectionRange(...selection);
		}
	}

	function invalidate(): void { closeBusyChooser("composer"); }

	function sendDestination(): string {
		return sendsCommand() ? "Send command" : BUSY_SEND_ACTIONS.find(({ action }) => action === busySendAction())!.label;
	}

	function updateBusySend(): void {
		const available = deliveryAvailable();
		if (!available && !busySendToggle.classList.contains("hidden")) invalidate();
		const previousFocus = busyChooser.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		busySendToggle.classList.toggle("hidden", !available);
		deliveryHint.classList.toggle("hidden", !available);
		const destination = sendDestination();
		deliveryHint.textContent = `Enter: ${destination}`;
		sendBtn.title = available ? `${destination} (Enter)` : isInterrupted() ? "Awaiting reported interruption outcome" : !session.connected ? "Connection unavailable" : "Send (Enter)";
		sendBtn.setAttribute("aria-label", available ? `${destination} (Enter)` : isInterrupted() ? "Awaiting reported interruption outcome" : "Send message");
		if (!busyChooserOpen) return;
		const signature = JSON.stringify([getContext(), busySendAction(), session.meta?.permissionMode]);
		if (busyChooserSignature === signature && busyChooser.childElementCount) return;
		busyChooserSignature = signature;
		busyChooser.replaceChildren(h("fieldset", { class: "busy-send-options" }, h("legend", {}, "Send while working"), ...BUSY_SEND_ACTIONS.map(({ action, label, detail }) => {
			const id = `busy-send-${action}`;
			const select = () => {
				if (!deliveryAvailable() || !sameValue(busyChooserContext, getContext())) { showDeliveryStatus("Session changed. Choose delivery again on the current session. Nothing was sent."); invalidate(); return; }
				if (selectAction(action)) updateBusySend();
			};
			return h("div", { class: "busy-send-option" }, h("label", { for: id }, h("input", { type: "radio", name: "busy-send-action", id, "data-delivery": action, checked: action === busySendAction(), "aria-describedby": `${id}-description`, onclick: select, onchange: select }), label), h("p", { class: "dim small", id: `${id}-description` }, detail));
		})), h("p", { class: "dim small" }, "Selected delivery applies to Send and Enter for messages in this session. Choosing never sends or clears your draft; commands keep their own parsing."), h("button", { class: "delivery-settings", disabled: session.meta?.permissionMode === "plan", title: session.meta?.permissionMode === "plan" ? "Delivery settings are unavailable under the native Plan policy." : "Choose session delivery settings in VS Code", onclick: () => {
			const context = getContext();
			if (context) post({ type: "deliverySettings", context });
		} }, "Delivery settings…"), h("p", { class: "dim small" }, session.meta?.permissionMode === "plan" ? "Unavailable: the native Plan policy denies delivery setters." : "Settings affect this session only and never send or clear the draft."));
		positioning.position();
		if (!busyChooserOpen) return;
		if (previousFocus?.dataset.delivery) busyChooser.querySelector<HTMLInputElement>(`[data-delivery="${previousFocus.dataset.delivery}"]`)?.focus({ preventScroll: true });
		else if (previousFocus?.classList.contains("delivery-settings")) busyChooser.querySelector<VscodeButton>(".delivery-settings")?.focus({ preventScroll: true });
	}

	function bindDeliveryDismissal(): void {
		document.addEventListener("pointerdown", event => {
			if (busyChooserOpen && !busyChooser.contains(event.target as Node) && !busySendToggle.contains(event.target as Node)) closeBusyChooser();
		});
	}

	function dismissOnEscape(event: KeyboardEvent): boolean {
		if (event.isComposing || event.key !== "Escape" || !busyChooserOpen) return false;
		event.preventDefault();
		event.stopPropagation();
		closeBusyChooser("toggle");
		return true;
	}

	return { toggle: busySendToggle, el: busyChooser, hint: deliveryHint, status: deliveryStatus,
		close: closeBusyChooser, invalidate, updateBusySend, showDeliveryStatus, bindDeliveryDismissal, dismissOnEscape, sendDestination };
}
