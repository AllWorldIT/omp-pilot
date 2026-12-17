// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { sameReceived as sameValue } from "../../../shared/tool-result";
import type { BusySendAction, ComposerContext } from "../../../shared/webview";
import type { VscodeButton, VscodeTextarea } from "../../controls";
import { consumeButtonActivation, h, icon, post } from "../../dom";
import type { SessionState } from "../../session-state";
import { createPopupPosition, revealPopupItem } from "./popup-position";

export type DeliveryMode = "idle" | "busy";

const BUSY_SEND_ACTIONS: ReadonlyArray<{ action: BusySendAction; label: string; detail: string }> = [
	{ action: "steer", label: "Steer current turn", detail: "Consumed live where supported, or at a turn/tool-batch boundary; not necessarily immediate." },
	{ action: "followUp", label: "Queue follow-up", detail: "Delivered when the agent would otherwise stop, not when all background jobs finish." },
	{ action: "task", label: "Queue background task", detail: "Use Send and Enter to add this draft, including attachments, to Tasks while OMP is working." },
	{ action: "interrupt", label: "Interrupt and send", detail: "Waits for abort before admission; not a hard kill or proof of completed work." },
];

export function createDeliveryChooser({ input, session, getContext, isInterrupted, deliveryMode, draftReady, sendDraft, queueComposer, busySendAction, sendsCommand, selectAction }: {
	input: VscodeTextarea;
	session: SessionState;
	getContext: () => ComposerContext | undefined;
	isInterrupted: () => boolean;
	deliveryMode: () => DeliveryMode | undefined;
	draftReady: () => boolean;
	sendDraft: () => void;
	queueComposer: () => void;
	busySendAction: () => BusySendAction;
	sendsCommand: () => boolean;
	selectAction: (action: BusySendAction) => boolean;
}) {
	const sendToggle = h("button", { class: "send", disabled: true, "aria-label": "Send options", "aria-expanded": "false", "aria-controls": "busy-send-chooser", onclick: () => {
		if (openMode) closeBusyChooser("toggle");
		else openBusyChooser();
	} }, icon("send"), icon("chevron", "send-chevron"));
	const sendButton = h("button", { class: "send-draft", onkeydown: consumeButtonActivation, onclick: () => submit(sendDraft) });
	const queueButton = h("button", { class: "queue-new-task secondary", "aria-describedby": "queue-new-task-detail", onkeydown: consumeButtonActivation, onclick: () => submit(queueComposer) }, "Queue new task");
	const busyOptions = h("div", { class: "busy-send-preferences" });
	const busyChooser = h("div", { class: "busy-send-chooser hidden", id: "busy-send-chooser", tabindex: "-1", role: "group", "aria-label": "Send actions", onfocusin: () => {
		const item = focusedItem();
		if (item) revealPopupItem(busyChooser, item);
	} }, sendButton, queueButton, h("p", { class: "dim small", id: "queue-new-task-detail" }, "Add this draft and its attachments to Tasks once without changing Send or Enter."), busyOptions);
	function focusedItem(): Element | null {
		const active = document.activeElement;
		if (!active || !busyChooser.contains(active)) return null;
		return active.closest(".busy-send-option > label") ?? active;
	}
	const positioning = createPopupPosition(busyChooser, focusedItem, closeBusyChooser);
	const deliveryHint = h("span", { class: "busy-send-hint hidden" });
	const deliveryStatus = h("div", { class: "delivery-status hidden", role: "status", "aria-live": "polite" });

	let openMode: DeliveryMode | undefined;
	let busyChooserContext: ComposerContext | undefined;
	let busyChooserSignature = "";

	function showDeliveryStatus(text: string): void {
		deliveryStatus.textContent = text;
		deliveryStatus.classList.toggle("hidden", !text);
	}

	function openBusyChooser(): void {
		openMode = deliveryMode();
		if (!openMode) return;
		busyChooserContext = getContext();
		busyOptions.hidden = openMode !== "busy";
		busyChooser.classList.remove("hidden");
		sendToggle.setAttribute("aria-expanded", "true");
		updateBusySend();
		positioning.open(sendToggle);
		if (!openMode) return;
		const focus = openMode === "busy" ? busyOptions.querySelector<HTMLInputElement>("input:checked") : sendButton.disabled ? busyChooser : sendButton;
		focus?.focus({ preventScroll: true });
	}

	function closeBusyChooser(restoreFocus?: "toggle" | "composer"): void {
		// Closing the popup or disabling Send can move document.activeElement to the body.
		const active = document.activeElement;
		const ownedFocus = busyChooser.contains(active) || sendToggle.contains(active);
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

	function invalidate(): void { closeBusyChooser("composer"); }

	function currentChooser(): boolean {
		if (openMode && openMode === deliveryMode() && sameValue(busyChooserContext, getContext())) return true;
		showDeliveryStatus("Session changed. Choose delivery again on the current session. Nothing was sent.");
		invalidate();
		return false;
	}

	function submit(action: () => void): void {
		if (!openMode || !currentChooser() || !draftReady()) return;
		closeBusyChooser("composer");
		action();
	}

	function sendDestination(): string {
		return sendsCommand() ? "Send command" : BUSY_SEND_ACTIONS.find(({ action }) => action === busySendAction())!.label;
	}

	function updateBusySend(): void {
		const mode = deliveryMode();
		if ((openMode && openMode !== mode) || (!mode && !sendToggle.disabled)) invalidate();
		sendToggle.disabled = !mode;
		const destination = mode === "busy" ? sendDestination() : undefined;
		deliveryHint.classList.toggle("hidden", !destination);
		if (destination) deliveryHint.textContent = `Enter: ${destination}`;
		sendToggle.title = destination ? `Send options · ${destination} (Enter)` : isInterrupted() ? "Awaiting reported interruption outcome" : !session.connected ? "Connection unavailable" : "Send options";
		if (!openMode) return;
		const label = destination ? `${destination} (Enter)` : "Send immediately";
		if (sendButton.textContent !== label) sendButton.textContent = label;
		sendButton.disabled = queueButton.disabled = !draftReady();
		if (openMode !== "busy") return;
		const signature = JSON.stringify([getContext(), busySendAction(), session.meta?.permissionMode]);
		if (busyChooserSignature === signature) return;
		busyChooserSignature = signature;
		const previousFocus = busyOptions.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		busyOptions.replaceChildren(h("fieldset", { class: "busy-send-options" }, h("legend", {}, "Send while working"), ...BUSY_SEND_ACTIONS.map(({ action, label, detail }) => {
			const id = `busy-send-${action}`;
			const select = () => {
				if (openMode === "busy" && currentChooser() && selectAction(action)) updateBusySend();
			};
			return h("div", { class: "busy-send-option" }, h("label", { for: id }, h("input", { type: "radio", name: "busy-send-action", id, "data-delivery": action, checked: action === busySendAction(), "aria-describedby": `${id}-description`, onclick: select, onchange: select }), label), h("p", { class: "dim small", id: `${id}-description` }, detail));
		})), h("p", { class: "dim small" }, "These choices change Send and Enter for this session without sending your draft. Commands keep their own parsing."), h("button", { class: "delivery-settings", disabled: session.meta?.permissionMode === "plan", title: session.meta?.permissionMode === "plan" ? "Delivery settings are unavailable under the native Plan policy." : "Choose session delivery settings in VS Code", onclick: () => {
			const context = getContext();
			if (context) post({ type: "deliverySettings", context });
		} }, "Delivery settings…"), h("p", { class: "dim small" }, session.meta?.permissionMode === "plan" ? "Unavailable: the native Plan policy denies delivery setters." : "Settings affect this session only and never send or clear the draft."));
		positioning.position();
		if (!openMode) return;
		if (previousFocus?.dataset.delivery) busyChooser.querySelector<HTMLInputElement>(`[data-delivery="${previousFocus.dataset.delivery}"]`)?.focus({ preventScroll: true });
		else if (previousFocus?.classList.contains("delivery-settings")) busyChooser.querySelector<VscodeButton>(".delivery-settings")?.focus({ preventScroll: true });
	}

	function bindDeliveryDismissal(): void {
		document.addEventListener("pointerdown", event => {
			if (openMode && !busyChooser.contains(event.target as Node) && !sendToggle.contains(event.target as Node)) closeBusyChooser();
		});
	}

	function dismissOnEscape(event: KeyboardEvent): boolean {
		if (event.isComposing || event.key !== "Escape" || !openMode) return false;
		event.preventDefault();
		event.stopPropagation();
		closeBusyChooser("toggle");
		return true;
	}

	return { toggle: sendToggle, el: busyChooser, hint: deliveryHint, status: deliveryStatus,
		close: closeBusyChooser, invalidate, updateBusySend, showDeliveryStatus, bindDeliveryDismissal, dismissOnEscape, sendDestination };
}
