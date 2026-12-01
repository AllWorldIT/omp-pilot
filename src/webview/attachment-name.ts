// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

/** Portable upload/display basename; never changes a path-backed attachment's source path. */
export function attachmentName(name: string): string {
	const portable = name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_").slice(0, 255).replace(/[. ]+$/, "");
	return portable || "attachment";
}
