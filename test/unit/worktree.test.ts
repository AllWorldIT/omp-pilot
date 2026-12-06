// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Worktree sessions: naming, worktree → main repository mapping and the git operations behind the
// worktree commands, against real throwaway git repositories.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net, { createServer, type Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import { after, before, test } from "node:test";
import { assertSessionRemovalSafe } from "../../src/shared/session-removal";
import {
	type ProjectInfo,
	aheadCount,
	changedSince,
	conflictedFiles,
	createWorktree,
	currentBranch,
	diffBase,
	findProject,
	firstFree,
	headOf,
	isDirty,
	linkedWorktreeAt,
	mainRepoRoot,
	parseNameStatus,
	readMergeTarget,
	readWorktreeInfo,
	resolveBase,
	slugify,
	taskTitle,
	worktreesDir,
	writeWorktreeInfo,
	worktreeIdentityProblem,
	worktreeOwnershipProblem,
	checkoutIdentity,
	checkoutIdentityProblem,
} from "../../src/ext/worktree-git";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type HostToClient, type SessionMeta, sessionDir } from "../../src/shared/protocol";
import { processIsGone, sessionProcessGone, sessionUsesWorktree, stopWorktreeSessions } from "../../src/ext/worktree-safety";
import { processStamp } from "../../src/shared/process-lock";
import { claimTerminalHandoff, type LaunchOptions, launchHost, releaseTerminalHandoff } from "../../src/shared/launch";
import { reserveWorktreeCleanup, withWorktreeLaunch } from "../../src/shared/worktree-lock";

let tmp = "";
let n = 0;

before(() => {
	// .native: Windows expands 8.3 short names (RUNNER~1), as git and the code under test report paths.
	tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "omp-worktree-test-"));
	// Isolate from the user's git config and identity; keep the extension state in the temp dir.
	const globalConfig = path.join(tmp, "gitconfig");
	fs.writeFileSync(globalConfig, "");
	Object.assign(process.env, {
		GIT_CONFIG_GLOBAL: globalConfig,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
		OMP_PILOT_HOME: path.join(tmp, "state"),
	});
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function sh(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Fresh repository `<tmp>/<n>/<name>` on branch main with one commit (a.txt, sub/b.txt). */
function repo(name = "app"): string {
	const dir = path.join(tmp, String(++n), name);
	fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
	sh(dir, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
	fs.writeFileSync(path.join(dir, "sub", "b.txt"), "bee\n");
	sh(dir, "add", "-A");
	sh(dir, "commit", "-q", "-m", "init");
	return dir;
}

function commit(dir: string, file: string, content: string, message = `edit ${file}`): void {
	fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
	fs.writeFileSync(path.join(dir, file), content);
	sh(dir, "add", "-A");
	sh(dir, "commit", "-q", "-m", message);
}

// ---------- naming ----------

test("slugify: lowercase ASCII words, accents folded, punctuation collapsed", () => {
	assert.equal(slugify("Fix the Login bug!"), "fix-the-login-bug");
	assert.equal(slugify("  Café  déjà-vu: ÜBER  "), "cafe-deja-vu-uber");
	assert.equal(slugify("refactor src/ext/panel.ts (part 2)"), "refactor-src-ext-panel-ts-part-2");
});

test("slugify: cuts at a word boundary, falls back to 'task'", () => {
	const slug = slugify("add retries with exponential backoff to the upload client and tests");
	assert.ok(slug.length <= 40, slug);
	assert.equal(slug, "add-retries-with-exponential-backoff-to");
	assert.equal(slugify("a".repeat(60)), "a".repeat(40));
	assert.equal(slugify("!!! ???"), "task");
	assert.equal(slugify("日本語のタスク"), "task");
	assert.equal(slugify("one two three", 7), "one-two");
});

test("slugify: result is a valid git branch name", () => {
	for (const text of ["x..y", "@{lock}", "end.lock", "-leading", "a//b", "~^:?*[\\"]) {
		const branch = `omp/${slugify(text)}`;
		assert.doesNotThrow(() => execFileSync("git", ["check-ref-format", "--branch", branch], { stdio: "ignore" }), branch);
	}
});

test("taskTitle: first line, whitespace collapsed, shortened with an ellipsis", () => {
	assert.equal(taskTitle("  Fix   it\nmore details"), "Fix it");
	const long = taskTitle("x".repeat(100), 20);
	assert.equal(long.length, 20);
	assert.ok(long.endsWith("…"));
});

test("firstFree: suffixes -2, -3 … until free", () => {
	assert.equal(firstFree("a", () => false), "a");
	const taken: Record<string, true> = { a: true, "a-2": true };
	assert.equal(firstFree("a", s => taken[s] === true), "a-3");
	assert.throws(() => firstFree("a", () => true, 3));
});

test("worktreesDir: sibling <repo>.worktrees, else under the state dir when the parent is read-only", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
	const parent = path.join(tmp, String(++n));
	const root = path.join(parent, "proj");
	fs.mkdirSync(root, { recursive: true });
	assert.equal(worktreesDir(root), path.join(parent, "proj.worktrees"));
	fs.chmodSync(parent, 0o555);
	try {
		const fallback = worktreesDir(root);
		assert.ok(fallback.startsWith(path.join(tmp, "state", "worktrees", "proj-")), fallback);
		assert.equal(worktreesDir(root), fallback, "stable per repository");
	} finally {
		fs.chmodSync(parent, 0o755);
	}
});

// ---------- creating worktrees ----------

test("createWorktree: sibling folder, omp/<slug> branch from the current branch", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "fix-login" });
	assert.equal(wt.mainRoot, main);
	assert.equal(wt.worktree, path.join(path.dirname(main), "app.worktrees", "fix-login"));
	assert.equal(wt.cwd, wt.worktree);
	assert.equal(wt.branch, "omp/fix-login");
	assert.equal(wt.base, "main");
	assert.equal(wt.baseCommit, sh(main, "rev-parse", "main"));
	assert.equal(sh(wt.worktree, "rev-parse", "--abbrev-ref", "HEAD"), "omp/fix-login");
	assert.equal(fs.readFileSync(path.join(wt.worktree, "a.txt"), "utf8"), "one\n");
	assert.equal(await currentBranch(main), "main", "main checkout untouched");
	assert.throws(() => sh(main, "config", "--get", "branch.omp/fix-login.remote"), "no upstream tracking");
});

