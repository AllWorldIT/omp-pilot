// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h } from "../../dom";
import type { VscodeButton } from "../../controls";

export type MenuItem = [string, () => void, string?] | { heading: string } | { wrap: true } | null;

export function createPanelMenu(app: HTMLElement) {
	let menuEl: (HTMLElement & { refill?: () => void }) | null = null;
	let wrapRawRecords = false;
	function closeMenus(): void {
		const disclosure = menuEl?.parentElement;
		if (disclosure instanceof HTMLDetailsElement) disclosure.open = false;
		menuEl?.remove();
		menuEl = null;
	}

	function openMenu(anchor: HTMLElement, groups: MenuItem[]): void {
		closeMenus();
		const menu = h("div", { class: "menu", role: "menu" });
		for (const it of groups) {
			if (!it) menu.append(h("div", { class: "sep", role: "separator" }));
			else if ("heading" in it) menu.append(h("p", { class: "menu-group-label" }, it.heading));
			else if ("wrap" in it) {
				const toggle = h("button", { "aria-pressed": String(wrapRawRecords), title: "Wrap eligible long serialized outer dispatch arguments in this panel", onclick: () => {
					wrapRawRecords = !wrapRawRecords;
					app.classList.toggle("wrap-raw-records", wrapRawRecords);
					toggle.textContent = `Wrap lines: ${wrapRawRecords ? "on" : "off"}`;
					toggle.setAttribute("aria-pressed", String(wrapRawRecords));
				} }, `Wrap lines: ${wrapRawRecords ? "on" : "off"}`);
				menu.append(toggle);
			} else menu.append(h("button", { role: "menuitem", onclick: () => (closeMenus(), it[1]()) }, h("span", {}, it[0]), it[2] ? h("span", { class: "kbd" }, it[2]) : ""));
		}
		const disclosure = anchor.parentElement;
		if (disclosure instanceof HTMLDetailsElement && disclosure.classList.contains("session-menu")) { disclosure.append(menu); disclosure.open = true; }
		else document.body.append(menu);
		const r = anchor.getBoundingClientRect();
		menu.style.top = `${Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
		menu.style.right = `${Math.max(4, window.innerWidth - r.right)}px`;
		menuEl = menu;
		menuKeys(menu);
		menu.querySelector<VscodeButton>("vscode-button")?.focus();
	}

	/** Arrow keys / Home / End move focus between a menu's buttons. */
	function menuKeys(menu: HTMLElement): void {
		menu.addEventListener("keydown", e => {
			const items = [...menu.querySelectorAll<VscodeButton>(":scope > vscode-button, .levels > vscode-button, .plist > vscode-button, .plist > .prow > vscode-button")].filter(button => !button.disabled);
			const at = items.findIndex(b => b === document.activeElement);
			const target = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? (at < 0 ? items.length - 1 : at - 1) : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
			if (target === null || !items.length || ((e.target as HTMLElement).matches("input, vscode-textfield") && e.key !== "ArrowDown")) return;
			e.preventDefault();
			items[(target + items.length) % items.length].focus();
		});
	}

	function bindDismissal(): void {
		document.addEventListener("mousedown", e => {
			if (menuEl && !menuEl.contains(e.target as Node) && !(menuEl.parentElement instanceof HTMLDetailsElement && menuEl.parentElement.contains(e.target as Node))) closeMenus();
		});
	}

	function closeOnEscape(event: KeyboardEvent): boolean {
		if (!menuEl) return false;
		event.preventDefault();
		closeMenus();
		return true;
	}

	return { openMenu, closeMenus, menuKeys, bindDismissal, closeOnEscape,
		refill: () => menuEl?.refill?.(),
		isOwnedBy: (parent: HTMLElement) => menuEl?.parentElement === parent,
		setOpenMenu: (menu: HTMLElement & { refill?: () => void }) => { menuEl = menu; } };
}
