// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { consumeButtonActivation, h, icon } from "../../dom";
import { createSpinner, workingSpinner, type Spinner } from "../../spinner";
import { createTranscriptRows } from "./transcript-rows";

export function contextDivider(label: "Context compaction" | "Context compacted"): HTMLElement {
	return h("div", { class: "divider divider-context", role: "separator", "aria-label": label }, label);
}

/** Empty-state cards that fill the composer (context mentions expand when sent). */
const STARTERS: Array<{ title: string; detail: string; prompt: string }> = [
	{ title: "Explain this project", detail: "Purpose, layout, how to build and test", prompt: "Explain this project: what it does, how the code is organized, the main entry points, and how to build, run and test it." },
	{ title: "Find bugs in the open file", detail: "Sends the active editor's file", prompt: "Find bugs in @file. For each one give the line, why it is wrong, and a fix." },
	{ title: "Write tests for…", detail: "Sends your editor selection", prompt: "Write tests for @selection, following this project's existing test setup. Cover edge cases." },
	{ title: "Review my uncommitted changes", detail: "Sends the git diff", prompt: "Review my uncommitted changes for bugs, risky edits and missing tests: @git" },
	{ title: "Plan a feature", detail: "Questions first, then a step-by-step plan", prompt: "Plan this feature before writing any code. Ask me clarifying questions first, then propose a step-by-step plan: " },
];

