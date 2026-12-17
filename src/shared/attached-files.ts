// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as path from "node:path";
import type { FileAttachment } from "./webview";

/** A bounded basename for workspace-host storage. Keep the extension for OMP's read tool. */
export function attachmentBasename(name: string): string {
	return name.replace(/[^\w.@+-]+/g, "_").slice(-120) || "attachment";
}

function fileSize(bytes?: number): string {
	if (bytes === undefined) return "";
	return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Chat and queued tasks give OMP readable paths, never base64 document contents. */
export function attachedFilesPrompt<T extends Pick<FileAttachment, "name" | "mimeType" | "size">>(files: readonly T[], resolve: (file: T) => string): string {
	const lines = ["Attached files (read them with your read tool):"];
	for (const file of files) {
		const location = resolve(file);
		const info = [file.name !== path.basename(location) ? file.name : "", file.mimeType, fileSize(file.size)].filter(Boolean).join(", ");
		lines.push(`- ${location}${info ? ` (${info})` : ""}`);
	}
	return lines.join("\n");
}
