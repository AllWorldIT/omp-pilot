// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h, post, rec, str } from "../../dom";
import { createSpinner, workingSpinner } from "../../spinner";
import type { VscodeButton } from "../../controls";
import type { SessionState } from "../../session-state";
import type { createContextUsage } from "./context-usage";
import type { createModelPicker } from "./model-picker";
import type { createPermissionMenu } from "./permission-menu";

const statusLabels = {
	connecting: ["Connecting to OMP…", "Connecting to OMP"],
	loading: ["Loading history…", "Loading history"],
	disconnected: ["Connection lost · activity unknown", "Connection lost; current activity is unknown"],
	stopped: ["Stopped", "Session stopped"],
	"needs-input": ["Needs input", "omp needs your input"],
	blocked: ["Policy blocked", "Permission policy is not ready; execution is blocked"],
	"provider-failed": ["Session connected · Provider request failed", "Provider request failed; session connected"],
	ready: ["Ready", "omp is ready"],
} as const;

export function createSessionFooter({ session, usage, modelPicker, permissions, statuses, runtimeStatuses, getComposerActivity, updateBusySend, renderWarnings, renderActivity, announce, updateSendState }: {
	session: SessionState;
	usage: ReturnType<typeof createContextUsage>;
	modelPicker: ReturnType<typeof createModelPicker>;
	permissions: ReturnType<typeof createPermissionMenu>;
	statuses: ReadonlyMap<string, string>;
	runtimeStatuses: ReadonlyMap<string, string>;
	getComposerActivity: () => { providerFailed: boolean; interruptRequested: boolean };
	updateBusySend: () => void;
	renderWarnings: (value: unknown) => void;
	renderActivity: (busy: boolean) => void;
	announce: (text: string) => void;
	updateSendState: () => void;
}) {
	const { refreshThinkingModel, resolvedThinkingDefault, showModelPicker, showThinkingMenu } = modelPicker;
	const { modeButton } = permissions;

	const footer = h("div", { class: "footer" });
	const footerSettings = h("span", { class: "footer-group" });
	const footerMetrics = h("span", { class: "footer-group" });
	const footerStatus = h("span", { class: "footer-group" });
	const toolCountValue = h("span", { class: "metric-value" });
	const toolCount = h("span", { class: "pill tool-count", title: "Tool calls in-flight", hidden: true }, "Tools: ", toolCountValue);
	const elapsed = h("span", { class: "elapsed" });
	const interrupting = createSpinner({ ...workingSpinner, message: "Interruption requested · awaiting reported outcome" });
	const interruptionStatus = h("span", { class: "runtime-status", "data-activity": "interrupt-requested" }, interrupting.el);
	const backgroundWait = createSpinner({ ...workingSpinner, message: "" });
	const backgroundWaitStatus = h("span", { class: "pill dim runtime-status", "data-activity": "awaiting-background" }, backgroundWait.el);

	function selectActivity(busy: boolean, awaitingBackground: string | undefined) {
		const lifecycle = session.lifecycle;
		if (lifecycle === "stopped" || lifecycle === "connecting" || lifecycle === "disconnected") return lifecycle;
		if (lifecycle === "loading") {
			if (session.hasPendingInput) return "needs-input";
			return session.meta?.permissionState?.status === "error" ? "blocked" : "loading";
		}
		const { providerFailed, interruptRequested } = getComposerActivity();
		if (interruptRequested) return "interrupt-requested";
		if (providerFailed) return "provider-failed";
		if (session.hasPendingInput || session.meta?.status === "waiting") return "needs-input";
		if (awaitingBackground !== undefined) return "awaiting-background";
		if (busy) return "busy";
		const policy = session.meta?.permissionState;
		return policy && policy.status !== "ready" ? "blocked" : "ready";
	}

	function renderStatus(busy: boolean, startedAt?: number, awaitingBackground?: string): boolean {
		const activity = selectActivity(busy, awaitingBackground);
		if (activity !== "interrupt-requested") interrupting.stop();
		if (activity !== "awaiting-background") backgroundWait.stop();
		if (activity === "interrupt-requested") {
			if (interruptionStatus.parentElement !== footerStatus) footerStatus.replaceChildren(interruptionStatus);
			interrupting.start();
			announce("Interruption requested; awaiting reported outcome");
		} else if (activity === "awaiting-background") {
			const label = awaitingBackground!;
			backgroundWait.setMessage(label);
			if (backgroundWaitStatus.parentElement !== footerStatus) footerStatus.replaceChildren(backgroundWaitStatus);
			backgroundWait.start();
			announce(label);
		} else if (activity === "busy") {
			if (startedAt === undefined) footerStatus.replaceChildren();
			else {
				if (elapsed.parentElement !== footerStatus) footerStatus.replaceChildren(elapsed);
				tickElapsed(startedAt);
			}
			announce(session.state?.isCompacting ? "omp is compacting context" : "omp is working");
		} else {
			const [label, announcement] = statusLabels[activity];
			if (footerStatus.firstElementChild?.getAttribute("data-activity") !== activity) {
				const className = activity === "disconnected" || activity === "provider-failed" ? "runtime-status" : "ready-state";
				footerStatus.replaceChildren(h("span", { class: className, "data-activity": activity }, label));
			}
			announce(announcement);
		}
		return activity === "ready";
	}

	function renderFooter(busy: boolean, startedAt: number | undefined, awaitingBackground: string | undefined): boolean {
		const { providerFailed } = getComposerActivity();
		const focusedSetting = document.hasFocus() && footer.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		const focusedClass = focusedSetting?.classList.contains("thinking-btn") ? ".thinking-btn" : focusedSetting?.classList.contains("mode-btn") ? ".mode-btn" : focusedSetting?.classList.contains("model-btn") ? ".model-btn" : undefined;
		refreshThinkingModel();
		const model = session.state?.model;
		const defaultModel = session.settingDefaults.model;
		const modelOverridden = !!model && defaultModel !== undefined && (model.provider !== defaultModel.provider || model.id !== defaultModel.id);
		const modelTitle = `Switch model · Selected: ${model ? `${model.provider}/${model.id}` : "unknown"} · Default: ${defaultModel ? `${defaultModel.provider}/${defaultModel.id}` : "unknown"}`;
		const modelBtn = h("button", { class: "model-btn", title: modelTitle, "aria-haspopup": "menu", "aria-label": modelTitle }, h("span", { class: "setting-content" }, h("span", { class: "setting-label" }, "Model:"), " ", h("span", { class: "setting-value" }, model ? model.name || model.id : "unknown")));
		modelBtn.addEventListener("click", () => {
			post({ type: "getModels" });
			showModelPicker(modelBtn);
		});
		const thinkingLevel = session.state?.thinkingLevel || "auto";
		const defaultThinkingLevel = resolvedThinkingDefault();
		const thinkingLabel = thinkingLevel;
		const thinkingBtn = h("button", { class: "model-btn thinking-btn", title: "Thinking level", "aria-haspopup": "menu", "aria-label": `Thinking level: ${thinkingLabel}` }, h("span", { class: "setting-content" }, h("span", { class: "setting-label" }, "Thinking:"), " ", h("span", { class: "setting-value" }, thinkingLabel)));
		const modeControl = modeButton();
		thinkingBtn.title = [`Configured: ${thinkingLevel}`, `Default: ${defaultThinkingLevel ?? "unknown"}`, session.state?.effectiveThinkingLevel ? `Effective: ${String(session.state.effectiveThinkingLevel)}` : "", session.state?.resolvedThinkingLevel ? `Resolved: ${String(session.state.resolvedThinkingLevel)}` : ""].filter(Boolean).join(" · ");
		thinkingBtn.addEventListener("click", () => {
			post({ type: "getModels" });
			showThinkingMenu(thinkingBtn);
		});
		const cost = session.meta?.cost;
		const formattedCost = typeof cost === "number" && Number.isFinite(cost) ? `$${cost.toFixed(2)}` : "—";
		usage.render(formattedCost);
		const goal = rec(session.state?.goal);
		// Keep the Context trigger connected: refreshes must not disturb disclosure focus.
		footerSettings.replaceChildren(
			h("span", { class: "pill setting-pill model-setting", "data-overridden": String(modelOverridden) }, modelBtn),
			h("span", { class: "pill setting-pill thinking-setting", "data-overridden": String(thinkingLevel !== "auto" && defaultThinkingLevel !== undefined && thinkingLevel !== defaultThinkingLevel) }, thinkingBtn),
			modeControl ? h("span", { class: "pill setting-pill mode-setting", "data-overridden": String(session.settingDefaults.permissionMode !== undefined && session.meta?.permissionState?.status === "ready" && session.meta.permissionMode !== undefined && session.meta.permissionMode !== session.settingDefaults.permissionMode) }, modeControl) : "",
		);
		footerMetrics.replaceChildren(
			h("span", { class: "pill session-cost", title: "Estimated session cost" }, "Cost: ", h("span", { class: "metric-value" }, formattedCost)),
			h("span", { class: "pill", title: "Output speed of the last response, not a session average" }, "Last: ", h("span", { class: "metric-value" }, !providerFailed && typeof session.state?.tokensPerSecond === "number" ? `${Math.round(session.state.tokensPerSecond)} tok/s` : "— tok/s")),
			toolCount,
			usageLimitPill(rec(session.state?.usageLimit)),
			session.state?.fastModeEnabled ? h("span", { class: "pill accent" }, "fast") : "",
			goal ? h("span", { class: "pill accent", title: str(goal.objective) }, `goal: ${str(goal.status) || "active"}`) : "",
			...[...statuses.values()].filter(Boolean).map(s => h("span", { class: "pill dim" }, s)),
			...[...runtimeStatuses].filter(([, text]) => text).map(([key, text]) => h("span", {
				class: "pill dim runtime-status",
				title: key === "todo" ? "Todo reminders, how many times a reminder has been sent" : undefined,
			}, text)),
			h("span", { class: "spacer" }),
		);
		const ready = renderStatus(busy, startedAt, awaitingBackground);
		if (focusedClass && document.hasFocus()) footer.querySelector<VscodeButton>(focusedClass)?.focus({ preventScroll: true });
		usage.position();
		updateBusySend();
		renderWarnings(session.state?.configWarnings ?? session.state?.warnings);
		renderActivity(busy);
		updateSendState();
		return ready;
	}

	/** The account is past its usage limit: requests run on a slow lane or a short wrap-up allowance. */
	function usageLimitPill(limit: Record<string, unknown> | undefined): HTMLElement | "" {
		if (!limit) return "";
		const resets = typeof limit.resetsAtSec === "number" ? ` · resets ${new Date(limit.resetsAtSec * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "";
		if (limit.stage === "low_priority") {
			const left = typeof limit.allowanceLeftPercent === "number" ? ` · ${limit.allowanceLeftPercent}% left` : "";
			return h("span", { class: "pill warn", title: `Usage limit reached: requests run on the provider's low-priority lane${left}${resets}` }, "low priority");
		}
		return h("span", { class: "pill warn", title: `Usage limit reached: running on a short wrap-up allowance${limit.extraUsage ? " (paid extra usage continues after it)" : ""}${resets}` }, "wrap-up");
	}

	footer.append(footerSettings, usage.el, footerMetrics, footerStatus);

	function tickElapsed(startedAt: number | undefined): void {
		if (!elapsed.isConnected || startedAt === undefined) return;
		const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
		const minutes = Math.floor(seconds / 60);
		const text = seconds < 60 ? `${seconds}s` : minutes < 60
			? `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`
			: `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
		if (elapsed.textContent !== text) elapsed.textContent = text;
	}

	return { el: footer, render: renderFooter, renderStatus, tickElapsed, setToolCount(count?: number) {
		const hidden = !count;
		if (toolCount.hidden !== hidden) toolCount.hidden = hidden;
		if (hidden) return;
		const label = String(count);
		if (toolCountValue.textContent !== label) toolCountValue.textContent = label;
	} };
}
