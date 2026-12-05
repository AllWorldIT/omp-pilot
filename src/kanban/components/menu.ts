// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { PRIORITIES, PRIORITY_LABEL } from "../board";
import { button, el, icon, priorityIcon } from "../dom";
import type { BoardCard, OrgColor, Priority } from "../board";
import type { SessionCardActions } from "./session-card";

interface MenuItem {
	label: string;
	icon?: HTMLElement;
	checked?: boolean;
	danger?: boolean;
	run: () => void;
}

export type ShowMenu = (anchor: HTMLElement, items: MenuItem[]) => void;

interface BoardMenu {
	show: ShowMenu;
	close(): void;
	isOpen(): boolean;
	showPriority(anchor: HTMLElement, current: Priority | undefined, choose: (p: Priority) => void): void;
	showColor(anchor: HTMLElement, current: OrgColor | null | undefined, choose: (c: OrgColor | null) => void): void;
	showSession(anchor: HTMLElement, id: string, card: BoardCard | undefined, actions: SessionCardActions): void;
}

const COLORS: readonly OrgColor[] = ["red", "orange", "yellow", "green", "blue", "purple", "pink", "gray"];
const swatch = (c: OrgColor | null): HTMLElement => el("span", `swatch ${c ? `c-${c}` : "none"}`);

/** Owns the transient menu, including keyboard navigation and dismissal. */
export function createBoardMenu(): BoardMenu {
	let menuEl: HTMLElement | undefined;
	function close(): void {
		menuEl?.remove();
		menuEl = undefined;
	}
	const show: ShowMenu = (anchor, items) => {
		close();
		const menu = el("div", "menu");
		menu.setAttribute("role", "menu");
		for (const it of items) {
			const row = button(`menu-item${it.danger ? " danger" : ""}`, it.label, [it.icon ?? el("span", "ic"), el("span", "menu-label", it.label), it.checked ? icon("check", "menu-check") : null], () => {
				close();
				it.run();
			});
			row.setAttribute("role", "menuitem");
			menu.append(row);
		}
		document.body.append(menu);
		const r = anchor.getBoundingClientRect();
		const w = menu.offsetWidth;
		const hgt = menu.offsetHeight;
		menu.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - w - 4))}px`;
		menu.style.top = `${r.bottom + 4 + hgt > window.innerHeight ? Math.max(4, r.top - hgt - 4) : r.bottom + 4}px`;
		menuEl = menu;
		menu.querySelector<HTMLElement>(".menu-item")?.focus();
		menu.addEventListener("keydown", ev => {
			const items = [...menu.querySelectorAll<HTMLElement>(".menu-item")];
			const i = items.indexOf(document.activeElement as HTMLElement);
			if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
				ev.preventDefault();
				items[(i + (ev.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
			} else if (ev.key === "Escape") {
				ev.preventDefault();
				close();
				anchor.focus();
			}
		});
	};
	document.addEventListener("mousedown", ev => {
		if (menuEl && !(ev.target instanceof Node && menuEl.contains(ev.target))) close();
	});
	window.addEventListener("blur", close);

	return {
		show,
		close,
		isOpen: () => !!menuEl,
		showPriority(anchor, current, choose) {
			show(anchor, PRIORITIES.map(p => ({ label: PRIORITY_LABEL[p], icon: priorityIcon(p), checked: p === current, run: () => choose(p) })));
		},
		showColor(anchor, current, choose) {
			show(anchor, [
				...COLORS.map(c => ({ label: c[0].toUpperCase() + c.slice(1), icon: swatch(c), checked: c === current, run: () => choose(c) })),
				{ label: "Use group color", icon: swatch(null), checked: current === null, run: () => choose(null) },
			]);
		},
		showSession(anchor, id, card, actions) {
			show(anchor, [
				{ label: "Open chat", run: () => actions.open(id) },
				{ label: "Priority…", run: () => actions.choosePriority(id, anchor) },
				{ label: "Color…", run: () => actions.chooseColor(id, anchor) },
				card?.archived ? { label: "Unarchive", run: () => actions.setArchived(id, false) } : { label: "Archive", run: () => actions.setArchived(id, true) },
				card?.status === "stopped" ? { label: "Resume", run: () => actions.resume(id) } : { label: "Stop", run: () => actions.stop(id) },
			]);
		},
	};
}
