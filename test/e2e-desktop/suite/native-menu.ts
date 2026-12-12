// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export type MenuSource = "view" | "toolbar" | "context" | "editor";
type MenuStep = "Home" | "End" | "ArrowDown" | "ArrowUp" | "Enter";
export interface MenuObservation { labels?: string[]; key?: MenuStep; error?: string }
export interface MenuTrace { events: unknown[]; delivered: boolean; error?: string }

/** Runs in the renderer. Bind the first menu that receives focus, not a later menu with the same labels. */
export function observeNativeMenu(opener: Element | null, source: MenuSource) {
	const controller = new AbortController();
	const start = performance.now();
	const events: unknown[] = [];
	const dropdown = opener?.closest(".monaco-dropdown");
	const selector = '.monaco-menu [role="menu"]';
	let opened = source === "editor";
	let menu: Element | undefined;
	let target: Element | undefined;
	let armed: string | undefined;
	let delivered = false;
	let error: string | undefined;
	let lastFocus: Element | null | undefined;
	function activeElement() {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
		return active;
	}
	function visible(element: Element) {
		return element.checkVisibility({ visibilityProperty: true }) && !element.closest("[inert]");
	}
	function record(type: string, origin?: Element) {
		const active = activeElement();
		const describe = (element: Element | null | undefined) => element && `${element.localName}.${[...element.classList].slice(0, 3).join(".")}`;
		// Keep the opening gesture as well as the final focus transitions on long menus.
		if (events.length === 32) events.splice(5, 1);
		events.push({ ms: Math.round(performance.now() - start), type, origin: describe(origin), focus: describe(active),
			windowFocused: document.hasFocus(), openerConnected: opener?.isConnected, menuConnected: menu?.isConnected,
			menuVisible: menu && visible(menu), originalMenuFocused: menu?.contains(active), targetConnected: target?.isConnected,
			targetEnabled: target && enabled(target), otherMenuFocused: !!active?.closest(selector) && !menu?.contains(active),
			picker: document.querySelector(".quick-input-widget")?.checkVisibility(), dialog: !!document.querySelector(".monaco-dialog-box") });
	}
	function problem() {
		if (error) return error;
		if (!menu) return;
		if (!menu.isConnected || !visible(menu)) return "original menu detached or hidden";
		if (!document.hasFocus() || !menu.contains(activeElement())) return "original menu lost focus";
		if (source === "view" || source === "toolbar") {
			if (!opener?.isConnected) return "toolbar opener replaced";
			const root = menu.getRootNode();
			if (root instanceof ShadowRoot ? !dropdown?.contains(root.host) : source === "view") return "menu belongs to a different toolbar";
		}
	}
	const enabled = (item: Element) => visible(item) && !item.closest('.disabled, [aria-disabled="true"]');
	const label = (item: Element) => item.querySelector(".action-label")?.textContent?.trim();
	function onEvent(event: Event) {
		const origin = event.composedPath()[0];
		const element = origin instanceof Element ? origin : undefined;
		const enter = event instanceof KeyboardEvent && event.key === "Enter";
		// Chromium can deliver contextmenu on release, after a tree refresh has moved the hit target.
		if (source === "context" ? event.type === "contextmenu" : !opened && (event.type === "mousedown" || enter)) {
			if (event.isTrusted && document.hasFocus() && element && opener?.contains(element) &&
				(!enter || (activeElement() === opener && enabled(opener)))) opened = true;
			else {
				error = "opening gesture missed the intended control";
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		}
		if (event.type === "focusin" && !menu) {
			menu = element?.closest(selector) ?? undefined;
			if (menu && !opened) error = "menu focused without the intended opener";
		}
		if (enter && armed !== undefined) {
			// Close the last CDP observation/input gap. Never deliver Enter to a new picker or another row.
			if (delivered || !event.isTrusted || problem() || !target || target !== element || target !== activeElement() ||
				!enabled(target) || !target.parentElement?.classList.contains("focused") || label(target) !== armed) {
				error = problem() ?? "activation target changed before Enter";
				event.preventDefault();
				event.stopImmediatePropagation();
			} else delivered = true;
		}
		record(event instanceof KeyboardEvent ? `keydown:${event.key === "Enter" ? "Enter" : "navigation"}` : event.type, element);
	}
	for (const type of ["mousedown", "mouseup", "contextmenu", "keydown", "focusin", "focusout", "blur", "resize"]) {
		window.addEventListener(type, onEvent, { capture: true, signal: controller.signal });
	}
	const observer = new MutationObserver(() => record("toolbar mutation"));
	const toolbar = dropdown?.closest(".monaco-toolbar, .monaco-action-bar");
	if (toolbar) observer.observe(toolbar, { childList: true, subtree: true });
	record(source, opener ?? undefined);

	return {
		ready: () => !!menu || !!error,
		read(action?: string): MenuObservation | undefined {
			const issue = problem();
			if (issue) return { error: issue };
			if (!menu) return;
			const items = [...menu.querySelectorAll(':scope > .action-item > [role^="menuitem"]')].filter(visible);
			if (action === undefined) return { labels: items.map(item => label(item) ?? "") };
			if (armed !== undefined) return { error: "activation already requested" };
			const matches = items.filter(item => label(item) === action);
			if (matches.length !== 1) return { error: `expected one matching menu item, found ${matches.length}` };
			target ??= matches[0];
			if (target !== matches[0]) return { error: "menu action replaced" };
			if (!enabled(target)) return { error: "menu action disabled" };
			const choices = items.filter(enabled);
			const index = choices.indexOf(target);
			const active = activeElement();
			if (lastFocus === active) return { error: "menu navigation did not move focus" };
			lastFocus = active;
			const focused = choices.findIndex(item => item === active && item.parentElement?.classList.contains("focused"));
			if (focused === index) {
				armed = action;
				record("armed", target);
				return { key: "Enter" };
			}
			if (focused < 0) return { key: index < choices.length / 2 ? "Home" : "End" };
			return { key: focused < index ? "ArrowDown" : "ArrowUp" };
		},
		closed: () => !!error || !menu?.isConnected || !visible(menu),
		stop(): MenuTrace {
			controller.abort();
			observer.disconnect();
			record("stop");
			return { events, delivered, error };
		},
	};
}
