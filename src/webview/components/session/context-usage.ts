// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { CONTEXT_HOST_UPGRADE, type ContextActionsState, type SlimState } from "../../../shared/webview";
import { h, post } from "../../dom";
import type { SessionState } from "../../session-state";

type ContextAction = "compact" | "toggleAutoCompact";

export interface ContextActions {
	current(): { compactUnavailable: string | undefined; autoUnavailable: string | undefined; autoEnabled: boolean | undefined };
	update(next?: ContextActionsState): void;
	request(name: ContextAction): void;
}

/** One confirmed state and an immediate request guard shared by both action placements. */
export function createContextActions(session: SessionState, onChange: () => void): ContextActions {
	let state: ContextActionsState | undefined;
	// Cover the interval before the host publishes its own pending state.
	let compactRequested = false;
	let autoCompactionRequested = false;
	function current() {
		const lifecycle = session.lifecycle;
		let unavailable: string | undefined;
		if (lifecycle === "stopped") unavailable = "Session stopped";
		else if (lifecycle === "disconnected") unavailable = "Connection lost · reconnecting";
		else if (lifecycle === "connecting") unavailable = "Connecting to OMP…";
		else if (lifecycle === "loading" || session.restoringTranscript) unavailable = "Loading session…";
		else if (session.meta?.permissionMode === "plan") unavailable = "Session is in read-only Plan mode";
		else if (session.meta?.permissionState && session.meta.permissionState.status !== "ready") unavailable = "Session permission policy is not ready";
		else if (!state) unavailable = "Session command state unavailable";
		else if (state.hostUpgradeRequired) unavailable = CONTEXT_HOST_UPGRADE;
		else if (!state.writable) unavailable = "Session does not accept context changes";
		return {
			compactUnavailable: unavailable ?? (state?.compacting ? "Compaction in progress…" : compactRequested || state?.compactPending ? "Compaction requested…" : undefined),
			autoUnavailable: unavailable ?? (autoCompactionRequested || state?.autoCompactionPending ? "Auto-compaction change requested…" : state?.autoCompactionEnabled === undefined ? "Auto-compaction state unavailable" : undefined),
			autoEnabled: state?.autoCompactionEnabled,
		};
	}
	return {
		current,
		update(next?: ContextActionsState): void {
			const invalidated = next?.generation !== state?.generation || !next?.writable;
			// An earlier unsolicited snapshot can arrive before the host handles our request.
			if (invalidated || next?.compactPending || next?.compacting) compactRequested = false;
			if (invalidated || next?.autoCompactionPending || next?.autoCompactionEnabled === undefined) autoCompactionRequested = false;
			state = next;
			// Clearing is owned by a lifecycle transition, which already renders its own state.
			if (next) onChange();
		},
		request(name: ContextAction): void {
			const { compactUnavailable, autoUnavailable } = current();
			if (!state || (name === "compact" ? compactUnavailable : autoUnavailable)) return;
			if (name === "compact") compactRequested = true;
			else autoCompactionRequested = true;
			post({ type: "command", name, contextGeneration: state.generation });
			onChange();
		},
	};
}

export interface ContextUsage {
	el: HTMLElement;
	position(): void;
	render(formattedCost: string): void;
	renderActions(): void;
	close(): void;
}

