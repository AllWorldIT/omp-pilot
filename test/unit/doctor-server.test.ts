// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReport } from "../../src/ext/doctor-report";
import { type ServerFacts, parseMachineStatus, serverChecks } from "../../src/ext/doctor-server";
import { reportCommands } from "../../src/ext/views/doctor-page";
import type { MachineStatus } from "../../src/shared/server-status";

const NOW = Date.UTC(2026, 10, 8);

function status(over: Partial<MachineStatus> = {}): MachineStatus {
	return {
		ok: true,
		problems: [],
		home: "/home/u/.omp/pilot",
		server: { running: true, pid: 77, version: "0.6.0", startedAt: NOW - 3 * 3_600_000, socket: "/home/u/.omp/pilot/server.sock" },
		service: { kind: "systemd", installed: true, file: "/home/u/.config/systemd/user/omp-pilot.service", home: "/home/u/.omp/pilot", servesThisHome: true, node: "/usr/bin/node", nodeExists: true, script: "/home/u/.omp/pilot/runtime/server.js", scriptExists: true },
		omp: { path: "/home/u/.bun/bin/omp", extraArgs: [], defaultModel: "anthropic/claude-sonnet-4" },
		sessions: { total: 2, archived: 0, byState: { idle: 2 } },
		tasks: { pending: 0, running: 0 },
		scheduler: { maxConcurrent: 2, running: 0, waiting: 0, scheduled: 0, server: true },
		...over,
	};
}

function facts(s?: MachineStatus, error?: string): ServerFacts {
	return { status: s, error, extensionVersion: "0.6.0", now: NOW };
}

const levels = (f: ServerFacts) => serverChecks(f).map(c => c.level);
const commands = (f: ServerFacts) => serverChecks(f).flatMap(c => (c.fixes ?? []).map(x => x.command));

test("serverChecks: healthy machine has no warnings or errors", () => {
	const checks = serverChecks(facts(status()));
	assert.ok(checks.every(c => c.level === "ok" || c.level === "info"));
	assert.ok(!commands(facts(status())).some(c => c === "ompPilot.server.start" || c === "ompPilot.server.install" || c === "ompPilot.server.restart"));
});

test("serverChecks: no status at all offers local status and Output", () => {
	const checks = serverChecks(facts(undefined, "boom"));
	assert.deepEqual(checks.map(c => c.level), ["warn"]);
	assert.deepEqual(checks[0].fixes?.map(f => f.command), ["ompPilot.server.statusInTerminal", "ompPilot.showOutput"]);
});

test("serverChecks: server not running warns with Start server", () => {
	const s = status({ ok: false, problems: ["the server is not running"], server: { running: false }, scheduler: { maxConcurrent: 0, running: 0, waiting: 0, scheduled: 0, server: false } });
	const first = serverChecks(facts(s))[0];
	assert.equal(first.level, "warn");
	assert.equal(first.fixes?.[0].command, "ompPilot.server.start");
	assert.ok(first.fixes?.some(f => f.command === "ompPilot.server.statusInTerminal"));
	// The problem list is repeated (info) with the terminal fix.
	const last = serverChecks(facts(s)).at(-1);
	assert.equal(last?.level, "info");
	assert.deepEqual(last?.fixes?.map(f => f.command), ["ompPilot.server.statusInTerminal"]);
});

test("serverChecks: a server older than the extension offers Restart", () => {
	const first = serverChecks({ ...facts(status({ server: { running: true, pid: 1, version: "0.5.9", startedAt: NOW } })) })[0];
	assert.equal(first.level, "warn");
	assert.equal(first.fixes?.[0].command, "ompPilot.server.restart");
	const newer = serverChecks(facts(status({ server: { running: true, pid: 1, version: "0.7.0", startedAt: NOW } })))[0];
	assert.equal(newer.level, "ok");
});

test("serverChecks: login service states", () => {
	const service = (svc: Partial<MachineStatus["service"]>) => serverChecks(facts(status({ service: { kind: "systemd", installed: false, ...svc } })))[1];
	const missing = service({});
	assert.equal(missing.level, "info");
	assert.deepEqual(missing.fixes?.map(f => f.command), ["ompPilot.server.install"]);
	assert.match(missing.detail ?? "", /explicit|opt.in/i);
	const broken = service({ installed: true, servesThisHome: true, node: "/gone/node", nodeExists: false, script: "/s.js", scriptExists: true });
	assert.equal(broken.level, "error");
	assert.equal(broken.fixes?.[0].command, "ompPilot.server.install");
	assert.equal(service({ installed: true, servesThisHome: false, home: "/other" }).level, "info");
	const none = serverChecks(facts(status({ service: { kind: null, installed: false } })))[1];
	assert.equal(none.level, "info");
	assert.equal(none.fixes, undefined);
});

test("serverChecks: omp missing and launch errors are errors with fixes", () => {
	const noOmp = serverChecks(facts(status({ omp: { extraArgs: [], error: "omp is not on PATH" } })));
	const err = noOmp.find(c => c.level === "error");
	assert.deepEqual(err?.fixes?.map(f => f.command), ["ompPilot.setOmpPath", "ompPilot.installOmp"]);
	const launch = serverChecks(facts(status({ omp: { path: "/omp", extraArgs: [], launchError: "spawn EACCES" } })));
	assert.deepEqual(launch.filter(c => c.level === "error").flatMap(c => c.fixes?.map(f => f.command) ?? []), ["ompPilot.showOutput", "ompPilot.server.statusInTerminal"]);
});

test("serverChecks: scheduler paused with work waiting warns", () => {
	const paused = status({ scheduler: { maxConcurrent: 1, paused: true, running: 0, waiting: 2, scheduled: 0, server: true } });
	assert.ok(levels(facts(paused)).includes("warn"));
	const idle = status({ scheduler: { maxConcurrent: 1, paused: true, running: 0, waiting: 0, scheduled: 0, server: true } });
	assert.ok(!levels(facts(idle)).includes("warn"));
});


test("parseMachineStatus: accepts local status JSON without companion fields, rejects anything else", () => {
	assert.ok(parseMachineStatus(JSON.stringify(status())));
	assert.equal(parseMachineStatus("not json"), undefined);
	assert.equal(parseMachineStatus(JSON.stringify({ ok: true })), undefined);
});

test("buildReport: server section and its fix commands", () => {
	const report = buildReport(
		{
			now: NOW,
			extensionVersion: "0.6.0",
			vscodeVersion: "1.100.0",
			nodeVersion: "22.0.0",
			platform: "linux",
			arch: "x64",
			osRelease: "6",
			omp: { resolved: "/omp", exists: true, version: "1.0.0" },
			stateDir: "/s",
			writable: true,
			socket: { platform: "linux", sessionsRoot: "/s", tmpdir: "/tmp" },
			sessions: [],
			cleanupDays: 14,
			server: facts(status({ server: { running: false } })),
		},
		(...p) => p.join("/"),
	);
	assert.ok(report.sections.some(s => s.title === "omp-pilot server"));
	assert.ok(reportCommands(report).includes("ompPilot.server.start"));
});
