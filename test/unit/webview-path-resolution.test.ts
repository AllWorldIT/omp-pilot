// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFromWebview, WEBVIEW_LIMITS } from "../../src/shared/webview-message";
import { PathResolution } from "../../src/webview/path-resolution";

test("257 distinct path references produce accepted bounded requests without losing candidates", () => {
	const paths = new PathResolution();
	const candidates = Array.from({ length: WEBVIEW_LIMITS.items + 1 }, (_, index) => `src/file-${index}.ts`);
	const requests = paths.request(candidates);
	assert.deepEqual(requests.map(request => request.candidates.length), [256, 1]);
	assert.deepEqual(requests.flatMap(request => request.candidates), candidates);
	for (const request of requests) assert.ok(parseFromWebview({ type: "resolvePaths", ...request }));
});

test("out-of-order path replies preserve outstanding requests and cache misses independently", () => {
	const paths = new PathResolution();
	const candidates = Array.from({ length: WEBVIEW_LIMITS.items + 1 }, (_, index) => `src/file-${index}.ts`);
	const [first, second] = paths.request(candidates);
	paths.resolve(second.reqId, { [candidates[256]]: "/workspace/final.ts" });
	assert.equal(paths.cache.get(candidates[256]), "/workspace/final.ts");
	assert.deepEqual(paths.request(candidates), []);
	paths.resolve(first.reqId, { [candidates[0]]: "/workspace/first.ts" });
	assert.equal(paths.cache.get(candidates[0]), "/workspace/first.ts");
	assert.equal(paths.cache.get(candidates[1]), null);
	assert.equal(paths.cache.size, 257);
	assert.deepEqual(paths.request(candidates), []);
});
