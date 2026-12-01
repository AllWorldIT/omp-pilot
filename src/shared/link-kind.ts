// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export type LinkKind = "path" | "web" | "file" | "native";
const READ_SCHEMES: Readonly<Record<string, true>> = { agent: true, artifact: true, attachment: true, cfg: true, conflict: true, history: true, issue: true, local: true, mcp: true, memory: true, mr: true, omp: true, pr: true, proc: true, rule: true, security: true, skill: true, ssh: true, vault: true };

/** Browser-safe allowlist: executable devices and application URIs are never dispatchable. */
export function supportedLinkKind(url: unknown): LinkKind | undefined {
	if (typeof url !== "string" || !url || url.length > 8192 || url.trim() !== url || /[\x00-\x1f\x7f]/.test(url)) return;
	try { decodeURIComponent(url); } catch { return; }
	if (/^[A-Za-z]:[\\/]/.test(url)) return "path";
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
	if (!scheme) {
		// Encoded scheme delimiters must never become a different dispatch route downstream.
		if (/^[^/\\]*%3a/i.test(url)) return;
		return "path";
	}
	if (scheme === "http" || scheme === "https") {
		try {
			const parsed = new URL(url);
			return parsed.hostname && !parsed.username && !parsed.password ? "web" : undefined;
		} catch { return; }
	}
	if (scheme === "file") {
		try {
			const parsed = new URL(url);
			return parsed.pathname && !parsed.search && !parsed.username && !parsed.password ? "file" : undefined;
		} catch { return; }
	}
	return Object.hasOwn(READ_SCHEMES, scheme) && url.toLowerCase().startsWith(`${scheme}://`) ? "native" : undefined;
}
