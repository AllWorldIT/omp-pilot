// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h } from "../../dom";
import type { VscodeButton } from "../../controls";

export function createComposerHelp(getMode: () => string, getSessionMenu: () => HTMLDetailsElement | null) {
	const shortcutDescription = h("p", { class: "sr-only", id: "composer-shortcut-description" }, "Composer shortcuts: Session actions → Help. Shift+Enter adds a newline.");
	const composerHelp = h("details", { class: "composer-shortcuts hidden", id: "composer-shortcuts" }, h("summary", {}, "Composer shortcuts"), h("div", { class: "composer-shortcuts-body" }));

	let helpOrigin: HTMLElement | undefined;

	function openComposerHelp(origin: HTMLElement): void {
		helpOrigin = origin;
		const mode = getMode();
		composerHelp.querySelector(".composer-shortcuts-body")!.replaceChildren(h("p", {}, mode), h("ul", {},
			h("li", {}, "The send arrow and Enter use the selected delivery. Click the down arrow to change it without sending. Shift+Enter adds a newline."),
			h("li", {}, "Choose Queue new task when idle or working to queue just this draft without changing the session default. Escape cancels the one-time choice while the menu is open."),
			h("li", {}, "Send while working sets delivery for this session. The initial choice follows ompPilot.sendWhileBusy (Steer current turn by default)."),
			h("li", {}, "Queued tasks expand snippets and capture editor context when you queue. Other commands become task instructions instead of running immediately."),
			h("li", {}, "In either mode, press Alt+Enter / Option+Return or Ctrl/Command+Shift+Enter in the composer to queue once without changing the session delivery. Tasks accept text, images, and other file attachments, alone or together."),
			h("li", {}, "Completion: arrows navigate; Tab (including Shift+Tab) or Enter without Shift accepts."),
			h("li", {}, "Type @ or use the Add context paperclip for suggestions. Choose @File… to search for a file. Click a file pill to replace it, or × to remove it. @Active File includes the current editor’s text when you send."),
			h("li", {}, "Escape closes an open menu, completion list, or delivery chooser without interrupting the agent. Use Stop current turn to request interruption."),
			h("li", {}, "With completion closed, composing Enter does not send or queue. Normal Tab advances focus; unmodified Shift+Tab cycles an available permission mode in a running session."),
			h("li", {}, "Up/Down recall prompt history at line boundaries. Follow-up runs when the agent would otherwise stop, not automatically after interruption or connection loss.")),
			h("button", { onclick: () => {
				composerHelp.open = false; composerHelp.classList.add("hidden");
				const disclosure = getSessionMenu();
				if (disclosure instanceof HTMLDetailsElement) {
					disclosure.open = true;
					requestAnimationFrame(() => [...disclosure.querySelectorAll<VscodeButton>("vscode-button")].find(button => button.textContent?.startsWith("Help"))?.focus());
				} else helpOrigin?.focus();
			} }, "Close help"));
		composerHelp.classList.remove("hidden"); composerHelp.open = true;
		composerHelp.querySelector("summary")!.focus();
	}

	return { description: shortcutDescription, el: composerHelp, open: openComposerHelp };
}
