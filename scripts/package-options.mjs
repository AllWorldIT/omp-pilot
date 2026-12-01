// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export const changelogPath = "dist/CHANGELOG.md";
export const releaseNotesPath = "dist/release-notes.md";

export function vsceLinkOptions({ repository, vsce }) {
	const baseContentUrl = process.env.VSCE_BASE_CONTENT_URL ?? vsce?.baseContentUrl;
	const baseImagesUrl = process.env.VSCE_BASE_IMAGES_URL ?? vsce?.baseImagesUrl;
	if (Boolean(baseContentUrl) !== Boolean(baseImagesUrl)) {
		throw new Error("Set both VSCE_BASE_CONTENT_URL and VSCE_BASE_IMAGES_URL, or leave both unset");
	}
	if (baseContentUrl && baseImagesUrl) {
		for (const base of [baseContentUrl, baseImagesUrl]) {
			const url = new URL(base);
			if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
				throw new Error("VSCE listing bases must be HTTPS URLs without credentials, query strings or fragments");
			}
		}
		return { baseContentUrl, baseImagesUrl };
	}
	return repository ? {} : { rewriteRelativeLinks: false };
}
