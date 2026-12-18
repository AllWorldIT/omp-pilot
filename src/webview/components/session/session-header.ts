// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { PanelCommand } from "../../../shared/webview";
import { h, icon, post } from "../../dom";
import { createSpinner, workingSpinner } from "../../spinner";
import type { SessionState } from "../../session-state";
import type { ContextActions } from "./context-usage";
import type { Dialogs } from "./dialogs";
import type { createPanelMenu } from "./panel-menu";
import type { createPermissionMenu } from "./permission-menu";

export function createSessionHeader({ session, contextActions, dialogs, menus, permissions, getRedoCount, getTitle, hasNativePrewalk, openFind, transcriptExcerpt, jumpLastPrompt, toggleAllCards, openComposerHelp, followButton, jumpButtons, setInputDisabled, setStartersHidden, updateSendState, persistSessionId }: {
	session: SessionState;
	contextActions: ContextActions;
	dialogs: Dialogs;
	menus: ReturnType<typeof createPanelMenu>;
	permissions: ReturnType<typeof createPermissionMenu>;
	getRedoCount: () => number;
	getTitle: () => string | undefined;
	hasNativePrewalk: () => boolean;
	openFind: (opener: HTMLElement) => void;
	transcriptExcerpt: () => boolean;
	jumpLastPrompt: () => void;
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
	const { showModeMenu } = permissions;

	const header = h("header", { class: "header" });
	const banner = h("div", { class: "banner hidden" });
	const reconnecting = createSpinner({ ...workingSpinner, message: "Connection lost — reconnecting. Current remote activity and interruption outcome are unknown." });
	const loading = createSpinner({ ...workingSpinner, message: "Connecting to OMP…" });
	const reviewRequest = h("button", { onclick: () => dialogs.reviewPending(), class: "review-request" }, "Review request");
	const stoppedMessage = h("span", { role: "status" });
	const resumeButton = h("button", { onclick: () => post({ type: "command", name: "resumeSession" }) }, "Resume");
	const policyError = h("span", { role: "status" });
	const stopButton = h("button", { onclick: () => post({ type: "command", name: "stopSession" }) }, "Stop session");

	const cmd = (name: PanelCommand) => () => post({ type: "command", name });
	const dashboardButton = h("button", { class: "icon-btn", title: "Usage Dashboard", onclick: cmd("openDashboard") }, icon("graph"));
	const boardButton = h("button", { class: "icon-btn", title: "Open Sessions Board", onclick: cmd("openBoard") }, icon("layout"));
	const dot = h("span", { class: "dot" });
	const title = h("span", { class: "title" });
	const cwd = h("span", { class: "cwd" });
	const promptLabel = "Jump to last user prompt";
	const promptButton = document.createElement("button");
	promptButton.type = "button";
	promptButton.className = "jump-last-prompt";
	promptButton.title = promptLabel;
	promptButton.setAttribute("aria-label", promptLabel);
	promptButton.disabled = true;
	promptButton.addEventListener("click", jumpLastPrompt);
	promptButton.append(title, cwd);
	const historyCount = document.createTextNode("");
	const capturedHistory = h("button", { class: "chip-btn", title: "Session Start vs. Current: compare Pilot's captured session history with the live workspace", onclick: cmd("reviewChanges") }, icon("diff"), historyCount);
	const redo = h("button", { class: "chip-btn", title: "Bring back what the last checkpoint restore removed (files + conversation)", onclick: cmd("redoTurn") }, icon("redo"), "Redo Checkpoint");
	const menuBtn = h("summary", { class: "icon-btn menu-btn", title: "Session actions", "aria-label": "Session actions" }, icon("more"));
	const menuDisclosure = h("details", { class: "session-menu" }, menuBtn);
	const actions = h("div", { class: "header-actions", "aria-label": "Session summary and actions" }, dashboardButton, boardButton, ...jumpButtons, followButton, menuDisclosure);
	header.append(dot, promptButton, actions);
	let wasStopped = false;

	function liveActionsAvailable(): boolean {
		return session.connected && session.meta?.status !== "stopped";
	}

	function canUsePrewalk(): boolean {
		return liveActionsAvailable() && hasNativePrewalk();
	}

	function showPrewalkMenu(anchor: HTMLElement): void {
		// RPC doesn't expose the current armed state; offer explicit actions instead of guessing.
		openMenu(anchor, [
			{ heading: "Prewalk" },
			["Arm Prewalk", () => post({ type: "prewalk", action: "arm" }), "/prewalk"],
			["Disarm Prewalk", () => post({ type: "prewalk", action: "disarm" }), "/prewalk off"],
		], canUsePrewalk);
	}

	function openAssistantMenu(type: "advisor" | "skillful"): void {
		// OMP reports the state; offer explicit actions instead of guessing a toggle.
		openMenu(menuBtn, [
			["On", () => post({ type, action: "on" })],
			["Off", () => post({ type, action: "off" })],
			["Status", () => post({ type, action: "status" })],
		], liveActionsAvailable);
	}

	function openSessionActions(): void {
		const stopped = session.lifecycle === "stopped";
		openMenu(menuBtn, [
			{ heading: "Conversation & history" },
			["Session Start vs. Current", cmd("reviewChanges"), "/changes"],
			["Restore Last Checkpoint…", cmd("undoTurn"), "/undo"],
			{ when: () => getRedoCount() > 0, action: ["Redo Checkpoint", cmd("redoTurn"), "/redo"] },
			["Rewind to a message…", cmd("rewind"), "/tree"],
			["Fork conversation", cmd("fork"), "/fork"],
			["New conversation (same session)", cmd("newInPlace"), "/new"],
			["Switch to earlier transcript…", cmd("resumeTranscript"), "/resume"],
			null,
			{ heading: "Context & execution" },
			["Compact context", () => contextActions.request("compact"), "/compact", () => contextActions.current().compactUnavailable],
			["Collapse / expand all tool cards", toggleAllCards, "Alt+T"],
			["Find in conversation", () => openFind(menuBtn), "Ctrl/⌘+F"],
			["Goal…", cmd("goal"), "/goal"],
			["Subagents…", cmd("agents"), "/agents"],
			["Permission mode…", () => showModeMenu(menuBtn), "Shift+Tab"],
			["Voice mode", cmd("voiceStart"), "/voice"],
			["Continue in omp's terminal UI", cmd("openTui"), "/tui"],
			[() => `Fast mode: ${session.state?.fastModeEnabled ? "on" : "off"}`, cmd("toggleFast"), "/fast"],
			{ when: canUsePrewalk, action: ["Prewalk…", () => showPrewalkMenu(menuBtn), "/prewalk"] },
			{ wrap: true },
			[() => {
				const enabled = contextActions.current().autoEnabled;
				return `Auto-compaction: ${enabled === undefined ? "unavailable" : enabled ? "on" : "off"}`;
			}, () => contextActions.request("toggleAutoCompact"), undefined, () => contextActions.current().autoUnavailable],
			{ when: liveActionsAvailable, action: ["Advisor…", () => openAssistantMenu("advisor"), "/advisor"] },
			{ when: liveActionsAvailable, action: ["Skillful…", () => openAssistantMenu("skillful"), "/skillful"] },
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
	}
	menuDisclosure.addEventListener("toggle", () => {
		if (!menuDisclosure.open) { if (menus.isOwnedBy(menuDisclosure)) closeMenus(); return; }
		// Replacing these actions with a submenu can queue another native toggle.
		if (menus.isOwnedBy(menuDisclosure)) return;
		openSessionActions();
	});

	function renderHeader(): void {
		const status = session.meta?.status ?? "starting";
		const lifecycle = session.lifecycle;
		const stopped = lifecycle === "stopped";
		if (stopped !== wasStopped && menuDisclosure.open) {
			if (menus.isOwnedBy(menuDisclosure)) closeMenus();
			else menuDisclosure.open = false;
		}
		wasStopped = stopped;
		dot.className = `dot ${status}`;
		dot.title = status === "waiting" ? "needs input" : status;
		title.textContent = session.meta?.title || getTitle() || "OMP Pilot";
		cwd.textContent = session.meta?.cwd.replace(session.home, "~") ?? "";
		if (getRedoCount()) {
			if (!redo.parentElement) actions.insertBefore(redo, dashboardButton);
		} else redo.remove();
		const files = session.meta?.changedFiles ?? 0;
		if (files > 0) {
			historyCount.data = `Captured history · ${files} file${files === 1 ? "" : "s"}`;
			if (!capturedHistory.parentElement) actions.prepend(capturedHistory);
		} else capturedHistory.remove();
		const historyLoad = session.meta?.historyLoad;
		const waitingForInput = session.connected && session.hasPendingInput;
		const awaitingTranscript = status === "starting" || session.transcriptReady === false || session.restoringTranscript === true;
		const policy = session.meta?.permissionState;
		const showPolicyError = session.connected && policy?.status === "error";
		const showLoading = !waitingForInput && !showPolicyError && (lifecycle === "connecting" || lifecycle === "loading");
		if (lifecycle !== "disconnected") reconnecting.stop();
		if (!showLoading) loading.stop();
		if (stopped) {
			banner.className = "banner";
			stoppedMessage.textContent = `Session stopped${session.meta?.exitReason && session.meta.exitReason !== "stopped" ? ` (${session.meta.exitReason})` : ""} — ${transcriptExcerpt() ? "transcript excerpt (read-only). Full history is unavailable." : "transcript is read-only."}`;
			if (resumeButton.parentElement !== banner) banner.replaceChildren(stoppedMessage, resumeButton);
		} else if (showPolicyError) {
			banner.className = "banner warn";
			const message = `${policy.error ?? "Permission policy acknowledgement failed"} — Prompts and queued work are blocked. Stop the session, then resume to retry.`;
			if (policyError.textContent !== message) policyError.textContent = message;
			if (policyError.parentElement !== banner) banner.replaceChildren(policyError, stopButton);
			if (waitingForInput && reviewRequest.parentElement !== banner) banner.append(reviewRequest);
			else if (!waitingForInput) reviewRequest.remove();
		} else if (waitingForInput) {
			banner.className = "banner waiting";
			if (reviewRequest.parentElement !== banner || policyError.parentElement === banner) banner.replaceChildren(h("span", {}, "omp needs your input. Review the pending request before responding."), reviewRequest);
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
		} else if (policy?.status === "initializing") {
			banner.className = "banner warn";
			banner.replaceChildren(h("span", { role: "status" }, "Applying permission policy; prompts and queued work wait for acknowledgement…"));
		} else banner.className = "banner hidden";
		setInputDisabled(stopped);
		setStartersHidden(stopped || awaitingTranscript);
		updateSendState();
		persistSessionId();
	}

	return { el: header, banner, render: renderHeader, disclosure: () => menuDisclosure,
		setPromptNavigationEnabled(enabled: boolean) { promptButton.disabled = !enabled; } };
}
