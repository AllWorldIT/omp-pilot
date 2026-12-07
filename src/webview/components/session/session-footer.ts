// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h, rec, str } from "../../dom";
import { createSpinner, workingSpinner } from "../../spinner";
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

function renderOverride(setting: HTMLElement, button: HTMLElement, overridden: boolean): void {
	setting.dataset.overridden = String(overridden);
	if (overridden) button.setAttribute("aria-description", "Overrides the configured default");
	else button.removeAttribute("aria-description");
}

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
	const modelValue = h("span", { class: "setting-value" });
	const modelBtn = h("button", { class: "model-btn", "aria-haspopup": "menu", onclick: () => showModelPicker(modelBtn) }, h("span", { class: "setting-content" }, h("span", { class: "setting-label" }, "Model:"), " ", modelValue));
	const modelSetting = h("span", { class: "pill setting-pill model-setting" }, modelBtn);
	const thinkingValue = h("span", { class: "setting-value" });
	const thinkingBtn = h("button", { class: "model-btn thinking-btn", "aria-haspopup": "menu", onclick: () => showThinkingMenu(thinkingBtn) }, h("span", { class: "setting-content" }, h("span", { class: "setting-label" }, "Thinking:"), " ", thinkingValue));
	const thinkingSetting = h("span", { class: "pill setting-pill thinking-setting" }, thinkingBtn);
	const modeSetting = h("span", { class: "pill setting-pill mode-setting" });
	footerSettings.append(modelSetting, thinkingSetting);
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
		refreshThinkingModel();
		const model = session.state?.model;
		const defaultModel = session.settingDefaults.model;
		const modelOverridden = !!model && defaultModel !== undefined && (model.provider !== defaultModel.provider || model.id !== defaultModel.id);
		const modelTitle = `Switch model · Selected: ${model ? `${model.provider}/${model.id}` : "unknown"} · Default: ${defaultModel ? `${defaultModel.provider}/${defaultModel.id}` : "unknown"}`;
		modelBtn.title = modelTitle;
		modelBtn.setAttribute("aria-label", modelTitle);
		modelValue.textContent = model ? model.name || model.id : "unknown";
		renderOverride(modelSetting, modelBtn, modelOverridden);
		const thinkingLevel = session.state?.thinkingLevel || "auto";
		const defaultThinkingLevel = resolvedThinkingDefault();
		thinkingBtn.setAttribute("aria-label", `Thinking level: ${thinkingLevel}`);
		thinkingValue.textContent = thinkingLevel;
		renderOverride(thinkingSetting, thinkingBtn, thinkingLevel !== "auto" && defaultThinkingLevel !== undefined && thinkingLevel !== defaultThinkingLevel);
		const modeControl = modeButton();
		thinkingBtn.title = [`Configured: ${thinkingLevel}`, `Default: ${defaultThinkingLevel ?? "unknown"}`, session.state?.effectiveThinkingLevel ? `Effective: ${String(session.state.effectiveThinkingLevel)}` : "", session.state?.resolvedThinkingLevel ? `Resolved: ${String(session.state.resolvedThinkingLevel)}` : ""].filter(Boolean).join(" · ");
		if (modeControl) {
			renderOverride(modeSetting, modeControl, session.settingDefaults.permissionMode !== undefined && session.meta?.permissionState?.status === "ready" && session.meta.permissionMode !== undefined && session.meta.permissionMode !== session.settingDefaults.permissionMode);
			if (modeControl.parentElement !== modeSetting) modeSetting.append(modeControl);
			if (!modeSetting.parentElement) footerSettings.append(modeSetting);
		} else modeSetting.remove();
		const cost = session.meta?.cost;
		const formattedCost = typeof cost === "number" && Number.isFinite(cost) ? `$${cost.toFixed(2)}` : "—";
		usage.render(formattedCost);
		const goal = rec(session.state?.goal);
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
