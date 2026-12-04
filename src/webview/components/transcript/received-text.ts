// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { taskThinkingSummaryText } from "../../../shared/transcript-presentation";
import { rec, str } from "../../dom";

export function receivedDataText(data: unknown): string {
	if (data === undefined) return "";
	return typeof data === "string" ? data : JSON.stringify(data, null, 2) ?? "";
}

export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(b => rec(b))
		.filter(b => b?.type === "text")
		.map(b => str(b?.text))
		.join("\n");
}

/** Use the same diagnostic in the assistant row and its offscreen Find entry. */
export function assistantFailureText(message: Record<string, unknown>): string {
	const reason = str(message.errorMessage) || "The model request failed.";
	const retry = str(message.pilotRetryStatus);
	return retry ? `${retry}: ${reason}` : reason;
}

/** Keep the literal task headline and remaining lines consistent with retained Find text. */
export function taskThinkingSummaryLines(text: string): string[] {
	return taskThinkingSummaryText(text).split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
}

/** Project root-owned retained summaries without changing their existing label convention. */
export function thinkingSummaryLines(text: string): string[] {
	const lines: string[] = [];
	for (const line of text.replace(/\*\*(.*?)\*\*/gs, "$1").split(/\r\n?|\n/)) {
		const label = line.trim().replace(/[.…]+$/, "").trimEnd();
		if (label) lines.push(`${label}...`);
	}
	return lines;
}

type StatusTone = "success" | "warning" | "error" | "neutral";

export function setStatusPill(el: HTMLElement, tone?: StatusTone): void {
	el.classList.toggle("status-pill", tone !== undefined);
	for (const variant of ["success", "warning", "error"] as const) el.classList.toggle(variant, variant === tone);
}

/** Keep text nodes, selections and local scroll positions stable as snapshots evolve. */
export function updateOwnedText(element: HTMLElement, value: string): void {
	const text = element.firstChild;
	if (!(text instanceof Text)) { element.append(document.createTextNode(value)); return; }
	if (text.textContent === value) return;
	const selection = window.getSelection();
	const anchor = selection?.anchorNode;
	const focus = selection?.focusNode;
	const anchorOffset = selection?.anchorOffset ?? 0;
	const focusOffset = selection?.focusOffset ?? 0;
	const top = element.scrollTop;
	const left = element.scrollLeft;
	text.textContent = value;
	if (selection && anchor && focus && (anchor === text || focus === text) && anchor.isConnected && focus.isConnected) {
		selection.setBaseAndExtent(anchor, anchor === text ? Math.min(anchorOffset, value.length) : anchorOffset, focus, focus === text ? Math.min(focusOffset, value.length) : focusOffset);
	}
	element.scrollTop = top;
	element.scrollLeft = left;
}

export function usageCost(message: Record<string, unknown>): number {
	const cost = rec(message.usage)?.cost;
	return typeof cost === "number" ? cost : typeof rec(cost)?.total === "number" ? rec(cost)!.total as number : 0;
}
