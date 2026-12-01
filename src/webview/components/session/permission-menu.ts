// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { PERMISSION_MODES, PERMISSION_MODE_INFO, type PermissionMode } from "../../../shared/permissions";
import { h, post } from "../../dom";
import type { VscodeButton } from "../../controls";
import type { SessionState } from "../../session-state";
import type { createPanelMenu } from "./panel-menu";

export function createPermissionMenu(session: SessionState, menus: ReturnType<typeof createPanelMenu>) {
	const { closeMenus, openMenu, menuKeys } = menus;

	/** Footer chip with the session's permission mode (hosts that predate modes have none). */
	function modeButton(): HTMLElement | "" {
		const policy = session.meta?.permissionState;
		const mode = session.meta?.permissionMode;
		if (session.meta?.status === "stopped") return "";
		if (policy && policy.status !== "ready") {
			const btn = h("button", { class: "model-btn mode-btn", title: policy.error ?? "Awaiting permission policy acknowledgement", "aria-haspopup": "menu", "aria-label": "Permission policy not active; choose a mode" }, policy.status === "error" ? "policy error" : "policy pending");
			btn.addEventListener("click", () => showModeMenu(btn));
			return btn;
		}
		if (!mode || policy?.status !== "ready") return "";
		const info = PERMISSION_MODE_INFO[mode];
		const defaultMode = session.settingDefaults.permissionMode;
		const btn = h("button", { class: `model-btn mode-btn mode-${mode}`, title: `Permission mode: ${info.detail}. Default: ${defaultMode !== undefined ? PERMISSION_MODE_INFO[defaultMode].label : "unknown"}. Click or Shift+Tab to change.`, "aria-haspopup": "menu", "aria-label": `Permission mode: ${info.label}` }, h("span", { class: "setting-content" }, h("span", { class: "setting-label" }, "Mode:"), " ", h("span", { class: "setting-value" }, info.label)));
		btn.addEventListener("click", () => showModeMenu(btn));
		return btn;
	}

	function setMode(mode: PermissionMode): void {
		if (session.meta && mode !== session.meta.permissionMode) post({ type: "setMode", mode });
	}

	async function showModeMenu(anchor: HTMLElement): Promise<void> {
		closeMenus();
		const menu = h("div", { class: "menu mode-menu", role: "menu" });
		menu.append(
			h("div", { class: "small dim pad" }, "Permission mode"),
			...PERMISSION_MODES.map(m =>
				h(
					"button",
					{ role: "menuitemradio", "aria-checked": String(session.meta?.permissionMode === m), class: session.meta?.permissionMode === m ? "current" : "", onclick: () => (closeMenus(), setMode(m)) },
					h("span", { class: "mode-option-content" },
						h("span", { class: "mode-label" }, PERMISSION_MODE_INFO[m].label),
						h("span", { class: "mode-detail" }, PERMISSION_MODE_INFO[m].detail),
					),
				),
			),
		);
		const r = anchor.getBoundingClientRect();
		if (r.top < window.innerHeight / 2) {
			menu.style.top = `${r.bottom + 4}px`;
		} else {
			menu.style.bottom = `${window.innerHeight - r.top + 4}px`;
		}
		document.body.append(menu);
		menus.setOpenMenu(menu);
		menuKeys(menu);
		await Promise.all([...menu.querySelectorAll<VscodeButton>("vscode-button")].map(button => button.updateComplete));
		if (!menu.isConnected) return;
		const left = r.top < window.innerHeight / 2 ? r.right - menu.offsetWidth : r.left;
		menu.style.left = `${Math.max(10, Math.min(left, window.innerWidth - menu.offsetWidth - 10))}px`;
		(menu.querySelector<VscodeButton>("vscode-button.current") ?? menu.querySelector<VscodeButton>("vscode-button"))?.focus();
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
