// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { plainExcerpt } from "../../shared/excerpt";
import { formatStartTime } from "../../shared/task-text";
import { createSpinner, workingSpinner, type Spinner } from "../../webview/spinner";
import { PRIORITY_LABEL, statusKey } from "../board";
import { button, el, icon, priorityIcon } from "../dom";
import type { BoardCard } from "../board";

export interface SessionCardActions {
	open(id: string): void;
	stop(id: string): void;
	resume(id: string): void;
	choosePriority(id: string, anchor: HTMLElement): void;
	chooseColor(id: string, anchor: HTMLElement): void;
	setArchived(id: string, archived: boolean): void;
}

function relTime(ts: number): string {
	const s = Math.max(0, (Date.now() - ts) / 1000);
	if (s < 60) return "now";
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86400)}d`;
}

function statusPill(c: BoardCard, registerSpinner: (spinner: Spinner) => void): HTMLElement {
	const key = statusKey(c);
	if (key === "working") {
		const spinner = createSpinner({ ...workingSpinner, message: c.status === "starting" ? "Starting" : "Working" });
		registerSpinner(spinner);
		return el("span", "pill working", spinner.el);
	}
	if (key === "waiting") return el("span", "pill waiting", icon("bell"), "Needs input");
	if (key === "queued") return el("span", "pill queued", icon("clock"), `Queued #${c.waiting?.position ?? "?"}`);
	if (key === "stopped") return el("span", "pill stopped", icon("circle"), "Stopped");
	return el("span", "pill idle", icon("check"), "Idle");
}

export function renderSessionCard(c: BoardCard, row: string, selected: boolean, actions: SessionCardActions, registerSpinner: (spinner: Spinner) => void): HTMLElement {
	const card = el("div", `card${c.color ? ` c-${c.color}` : ""}${selected ? " selected" : ""}${c.archived ? " archived" : ""}${c.status === "stopped" ? " stopped" : ""}`);
	card.dataset.id = c.id;
	card.dataset.row = row;
	card.tabIndex = -1;
	card.draggable = true;
	card.setAttribute("role", "listitem");
	card.setAttribute("aria-label", `${c.title}, ${PRIORITY_LABEL[c.priority]} priority, ${statusKey(c)}${c.archived ? ", archived" : ""}${selected ? ", selected" : ""}`);

	const prio = cardButton("priority", `Priority: ${PRIORITY_LABEL[c.priority]} (P to cycle)`, priorityIcon(c.priority), anchor => actions.choosePriority(c.id, anchor), `prio-btn prio-${c.priority}`);
	const title = el("span", "title", c.title);
	const top = el("div", "card-top", prio, title, c.pinned ? icon("pin", "pinned") : null, c.unread ? el("span", "unread-dot") : null);
	if (c.unread) title.title = "New activity";

	const meta = el(
		"div", "card-meta",
		statusPill(c, registerSpinner),
		c.archived ? el("span", "pill archived-badge", "Archived") : null,
		el("span", "project", icon("folder"), el("span", "project-name", c.project)),
	);
	meta.title = c.cwd;

	const parts: Node[] = [top, meta];
	if (c.lastText) parts.push(el("div", "excerpt", plainExcerpt(c.lastText)));

	const foot = el("div", "card-foot");
	const queue = c.queue;
	if (queue && queue.total > 0) {
		const pct = Math.round((queue.done / queue.total) * 100);
		const bar = el("span", "progress", el("span", "progress-fill"));
		bar.firstElementChild?.setAttribute("style", `width:${pct}%`);
		const q = el("span", "queue", bar, `${queue.done}/${queue.total}`);
		q.title = `Task queue: ${queue.done} done, ${queue.running} running, ${queue.pending} pending`;
		foot.append(q);
	}
	if (c.cost) foot.append(el("span", "cost", `$${c.cost.toFixed(2)}`));
	const when = el("span", "when", relTime(c.updatedAt));
	when.title = new Date(c.updatedAt).toLocaleString();
	foot.append(when);
	parts.push(foot);
	if (queue && queue.pending > 0) {
		const at = queue.autoRun ? undefined : queue.startAt;
		const state = el("div", "queue-state", queue.autoRun ? "Armed" : at === undefined ? "Paused" : `Scheduled: ${formatStartTime(at)}`);
		state.title = at === undefined ? `Task queue: ${state.textContent}` : `Task queue scheduled for ${new Date(at).toLocaleString()}`;
		parts.push(state);
	}
	if (c.tags.length > 0) {
		const tags = el("div", "card-tags");
		for (let i = 0; i < c.tags.length && i < 4; i++) tags.append(el("span", "tag", `#${c.tags[i]}`));
		parts.push(tags);
	}

	const stopped = c.status === "stopped";
	const controls = el(
		"div", "actions",
		cardButton("open", "Open chat (Enter)", icon("chat"), () => actions.open(c.id)),
		stopped ? cardButton("resume", "Resume", icon("play"), () => actions.resume(c.id)) : cardButton("stop", "Stop", icon("stop"), () => actions.stop(c.id)),
		cardButton("color", "Color…", icon("palette"), anchor => actions.chooseColor(c.id, anchor)),
		c.archived ? cardButton("unarchive", "Unarchive", icon("unarchive"), () => actions.setArchived(c.id, false)) : cardButton("archive", "Archive", icon("archive"), () => actions.setArchived(c.id, true)),
	);
	card.append(el("div", "card-body", ...parts), controls);
	return card;
}

function cardButton(action: string, title: string, glyph: HTMLElement, run: (anchor: HTMLButtonElement) => void, cls = "icon-btn"): HTMLButtonElement {
	const control = button(cls, title, [glyph], run);
	control.dataset.action = action;
	return control;
}
