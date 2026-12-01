// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { WEBVIEW_LIMITS } from "../shared/webview-message";

/** Correlates bounded path-resolution batches, including out-of-order replies. */
export class PathResolution {
	readonly cache = new Map<string, string | null>();
	private readonly waiting = new Map<number, string[]>();
	private readonly pending = new Set<string>();
	private sequence = 0;

	request(paths: Iterable<string>): Array<{ reqId: number; candidates: string[] }> {
		const candidates = [...new Set(paths)].filter(path => !this.cache.has(path) && !this.pending.has(path));
		const requests: Array<{ reqId: number; candidates: string[] }> = [];
		for (let start = 0; start < candidates.length; start += WEBVIEW_LIMITS.items) {
			const batch = candidates.slice(start, start + WEBVIEW_LIMITS.items);
			const reqId = ++this.sequence;
			this.waiting.set(reqId, batch);
			for (const candidate of batch) this.pending.add(candidate);
			requests.push({ reqId, candidates: batch });
		}
		return requests;
	}

	resolve(reqId: number, resolved: Record<string, string>): void {
		for (const candidate of this.waiting.get(reqId) ?? []) {
			this.cache.set(candidate, resolved[candidate] ?? null);
			this.pending.delete(candidate);
		}
		this.waiting.delete(reqId);
	}
}