export function createTranscriptViewport(bannerUrl: string, version: string | undefined, fillComposer: (text: string) => void, onRowNavigate?: () => void) {
	const transcript = h("div", { class: "transcript", role: "region", "aria-label": "Conversation", tabindex: "0" });
	const starters = h(
		"div",
		{ class: "starters", onkeydown: consumeButtonActivation },
		...STARTERS.map(s => h("button", { class: "starter", onclick: () => fillComposer(s.prompt) }, h("span", { class: "starter-title" }, s.title), h("span", { class: "starter-detail" }, s.detail))),
	);
	const banner = bannerUrl ? h(
		"div",
		{ class: "empty-banner-art", hidden: true },
		h("img", { class: "empty-banner", src: bannerUrl, width: "1160", height: "240", alt: "Put OMP in the pilot seat!" }),
		version && h("span", { class: "empty-banner-version" }, `v${version}`),
	) : undefined;
	const emptyState = h(
		"div",
		{ class: "empty" },
		banner,
		h("div", { class: "empty-title" }, "What should omp do?"),
		starters,
		h("div", { class: "empty-hints" }, "Close the editor and reconnect later. Work continues on an awake workspace host: your computer locally, the server over SSH.", h("br"), "/ commands · @ files & context (@selection @file @problems @git @terminal) · ! shell · paste images & files"),
	);
	const transcriptHeading = h("h2", { class: "sr-only transcript-heading" }, "Conversation");
	const activityItems = h("div", { class: "compaction-progress" });
	const activity = h("div", { class: "transcript-activity no-link" }, activityItems);
	const ready = h("div", { class: "divider divider-ready", role: "separator", "aria-label": "Ready" }, "Ready");
	let compactionSequence = 0;
	let activeCompaction: string | undefined;
	const pendingCompactions = new Map<string, { summary: unknown; tokensBefore: unknown }>();
	const activitySpinners: Spinner[] = [];
	let activityLabels: readonly string[] | undefined;
	const followButton = document.createElement("button");
	followButton.type = "button";
	followButton.className = "icon-btn follow-output";
	followButton.title = "Follow output";
	followButton.setAttribute("aria-label", "Follow output");
	followButton.setAttribute("aria-pressed", "true");
	const lockIcon = icon("lock");
	const unlockIcon = icon("unlock");
	followButton.append(lockIcon);
	const jumpButton = (label: string, glyph: string) => h("button", { type: "button", class: "icon-btn", title: label, "aria-label": label, disabled: true }, icon(glyph));
	const jumpStart = jumpButton("Jump to start", "jump-start");
	const jumpLatest = jumpButton("Jump to latest", "jump-latest");
	let navigationReady = false;

	let stickToBottom = true;
	const start = h("div", { class: "transcript-marker", "aria-hidden": "true" });
	const end = h("div", { class: "transcript-marker", "aria-hidden": "true" });
	let onPromotion: (() => void) | undefined;
	let onMount: ((row: HTMLElement) => void) | undefined;
	const rows = createTranscriptRows(transcript, start, end, queueScroll, () => stickToBottom, () => setFollowing(false), () => onPromotion?.(), row => onMount?.(row), onRowNavigate);

	function setFollowing(following: boolean): void {
		if (stickToBottom === following) return;
		stickToBottom = following;
		followButton.setAttribute("aria-pressed", String(following));
		followButton.replaceChildren(following ? lockIcon : unlockIcon);
		transcript.classList.toggle("follow-paused", !following);
	}

	function bindScrolling(onScroll: (delta: number) => void, jump: (edge: "start" | "latest") => void, onResize: () => void): void {
		transcript.addEventListener("scroll", () => {
			const delta = rows.onScroll();
			if (delta) onScroll(delta);
		});
		transcript.addEventListener("keydown", event => {
			if (navigationReady && rows.size > 0 && event.target === transcript && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "Home" || event.key === "End")) {
				event.preventDefault();
				jump(event.key === "Home" ? "start" : "latest");
			} else rows.onKey(event);
		});
		jumpStart.addEventListener("click", () => jump("start"));
		jumpLatest.addEventListener("click", () => jump("latest"));
		new ResizeObserver(() => { queueScroll(); onResize(); }).observe(transcript);
		followButton.addEventListener("click", () => {
			setFollowing(!stickToBottom);
			if (stickToBottom) queueScroll();
			else rows.rememberTop();
		});
	}

	function noteNavigation(): void {
		setFollowing(false);
		rows.rememberTop();
		queueScroll();
	}

	function followNewConversation(): void {
		setFollowing(true);
		queueScroll();
	}
	let scrollQueued = false;
	function queueScroll(): void {
		if (scrollQueued) return;
		scrollQueued = true;
		requestAnimationFrame(() => {
			scrollQueued = false;
			rows.refresh();
		});
	}


	/** Change the indexed row in place so subsequent output stays below it. */
	function finishCompaction(result: Record<string, unknown>): void {
		if (!activeCompaction) return;
		const key = activeCompaction;
		activeCompaction = undefined;
		pendingCompactions.set(key, { summary: result.summary, tokensBefore: result.tokensBefore });
		rows.set(key, () => h("div", { class: "compaction-summary" }, contextDivider("Context compacted")));
		queueScroll();
	}

	function reconcileCompaction(summary: unknown, tokensBefore: unknown): void {
		for (const [key, result] of pendingCompactions) {
			if (result.summary !== summary || result.tokensBefore !== tokensBefore) continue;
			pendingCompactions.delete(key);
			rows.remove(key);
			return;
		}
	}

	function renderReady(show: boolean): void {
		if (show === ready.isConnected) return;
		if (show) transcript.append(ready);
		else ready.remove();
		queueScroll();
	}

	function renderActivity(labels?: readonly string[], compacting = false): void {
		if (labels === activityLabels && compacting === (activeCompaction !== undefined)) return;
		if (compacting) {
			if (!activeCompaction) {
				activity.remove();
				activeCompaction = `compaction:${++compactionSequence}`;
				rows.set(activeCompaction, () => h("div", { class: "transcript-activity no-link compaction-summary compaction-active" },
					contextDivider("Context compaction"), activityItems));
			}
		} else {
			if (activeCompaction) {
				rows.remove(activeCompaction);
				activeCompaction = undefined;
			}
			if (activityItems.parentNode !== activity) activity.append(activityItems);
		}
		const count = labels?.length ?? 0;
		while (activitySpinners.length > count) {
			activitySpinners.pop()?.stop();
			activityItems.lastElementChild?.remove();
		}
		if (!labels?.length) {
			activity.remove();
		} else {
			if (!compacting && activity.parentNode !== transcript) transcript.append(activity);
			for (let i = 0; i < labels.length; i++) {
				const label = labels[i];
				const existing = activitySpinners[i];
				if (existing) {
					if (label !== activityLabels?.[i]) existing.setMessage(label);
					continue;
				}
				const spinner = createSpinner({ ...workingSpinner, message: label });
				const item = h("span", { class: "transcript-activity-item" }, spinner.el);
				activityItems.append(item);
				activitySpinners.push(spinner);
				spinner.start();
			}
		}
		activityLabels = labels;
		updateEmpty();
		queueScroll();
	}

	function updateEmpty(): void {
		if (rows.size > 0) emptyState.classList.add("hidden");
		else if (emptyState.classList.contains("hidden")) {
			emptyState.classList.remove("hidden");
			transcript.scrollTop = 0;
		}
		if (!emptyState.isConnected) transcript.prepend(emptyState);
		updateJumpButtons();
	}

	function updateJumpButtons(): void {
		jumpStart.disabled = jumpLatest.disabled = !navigationReady || rows.size === 0;
	}

	function resetRows(): void {
		renderActivity();
		renderReady(false);
		rows.clear();
		pendingCompactions.clear();
		transcript.replaceChildren(transcriptHeading, emptyState, start, end);
		transcript.scrollTop = 0;
	}

	return { el: transcript, rows, followButton, setStartersHidden: (hidden: boolean) => {
		starters.classList.toggle("hidden", hidden);
		if (banner) banner.hidden = hidden;
	},
		jumpStart, jumpLatest,
		setNavigationReady(ready: boolean) { navigationReady = ready; updateJumpButtons(); },
		onRowPromotion: (callback: () => void) => { onPromotion = callback; },
		onRowMount: (callback: (row: HTMLElement) => void) => { onMount = callback; },
		bindScrolling, followNewConversation, noteNavigation, queueScroll, updateEmpty, resetRows, renderActivity,
		finishCompaction, reconcileCompaction, renderReady,
		mount: () => transcript.prepend(transcriptHeading, emptyState, start, end) };
}
