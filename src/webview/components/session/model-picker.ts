// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { ModelOption, ToWebview } from "../../../shared/webview";
import { THINKING_LEVELS } from "../../../shared/thinking";
import { h, icon, post } from "../../dom";
import type { VscodeButton } from "../../controls";
import type { SessionState } from "../../session-state";
import type { createPanelMenu } from "./panel-menu";

type PickerMenu = HTMLElement & { refill?: () => void };

function revealOption(scrollport: HTMLElement, option: Element): void {
	const top = scrollport.getBoundingClientRect().top + scrollport.clientTop;
	const bottom = top + scrollport.clientHeight;
	const row = option.getBoundingClientRect();
	if (row.top < top && row.bottom > bottom) return;
	if (row.top < top) scrollport.scrollTop += row.top - top;
	else if (row.bottom > bottom) scrollport.scrollTop += Math.min(row.top - top, row.bottom - bottom);
}

export function createModelPicker(session: SessionState, menus: ReturnType<typeof createPanelMenu>) {
	const { closeMenus, menuKeys } = menus;

	let modelsCache: ModelOption[] = [];
	let modelsStatus: "idle" | "loading" | "ready" | "failed" = "idle";
	let levelsCache: string[] = [];
	let thinkingModel: string | undefined;
	let openPicker: { menu: PickerMenu; connected: boolean } | undefined;

	function requestModels(): void {
		if (!session.connected) return;
		if (!modelsCache.length) modelsStatus = "loading";
		post({ type: "getModels" });
	}

	function mountPicker(menu: PickerMenu, anchor: HTMLElement, fill: (position: () => void) => void, list?: HTMLElement): () => void {
		const scrollport = list ?? menu;
		const position = (): void => {
			const viewport = document.documentElement;
			const margin = 8;
			const gap = 4;
			const height = viewport.clientHeight;
			const trigger = anchor.getBoundingClientRect();
			const scrollTop = scrollport.scrollTop;
			const focused = document.activeElement;
			const focusedOption = focused && scrollport.contains(focused) ? focused : null;
			const selected = focusedOption ? null : scrollport.querySelector(".current");
			const selectedBounds = selected?.getBoundingClientRect();
			const listBounds = selectedBounds && scrollport.getBoundingClientRect();
			const keepSelectionVisible = selectedBounds && listBounds && selectedBounds.bottom > listBounds.top && selectedBounds.top < listBounds.bottom;
			menu.style.maxWidth = `${Math.max(0, viewport.clientWidth - 2 * margin)}px`;
			// Measure with only the stylesheet cap before choosing a side.
			menu.style.maxHeight = "";
			const bounds = menu.getBoundingClientRect();
			const above = Math.max(0, trigger.top - gap - margin);
			const below = Math.max(0, height - margin - trigger.bottom - gap);
			const useAbove = bounds.height <= above || (bounds.height > below && above >= below);
			// In especially short splits, overlap the trigger rather than hiding the filter or all choices.
			const usableHeight = list ? bounds.height - list.getBoundingClientRect().height + Math.min(list.scrollHeight, 30) : Math.min(bounds.height, 60);
			const sideHeight = Math.min(useAbove ? above : below, bounds.height);
			const maxHeight = Math.min(height - 2 * margin, Math.max(sideHeight, usableHeight));
			menu.style.maxHeight = `${Math.max(0, maxHeight)}px`;
			const popupHeight = menu.getBoundingClientRect().height;
			const top = useAbove ? trigger.top - gap - popupHeight : trigger.bottom + gap;
			menu.style.top = `${Math.max(margin, Math.min(top, height - popupHeight - margin))}px`;
			menu.style.left = `${Math.max(margin, Math.min(trigger.left, viewport.clientWidth - bounds.width - margin))}px`;
			scrollport.scrollTop = scrollTop;
			if (focusedOption) revealOption(scrollport, focusedOption);
			else if (selected && keepSelectionVisible) revealOption(scrollport, selected);
		};
		menu.style.minWidth = "0";
		document.body.append(menu);
		const lifetime = new AbortController();
		let frame = 0;
		const schedule = (): void => {
			if (frame) return;
			frame = requestAnimationFrame(() => { frame = 0; position(); });
		};
		const resize = new ResizeObserver(schedule);
		resize.observe(menu);
		resize.observe(anchor);
		// Shell siblings such as Help can shift the footer without resizing the trigger.
		const composer = anchor.closest(".composer");
		if (composer?.parentElement) for (const child of composer.parentElement.children) resize.observe(child);
		if (anchor.parentElement) resize.observe(anchor.parentElement);
		window.addEventListener("resize", schedule, { signal: lifetime.signal });
		document.addEventListener("scroll", event => {
			if (event.target === document || (event.target instanceof Element && event.target.contains(anchor))) schedule();
		}, { capture: true, signal: lifetime.signal });
		scrollport.addEventListener("focusin", event => {
			if (event.target instanceof Element) revealOption(scrollport, event.target);
		});
		const picker = { menu, connected: session.connected };
		menus.setOpenMenu(menu, () => {
			lifetime.abort();
			resize.disconnect();
			cancelAnimationFrame(frame);
			openPicker = undefined;
		});
		openPicker = picker;
		menuKeys(menu);
		let queued = false;
		menu.refill = () => {
			if (picker.connected !== session.connected) {
				picker.connected = session.connected;
				requestModels();
			}
			if (queued) return;
			// An ordered drain may deliver state and options together. Replace any focused row only once.
			queued = true;
			queueMicrotask(() => {
				queued = false;
				if (!menu.isConnected) return;
				fill(position);
				schedule();
			});
		};
		requestModels();
		fill(position);
		return position;
	}

	function refreshThinkingModel(): void {
		const model = session.state?.model;
		const key = model ? `${session.meta?.id ?? ""}/${model.provider}/${model.id}` : undefined;
		if (thinkingModel !== key) levelsCache = [];
		thinkingModel = key;
	}

	function modelThinkingDefault(): string | undefined {
		const model = session.state?.model;
		const configured = session.settingDefaults.model;
		return model && configured && model.provider === configured.provider && model.id === configured.id ? session.settingDefaults.modelThinkingLevel : undefined;
	}

	function resolvedThinkingDefault(): string | undefined {
		const level = session.settingDefaults.launchThinkingLevel ?? modelThinkingDefault() ?? session.state?.model?.thinkingDefaultLevel ?? session.settingDefaults.thinkingLevel;
		return THINKING_LEVELS.some(known => known === level) ? level : undefined;
	}
	/** `provider/id` of starred models: listed first in the picker. */
	let starredModels = new Set<string>();
	function showModelPicker(anchor: HTMLElement): void {
		closeMenus();
		const menu: PickerMenu = h("div", { class: "menu picker", role: "menu" });
		const filter = h("vscode-textfield", { class: "dinput", type: "text", label: "Filter models", placeholder: "Filter models…", "aria-label": "Filter models" });
		const list = h("div", { class: "plist" });
		let lastModels: ModelOption[] | undefined;
		let lastQuery: string | undefined;
		let lastMessage: string | undefined;
		let lastSelected: Pick<ModelOption, "provider" | "id"> | undefined;
		let currentChoice: VscodeButton | undefined;
		let revealedCurrent = false;
		const fill = (position: () => void): void => {
			const q = filter.value.toLowerCase();
			const selected = session.state?.model;
			const message = !session.connected ? "Models are unavailable while disconnected." : modelsStatus === "loading" ? "Loading models…" : modelsStatus === "failed" ? "Could not load models." : !modelsCache.length ? "No models available." : undefined;
			if (lastModels === modelsCache && lastQuery === q && lastMessage === message) {
				if (lastSelected?.provider !== selected?.provider || lastSelected?.id !== selected?.id) {
					currentChoice?.classList.remove("current");
					currentChoice?.setAttribute("aria-checked", "false");
					const row = Array.from(list.children).find(child => child.getAttribute("data-provider") === selected?.provider && child.getAttribute("data-model-id") === selected?.id);
					currentChoice = row?.querySelector<VscodeButton>(".pick") ?? undefined;
					currentChoice?.classList.add("current");
					currentChoice?.setAttribute("aria-checked", "true");
					if (currentChoice && document.activeElement === filter) revealOption(list, currentChoice);
					lastSelected = selected;
				}
				return;
			}
			lastModels = modelsCache;
			lastQuery = q;
			lastMessage = message;
			lastSelected = selected;
			const focused = list.contains(document.activeElement) ? document.activeElement : null;
			const previousRow = focused?.parentElement;
			const restoreAction = focused?.classList.contains("star") ? ".star" : ".pick";
			const scrollTop = list.scrollTop;
			let restore: VscodeButton | undefined;
			const key = (m: ModelOption) => `${m.provider}/${m.id}`;
			const shown = message ? [] : modelsCache.filter(m => `${m.provider}/${m.id} ${m.name ?? ""}`.toLowerCase().includes(q));
			list.replaceChildren(
				...[...shown.filter(m => starredModels.has(key(m))), ...shown.filter(m => !starredModels.has(key(m)))].slice(0, 300).map(m => {
					const starred = starredModels.has(key(m));
					const current = selected?.id === m.id && selected.provider === m.provider;
					const name = m.name ?? m.id;
					const reasoning = m.reasoning === true;
					const images = m.input?.includes("image") === true;
					const contextWindow = typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? m.contextWindow : undefined;
					const contextLabel = contextWindow === undefined ? undefined : `Context window: ${contextWindow.toLocaleString()} tokens`;
					const contextDisplay = contextWindow === undefined ? undefined : contextWindow >= 1_000_000 ? `${Math.round(contextWindow / 100_000) / 10}M` : `${contextWindow / 1000}K`;
					const label = [name, reasoning ? "Reasoning" : "", images ? "Image input" : "", contextLabel, m.provider].filter(Boolean).join(", ");
					const row = h(
						"div",
						{ class: "prow", "data-provider": m.provider, "data-model-id": m.id },
						h(
							"button",
							{ class: `pick${current ? " current" : ""}`, role: "menuitemradio", "aria-checked": String(current), "aria-label": label, onclick: () => { closeMenus(); levelsCache = []; post({ type: "setModel", provider: m.provider, id: m.id }); } },
							h("span", { class: "model-choice" },
								h("span", { class: "model-summary" },
									h("span", { class: "model-name", title: name }, name),
									reasoning || images || contextWindow !== undefined ? h("span", { class: "model-metadata" },
										h("span", { class: "model-separator", "aria-hidden": "true" }, "·"),
										reasoning || images ? h("span", { class: "model-features" },
											reasoning ? h("span", { class: "model-feature", role: "img", "aria-label": "Reasoning", title: "Reasoning" }, icon("lightbulb")) : "",
											images ? h("span", { class: "model-feature", role: "img", "aria-label": "Image input", title: "Image input" }, icon("image")) : "",
										) : "",
										(reasoning || images) && contextWindow !== undefined ? h("span", { class: "model-separator", "aria-hidden": "true" }, "·") : "",
										contextWindow === undefined ? "" : h("span", { class: "model-context kbd", title: contextLabel, "aria-label": contextLabel }, contextDisplay),
									) : "",
								),
								h("span", { class: "model-provider kbd", title: m.provider }, m.provider),
							),
						),
						h(
							"button",
							{ class: `star${starred ? " on" : ""}`, title: starred ? "Unstar" : "Star: keep at the top of this list", "aria-label": `${starred ? "Unstar" : "Star"} ${m.name ?? m.id}`, "aria-pressed": String(starred), onclick: () => post({ type: "starModel", provider: m.provider, id: m.id }) },
							starred ? "★" : "☆",
						),
					);
					if (previousRow?.dataset.provider === m.provider && previousRow.dataset.modelId === m.id) restore = row.querySelector<VscodeButton>(restoreAction) ?? undefined;
					return row;
				}),
			);
			currentChoice = list.querySelector<VscodeButton>(".pick.current") ?? undefined;
			if (message) list.append(h("div", { class: "dim small pad", role: "status" }, message));
			position();
			list.scrollTop = scrollTop;
			if (focused) menus.focusWhenReady(restore ?? filter, { preventScroll: true });
			else {
				const choice = currentChoice;
				if (choice && !q && !revealedCurrent) void choice.updateComplete.then(() => {
					if (choice !== currentChoice || !choice.isConnected || (document.activeElement !== filter && document.activeElement !== anchor)) return;
					position();
					revealOption(list, choice);
					revealedCurrent = true;
				});
			}
		};
		menu.append(h("div", { class: "small dim pad" }, "Model"), filter, list);
		const position = mountPicker(menu, anchor, fill, list);
		filter.addEventListener("input", () => fill(position));
		menus.focusWhenReady(filter, { preventScroll: true });
	}

	/** Thinking level only (footer pill); levels arrive with the model list. */
	function showThinkingMenu(anchor: HTMLElement): void {
		closeMenus();
		const menu: PickerMenu = h("div", { class: "menu thinking-menu", role: "menu", "aria-label": "Thinking level" });
		let rendered: string | undefined;
		let opening = true;
		let awaitingChoice: VscodeButton | undefined;
		const stopAwaiting = (): void => { awaitingChoice = undefined; };
		menu.addEventListener("keydown", stopAwaiting);
		menu.addEventListener("pointerdown", stopAwaiting);
		const fill = (position: () => void): void => {
			const active = document.activeElement;
			const focused = menu.contains(active) ? active?.getAttribute("data-level") : null;
			const current = session.state?.thinkingLevel || "auto";
			const levels = ["off", "auto", ...new Set(levelsCache.filter(level => level !== "off" && level !== "auto" && THINKING_LEVELS.some(known => known === level)))];
			const baseline = resolvedThinkingDefault();
			const defaultAvailable = baseline !== undefined && levels.includes(baseline) && session.connected;
			const view = `${session.connected}/${current}/${baseline}/${levels.join(",")}`;
			if (rendered === view) return;
			rendered = view;
			const scrollTop = menu.scrollTop;
			menu.replaceChildren(
				h("div", { class: "small dim pad" }, "Thinking level"),
				baseline === undefined ? "" : h("button", { role: "menuitem", "data-level": "default", "data-overridden": "false", disabled: !defaultAvailable, title: defaultAvailable ? "Apply the configured default" : "Configured default is unavailable for this model", onclick: () => { if (defaultAvailable) { closeMenus(); post({ type: "setThinking", level: baseline }); } } }, `default (${baseline})`),
				...levels.map(level => h("button", { role: "menuitemradio", "aria-checked": String(current === level), "data-level": level, "data-overridden": "false", class: current === level ? "current" : "", disabled: !session.connected, onclick: () => (closeMenus(), post({ type: "setThinking", level })) }, level)),
			);
			position();
			menu.scrollTop = scrollTop;
			if (opening || focused != null) {
				const buttons = [...menu.querySelectorAll<VscodeButton>("vscode-button")].filter(button => !button.disabled);
				const selected = buttons.find(button => button.dataset.level === current);
				const chooseSelected = opening || (awaitingChoice !== undefined && active === awaitingChoice);
				const target = (chooseSelected ? selected : buttons.find(button => button.dataset.level === focused)) ?? selected ?? buttons[0];
				awaitingChoice = chooseSelected && !selected ? target : undefined;
				if (target) menus.focusWhenReady(target, { preventScroll: true });
			}
			opening = false;
		};
		mountPicker(menu, anchor, fill);
	}

	function applyModels(msg: Extract<ToWebview, { type: "models" }>): void {
		modelsCache = msg.models;
		modelsStatus = "ready";
		levelsCache = !msg.model || (msg.model.provider === session.state?.model?.provider && msg.model.id === session.state.model.id) ? msg.levels : [];
		starredModels = new Set(msg.starred);
		menus.refill();
	}

	function applyModelsUnavailable(msg: Extract<ToWebview, { type: "modelsUnavailable" }>): void {
		modelsCache = [];
		levelsCache = [];
		modelsStatus = msg.reason === "failed" ? "failed" : "loading";
		menus.refill();
	}

	function resetModels(): void {
		modelsCache = [];
		levelsCache = [];
		starredModels.clear();
		modelsStatus = "idle";
		if (!openPicker) return;
		openPicker.connected = session.connected;
		requestModels();
		openPicker.menu.refill?.();
	}

	return { refreshThinkingModel, resolvedThinkingDefault, showModelPicker, showThinkingMenu, applyModels, applyModelsUnavailable, resetModels };
}
