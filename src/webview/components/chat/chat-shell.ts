// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h } from "../../dom";

export function mountChatShell(app: HTMLElement, views: {
	header: HTMLElement; banner: HTMLElement; activeTasks: HTMLElement; find: HTMLElement; transcript: HTMLElement;
	dialogs: HTMLElement; todos: HTMLElement; questions: HTMLElement; composer: HTMLElement; help: HTMLElement; liveRegion: HTMLElement;
}): void {
	const main = h("main", { class: "main" }, views.find, views.transcript);
	app.append(views.header, views.banner, views.activeTasks, main, views.dialogs, views.todos, views.questions, views.composer, views.help, views.liveRegion);
}

export function createAnnouncementRegion() {
	/** Screen-reader announcements for agent status changes (not the streaming text itself). */
	const liveRegion = h("div", { class: "sr-only", role: "status", "aria-live": "polite" });

	let lastAnnounced = "";
	function announce(text: string): void {
		if (text === lastAnnounced) return;
		lastAnnounced = text;
		liveRegion.textContent = text;
	}

	return { el: liveRegion, announce };
}
