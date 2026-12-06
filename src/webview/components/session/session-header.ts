// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { PanelCommand } from "../../../shared/webview";
import { h, icon, post } from "../../dom";
import { createSpinner, workingSpinner } from "../../spinner";
import type { SessionState } from "../../session-state";
import type { Dialogs } from "./dialogs";
import type { MenuItem, createPanelMenu } from "./panel-menu";
import type { createPermissionMenu } from "./permission-menu";

export function createSessionHeader({ session, dialogs, menus, permissions, getRedoCount, getTitle, hasNativePrewalk, openFind, toggleAllCards, openComposerHelp, followButton, jumpButtons, setInputDisabled, setStartersHidden, updateSendState, persistSessionId }: {
	session: SessionState;
	dialogs: Dialogs;
	menus: ReturnType<typeof createPanelMenu>;
	permissions: ReturnType<typeof createPermissionMenu>;
	getRedoCount: () => number;
	getTitle: () => string | undefined;
	hasNativePrewalk: () => boolean;
	openFind: () => void;
	toggleAllCards: () => void;
	openComposerHelp: (origin: HTMLElement) => void;
	followButton: HTMLButtonElement;
	jumpButtons: readonly HTMLElement[];
	setInputDisabled: (disabled: boolean) => void;
	setStartersHidden: (hidden: boolean) => void;
	updateSendState: () => void;
	persistSessionId: () => void;
}) {
	const { closeMenus, openMenu } = menus;
	const { showModeMenu, showAdvisorMenu, showSkillfulMenu } = permissions;

	const header = h("header", { class: "header" });
	const banner = h("div", { class: "banner hidden" });
	const reconnecting = createSpinner({ ...workingSpinner, message: "Connection lost — reconnecting. Current remote activity and interruption outcome are unknown." });
	const loading = createSpinner({ ...workingSpinner, message: "Connecting to OMP…" });
	const reviewRequest = h("button", { onclick: () => dialogs.reviewPending(), class: "review-request" }, "Review request");

	const cmd = (name: PanelCommand) => () => post({ type: "command", name });
	const dashboardButton = h("button", { class: "icon-btn", title: "Usage Dashboard", onclick: cmd("openDashboard") }, icon("graph"));
	const boardButton = h("button", { class: "icon-btn", title: "Open Sessions Board", onclick: cmd("openBoard") }, icon("layout"));

	function canUsePrewalk(): boolean {
		return session.connected && session.meta?.status !== "stopped" && hasNativePrewalk();
	}

	function closeUnavailablePrewalk(): void {
		if (canUsePrewalk()) return;
		const disclosure = header.querySelector<HTMLDetailsElement>(".session-menu[open][data-prewalk]");
		if (disclosure && menus.isOwnedBy(disclosure)) closeMenus();
	}

	function showPrewalkMenu(anchor: HTMLElement): void {
		if (!canUsePrewalk()) return;
		const apply = (action: "arm" | "disarm") => () => {
			if (canUsePrewalk()) post({ type: "prewalk", action });
		};
		// RPC doesn't expose the current armed state; offer explicit actions instead of guessing.
		openMenu(anchor, [
			{ heading: "Prewalk" },
			["Arm Prewalk", apply("arm"), "/prewalk"],
			["Disarm Prewalk", apply("disarm"), "/prewalk off"],
		]);
	}

	function renderHeader(): void {
		closeUnavailablePrewalk();
		const redoCount = getRedoCount();
		const status = session.meta?.status ?? "starting";
		const lifecycle = session.lifecycle;
		const label = status === "waiting" ? "needs input" : status;
		const stopped = lifecycle === "stopped";
		const focusedHeader = document.hasFocus() && header.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		const retainedMenu = header.querySelector<HTMLDetailsElement>(".session-menu");
		const retainMenu = !!retainedMenu?.open && !stopped;
		const menuBtn = h("summary", { class: "icon-btn menu-btn", title: "Session actions", "aria-label": "Session actions" }, icon("more"));
		const menuDisclosure = h("details", { class: "session-menu" }, menuBtn);
		menuDisclosure.addEventListener("toggle", () => {
			if (!menuDisclosure.open) { if (menus.isOwnedBy(menuDisclosure)) closeMenus(); return; }
			// Replacing these actions with a submenu can queue another native toggle.
			if (menus.isOwnedBy(menuDisclosure)) return;
			const prewalkAvailable = canUsePrewalk();
			menuDisclosure.toggleAttribute("data-prewalk", prewalkAvailable);
			openMenu(menuBtn, [
				{ heading: "Conversation & history" },
				["Session Start vs. Current", cmd("reviewChanges"), "/changes"],
				["Restore Last Checkpoint…", cmd("undoTurn"), "/undo"],
				...(redoCount ? [["Redo Checkpoint", cmd("redoTurn"), "/redo"] satisfies MenuItem] : []),
				["Rewind to a message…", cmd("rewind"), "/tree"],
				["Fork conversation", cmd("fork"), "/fork"],
				["New conversation (same session)", cmd("newInPlace"), "/new"],
				["Switch to earlier transcript…", cmd("resumeTranscript"), "/resume"],
				null,
				{ heading: "Context & execution" },
				["Compact context", cmd("compact"), "/compact"],
				["Collapse / expand all tool cards", toggleAllCards, "Alt+T"],
				["Find in conversation", openFind, "Ctrl/⌘+F"],
				["Goal…", cmd("goal"), "/goal"],
				["Subagents…", cmd("agents"), "/agents"],
				["Permission mode…", () => showModeMenu(menuBtn), "Shift+Tab"],
				["Voice mode", cmd("voiceStart"), "/voice"],
				["Continue in omp's terminal UI", cmd("openTui"), "/tui"],
				[`Fast mode: ${session.state?.fastModeEnabled ? "on" : "off"}`, cmd("toggleFast"), "/fast"],
				...(prewalkAvailable ? [["Prewalk…", () => showPrewalkMenu(menuBtn), "/prewalk"] satisfies MenuItem] : []),
				{ wrap: true },
				[`Auto-compaction: ${session.state?.autoCompactionEnabled === false ? "off" : "on"}`, cmd("toggleAutoCompact")],
				...(session.connected && !stopped ? [["Advisor…", () => showAdvisorMenu(menuBtn), "/advisor"] satisfies MenuItem] : []),
				...(session.connected && !stopped ? [["Skillful…", () => showSkillfulMenu(menuBtn), "/skillful"] satisfies MenuItem] : []),
				null,
				{ heading: "Copy & stats" },
				["Copy last response", cmd("copyLast"), "/copy"],
				["Session stats", cmd("stats"), "/cost"],
				["Rename…", cmd("rename")],
				null,
				{ heading: "Account & help" },
				["Log in to provider…", cmd("login"), "/login"],
				["Log out…", cmd("logout"), "/logout"],
				["omp settings", cmd("settings"), "/settings"],
				["Help", () => openComposerHelp(menuBtn), "/help"],
				null,
				{ heading: "Session & diagnostics" },
				["New background session here", cmd("newSession")],
				stopped ? ["Resume session", cmd("resumeSession")] : ["Stop session", cmd("stopSession"), "/exit"],
				["Close session", cmd("closeSession")],
			]);
		});
		const files = session.meta?.changedFiles ?? 0;
		header.replaceChildren(
			h("span", { class: `dot ${status}`, title: label }),
			h("span", { class: "title", title: session.meta?.cwd ?? "" }, session.meta?.title || getTitle() || "OMP Pilot"),
			h("span", { class: "cwd" }, session.meta ? session.meta.cwd.replace(session.home, "~") : ""),
			h("div", { class: "header-actions", "aria-label": "Session summary and actions" },
			files > 0 ? h("button", { class: "chip-btn", title: "Session Start vs. Current: compare Pilot's captured session history with the live workspace", onclick: cmd("reviewChanges") }, icon("diff"), `Captured history · ${files} file${files === 1 ? "" : "s"}`) : "",
			redoCount ? h("button", { class: "chip-btn", title: "Bring back what the last checkpoint restore removed (files + conversation)", onclick: cmd("redoTurn") }, icon("redo"), "Redo Checkpoint") : "",
			dashboardButton,
			boardButton,
			...jumpButtons,
			followButton,
			retainMenu ? retainedMenu! : menuDisclosure),
		);
		if (focusedHeader?.isConnected && document.hasFocus()) focusedHeader.focus({ preventScroll: true });
		const historyLoad = session.meta?.historyLoad;
		const waitingForInput = session.connected && session.hasPendingInput;
		const awaitingTranscript = status === "starting" || session.transcriptReady === false || session.restoringTranscript === true;
		const showLoading = !waitingForInput && (lifecycle === "connecting" || (lifecycle === "loading" && session.meta?.permissionState?.status !== "error"));
		if (lifecycle !== "disconnected") reconnecting.stop();
		if (!showLoading) loading.stop();
		if (stopped) {
			banner.className = "banner";
			banner.replaceChildren(
				h("span", {}, `Session stopped${session.meta?.exitReason && session.meta.exitReason !== "stopped" ? ` (${session.meta.exitReason})` : ""} — transcript is read-only.`),
				h("button", { onclick: cmd("resumeSession") }, "Resume"),
			);
		} else if (waitingForInput) {
			banner.className = "banner waiting";
			if (reviewRequest.parentElement !== banner) banner.replaceChildren(h("span", {}, "omp needs your input. Review the pending request before responding."), reviewRequest);
		} else if (showLoading) {
			const label = lifecycle === "connecting" ? "Connecting to OMP…"
				: session.restoringTranscript || historyLoad?.phase === "restoring" ? "Restoring transcript…"
				: historyLoad?.received === undefined || historyLoad.total === undefined ? "Reading history…"
				: `Reading history · ${historyLoad.received.toLocaleString()} of ${historyLoad.total.toLocaleString()} messages`;
			loading.setMessage(label);
			banner.className = "banner";
			if (loading.el.parentElement !== banner) banner.replaceChildren(loading.el);
			loading.start();
		} else if (lifecycle === "disconnected") {
			banner.className = "banner warn";
			banner.replaceChildren(reconnecting.el);
			reconnecting.start();
		} else if (session.meta?.permissionState && session.meta.permissionState.status !== "ready") {
			banner.className = "banner warn";
			banner.replaceChildren(h("span", { role: "status" }, session.meta.permissionState.status === "error"
				? `Permission policy unavailable: ${session.meta.permissionState.error ?? "acknowledgement failed"}. Prompts and queued work are blocked.`
				: "Applying permission policy; prompts and queued work wait for acknowledgement…"));
		} else banner.className = "banner hidden";
		setInputDisabled(stopped);
		setStartersHidden(stopped || awaitingTranscript);
		updateSendState();
		persistSessionId();
	}

	return { el: header, banner, render: renderHeader, closeUnavailablePrewalk, disclosure: () => header.querySelector<HTMLDetailsElement>(".session-menu") };
}
