// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h } from "../dom";

/** The caller supplies inline bytes or a source the user explicitly consented to load. */
export function zoomImage(src: string, alt: string, imageClass?: string): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "image-zoom";
	button.setAttribute("aria-label", `Zoom image: ${alt.trim() || "Image"}`);
	button.setAttribute("aria-haspopup", "dialog");
	button.append(h("img", { class: imageClass, alt, referrerpolicy: "no-referrer", src }));
	return button;
}

export function showImagePreview(opener: HTMLButtonElement): void {
	const image = opener.querySelector("img")!;
	const close = document.createElement("button");
	close.type = "button";
	close.autofocus = true;
	close.className = "lightbox-close";
	close.textContent = "Close image preview";
	const dialog = h("dialog", {
		class: "lightbox", title: "Click to close", "aria-label": `Image preview: ${image.alt.trim() || "Image"}`,
	}, close, h("img", { alt: image.alt, referrerpolicy: "no-referrer", src: image.src }));
	dialog.addEventListener("keydown", event => {
		// With one Tab stop, keep traversal on Close rather than entering browser chrome.
		if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) event.preventDefault();
		// Keep application shortcuts out without canceling native Escape behavior.
		event.stopPropagation();
	});
	const dismiss = () => {
		dialog.close();
		dialog.remove();
		opener.focus({ preventScroll: true });
		if (document.activeElement !== opener) document.querySelector<HTMLElement>('.transcript[aria-label="Conversation"]')?.focus({ preventScroll: true });
	};
	dialog.addEventListener("cancel", event => {
		event.preventDefault();
		dismiss();
	});
	// Keep the existing pointer dismissal on the image and backdrop as well as the close button.
	dialog.addEventListener("click", dismiss);
	document.body.append(dialog);
	dialog.showModal();
}
