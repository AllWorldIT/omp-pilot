// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h, rec } from "../../dom";
import { markdownSearchText, renderMarkdownInto } from "./content-blocks";
import { setStatusPill } from "./received-text";

export interface DirectWriteTarget {
	kind: "message" | "reply";
	path: string;
}

export function directWriteTarget(toolName: string, args: Record<string, unknown>): DirectWriteTarget | undefined {
	if (toolName !== "write") return;
	const path = typeof args.path === "string" ? args.path : args.file_path;
	if (typeof path !== "string") return;
	if (/^agent:\/\//i.test(path)) return { kind: "message", path };
	if (/^out:\/\//i.test(path)) return { kind: "reply", path };
}

/** Bash and eval emit cumulative, append-only sequences; repeated text at different positions is intentional. */
export function retainToolReplies(toolName: string, previous: readonly string[] | undefined, details: unknown): readonly string[] | undefined {
	if (toolName !== "bash" && toolName !== "eval") return;
	const replies = rec(details)?.replies;
	const count = previous?.length ?? 0;
	if (!Array.isArray(replies) || replies.length <= count || !replies.every((reply): reply is string => typeof reply === "string")) return previous;
	if (!previous || previous.every((text, index) => text === replies[index])) return replies;
	// Contradictory snapshots cannot replace an already accepted position.
	const appended = previous.slice();
	for (let i = count; i < replies.length; i++) appended.push(replies[i]);
	return appended;
}

const payloadStatus = {
	unconfirmed: ["Delivery unconfirmed", "neutral"],
	confirmed: ["Delivery confirmed", "success"],
	failed: ["Delivery failed", "error"],
	queued: ["Queued for delivery", "neutral"],
	partial: ["Partial delivery", "warning"],
	noRecipients: ["No recipients", "warning"],
	provisionalReply: ["Provisional reply", "neutral"],
	unconfirmedReply: ["Reply unconfirmed", "warning"],
	failedReply: ["Reply not accepted", "error"],
	acceptedReply: ["Accepted reply", "success"],
} as const;

type PayloadStatus = keyof typeof payloadStatus;
type Settlement = "pending" | "unconfirmed" | "failed" | "finished";
interface DirectPayload {
	kind: DirectWriteTarget["kind"];
	text: string;
	status: PayloadStatus;
}

function deliveryStatus(details: Record<string, unknown> | undefined, settlement: Settlement): PayloadStatus {
	if (settlement === "failed") return "failed";
	if (settlement !== "finished") return "unconfirmed";
	const message = rec(details?.message);
	if (message?.op !== "send" || typeof message.to !== "string" || !message.to || !Array.isArray(message.receipts)) return "unconfirmed";
	const { to, receipts } = message;
	if (to !== "all" && receipts.length !== 1) return "unconfirmed";
	if (!receipts.length) return "noRecipients";
	let failed = 0;
	let queued = 0;
	for (const raw of receipts) {
		const receipt = rec(raw);
		if (!receipt || typeof receipt.to !== "string" || !receipt.to || to !== "all" && receipt.to !== to) return "unconfirmed";
		switch (receipt.outcome) {
			case "injected": case "woken": break;
			case "revived": queued++; break;
			case "failed": failed++; break;
			default: return "unconfirmed";
		}
	}
	if (failed === receipts.length) return "failed";
	if (queued === receipts.length) return "queued";
	return failed || queued ? "partial" : "confirmed";
}

export function directOutboundPayload(target: DirectWriteTarget, text: unknown, details: Record<string, unknown> | undefined, settlement: Settlement): DirectPayload | undefined {
	if (typeof text !== "string") return;
	const { kind } = target;
	const status = kind === "message" ? deliveryStatus(details, settlement)
		: settlement === "finished" ? "acceptedReply" : settlement === "failed" ? "failedReply" : settlement === "unconfirmed" ? "unconfirmedReply" : "provisionalReply";
	return { kind, text, status };
}

export function outboundSearchText(direct: DirectPayload | undefined, replies: readonly string[] | undefined): readonly string[] {
	if (direct?.kind === "message") return ["Message", payloadStatus[direct.status][0], direct.text];
	if (direct) return [payloadStatus[direct.status][0], markdownSearchText(direct.text)];
	return replies?.length ? [payloadStatus.acceptedReply[0], ...replies.map(markdownSearchText)] : [];
}

const rendered = new WeakMap<HTMLElement, { host: HTMLElement; direct?: DirectPayload; count: number }>();

function appendPayload(host: HTMLElement, kind: DirectPayload["kind"]): HTMLElement {
	const message = kind === "message";
	const status = h("span", { class: `tool-${kind}-status` });
	const header = h("div", { class: "tool-outbound-heading" }, message ? h("span", {}, "Message") : "", status);
	const body = message ? h("pre", { class: "out tool-message-body", tabindex: "0", "aria-label": "Message" }) : h("div", { class: "md tool-reply-body" });
	const section = h("section", { class: message ? "tool-message no-link" : "tool-reply" }, header, body);
	host.append(section);
	return section;
}

function renderStatus(section: HTMLElement, status: PayloadStatus): void {
	const node = section.firstElementChild!.lastElementChild as HTMLElement;
	const [label, tone] = payloadStatus[status];
	node.textContent = label;
	setStatusPill(node, tone);
}

export function renderOutbound(cardBody: HTMLElement, direct: DirectPayload | undefined, replies: readonly string[] | undefined): boolean {
	const previous = rendered.get(cardBody);
	if (!direct && !replies?.length) {
		if (!previous) return false;
		previous.host.remove();
		rendered.delete(cardBody);
		return true;
	}
	const host = previous?.host ?? h("div", { class: "tool-outbound" });
	if (!previous) cardBody.prepend(host);
	if (direct) {
		const before = previous?.direct;
		if (before?.kind === direct.kind && before.text === direct.text && before.status === direct.status) return false;
		if (before?.kind !== direct.kind) host.replaceChildren();
		const section = (host.firstElementChild as HTMLElement | null) ?? appendPayload(host, direct.kind);
		if (before?.kind !== direct.kind || before.text !== direct.text) {
			const body = section.lastElementChild as HTMLElement;
			if (direct.kind === "message") body.textContent = direct.text;
			else renderMarkdownInto(body, direct.text);
		}
		if (before?.kind !== direct.kind || before.status !== direct.status) renderStatus(section, direct.status);
		rendered.set(cardBody, { host, direct, count: 0 });
	} else {
		if (previous?.direct) host.replaceChildren();
		const start = previous?.count ?? 0;
		if (!replies || start === replies.length) return false;
		for (let i = start; i < replies.length; i++) {
			const section = appendPayload(host, "reply");
			renderStatus(section, "acceptedReply");
			renderMarkdownInto(section.lastElementChild as HTMLElement, replies[i]);
		}
		rendered.set(cardBody, { host, count: replies.length });
	}
	return true;
}
