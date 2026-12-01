// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { SlimState } from "../../../shared/webview";
import { h } from "../../dom";
import type { SessionState } from "../../session-state";

export function createContextUsage(session: SessionState) {
	const contextPill = h("button", { class: "pill context-pill", "aria-haspopup": "dialog", "aria-expanded": "false", "aria-controls": "usage-details" });
	const contextValue = h("span", { class: "metric-value" }, "—");
	contextPill.append(h("span", { class: "context-pill-content" }, "Context: ", contextValue));
	const usageClose = h("button", { class: "usage-details-close", onclick: () => closeUsageDetails(true) }, "Close usage details");
	const usageContent = h("div", { class: "usage-details-content", tabindex: "0", "aria-label": "Usage statistics" });
	const usageDetails = h("div", { class: "usage-details", id: "usage-details", role: "dialog", "aria-labelledby": "usage-details-title", hidden: true },
		h("div", { class: "usage-details-header" }, h("strong", { id: "usage-details-title" }, "Usage details"), usageClose), usageContent);

	document.body.append(usageDetails);
	contextPill.addEventListener("click", () => {
		if (!usageDetails.hidden) { closeUsageDetails(); return; }
		usageDetails.hidden = false;
		contextPill.setAttribute("aria-expanded", "true");
		positionUsageDetails();
		usageClose.focus({ preventScroll: true });
	});
	contextPill.addEventListener("keydown", event => {
		// Elements supplies the click for Enter/Space; prevent page scrolling and unrelated shortcuts.
		if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); }
	});
	document.addEventListener("pointerdown", event => {
		if (!event.composedPath().includes(contextPill) && !event.composedPath().includes(usageDetails)) closeUsageDetails();
	});
	document.addEventListener("focusin", event => {
		if (!event.composedPath().includes(contextPill) && !event.composedPath().includes(usageDetails)) closeUsageDetails();
	});
	for (const target of [contextPill, usageDetails]) target.addEventListener("focusout", event => {
		if (event instanceof FocusEvent && event.relatedTarget instanceof Node && (contextPill.contains(event.relatedTarget) || usageDetails.contains(event.relatedTarget))) return;
		closeUsageDetails();
	});
	document.addEventListener("keydown", event => {
		if (event.key !== "Escape" || usageDetails.hidden) return;
		closeUsageDetails(true);
		event.preventDefault();
		event.stopPropagation();
	}, true);
	window.addEventListener("resize", positionUsageDetails);
	document.addEventListener("scroll", positionUsageDetails, true);

	function closeUsageDetails(returnFocus = false): void {
		if (usageDetails.hidden) return;
		usageDetails.hidden = true;
		contextPill.setAttribute("aria-expanded", "false");
		if (returnFocus) contextPill.focus({ preventScroll: true });
	}

	function positionUsageDetails(): void {
		if (usageDetails.hidden) return;
		const anchor = contextPill.getBoundingClientRect();
		const popup = usageDetails.getBoundingClientRect();
		const margin = 8;
		const left = Math.max(margin, Math.min(anchor.left, document.documentElement.clientWidth - popup.width - margin));
		const preferredTop = anchor.top >= popup.height + margin ? anchor.top - popup.height : anchor.bottom;
		const top = Math.max(margin, Math.min(preferredTop, window.innerHeight - popup.height - margin));
		usageDetails.style.left = `${left}px`;
		usageDetails.style.top = `${top}px`;
	}

	function renderContextUsage(formattedCost: string): void {
		const ctx = session.state?.contextUsage;
		contextPill.style.setProperty("--context-fill", `${Math.min(100, Math.max(0, ctx?.percent ?? 0))}%`);
		contextValue.textContent = ctx ? `${ctx.percent.toFixed(1)}%` : "—";
		const context = h("section", { "data-usage-section": "context", "aria-label": "Current context" }, h("strong", {}, "Current context"), ctx
			? h("dl", {},
				h("dt", {}, "Used tokens"), h("dd", {}, ctx.tokens.toLocaleString()),
				h("dt", {}, "Context window"), h("dd", {}, ctx.contextWindow.toLocaleString()),
				h("dt", {}, "Remaining tokens"), h("dd", {}, Math.max(0, ctx.contextWindow - ctx.tokens).toLocaleString()),
				h("dt", {}, "Usage"), h("dd", {}, `${ctx.percent.toFixed(1)}%`))
			: h("p", {}, "Context usage unavailable."));
		const cost = h("section", { "data-usage-section": "cost", "aria-label": "Estimated session cost" }, h("strong", {}, "Estimated session cost"),
			h("dl", {}, h("dt", {}, "Estimated cost"), h("dd", {}, formattedCost)),
			h("p", { class: "usage-note" }, "Broad estimate for mapped root transcripts, subagents and model_usage side calls. Separate from root response totals; an estimate, not an invoice."));
		const scrollTop = usageContent.scrollTop;
		const responseUsage = session.state?.responseUsage;
		if (!responseUsage) {
			usageContent.replaceChildren(context,
				h("section", { "data-usage-section": "latest", "aria-label": "Latest root response" }, h("strong", {}, "Latest root response"), h("p", {}, "Response accounting unavailable. Current context does not supply per-response token counts.")),
				h("section", { "data-usage-section": "session", "aria-label": "Root response totals" }, h("strong", {}, "Root response totals"), h("p", {}, "Response accounting unavailable.")), cost);
			usageContent.scrollTop = scrollTop;
			return;
		}
		const complete = responseUsage.coverage === "complete";
		const responseDetails = (usage: NonNullable<SlimState["responseUsage"]>["totals"] | undefined) => h("dl", {},
			...([
				["Input tokens", usage?.input, false],
				["Output tokens", usage?.output, false],
				["Cache read tokens", usage?.cacheRead, false],
				["Cache write tokens", usage?.cacheWrite, false],
				["Cache read share", usage?.cacheReadPercent, true],
				["Cache write share", usage?.cacheWritePercent, true],
				["Net cache cost savings", usage?.cacheSavingsPercent, true],
			] as const).flatMap(([label, value, percent]) => [h("dt", {}, label), h("dd", {}, value == null ? "—" : percent ? `${value.toFixed(1)}%` : value.toLocaleString())]));
		const latest = h("section", { "data-usage-section": "latest", "aria-label": "Latest root response" }, h("strong", {}, "Latest root response"),
			complete && responseUsage.responseCount === 0 ? h("p", {}, "No root assistant responses yet.") : responseDetails(complete ? responseUsage.latest : undefined));
		if (!complete) {
			latest.append(h("p", { class: "usage-note" }, "Latest response unavailable because root transcript coverage is incomplete."));
		} else if (responseUsage.responseCount > 0 && (!responseUsage.latest || [responseUsage.latest.input, responseUsage.latest.output, responseUsage.latest.cacheRead, responseUsage.latest.cacheWrite].some(value => value === null))) {
			latest.append(h("p", { class: "usage-note" }, "Latest response usage is incomplete or unavailable."));
		}
		const totals = h("section", { "data-usage-section": "session", "aria-label": "Root response totals" }, h("strong", {}, "Root response totals"),
			h("dl", {}, h("dt", {}, complete ? "Responses" : "Observed responses"), h("dd", {}, responseUsage.responseCount.toLocaleString()), h("dt", {}, complete ? "Missing usage" : "Observed missing usage"), h("dd", {}, responseUsage.missingUsageResponses.toLocaleString())),
			responseDetails(complete ? responseUsage.totals : undefined),
			h("p", { class: "usage-note" }, "Retained root assistant responses, including earlier transcripts. Excludes subagents and model_usage side calls; separate from estimated session cost."));
		if (!complete) totals.append(h("p", { class: "usage-note" }, `Transcript coverage ${responseUsage.coverage}: ${responseUsage.unavailableFiles.toLocaleString()} root transcript file(s) missing or unreadable. Counts are observed lower bounds; session totals and latest response are unavailable. Accounting recovers when files become readable.`));
		if (responseUsage.missingUsageResponses > 0) totals.append(h("p", { class: "usage-note" }, "Incomplete coverage: — marks unavailable totals, not zero."));
		totals.append(h("p", { class: "usage-note" }, "Cache shares use total input tokens, including cache reads and writes. Net savings compare input cost with uncached input; write premiums may make savings negative. Unknown usage or pricing: —."));
		usageContent.replaceChildren(context, latest, totals, cost);
		usageContent.scrollTop = scrollTop;
	}

	return { el: contextPill, position: positionUsageDetails, render: renderContextUsage,
		close: () => closeUsageDetails(usageDetails.contains(document.activeElement)) };
}
