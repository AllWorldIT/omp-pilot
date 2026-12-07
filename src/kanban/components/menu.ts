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

export type ShowMenu = (anchor: HTMLElement, items: MenuItem[], restoreFocus?: () => void) => void;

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

const MENU_GUTTER = 4;

function positionMenu(menu: HTMLElement, anchor: HTMLElement): void {
	const r = anchor.getBoundingClientRect();
	const below = Math.max(MENU_GUTTER, r.bottom + MENU_GUTTER);
	const above = Math.min(window.innerHeight - MENU_GUTTER, r.top - MENU_GUTTER);
	const spaceBelow = window.innerHeight - MENU_GUTTER - below;
	const spaceAbove = above - MENU_GUTTER;
	const openBelow = menu.offsetHeight <= spaceBelow || spaceBelow >= spaceAbove;
	menu.style.maxHeight = `${Math.max(0, openBelow ? spaceBelow : spaceAbove)}px`;
	menu.style.left = `${Math.max(MENU_GUTTER, Math.min(r.left, window.innerWidth - menu.offsetWidth - MENU_GUTTER))}px`;
	menu.style.top = `${openBelow ? below : above - menu.offsetHeight}px`;
}

function visibleInViewport(target: HTMLElement, viewport: DOMRect | undefined): boolean {
	if (!target.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
	const r = target.getBoundingClientRect();
	return r.right > Math.max(0, viewport?.left ?? 0) && r.bottom > Math.max(0, viewport?.top ?? 0)
		&& r.left < Math.min(window.innerWidth, viewport?.right ?? window.innerWidth)
		&& r.top < Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight);
}

/** Finds the same opener even when a session or scheduler update replaces its DOM. */
function captureMenuFocus(anchor: HTMLElement): () => HTMLElement | undefined {
	const board = anchor.closest<HTMLElement>(".board");
	const card = anchor.closest<HTMLElement>(".card");
	const toolbar = anchor.closest<HTMLElement>(".bar");
	const cardId = card?.dataset.id;
	const action = anchor.dataset.action;
	const lane = anchor.dataset.lane;
	const cardSelector = cardId === undefined ? undefined : `.card[data-id="${CSS.escape(cardId)}"]`;
	const actionSelector = action === undefined ? undefined : `button[data-action="${CSS.escape(action)}"]`;
	const laneSelector = lane === undefined ? undefined : `.col-menu[data-lane="${CSS.escape(lane)}"]`;
	return () => {
		const owner = card?.isConnected ? card : cardSelector ? board?.querySelector<HTMLElement>(cardSelector) : undefined;
		let trigger: HTMLElement | null | undefined;
		if (anchor.isConnected) trigger = anchor;
		else if (owner && anchor === card) trigger = owner;
		else if (actionSelector) trigger = (owner ?? toolbar)?.querySelector<HTMLElement>(actionSelector);
		else if (laneSelector) trigger = board?.querySelector<HTMLElement>(laneSelector);

		const viewport = board?.getBoundingClientRect();
		if (trigger && !trigger.matches(":disabled") && visibleInViewport(trigger, viewport)) return trigger;
		if (owner && owner !== trigger && visibleInViewport(owner, viewport)) return owner;
		return undefined;
	};
}

function focusMenuItem(menu: HTMLElement, item: HTMLElement): void {
	item.focus({ preventScroll: true });
	const top = item.offsetTop;
	const bottom = top + item.offsetHeight;
	if (top < menu.scrollTop) menu.scrollTop = top;
	else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
}

/** Owns the transient menu, including keyboard navigation and dismissal. */
export function createBoardMenu(): BoardMenu {
	let menuEl: HTMLElement | undefined;
	let boardScrollLeft = 0;
	let boardScrollTop = 0;
	function close(): void {
		const menu = menuEl;
		menuEl = undefined;
		menu?.remove();
	}
	function show(anchor: HTMLElement, items: MenuItem[], restoreFocus?: () => void): void {
		const findOpener = restoreFocus ? undefined : captureMenuFocus(anchor);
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
		positionMenu(menu, anchor);
		// A focus scroll that positioned the anchor can deliver its event after the menu opens.
		const board = document.querySelector<HTMLElement>(".board");
		boardScrollLeft = board?.scrollLeft ?? 0;
		boardScrollTop = board?.scrollTop ?? 0;
		menuEl = menu;
		menu.addEventListener("keydown", ev => {
			if (ev.key === "Escape") {
				ev.preventDefault();
				ev.stopPropagation();
				close();
				if (restoreFocus) restoreFocus();
				else findOpener?.()?.focus({ preventScroll: true });
			} else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
				ev.preventDefault();
				const current = document.activeElement;
				const next = ev.key === "ArrowDown" ? current?.nextElementSibling ?? menu.firstElementChild : current?.previousElementSibling ?? menu.lastElementChild;
				if (next instanceof HTMLElement) focusMenuItem(menu, next);
			}
		});
		menu.addEventListener("focusout", ev => {
			if (menuEl === menu && !(ev.relatedTarget instanceof Node && menu.contains(ev.relatedTarget))) close();
		});
		menu.querySelector<HTMLElement>(".menu-item")?.focus({ preventScroll: true });
	}
	document.addEventListener("mousedown", ev => {
		if (menuEl && !(ev.target instanceof Node && menuEl.contains(ev.target))) close();
	});
	document.addEventListener("scroll", ev => {
		const board = ev.target;
		if (menuEl && board instanceof HTMLElement && board.classList.contains("board")
			&& (board.scrollLeft !== boardScrollLeft || board.scrollTop !== boardScrollTop)) close();
	}, true);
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
			const findOpener = captureMenuFocus(anchor);
			function openSubmenu(choose: (id: string, opener: HTMLElement) => void): void {
				const opener = findOpener();
				if (opener) choose(id, opener);
			}
			show(anchor, [
				{ label: "Open chat", run: () => actions.open(id) },
				{ label: "Priority…", run: () => openSubmenu(actions.choosePriority) },
				{ label: "Color…", run: () => openSubmenu(actions.chooseColor) },
				card?.archived ? { label: "Unarchive", run: () => actions.setArchived(id, false) } : { label: "Archive", run: () => actions.setArchived(id, true) },
				card?.status === "stopped" ? { label: "Resume", run: () => actions.resume(id) } : { label: "Stop", run: () => actions.stop(id) },
			], () => findOpener()?.focus({ preventScroll: true }));
		},
	};
}
