// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import "./webview-shim";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeSubagentFrame, subagentStatus } from "../../src/webview/subagent-lifecycle";

function fixture() {
	let agent: Record<string, unknown> = {};
	return {
		update(payload: Record<string, unknown>, lifecycle = false): Record<string, unknown> {
			agent = mergeSubagentFrame(agent, payload, lifecycle);
			return agent;
		},
	};
}

test("lifecycle start and progress observed without a start both report a running subagent", () => {
	assert.equal(subagentStatus(fixture().update({ id: "worker", status: "started" }, true)), "running");
	assert.equal(subagentStatus(fixture().update({ progress: { id: "worker", status: "running" } })), "running");
});

for (const terminal of ["completed", "failed", "aborted"]) {
	test(`${terminal} lifecycle marks a running subagent terminal`, () => {
		const { update } = fixture();
		update({ id: "worker", status: "started" }, true);
		assert.equal(subagentStatus(update({ id: "worker", status: terminal }, true)), terminal);
	});

	test(`${terminal} progress marks a running subagent terminal`, () => {
		const { update } = fixture();
		update({ id: "worker", status: "started" }, true);
		assert.equal(subagentStatus(update({ progress: { id: "worker", status: terminal } })), terminal);
	});

	test(`stale running progress cannot resurrect a ${terminal} subagent`, () => {
		const { update } = fixture();
		update({ id: "worker", status: "started" }, true);
		update({ id: "worker", status: terminal }, true);
		for (const status of ["running", "started"]) {
			const agent = update({ progress: { id: "worker", status, toolCount: 4 } });
			assert.equal(subagentStatus(agent), terminal);
		}
	});

	test(`an explicit started lifecycle restarts a ${terminal} subagent`, () => {
		const { update } = fixture();
		update({ id: "worker", status: "started" }, true);
		update({ progress: { id: "worker", status: terminal } });
		const agent = update({ id: "worker", status: "started" }, true);
		assert.equal(subagentStatus(agent), "running");
		assert.equal(subagentStatus(update({ progress: { id: "worker", status: "running", toolCount: 1 } })), "running");
		assert.equal(subagentStatus(update({ progress: { id: "worker", status: terminal } })), terminal);
	});
}