test("createWorktree: existing branch or folder gets a numeric suffix", async () => {
	const main = repo();
	const first = await createWorktree({ from: main, slug: "task" });
	const second = await createWorktree({ from: main, slug: "task" });
	assert.equal(second.branch, "omp/task-2");
	assert.equal(second.worktree, path.join(path.dirname(first.worktree), "task-2"));
	// A leftover folder without a branch, and a branch without a folder, are both avoided.
	fs.mkdirSync(path.join(path.dirname(first.worktree), "task-3"));
	sh(main, "branch", "omp/task-4");
	const fifth = await createWorktree({ from: main, slug: "task" });
	assert.equal(fifth.branch, "omp/task-5");
});

test("createWorktree: from a subfolder or from another worktree keeps the relative folder and the main repo", async () => {
	const main = repo();
	const wt = await createWorktree({ from: path.join(main, "sub"), slug: "sub-task" });
	assert.equal(wt.cwd, path.join(wt.worktree, "sub"));
	assert.equal(wt.mainRoot, main);
	commit(wt.worktree, "sub/c.txt", "see\n");
	const nested = await createWorktree({ from: path.join(wt.worktree, "sub"), slug: "follow-up" });
	assert.equal(nested.mainRoot, main);
	assert.equal(path.dirname(nested.worktree), path.dirname(wt.worktree), "all worktrees live next to the main checkout");
	assert.equal(nested.base, "omp/sub-task", "defaults to the branch of the folder it was started from");
	assert.ok(fs.existsSync(path.join(nested.worktree, "sub", "c.txt")));
});

test("createWorktree: explicit base branch, tag or commit", async () => {
	const main = repo();
	const first = sh(main, "rev-parse", "HEAD");
	sh(main, "tag", "v1");
	commit(main, "a.txt", "two\n");
	const fromTag = await createWorktree({ from: main, slug: "t", base: "v1" });
	assert.equal(fromTag.base, "v1");
	assert.equal(fromTag.baseCommit, first);
	assert.equal(fs.readFileSync(path.join(fromTag.worktree, "a.txt"), "utf8"), "one\n");
	sh(main, "checkout", "-q", "--detach", first);
	const detached = await resolveBase(main);
	assert.equal(detached.baseCommit, first);
	assert.equal(detached.base, first.slice(0, 12));
	await assert.rejects(createWorktree({ from: main, slug: "x", base: "no-such-branch" }), /Unknown base/);
});

test("createWorktree: refuses folders outside git and repositories without commits", async () => {
	const plain = path.join(tmp, String(++n), "plain");
	fs.mkdirSync(plain, { recursive: true });
	await assert.rejects(createWorktree({ from: plain, slug: "x" }), /not inside a git repository/);
	assert.equal(await mainRepoRoot(plain), undefined);
	const empty = path.join(tmp, String(++n), "empty");
	fs.mkdirSync(empty, { recursive: true });
	sh(empty, "init", "-q", "-b", "main");
	await assert.rejects(createWorktree({ from: empty, slug: "x" }), /no commits/);
});

// ---------- mapping ----------

test("findProject: worktrees map to the main repository, like git rev-parse --git-common-dir", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "map" });
	assert.deepEqual(findProject(main), { root: main, isRepo: true });
	assert.deepEqual(findProject(path.join(main, "sub")), { root: main, isRepo: true });
	const linked = findProject(path.join(wt.worktree, "sub"));
	assert.equal(linked.root, main);
	assert.equal(linked.isRepo, true);
	assert.equal(linked.worktree?.root, wt.worktree);
	assert.equal(linked.worktree && headOf(linked.worktree.gitDir), "omp/map");
	for (const dir of [main, path.join(main, "sub"), wt.worktree, path.join(wt.worktree, "sub")]) {
		assert.equal(await mainRepoRoot(dir), main, dir);
		assert.equal(findProject(dir).root, main, dir);
	}
	const plain = path.join(tmp, String(++n), "plain");
	fs.mkdirSync(plain, { recursive: true });
	assert.deepEqual(findProject(plain), { root: plain, isRepo: false });
});

