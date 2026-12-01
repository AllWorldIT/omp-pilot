// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// A session host running in a linked git worktree: the first prompt arrives as a bare `rpc` frame
// (how worktree/best-of-N sessions get their task before any chat connects), the agent's edits
// land in the worktree only, and the git helpers see them as the branch's changes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { changedSince, diffBase, findProject, headOf } from "../../src/ext/worktree-git";
import { sendToHost } from "../../src/shared/launch";
import { processIsGone, stopWorktreeSessions } from "../../src/ext/worktree-safety";
import { claimLock, releaseLock } from "../../src/shared/process-lock";
import { reserveWorktreeCleanup, withWorktreeLaunch } from "../../src/shared/worktree-lock";
import { Host, isRecord, textOf, until } from "./harness";

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

function sh(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("worktree session: first prompt via a bare rpc frame; edits stay on the worktree branch", async t => {
	const h = new Host(`wt${process.pid}`);
	t.after(() => h.dispose());
	// The sandbox's working folder becomes a linked worktree of a fresh repository next to it.
	const main = path.join(h.root, "main");
	fs.mkdirSync(main);
	sh(main, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(main, "readme.md"), "hi\n");
	sh(main, "add", "-A");
	sh(main, "commit", "-q", "-m", "init");
	fs.rmSync(h.cwd, { recursive: true, force: true });
	sh(main, "worktree", "add", "-q", "--no-track", "-b", "omp/smoke", h.cwd, "main");
	const baseCommit = sh(main, "rev-parse", "main");
	await h.start();
	// Socket availability precedes OMP startup and its native-policy acknowledgement.
	await until(() => h.meta().permissionState?.status === "ready", "the acknowledged worktree session policy");

	assert.equal(await sendToHost(h.meta(), { t: "rpc", cmd: { type: "prompt", message: "write notes/todo.txt from the worktree" } }), true);
	assert.equal(h.meta().permissionMode, "auto", "native default permits this fixture's write without an approval client");
	await until(() => fs.existsSync(path.join(h.cwd, "notes", "todo.txt")), "the agent's file in the worktree");
	assert.equal(fs.existsSync(path.join(main, "notes")), false, "main checkout untouched");

	const { snapshot } = await h.connect();
	const user = snapshot.messages.find(m => isRecord(m) && m.role === "user");
	assert.equal(textOf(user), "write notes/todo.txt from the worktree");
	assert.equal(snapshot.meta.cwd, h.cwd);

	const project = findProject(snapshot.meta.cwd);
	assert.equal(project.root, main, "groups under the main repository");
	assert.equal(project.worktree?.root, h.cwd);
	assert.equal(project.worktree && headOf(project.worktree.gitDir), "omp/smoke");
	const rev = await diffBase(h.cwd, { base: "main", baseCommit });
	assert.deepEqual(await changedSince(h.cwd, rev), [{ status: "?", path: "notes/todo.txt" }]);
});

test("worktree cleanup waits for host and OMP death and preserves the user branch", { skip: process.platform === "win32" }, async t => {
	const h = new Host(`wtstop${process.pid}`);
	t.after(() => h.dispose());
	const main = path.join(h.root, "main");
	fs.mkdirSync(main);
	sh(main, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(main, "a.txt"), ["initial", ""].join("\n"));
	sh(main, "add", "-A");
	sh(main, "commit", "-q", "-m", "initial");
	fs.rmSync(h.cwd, { recursive: true, force: true });
	sh(main, "worktree", "add", "-q", "-b", "user-topic", h.cwd, "main");
	await h.start();
	const initial = h.meta();
	await stopWorktreeSessions({ all: () => [h.meta()], refresh: () => {}, stop: meta => sendToHost(meta, { t: "stop" }) }, h.cwd);
	assert.equal(processIsGone(initial.pid), true);
	assert.ok(initial.ompPid);
	assert.equal(processIsGone(initial.ompPid), true);
	assert.equal(fs.existsSync(h.cwd), true, "shutdown does not delete the tree");
	sh(main, "worktree", "remove", h.cwd);
	assert.equal(sh(main, "rev-parse", "--verify", "refs/heads/user-topic"), sh(main, "rev-parse", "main"), "tree removal does not implicitly delete an adopted branch");
});

test("concurrent sessions in distinct worktrees and a shared cwd all become ready without weakening cleanup", { skip: process.platform === "win32" }, async t => {
	const first = new Host(`wtparallel1${process.pid}`);
	const contention = path.join(first.root, "coordination-attempts");
	const preload = path.join(first.root, "observe-coordination.mjs");
	fs.mkdirSync(contention);
	// Observe the real consumer's failed exclusive create, not a sleep racing host startup.
	fs.writeFileSync(preload, [
		'import fs from "node:fs";',
		'import path from "node:path";',
		'const open = fs.openSync;',
		'fs.openSync = function(file, ...args) {',
		'  try { return open.call(this, file, ...args); } catch (error) {',
		`    if (path.basename(String(file)) === "coordination.lock" && error.code === "EEXIST") fs.writeFileSync(path.join(${JSON.stringify(contention)}, String(process.pid)), "attempted");`,
		'    throw error;',
		'  }',
		'};',
		"",
	].join("\n"));
	const observe = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(preload)}` };
	const second = new Host(`wtparallel2${process.pid}`, observe, first.home);
	const shared = new Host(`wtparallel3${process.pid}`, observe, first.home);
	t.after(async () => { await shared.dispose(); await second.dispose(); await first.dispose(); });
	const main = path.join(first.root, "main");
	fs.mkdirSync(main);
	sh(main, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(main, "a.txt"), ["initial", ""].join("\n"));
	sh(main, "add", "-A");
	sh(main, "commit", "-q", "-m", "initial");
	for (const [index, host] of [first, second].entries()) {
		fs.rmSync(host.cwd, { recursive: true, force: true });
		sh(main, "worktree", "add", "-q", "-b", `omp/parallel-${index}`, host.cwd, "main");
	}
	const previousLaunchHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = first.home;
	const coordination = path.join(first.home, "worktree-cleanup", "coordination.lock");
	fs.mkdirSync(path.dirname(coordination), { recursive: true });
	assert.equal(claimLock(coordination), true);
	let launched: Promise<void[]>;
	try {
		launched = Promise.all([first.start(), second.start(), shared.start(["--cwd", first.cwd])]);
		// Retain rejection handling even if waiting for the contention observation fails.
		void launched.catch(() => {});
		await until(() => fs.readdirSync(contention).length > 0, "a host contending with the launch coordinator");
	} finally {
		releaseLock(coordination);
		if (previousLaunchHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousLaunchHome;
	}
	await launched;
	for (const host of [first, second, shared]) await until(() => host.meta().permissionState?.status === "ready", "concurrent worktree policy readiness");
	assert.equal(shared.meta().cwd, first.cwd);
	assert.equal(new Set([first.meta().pid, second.meta().pid, shared.meta().pid]).size, 3);
	assert.equal(new Set([first.meta().ompPid, second.meta().ompPid, shared.meta().ompPid]).size, 3);
	const firstPid = first.meta().pid;
	// Direct launches let the test await refusal rather than relying on a disk diagnostic.
	const refusals = await Promise.all([first.spawnLauncher([], false), first.spawnLauncher([], false)]);
	assert.deepEqual(refusals, [0, 0]);
	assert.equal(first.meta().pid, firstPid);
	assert.equal(first.fakeEntries().filter(entry => entry.kind === "argv").length, 1, "only one OMP writer owns the session");
	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = first.home;
	try {
		const release = reserveWorktreeCleanup(first.cwd);
		try {
			assert.throws(() => withWorktreeLaunch(first.cwd, () => assert.fail("protected checkout launch")), /cleanup is in progress/);
			assert.equal(withWorktreeLaunch(second.cwd, () => "unrelated launch"), "unrelated launch");
			await assert.rejects(stopWorktreeSessions({ all: () => [first.meta(), shared.meta()], refresh: () => {}, stop: async () => false }, first.cwd, 0), /still alive/);
			assert.equal(fs.existsSync(first.cwd), true, "live hosts keep the protected checkout");
			assert.equal(processIsGone(first.meta().pid), false);
			assert.equal(processIsGone(shared.meta().pid), false);
		} finally { release(); }
	} finally {
		if (previousHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousHome;
	}
});
