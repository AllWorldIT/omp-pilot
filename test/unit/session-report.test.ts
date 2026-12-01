// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionMeta } from "../../src/shared/protocol";
import type { SessionInfo } from "../../src/shared/server-protocol";
import { HOST_CRASHED } from "../../src/shared/health";
import { agentState } from "../../src/shared/session-report";

const meta = (status: SessionMeta["status"]): SessionMeta => ({ id: "s1", cwd: "/r", title: "t", status, pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 });
const queue = (q: Partial<SessionInfo["queue"]> = {}): SessionInfo["queue"] => ({ pending: 0, running: 0, done: 0, total: 0, autoRun: false, ...q });

test("agentState: active, waiting, scheduled and interrupted sessions", () => {
	assert.equal(agentState({ meta: meta("waiting"), queue: queue() }), "needs_input");
	assert.equal(agentState({ meta: meta("idle"), queue: queue() }), "idle");
	// The queue continues on its own: not done yet.
	assert.equal(agentState({ meta: meta("idle"), queue: queue({ pending: 2, autoRun: true }) }), "working");
	// Pending tasks with auto-run off and no schedule wait for a person: settled.
	assert.equal(agentState({ meta: meta("idle"), queue: queue({ pending: 1 }) }), "idle");
	assert.equal(agentState({ meta: meta("idle"), queue: queue({ pending: 1, startAt: 5 }) }, 10), "queued");
	// A start time still ahead: nothing happens until then.
	assert.equal(agentState({ meta: meta("idle"), queue: queue({ pending: 1, startAt: 50 }) }, 10), "scheduled");
	assert.equal(agentState({ meta: meta("stopped"), queue: queue({ pending: 1, startAt: 50 }) }, 10), "scheduled");
	assert.equal(agentState({ meta: meta("stopped"), queue: queue({ pending: 1, autoRun: true }) }), "queued");
	assert.equal(agentState({ meta: meta("stopped"), queue: queue({ pending: 1 }) }), "stopped");
	assert.equal(agentState({ meta: meta("idle"), queue: queue({ pending: 1, autoRun: true }), waiting: { position: 1 } }), "queued");
	// A crash or reboot cut work short: blocked until someone restarts it.
	assert.equal(agentState({ meta: meta("stopped"), queue: queue({ pending: 2, interrupted: 1 }) }), "interrupted");
	assert.equal(agentState({ meta: meta("idle"), queue: queue({ pending: 1, interrupted: 1 }) }), "interrupted");
	assert.equal(agentState({ meta: { ...meta("stopped"), exitReason: HOST_CRASHED }, queue: queue() }), "interrupted");
	// A start time set after the interruption is a person's decision: it is scheduled (the server starts it then).
	assert.equal(agentState({ meta: meta("stopped"), queue: queue({ pending: 1, interrupted: 1, startAt: 50 }) }, 10), "scheduled");
	assert.equal(agentState({ meta: { ...meta("stopped"), exitReason: HOST_CRASHED }, queue: queue({ pending: 1, startAt: 50 }) }, 10), "scheduled");
});

