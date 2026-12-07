// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h } from "../../dom";
import type { VscodeButton, VscodeTextfield } from "../../controls";

export type MenuItem = [string | (() => string), () => void, string?] | { heading: string } | { wrap: true } | null;

type OpenMenu = HTMLElement & { refill?: () => void };

export function createPanelMenu(app: HTMLElement) {
	let menuEl: OpenMenu | null = null;
	let menuCleanup: (() => void) | undefined;
	let wrapRawRecords = false;
	function closeMenus(): void {
		const disclosure = menuEl?.parentElement;
		if (disclosure instanceof HTMLDetailsElement) disclosure.open = false;
		menuEl?.remove();
		menuEl = null;
		const cleanup = menuCleanup;
		menuCleanup = undefined;
		cleanup?.();
	}

	function setOpenMenu(menu: OpenMenu, onClose?: () => void): void {
		menuEl = menu;
		menuCleanup = onClose;
	}

	/** Elements reflects the button's tabindex and creates the text field's input during its update. */
	function focusWhenReady(target: VscodeButton | VscodeTextfield, options?: FocusOptions): void {
		const menu = menuEl;
		const active = document.activeElement;
		void target.updateComplete.then(() => {
			if (menu === menuEl && target.isConnected && !target.disabled && document.hasFocus() && document.activeElement === active) target.focus(options);
		});
	}

	function openMenu(anchor: HTMLElement, groups: MenuItem[]): void {
		closeMenus();
		const menu: OpenMenu = h("div", { class: "menu", role: "menu" });
		const updates: Array<() => void> = [];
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
			} else {
				const [label, action, shortcut] = it;
				const text = h("span", {}, typeof label === "function" ? label() : label);
				if (typeof label === "function") updates.push(() => {
					const next = label();
					if (text.textContent !== next) text.textContent = next;
				});
				menu.append(h("button", { role: "menuitem", onclick: () => (closeMenus(), action()) }, text, shortcut ? h("span", { class: "kbd" }, shortcut) : ""));
			}
		}
		if (updates.length) menu.refill = () => { for (const update of updates) update(); };
		const disclosure = anchor.parentElement;
		if (disclosure instanceof HTMLDetailsElement && disclosure.classList.contains("session-menu")) { disclosure.append(menu); disclosure.open = true; }
		else document.body.append(menu);
		const r = anchor.getBoundingClientRect();
		menu.style.top = `${Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
		menu.style.right = `${Math.max(4, window.innerWidth - r.right)}px`;
		setOpenMenu(menu);
		menuKeys(menu);
		const first = menu.querySelector<VscodeButton>("vscode-button:not([disabled])");
		if (first && (document.activeElement === anchor || document.activeElement === document.body)) focusWhenReady(first);
	}

	/** Arrow keys / Home / End move focus between a menu's buttons. */
	function menuKeys(menu: HTMLElement): void {
		menu.addEventListener("keydown", e => {
			if (e.defaultPrevented || e.isComposing || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
			if (e.key !== "ArrowDown" && e.target instanceof HTMLElement && e.target.matches("input, vscode-textfield")) return;
			const items = [...menu.querySelectorAll<VscodeButton>(":scope > vscode-button, .levels > vscode-button, .plist > vscode-button, .plist > .prow > vscode-button")].filter(button => !button.disabled);
			if (!items.length) return;
			const at = items.findIndex(b => b === document.activeElement);
			const target = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? (at < 0 ? items.length - 1 : at - 1) : e.key === "Home" ? 0 : items.length - 1;
			e.preventDefault();
			const button = items[(target + items.length) % items.length];
			if (button.hasAttribute("tabindex")) button.focus();
			else focusWhenReady(button);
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
		event.stopPropagation();
		closeMenus();
		return true;
	}

	return { openMenu, closeMenus, menuKeys, bindDismissal, closeOnEscape, focusWhenReady, setOpenMenu,
		refill: () => menuEl?.refill?.(),
		isOwnedBy: (parent: HTMLElement) => menuEl?.parentElement === parent };
}