test("findProject: a .git file without commondir (submodule) is its own project", () => {
	const dir = path.join(tmp, String(++n));
	const module = path.join(dir, "modules", "lib");
	const checkout = path.join(dir, "lib");
	fs.mkdirSync(module, { recursive: true });
	fs.mkdirSync(checkout);
	fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.relative(checkout, module)}\n`);
	assert.equal(linkedWorktreeAt(checkout), undefined);
	assert.deepEqual(findProject(checkout), { root: checkout, isRepo: true });
});

test("findProject: worktrees of a bare repository group under the bare directory", async () => {
	const source = repo();
	const bare = path.join(path.dirname(source), "bare.git");
	sh(path.dirname(source), "clone", "-q", "--bare", source, bare);
	const wt = await createWorktree({ from: bare, slug: "bare-task" });
	assert.equal(wt.mainRoot, bare);
	assert.equal(findProject(wt.worktree).root, bare);
	assert.equal(await mainRepoRoot(wt.worktree), bare);
});

test("headOf: branch name, or a short commit when detached", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "head" });
	const gitDir = findProject(wt.worktree).worktree?.gitDir ?? "";
	assert.equal(headOf(gitDir), "omp/head");
	sh(wt.worktree, "checkout", "-q", "--detach");
	assert.equal(headOf(gitDir), sh(main, "rev-parse", "HEAD").slice(0, 8));
	assert.equal(headOf(path.join(tmp, "missing")), undefined);
});

// ---------- comparing and merging ----------

test("parseNameStatus: plain, rename and copy records", () => {
	assert.deepEqual(parseNameStatus("M\0a.txt\0R100\0old name.ts\0new name.ts\0A\0x/y\0C75\0p\0q\0"), [
		{ status: "M", path: "a.txt" },
		{ status: "R", from: "old name.ts", path: "new name.ts" },
		{ status: "A", path: "x/y" },
		{ status: "C", from: "p", path: "q" },
	]);
	assert.deepEqual(parseNameStatus(""), []);
});

test("changedSince: commits, uncommitted edits, deletions, renames and untracked files vs the merge base", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "work" });
	commit(wt.worktree, "new.txt", "new\n");
	fs.renameSync(path.join(wt.worktree, "sub", "b.txt"), path.join(wt.worktree, "sub", "renamed.txt"));
	sh(wt.worktree, "add", "-A");
	sh(wt.worktree, "commit", "-q", "-m", "rename");
	fs.writeFileSync(path.join(wt.worktree, "a.txt"), "changed\n");
	fs.writeFileSync(path.join(wt.worktree, "loose file.md"), "untracked\n");
	fs.writeFileSync(path.join(wt.worktree, ".gitignore"), "*.log\n");
	fs.writeFileSync(path.join(wt.worktree, "ignored.log"), "x\n");
	// The base branch moving on must not show up as changes of the worktree branch.
	commit(main, "main-only.txt", "main\n");
	const rev = await diffBase(wt.worktree, wt);
	assert.equal(rev, wt.baseCommit);
	const files = await changedSince(wt.worktree, rev);
	assert.deepEqual(files, [
		{ status: "?", path: ".gitignore" },
		{ status: "M", path: "a.txt" },
		{ status: "?", path: "loose file.md" },
		{ status: "A", path: "new.txt" },
		{ status: "R", from: "sub/b.txt", path: "sub/renamed.txt" },
	]);
	assert.equal(await isDirty(wt.worktree), true);
	assert.equal(await isDirty(main), false);
});

test("merge target checks ignored submodule dirt without requesting a source-side commit for it", async () => {
	const root = repo(), dependency = repo("dependency");
	sh(root, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", dependency, "dep");
	sh(root, "commit", "--quiet", "-m", "Add dependency");
	sh(root, "config", "submodule.dep.ignore", "dirty");
	fs.writeFileSync(path.join(root, "dep", "local-change"), "not staged by the parent repository");
	assert.equal(await isDirty(root), false);
	assert.equal((await readMergeTarget(root))?.dirty, true);
});

test("diffBase: falls back to the recorded commit when the base branch is gone", async () => {
	const main = repo();
	sh(main, "branch", "feature");
	const wt = await createWorktree({ from: main, slug: "gone", base: "feature" });
	sh(main, "branch", "-D", "feature");
	assert.equal(await diffBase(wt.worktree, wt), wt.baseCommit);
	await assert.rejects(diffBase(wt.worktree, { base: "nope", baseCommit: "" }), /Cannot find the base/);
});

test("merge: ahead count, clean merge, and conflicts reported by conflictedFiles", async () => {
	const main = repo();
	const ok = await createWorktree({ from: main, slug: "ok" });
	const clash = await createWorktree({ from: main, slug: "clash" });
	assert.equal(await aheadCount(main, "main", ok.branch), 0);
	commit(ok.worktree, "feature.txt", "feature\n");
	commit(clash.worktree, "a.txt", "theirs\n");
	assert.equal(await aheadCount(main, "main", ok.branch), 1);
	sh(main, "merge", "--no-ff", "-q", "-m", "merge ok", ok.branch);
	assert.equal(await aheadCount(main, "main", ok.branch), 0);
	commit(main, "a.txt", "ours\n");
	assert.throws(() => sh(main, "merge", "--no-ff", "-q", "-m", "merge clash", clash.branch));
	assert.deepEqual(await conflictedFiles(main), ["a.txt"]);
	sh(main, "merge", "--abort");
	assert.deepEqual(await conflictedFiles(main), []);
	assert.equal(await isDirty(main, true), false);
});

// ---------- per-session metadata ----------

test("worktree.json: round trip in the session dir; missing or malformed files read as undefined", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "meta" });
	writeWorktreeInfo("s1", { ...wt, batch: "b1" });
	const stored = readWorktreeInfo("s1");
	assert.deepEqual(stored, { mainRoot: wt.mainRoot, worktree: wt.worktree, branch: wt.branch, base: wt.base, baseCommit: wt.baseCommit, createdAt: wt.createdAt, batch: "b1", ownership: wt.ownership });
	const file = path.join(tmp, "state", "sessions", "s1", "worktree.json");
	assert.ok(fs.existsSync(file));
	assert.equal(readWorktreeInfo("nope"), undefined);
	fs.writeFileSync(file, "{ torn");
	assert.equal(readWorktreeInfo("s1"), undefined);
	fs.writeFileSync(file, JSON.stringify({ mainRoot: 1 }));
	assert.equal(readWorktreeInfo("s1"), undefined);
});

test("Pilot creation identity survives metadata reload but legacy and adopted worktrees stay unowned", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "owned" });
	writeWorktreeInfo("owned", wt);
	const stored = readWorktreeInfo("owned");
	assert.ok(stored);
	assert.equal(worktreeOwnershipProblem(stored, path.join(wt.worktree, "sub")), undefined);
	const { ownership: _ownership, ...legacy } = stored;
	assert.match(worktreeOwnershipProblem(legacy, wt.cwd) ?? "", /no verified Pilot creation/);
	const adopted = path.join(path.dirname(main), "user-tree");
	sh(main, "worktree", "add", "-q", "-b", "user-topic", adopted);
	const info = { ...legacy, worktree: adopted, branch: "user-topic" };
	assert.equal(worktreeIdentityProblem(info, path.join(adopted, "sub")), undefined);
	assert.match(worktreeOwnershipProblem(info, adopted) ?? "", /no verified Pilot creation/);
	assert.equal(sh(adopted, "branch", "--show-current"), "user-topic");
});

test("ownership rejects branch, base, repository, marker and recreated-checkout identity changes", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "identity" });
	assert.ok(wt.ownership);
	assert.ok(worktreeOwnershipProblem({ ...wt, base: "other" }, wt.cwd));
	assert.ok(worktreeOwnershipProblem({ ...wt, mainRoot: repo("other") }, wt.cwd));
	assert.ok(worktreeOwnershipProblem(wt, main));
	sh(wt.worktree, "checkout", "-q", "-b", "user-replacement");
	assert.match(worktreeOwnershipProblem(wt, wt.cwd) ?? "", /branch changed/);
	sh(wt.worktree, "checkout", "-q", wt.branch);
	const marker = path.join(wt.ownership.gitDir, "omp-pilot-worktree.json");
	const original = fs.readFileSync(marker, "utf8");
	fs.writeFileSync(marker, JSON.stringify({ version: 1, nonce: "wrong" }));
	assert.match(worktreeOwnershipProblem(wt, wt.cwd) ?? "", /does not match/);
	fs.writeFileSync(marker, original);
	sh(main, "worktree", "remove", wt.worktree);
	sh(main, "worktree", "add", "-q", wt.worktree, wt.branch);
	assert.ok(worktreeOwnershipProblem(wt, wt.cwd), "a recreated checkout is not Pilot's original resource");
});

test("ownership and shared-session detection resolve symlinked cwd subdirectories", { skip: process.platform === "win32" }, async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "symlink" });
	const alias = path.join(path.dirname(main), "alias");
	fs.symlinkSync(wt.worktree, alias, "dir");
	const meta = sessionMeta("alias", path.join(alias, "sub"), process.pid);
	assert.equal(sessionUsesWorktree(meta, wt.worktree), true);
	assert.equal(worktreeOwnershipProblem(wt, meta.cwd), undefined);
});

function sessionMeta(id: string, cwd: string, pid: number): SessionMeta {
	return { id, cwd, pid, ompPid: pid, hostProcess: processStamp(pid), ompProcess: processStamp(pid), ompDescendantsUnknown: false, status: "idle", title: id, socket: "", createdAt: Date.now(), updatedAt: Date.now(), changedFiles: 0 };
}

async function idleProcess(ignoreTerm = false): Promise<ChildProcess> {
	const child = spawn(process.execPath, ["-e", [ignoreTerm ? 'process.on("SIGTERM", () => {});' : "", 'process.stdout.write("ready");', "process.stdin.resume();"].join("\n")], { stdio: ["pipe", "pipe", "ignore"] });
	assert.ok(child.stdout);
	await once(child.stdout, "data");
	return child;
}

test("cleanup stops every session sharing a worktree and waits for actual process death", { skip: process.platform === "win32" }, async t => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "shared" });
	const children = await Promise.all([idleProcess(), idleProcess()]);
	t.after(() => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
	const sessions = children.map((child, i) => sessionMeta(`shared-${i}`, i ? path.join(wt.worktree, "sub") : wt.worktree, child.pid!));
	const stopped: string[] = [];
	await stopWorktreeSessions({ all: () => sessions, refresh: () => {}, stop: async meta => {
		stopped.push(meta.id);
		children.find(child => child.pid === meta.pid)?.kill("SIGTERM");
		return true;
	} }, wt.worktree, 2000);
	assert.deepEqual(stopped, ["shared-0", "shared-1"]);
	assert.ok(children.every(child => processIsGone(child.pid!)));
	assert.equal(fs.existsSync(wt.worktree), true, "the caller may remove it only after the guard resolves");
});

test("a stopped label and successful SIGTERM do not authorize cleanup while OMP survives", { skip: process.platform === "win32" }, async t => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "survivor" });
	const child = await idleProcess(true);
	t.after(() => { child.kill("SIGKILL"); });
	const meta = { ...sessionMeta("survivor", wt.cwd, child.pid!), status: "stopped" as const };
	await assert.rejects(stopWorktreeSessions({ all: () => [meta], refresh: () => {}, stop: async () => { child.kill("SIGTERM"); return true; } }, wt.worktree, 1), /still alive/);
	assert.equal(fs.existsSync(wt.worktree), true);
	assert.equal(processIsGone(child.pid!), false);
});

test("cleanup refuses unknown live OMP identity", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "unknown" });
	const meta = { ...sessionMeta("unknown", wt.cwd, process.pid), ompPid: undefined };
	await assert.rejects(stopWorktreeSessions({ all: () => [meta], refresh: () => {}, stop: async () => true }, wt.worktree), /Cannot verify OMP process identity/);
	assert.equal(processIsGone(0), false);
	assert.equal(fs.existsSync(wt.worktree), true);
});

test("cleanup refuses a newly launched shared session before removing anything", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "new-session" });
	let refreshes = 0;
	await assert.rejects(stopWorktreeSessions({ all: () => refreshes < 2 ? [] : [sessionMeta("new", wt.cwd, process.pid)], refresh: () => { refreshes++; }, stop: async () => true }, wt.worktree), /new session/);
	assert.equal(fs.existsSync(wt.worktree), true);
});

test("positively inactive worktree sessions remain eligible for explicit cleanup", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "inactive" });
	const child = await idleProcess();
	const exited = once(child, "exit");
	child.kill("SIGKILL");
	await exited;
	const meta = { ...sessionMeta("inactive", wt.cwd, child.pid!), status: "stopped" as const };
	await stopWorktreeSessions({ all: () => [meta], refresh: () => {}, stop: async () => { assert.fail("inactive sessions do not need stop requests"); } }, wt.worktree);
	assert.equal(fs.existsSync(wt.worktree), true);
});

test("sessions in missing worktree subdirectories still participate in the shutdown guard", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "missing" });
	const meta = { ...sessionMeta("missing", path.join(wt.worktree, "sub"), process.pid), ompPid: undefined };
	sh(main, "worktree", "remove", wt.worktree);
	assert.equal(sessionUsesWorktree(meta, wt.worktree), true);
	assert.equal(sessionUsesWorktree({ ...meta, cwd: `${wt.worktree}-other` }, wt.worktree), false);
	await assert.rejects(stopWorktreeSessions({ all: () => [meta], refresh: () => {}, stop: async () => true }, wt.worktree), /Cannot verify OMP process identity/);
});

test("an exited host does not authorize cleanup while its recorded OMP child survives", async t => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "orphan-omp" });
	const host = await idleProcess();
	const omp = await idleProcess();
	t.after(() => { omp.kill("SIGKILL"); });
	const exited = once(host, "exit");
	host.kill("SIGKILL");
	await exited;
	const meta = { ...sessionMeta("orphan-omp", wt.cwd, host.pid!), ompPid: omp.pid!, status: "stopped" as const };
	await assert.rejects(stopWorktreeSessions({ all: () => [meta], refresh: () => {}, stop: async () => { assert.fail("the host is already dead"); } }, wt.worktree, 1), /still alive/);
	assert.equal(fs.existsSync(wt.worktree), true);
});

test("terminal ownership and nested repositories prevent deleting a live shared checkout", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "terminal-nested" });
	const nested = path.join(wt.worktree, "nested");
	fs.mkdirSync(nested);
	sh(nested, "init", "-q");
	const meta = sessionMeta("nested-terminal", nested, process.pid);
	assert.equal(sessionUsesWorktree(meta, wt.worktree), true);
	const token = claimTerminalHandoff(meta.id);
	assert.ok(token);
	try {
		await assert.rejects(stopWorktreeSessions({ all: () => [meta], refresh: () => {}, stop: async () => { assert.fail("terminal-owned checkout must not be stopped via host"); } }, wt.worktree), /owned by an OMP terminal/);
	} finally { releaseTerminalHandoff(meta.id, token); }
});

test("cleanup excludes launches beneath a checkout including symlink and nested repo spellings", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "reserved" });
	const release = reserveWorktreeCleanup(wt.worktree);
	try {
		assert.throws(() => withWorktreeLaunch(path.join(wt.worktree, "sub"), () => assert.fail("must not launch")), /cleanup is in progress/);
		assert.throws(() => reserveWorktreeCleanup(wt.worktree), /cleanup is in progress/);
		assert.equal(withWorktreeLaunch(main, () => "unrelated"), "unrelated");
	} finally { release(); }
	assert.equal(withWorktreeLaunch(path.join(wt.worktree, "sub"), () => "allowed"), "allowed");
});

test("launch acquisition waits for another process but cleanup remains fail-closed", t => {
	const cwd = repo();
	const lock = path.join(process.env.OMP_PILOT_HOME!, "worktree-cleanup", "coordination.lock");
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	const owner = JSON.stringify(processStamp(process.ppid));
	t.after(() => fs.rmSync(lock, { force: true }));
	fs.writeFileSync(lock, owner);
	let waits = 0;
	t.mock.method(Atomics, "wait", () => {
		waits++;
		assert.throws(() => reserveWorktreeCleanup(cwd), /Another process is coordinating/);
		assert.equal(fs.readFileSync(lock, "utf8"), owner, "cleanup must not steal the live owner");
		fs.unlinkSync(lock);
		return "timed-out";
	});
	assert.equal(withWorktreeLaunch(cwd, () => "started"), "started");
	assert.equal(waits, 1);
	assert.equal(fs.existsSync(lock), false);
});

test("a launch waiter honors its deadline without a later spawn or lock release", t => {
	const cwd = repo();
	const lock = path.join(process.env.OMP_PILOT_HOME!, "worktree-cleanup", "coordination.lock");
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	const owner = JSON.stringify(processStamp(process.ppid));
	fs.writeFileSync(lock, owner);
	t.after(() => fs.rmSync(lock, { force: true }));
	let now = 0;
	t.mock.method(performance, "now", () => now);
	t.mock.method(Atomics, "wait", () => { now += 10_000; return "timed-out"; });
	assert.throws(() => withWorktreeLaunch(cwd, () => assert.fail("expired waiter must not launch")), /Timed out waiting/);
	assert.equal(fs.readFileSync(lock, "utf8"), owner);
});

test("cleanup winning coordination cancels a waiting launch before spawn", t => {
	const cwd = repo();
	const lock = path.join(process.env.OMP_PILOT_HOME!, "worktree-cleanup", "coordination.lock");
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	fs.writeFileSync(lock, JSON.stringify(processStamp(process.ppid)));
	let release: (() => void) | undefined;
	t.after(() => { release?.(); fs.rmSync(lock, { force: true }); });
	t.mock.method(Atomics, "wait", () => {
		fs.unlinkSync(lock);
		release = reserveWorktreeCleanup(cwd);
		return "timed-out";
	});
	assert.throws(() => withWorktreeLaunch(cwd, () => assert.fail("cleanup reservation must win")), /cleanup is in progress/);
	assert.equal(fs.existsSync(cwd), true);
});

test("launch coordination rejects reentrancy and releases after a failed spawn", () => {
	const cwd = repo();
	assert.throws(() => withWorktreeLaunch(cwd, () => {
		assert.throws(() => withWorktreeLaunch(cwd, () => assert.fail("nested launch")), /already in progress/);
		assert.throws(() => reserveWorktreeCleanup(cwd), /already in progress/);
		throw new Error("spawn failed");
	}), /spawn failed/);
	assert.equal(withWorktreeLaunch(cwd, () => "next launch"), "next launch");
});

test("explicit removal keeps the selected Git admin and Pilot creation identity", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "replace-selected" });
	const selected = checkoutIdentity(wt.worktree);
	assert.equal(checkoutIdentityProblem(wt, wt.cwd, selected), undefined);
	sh(main, "worktree", "remove", wt.worktree);
	sh(main, "worktree", "add", "-q", wt.worktree, wt.branch);
	assert.ok(checkoutIdentityProblem(wt, wt.cwd, selected));
	assert.equal(sh(wt.cwd, "branch", "--show-current"), wt.branch);
});

test("recorded process stamps ignore unrelated reused PIDs", () => {
	const meta = sessionMeta("reused", tmp, process.pid);
	meta.hostProcess = { ...processStamp(), bootId: "earlier-boot", start: "earlier-process" };
	meta.ompProcess = { ...meta.hostProcess };
	assert.equal(sessionProcessGone(meta, "host"), true);
	assert.equal(sessionProcessGone(meta, "omp"), true);
	assert.equal(processIsGone(process.pid), false);
});

test("Windows descendant uncertainty remains fail-closed after launcher exit and retry", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "sticky-descendants" });
	const meta = { ...sessionMeta("unknown-descendants", wt.cwd, process.pid), ompDescendantsUnknown: true, status: "stopped" as const };
	meta.hostProcess = { ...processStamp(), bootId: "earlier-boot", start: "earlier-process" };
	meta.ompProcess = { ...meta.hostProcess };
	for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(stopWorktreeSessions({ all: () => [meta], refresh: () => {}, stop: async () => true }, wt.worktree), /OS-confirmed manual worktree removal/);
	assert.equal(fs.existsSync(wt.worktree), true);
});

interface WorktreeCommandUi {
	commands: Map<string, (arg?: unknown) => Promise<void>>;
	errors: string[];
	warning: (message: string, ...args: unknown[]) => Promise<string | undefined>;
	task?: string;
}

let controllerLoaded: Promise<{ registerWorktrees(api: object): void; projectRoot(cwd: string): ProjectInfo }> | undefined;
async function commandController(ui: WorktreeCommandUi): Promise<{ registerWorktrees(api: object): void; projectRoot(cwd: string): ProjectInfo }> {
	Reflect.set(globalThis, Symbol.for("omp-worktree-command-ui"), ui);
	controllerLoaded ??= (async () => {
		const outfile = path.join(tmp, "worktree-controller.mjs");
		// The test runner bundles test sources; load esbuild's installed native boundary unbundled.
		const { build } = await import(pathToFileURL(path.resolve("node_modules/esbuild/lib/main.js")).href) as typeof Esbuild;
		await build({ stdin: { contents: [
			'export { registerWorktrees } from "./worktree";',
			'export { projectRoot } from "./sessions";',
		].join("\n"), resolveDir: path.resolve("src/ext"), loader: "ts" }, outfile, bundle: true, platform: "node", format: "esm", target: "node22", plugins: [{ name: "worktree-command-ui", setup(builder) {
			builder.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "worktree-ui" }));
			builder.onLoad({ filter: /.*/, namespace: "worktree-ui" }, () => ({ loader: "js", contents: [
				'const ui = () => Reflect.get(globalThis, Symbol.for("omp-worktree-command-ui"));',
				'export const commands = { registerCommand(name, fn) { ui().commands.set(name, fn); return { dispose() {} }; } };',
				'export const workspace = { getConfiguration() { return { get: key => key === "path" ? process.execPath : undefined }; }, registerTextDocumentContentProvider() { return { dispose() {} }; } };',
				'export const window = {',
				'  showWarningMessage(...args) { return ui().warning(...args); }, showErrorMessage(message) { ui().errors.push(message); },',
				'  showInputBox() { return ui().task; }, showQuickPick(items) { return items.find(item => item.start || item.restore === false); },',
				'  withProgress(_options, task) { return task(); },',
				'  createQuickPick() { let accept; return { get selectedItems() { return this.items.slice(0, 1); }, onDidAccept(fn) { accept = fn; }, onDidHide() {}, onDidChangeValue() {}, show() { accept(); }, dispose() {} }; }',
				'};',
				'export class EventEmitter { constructor() { throw new Error("Unexpected VS Code boundary: EventEmitter"); } }',
				'export const Uri = { from() { throw new Error("Unexpected VS Code boundary: Uri.from"); } };',
				'export const ProgressLocation = { Notification: 15 };',
			].join("\n") }));
		} }] });
		// This module is generated in the temporary test sandbox above.
		return import(pathToFileURL(outfile).href);
	})();
	return controllerLoaded;
}

test("projectRoot: a previously plain folder discovers a newly initialized enclosing repository", async () => {
	const root = path.join(tmp, String(++n), "new-repository");
	const cwd = path.join(root, "sub");
	fs.mkdirSync(cwd, { recursive: true });
	const { projectRoot } = await commandController({ commands: new Map(), errors: [], warning: async () => undefined });
	assert.deepEqual(projectRoot(cwd), { root: cwd, isRepo: false });
	sh(root, "init", "-q", "-b", "main");
	assert.deepEqual(projectRoot(cwd), { root, isRepo: true });
});

test("starting a worktree task does not wait for or depend on the sidebar selection", { timeout: 5_000 }, async t => {
	const main = repo();
	const id = "worktree-without-sidebar";
	const task = "Inspect the new checkout";
	const address = process.platform === "win32" ? `\\\\.\\pipe\\omp-worktree-${process.pid}` : path.join(tmp, "worktree-prompt.sock");
	const panel = Promise.withResolvers<undefined>();
	const submitted = Promise.withResolvers<void>();
	const prompts: unknown[] = [];
	const sockets = new Set<Socket>();
	const exchanges: Promise<unknown>[] = [];
	const connect = net.createConnection;
	const tracked = t.mock.method(net, "createConnection", (...args: Parameters<typeof connect>) => {
		const socket = connect(...args);
		if (args[0] === address) exchanges.push(once(socket, "close"));
		return socket;
	});
	syncBuiltinESMExports();
	t.after(() => { tracked.mock.restore(); syncBuiltinESMExports(); });
	let meta: SessionMeta | undefined;
	const host = createServer(socket => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		createInterface({ input: socket }).on("line", line => {
			const frame = JSON.parse(line) as ClientToHost;
			if (frame.t === "hello") {
				assert.ok(meta);
				const snapshot: HostToClient = { t: "snapshot", protocolVersion: HOST_PROTOCOL_VERSION, meta, messages: [], inflight: null, runningTools: [], pendingUi: [], state: null, commands: [], changes: [], presentation: { statuses: {}, widgets: {} }, subagents: [] };
				socket.write(`${JSON.stringify(snapshot)}\n`);
			} else if (frame.t === "rpc") {
				prompts.push(frame.cmd);
				submitted.resolve();
			}
		});
	});
	host.listen(address);
	await once(host, "listening");
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		const closed = once(host, "close");
		host.close();
		await closed;
	});
	const ui: WorktreeCommandUi = { commands: new Map(), errors: [], task, warning: message => { assert.fail(message); } };
	const controller = await commandController(ui);
	controller.registerWorktrees({
		context: { subscriptions: [] }, pickFolder: () => main, refreshTree() {}, sessions: { get: (sessionId: string) => sessionId === id ? meta : undefined },
		async launchAndOpen(opts: LaunchOptions) {
			meta = { ...sessionMeta(id, opts.cwd, process.pid), socket: address, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } };
			fs.mkdirSync(sessionDir(id), { recursive: true });
			fs.writeFileSync(path.join(sessionDir(id), "meta.json"), JSON.stringify(meta));
			return { id, panel: panel.promise };
		},
	});
	const open = ui.commands.get("ompPilot.newWorktreeSession");
	assert.ok(open);
	await Promise.all([open(main), submitted.promise]);
	panel.resolve(undefined); // A later sidebar selection replaced the pending worktree chat.
	// Let binding continuations initiate any replay, then drain those exchanges before counting.
	await setImmediate();
	await Promise.all(exchanges);
	const worktree = readWorktreeInfo(id);
	assert.ok(worktree);
	assert.equal(worktree.worktree, meta?.cwd);
	assert.deepEqual(prompts, [{ type: "prompt", message: task }]);
});

const assertRemovalSafe = (id: string, checkout: string) => assertSessionRemovalSafe(id, [], checkout);

test("Remove Worktree command refuses terminal-owned nested sessions and keeps the branch", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "command-terminal" });
	writeWorktreeInfo("command-terminal", wt);
	const meta = sessionMeta("command-terminal", wt.cwd, process.pid);
	const nested = path.join(wt.worktree, "nested");
	fs.mkdirSync(nested);
	sh(nested, "init", "-q");
	const sharing = sessionMeta("command-terminal-sharing", nested, process.pid);
	const token = claimTerminalHandoff(sharing.id);
	assert.ok(token);
	const ui: WorktreeCommandUi = { commands: new Map(), errors: [], warning: async () => "Remove" };
	const controller = await commandController(ui);
	controller.registerWorktrees({ context: { subscriptions: [] }, idFrom: () => meta.id, sessions: { assertRemovalSafe, get: () => meta, all: () => [sharing, meta], refresh() {}, remove() { assert.fail("must preserve session"); } }, closePanel() {}, refreshTree() {} });
	try {
		const remove = ui.commands.get("ompPilot.worktree.remove");
		assert.ok(remove);
		await remove(meta.id);
		assert.ok(ui.errors.some(message => message.includes("owned by an OMP terminal")));
		assert.equal(fs.existsSync(wt.worktree), true);
		assert.equal(sh(main, "rev-parse", "--verify", `refs/heads/${wt.branch}`), wt.baseCommit);
	} finally { releaseTerminalHandoff(sharing.id, token); }
});

test("Remove Worktree command keeps a replacement checkout created during force confirmation", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "command-replaced" });
	writeWorktreeInfo("command-replaced", wt);
	const meta = sessionMeta("command-replaced", wt.cwd, process.pid);
	meta.status = "stopped";
	meta.hostProcess = { ...processStamp(), bootId: "earlier-boot", start: "earlier-process" };
	meta.ompProcess = { ...meta.hostProcess };
	fs.writeFileSync(path.join(wt.worktree, "dirty.txt"), ["old checkout", ""].join("\n"));
	let forceSeen = false;
	const ui: WorktreeCommandUi = { commands: new Map(), errors: [], warning: async message => {
		if (!message.startsWith("Could not remove")) return "Remove";
		forceSeen = true;
		assert.throws(() => withWorktreeLaunch(wt.cwd, () => assert.fail("launch during cleanup")), /cleanup is in progress/);
		sh(main, "worktree", "remove", "--force", wt.worktree);
		sh(main, "worktree", "add", "-q", wt.worktree, wt.branch);
		fs.writeFileSync(path.join(wt.worktree, "user.txt"), ["replacement", ""].join("\n"));
		return "Force Remove";
	} };
	const controller = await commandController(ui);
	controller.registerWorktrees({ context: { subscriptions: [] }, idFrom: () => meta.id, sessions: { assertRemovalSafe, get: () => meta, all: () => [meta], refresh() {}, remove() { assert.fail("must preserve session"); } }, closePanel() {}, refreshTree() {} });
	const remove = ui.commands.get("ompPilot.worktree.remove");
	assert.ok(remove);
	await remove(meta.id);
	assert.equal(forceSeen, true);
	assert.ok(ui.errors.some(message => /replaced|creation marker/.test(message)));
	assert.equal(fs.readFileSync(path.join(wt.worktree, "user.txt"), "utf8"), ["replacement", ""].join("\n"));
	assert.equal(withWorktreeLaunch(wt.cwd, () => "released"), "released");
});

test("background launch and terminal resume APIs honor a checkout cleanup reservation", async () => {
	const main = repo();
	const wt = await createWorktree({ from: main, slug: "launcher-reserved" });
	const meta = sessionMeta("launcher-reserved", path.join(wt.worktree, "sub"), process.pid);
	const session = path.join(tmp, "state", "sessions", meta.id);
	fs.mkdirSync(session, { recursive: true });
	fs.writeFileSync(path.join(session, "meta.json"), JSON.stringify(meta));
	const release = reserveWorktreeCleanup(wt.worktree);
	try {
		assert.throws(() => launchHost({ hostScript: "unused-host.js", omp: "unused-omp", hostVersion: "test", extraArgs: [] }, { id: meta.id, cwd: meta.cwd }), /cleanup is in progress/);
		assert.throws(() => claimTerminalHandoff(meta.id), /cleanup is in progress/);
	} finally { release(); }
	const token = claimTerminalHandoff(meta.id);
	assert.ok(token);
	releaseTerminalHandoff(meta.id, token);
});
