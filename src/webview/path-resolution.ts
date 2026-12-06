// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { WEBVIEW_LIMITS } from "../shared/webview-message";

/** Resolve a tool's reported target before routing an explicit file action. */
export function resolveToolPath(file: string, cwd: string, home: string): string {
	if (file.startsWith("/") || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(file)) return file;
	if (file.startsWith("~/")) return `${home}/${file.slice(2)}`;
	return `${cwd}/${file.replace(/^\.\//, "")}`;
}

/** Correlates bounded path-resolution batches, including out-of-order replies. */
export class PathResolution {
	readonly cache = new Map<string, string | null>();
	private readonly waiting = new Map<number, string[]>();
	private readonly pending = new Set<string>();
	private sequence = 0;

	request(paths: Iterable<string>, retryMissing = false): Array<{ reqId: number; candidates: string[] }> {
		const candidates = [...new Set(paths)].filter(path => !this.pending.has(path) &&
			(!this.cache.has(path) || (retryMissing && this.cache.get(path) === null)));
		const requests: Array<{ reqId: number; candidates: string[] }> = [];
		for (let start = 0; start < candidates.length; start += WEBVIEW_LIMITS.items) {
			const batch = candidates.slice(start, start + WEBVIEW_LIMITS.items);
			const reqId = ++this.sequence;
			this.waiting.set(reqId, batch);
			for (const candidate of batch) {
				this.cache.delete(candidate);
				this.pending.add(candidate);
			}
			requests.push({ reqId, candidates: batch });
		}
		return requests;
	}

	resolve(reqId: number, resolved: Record<string, string>): readonly string[] | undefined {
		const batch = this.waiting.get(reqId);
		if (!batch) return;
		for (const candidate of batch) {
			this.cache.set(candidate, Object.hasOwn(resolved, candidate) ? resolved[candidate] : null);
			this.pending.delete(candidate);
		}
		this.waiting.delete(reqId);
		return batch;
	}

	reset(): void {
		this.cache.clear();
		this.waiting.clear();
		this.pending.clear();
	}
}
