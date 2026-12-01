// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { ModelOption } from "../../../shared/webview";
import { THINKING_LEVELS } from "../../../shared/thinking";
import { h, icon, post } from "../../dom";
import type { VscodeButton } from "../../controls";
import type { SessionState } from "../../session-state";
import type { createPanelMenu } from "./panel-menu";
import type { ToWebview } from "../../../shared/webview";

export function createModelPicker(session: SessionState, menus: ReturnType<typeof createPanelMenu>) {
	const { closeMenus, menuKeys } = menus;

	let modelsCache: ModelOption[] = [];
	let levelsCache: string[] = [];
	let thinkingModel: string | undefined;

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
		const menu: HTMLElement & { refill?: () => void } = h("div", { class: "menu picker", role: "menu" });
		const filter = h("vscode-textfield", { class: "dinput", type: "text", label: "Filter models", placeholder: "Filter models…", "aria-label": "Filter models" });
		const list = h("div", { class: "plist" });
		const fill = () => {
			const q = filter.value.toLowerCase();
			const key = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
			const shown = modelsCache.filter(m => `${m.provider}/${m.id} ${m.name ?? ""}`.toLowerCase().includes(q));
			list.replaceChildren(
				...[...shown.filter(m => starredModels.has(key(m))), ...shown.filter(m => !starredModels.has(key(m)))].slice(0, 300).map(m => {
					const starred = starredModels.has(key(m));
					const current = session.state?.model?.id === m.id && session.state.model.provider === m.provider;
					const name = m.name ?? m.id;
					const reasoning = m.reasoning === true;
					const images = m.input?.includes("image") === true;
					const contextWindow = typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? m.contextWindow : undefined;
					const contextLabel = contextWindow === undefined ? undefined : `Context window: ${contextWindow.toLocaleString()} tokens`;
					const contextDisplay = contextWindow === undefined ? undefined : contextWindow >= 1_000_000 ? `${Math.round(contextWindow / 100_000) / 10}M` : `${contextWindow / 1000}K`;
					const label = [name, reasoning ? "Reasoning" : "", images ? "Image input" : "", contextLabel, m.provider].filter(Boolean).join(", ");
					return h(
						"div",
						{ class: "prow" },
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
				}),
			);
			if (!modelsCache.length) list.append(h("div", { class: "dim small pad" }, "Loading models…"));
		};
		filter.addEventListener("input", fill);
		filter.addEventListener("keydown", e => {
			if (e.key === "Escape") closeMenus();
		});
		menu.append(h("div", { class: "small dim pad" }, "Model"), filter, list);
		const r = anchor.getBoundingClientRect();
		menu.style.bottom = `${window.innerHeight - r.top + 4}px`;
		menu.style.left = `${r.left}px`;
		document.body.append(menu);
		menus.setOpenMenu(menu);
		menu.refill = fill;
		menuKeys(menu);
		fill();
		void filter.updateComplete.then(() => { if (filter.isConnected) filter.focus(); });
	}

	/** Thinking level only (footer pill); levels arrive with the model list. */
	function showThinkingMenu(anchor: HTMLElement): void {
		closeMenus();
		const menu: HTMLElement & { refill?: () => void } = h("div", { class: "menu thinking-menu", role: "menu", "aria-label": "Thinking level" });
		const fill = () => {
			const focused = menu.contains(document.activeElement) ? document.activeElement?.getAttribute("data-level") : undefined;
			const current = session.state?.thinkingLevel || "auto";
			const levels = ["off", "auto", ...new Set(levelsCache.filter(level => level !== "off" && level !== "auto" && THINKING_LEVELS.some(known => known === level)))];
			const baseline = resolvedThinkingDefault();
			const defaultAvailable = baseline !== undefined && levels.includes(baseline);
			menu.replaceChildren(
				h("div", { class: "small dim pad" }, "Thinking level"),
				baseline === undefined ? "" : h("button", { role: "menuitem", "data-level": "default", "data-overridden": "false", disabled: !defaultAvailable, title: defaultAvailable ? "Apply the configured default" : "Configured default is unavailable for this model", onclick: () => { if (defaultAvailable) { closeMenus(); post({ type: "setThinking", level: baseline }); } } }, `default (${baseline})`),
				...levels.map(level => h("button", { role: "menuitemradio", "aria-checked": String(current === level), "data-level": level, "data-overridden": "false", class: current === level ? "current" : "", onclick: () => (closeMenus(), post({ type: "setThinking", level })) }, level)),
			);
			const buttons = [...menu.querySelectorAll<VscodeButton>("vscode-button")].filter(button => !button.disabled);
			(buttons.find(button => button.dataset.level === focused) ?? menu.querySelector<VscodeButton>("vscode-button.current") ?? buttons[0])?.focus();
		};
		const r = anchor.getBoundingClientRect();
		menu.style.bottom = `${window.innerHeight - r.top + 4}px`;
		menu.style.left = `${r.left}px`;
		document.body.append(menu);
		menus.setOpenMenu(menu);
		menu.refill = fill;
		menuKeys(menu);
		fill();
	}

	function applyModels(msg: Extract<ToWebview, { type: "models" }>): void {
		modelsCache = msg.models;
		levelsCache = !msg.model || (msg.model.provider === session.state?.model?.provider && msg.model.id === session.state.model.id) ? msg.levels : [];
		starredModels = new Set(msg.starred);
		menus.refill();
	}

	return { refreshThinkingModel, resolvedThinkingDefault, showModelPicker, showThinkingMenu, applyModels, clearLevels: () => { levelsCache = []; } };
}