export function createContextUsage(session: SessionState, actions: ContextActions): ContextUsage {
	const contextPill = h("button", { class: "pill context-pill", "aria-haspopup": "dialog", "aria-expanded": "false", "aria-controls": "usage-details" });
	const contextValue = h("span", { class: "metric-value" }, "—");
	contextPill.append(h("span", { class: "context-pill-content" }, "Context: ", contextValue));
	const compact = document.createElement("button");
	compact.type = "button";
	compact.setAttribute("data-context-compact", "");
	compact.textContent = "Compact now";
	compact.addEventListener("click", () => actions.request("compact"));
	const autoCompaction = document.createElement("button");
	autoCompaction.type = "button";
	autoCompaction.setAttribute("data-context-auto-compaction", "");
	autoCompaction.addEventListener("click", () => actions.request("toggleAutoCompact"));
	const autoValue = h("span", { "aria-hidden": "true" });
	autoCompaction.append("Auto-compaction", autoValue);
	const compactReason = h("p", { id: "context-compact-reason", class: "usage-note", hidden: true });
	const autoReason = h("p", { id: "context-auto-compaction-reason", class: "usage-note", hidden: true });
	const contextMetrics = h("div");
	const context = h("section", { "data-usage-section": "context", "aria-label": "Current context" }, h("strong", {}, "Current context"), contextMetrics,
		h("div", { class: "usage-details-actions" }, compact, autoCompaction), compactReason, autoReason);
	const costValue = h("dd");
	const cost = h("section", { "data-usage-section": "cost", "aria-label": "Estimated session cost" }, h("strong", {}, "Estimated session cost"),
		h("dl", {}, h("dt", {}, "Estimated cost"), costValue),
		h("p", { class: "usage-note" }, "Broad estimate for mapped root transcripts, subagents and model_usage side calls. Separate from root response totals; an estimate, not an invoice."));
	const responses = h("div");
	const usageContent = h("div", { class: "usage-details-content", role: "region", tabindex: "0", "aria-label": "Usage statistics" }, context, responses, cost);
	const usageDetails = h("div", { class: "usage-details", id: "usage-details", role: "dialog", "aria-labelledby": "usage-details-title", hidden: true },
		h("div", { class: "usage-details-header" }, h("strong", { id: "usage-details-title" }, "Usage details")), usageContent);
	let renderedContext: SlimState["contextUsage"] | null = null;
	let renderedResponses: SlimState["responseUsage"] | null = null;

	document.body.append(usageDetails);
	contextPill.addEventListener("click", () => {
		if (!usageDetails.hidden) { closeUsageDetails(); return; }
		usageDetails.hidden = false;
		contextPill.setAttribute("aria-expanded", "true");
		positionUsageDetails();
		usageContent.focus({ preventScroll: true });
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

	function renderActions(): void {
		const { compactUnavailable, autoUnavailable, autoEnabled } = actions.current();
		const sharedReason = autoUnavailable && autoUnavailable === compactUnavailable;
		renderAvailability(compact, compactReason, compactUnavailable);
		renderAvailability(autoCompaction, autoReason, autoUnavailable, sharedReason ? compactReason.id : undefined);
		if (autoEnabled === undefined) autoCompaction.removeAttribute("aria-pressed");
		else if (autoCompaction.getAttribute("aria-pressed") !== String(autoEnabled)) autoCompaction.setAttribute("aria-pressed", String(autoEnabled));
		const label = autoEnabled === undefined ? "" : autoEnabled ? ": On" : ": Off";
		if (autoValue.textContent !== label) autoValue.textContent = label;
	}

	function renderAvailability(button: HTMLButtonElement, reason: HTMLElement, unavailable: string | undefined, sharedReasonId?: string): void {
		// Keep the control focused when it becomes unavailable, including after its own activation.
		if (unavailable) {
			const description = sharedReasonId ?? reason.id;
			if (button.getAttribute("aria-disabled") !== "true") button.setAttribute("aria-disabled", "true");
			if (button.getAttribute("aria-describedby") !== description) button.setAttribute("aria-describedby", description);
		} else {
			button.removeAttribute("aria-disabled");
			button.removeAttribute("aria-describedby");
		}
		const detail = sharedReasonId ? "" : unavailable ?? "";
		if (reason.textContent !== detail) reason.textContent = detail;
		reason.hidden = !detail;
	}

	function renderContextUsage(formattedCost: string): void {
		const ctx = session.state?.contextUsage;
		const responseUsage = session.state?.responseUsage;
		const costChanged = costValue.textContent !== formattedCost;
		if (ctx === renderedContext && responseUsage === renderedResponses && !costChanged) return;
		const scrollTop = usageDetails.hidden ? 0 : usageContent.scrollTop;
		if (ctx !== renderedContext) {
			renderedContext = ctx;
			contextPill.style.setProperty("--context-fill", `${Math.min(100, Math.max(0, ctx?.percent ?? 0))}%`);
			const percent = ctx ? `${ctx.percent.toFixed(1)}%` : "—";
			contextValue.textContent = percent;
			contextMetrics.replaceChildren(ctx ? h("dl", {},
				h("dt", {}, "Used tokens"), h("dd", {}, ctx.tokens.toLocaleString()),
				h("dt", {}, "Context window"), h("dd", {}, ctx.contextWindow.toLocaleString()),
				h("dt", {}, "Remaining tokens"), h("dd", {}, Math.max(0, ctx.contextWindow - ctx.tokens).toLocaleString()),
				h("dt", {}, "Usage"), h("dd", {}, percent)) : h("p", {}, "Context usage unavailable."));
		}
		if (costChanged) costValue.textContent = formattedCost;
		if (responseUsage !== renderedResponses) {
			renderedResponses = responseUsage;
			renderResponseUsage(responseUsage);
		}
		if (scrollTop) usageContent.scrollTop = scrollTop;
	}

	function renderResponseUsage(responseUsage: SlimState["responseUsage"]): void {
		if (!responseUsage) {
			responses.replaceChildren(
				h("section", { "data-usage-section": "latest", "aria-label": "Latest root response" }, h("strong", {}, "Latest root response"), h("p", {}, "Response accounting unavailable. Current context does not supply per-response token counts.")),
				h("section", { "data-usage-section": "session", "aria-label": "Root response totals" }, h("strong", {}, "Root response totals"), h("p", {}, "Response accounting unavailable.")));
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
		responses.replaceChildren(latest, totals);
	}

	return { el: contextPill, position: positionUsageDetails, render: renderContextUsage, renderActions,
		close: () => closeUsageDetails(usageDetails.contains(document.activeElement)) };
}
