// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { PERMISSION_MODES, PERMISSION_MODE_INFO, type PermissionMode } from "../../../shared/permissions";
import { h, post } from "../../dom";
import type { SessionState } from "../../session-state";
import type { createPanelMenu } from "./panel-menu";

export function createPermissionMenu(session: SessionState, menus: ReturnType<typeof createPanelMenu>) {
	const { closeMenus, openMenu, menuKeys, focusWhenReady } = menus;
	const value = h("span", { class: "setting-value" });
	const modeContent = h("span", { class: "setting-content" }, h("span", { class: "setting-label" }, "Mode:"), " ", value);
	const policyContent = document.createTextNode("");
	const button = h("button", { class: "model-btn mode-btn", "aria-haspopup": "menu", onclick: () => showModeMenu(button) });

	function activeMode(): PermissionMode | undefined {
		return session.meta?.permissionState?.status === "ready" ? session.meta.permissionMode : undefined;
	}

	/** Footer chip with the session's permission mode (hosts that predate modes have none). */
	function modeButton() {
		const policy = session.meta?.permissionState;
		if (session.meta?.status === "stopped" || !policy) return "";
		const mode = activeMode();
		if (policy.status !== "ready") {
			button.className = "model-btn mode-btn";
			button.title = policy.error ?? "Awaiting permission policy acknowledgement";
			button.setAttribute("aria-label", "Permission policy not active; choose a mode");
			policyContent.data = policy.status === "error" ? "policy error" : "policy pending";
			if (policyContent.parentNode !== button) button.replaceChildren(policyContent);
		} else if (mode) {
			const info = PERMISSION_MODE_INFO[mode];
			const defaultMode = session.settingDefaults.permissionMode;
			button.className = `model-btn mode-btn mode-${mode}`;
			button.title = `Permission mode: ${info.detail}. Default: ${defaultMode !== undefined ? PERMISSION_MODE_INFO[defaultMode].label : "unknown"}. Click or Shift+Tab to change.`;
			button.setAttribute("aria-label", `Permission mode: ${info.label}`);
			value.textContent = info.label;
			if (modeContent.parentElement !== button) button.replaceChildren(modeContent);
		} else return "";
		return button;
	}

	function setMode(mode: PermissionMode): void {
		if (session.meta && mode !== session.meta.permissionMode) post({ type: "setMode", mode });
	}

	async function showModeMenu(anchor: HTMLElement): Promise<void> {
		closeMenus();
		const menu: HTMLElement & { refill?: () => void } = h("div", { class: "menu mode-menu", role: "menu" });
		const choices = PERMISSION_MODES.map(mode => h("button",
			{ role: "menuitemradio", onclick: () => (closeMenus(), setMode(mode)) },
			h("span", { class: "mode-option-content" },
				h("span", { class: "mode-label" }, PERMISSION_MODE_INFO[mode].label),
				h("span", { class: "mode-detail" }, PERMISSION_MODE_INFO[mode].detail),
			),
		));
		menu.refill = () => {
			const current = activeMode();
			choices.forEach((choice, i) => {
				const checked = PERMISSION_MODES[i] === current;
				choice.classList.toggle("current", checked);
				choice.setAttribute("aria-checked", String(checked));
			});
		};
		menu.refill();
		menu.append(h("div", { class: "small dim pad" }, "Permission mode"), ...choices);
		const r = anchor.getBoundingClientRect();
		if (r.top < window.innerHeight / 2) {
			menu.style.top = `${r.bottom + 4}px`;
		} else {
			menu.style.bottom = `${window.innerHeight - r.top + 4}px`;
		}
		document.body.append(menu);
		menus.setOpenMenu(menu);
		menuKeys(menu);
		focusWhenReady(choices.find(choice => choice.classList.contains("current")) ?? choices[0], { preventScroll: true });
		await Promise.all(choices.map(choice => choice.updateComplete));
		if (!menu.isConnected) return;
		const left = r.top < window.innerHeight / 2 ? r.right - menu.offsetWidth : r.left;
		menu.style.left = `${Math.max(10, Math.min(left, window.innerWidth - menu.offsetWidth - 10))}px`;
	}

	/** Advisor state is not exposed by RPC; use explicit actions rather than a guessed toggle. */
	function showAdvisorMenu(anchor: HTMLElement): void {
		if (!session.connected || session.meta?.status === "stopped") return;
		openMenu(anchor, [
			["On", () => post({ type: "advisor", action: "on" })],
			["Off", () => post({ type: "advisor", action: "off" })],
			["Status", () => post({ type: "advisor", action: "status" })],
		]);
	}

	/** Let OMP report the skill listing state instead of guessing a local toggle. */
	function showSkillfulMenu(anchor: HTMLElement): void {
		if (!session.connected || session.meta?.status === "stopped") return;
		openMenu(anchor, [
			["On", () => post({ type: "skillful", action: "on" })],
			["Off", () => post({ type: "skillful", action: "off" })],
			["Status", () => post({ type: "skillful", action: "status" })],
		]);
	}

	return { modeButton, showModeMenu, showAdvisorMenu, showSkillfulMenu, setMode };
}
