// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { marked } from "marked";
import manifest from "../../package.json" with { type: "json" };
import { releaseVersion, renderReleaseNotes, validatePackageVersion } from "../../scripts/release-notes.mjs";

const alex = "Alex Rivera <alex@example.test>";
const morgan = "Morgan Chen <morgan@example.test>";
const lee = "Lee Singh <lee@example.test>";

function tempDirectory(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "omp-release-notes-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function repository(t: TestContext) {
	const root = tempDirectory(t);
	// Git hooks can export repository paths; never let fixture writes use them.
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
		GIT_CONFIG_GLOBAL: devNull,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_COMMITTER_NAME: "Fixture Committer",
		GIT_COMMITTER_EMAIL: "committer@example.test",
		GIT_COMMITTER_DATE: "2026-01-01T22:30:00-03:00",
		GIT_AUTHOR_NAME: "Fixture Committer",
		GIT_AUTHOR_EMAIL: "committer@example.test",
		GIT_AUTHOR_DATE: "2025-12-31T12:00:00Z",
	};
	const runGit = (args: string[], overrides = {}) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...env, ...overrides } });
	const git = (...args: string[]) => runGit(args);
	git("init", "--quiet", "--initial-branch=main", "--template=");
	return {
		root,
		git,
		runGit,
		commit: (subject: string, author = alex) => git("commit", "--quiet", "--allow-empty", "--author", author, "-m", subject),
	};
}

function sectionNames(changelog: string): string[] {
	return Array.from(changelog.matchAll(/^## (.+)$/gm), match => match[1]!);
}

test("releaseVersion accepts canonical v-prefixed numeric Marketplace versions", () => {
	assert.equal(releaseVersion("v0.0.0"), "0.0.0");
	assert.equal(releaseVersion("v1.2.3"), "1.2.3");
	assert.equal(releaseVersion("v2147483647.2147483647.2147483647"), "2147483647.2147483647.2147483647");
});

test("releaseVersion rejects suffixes, noncanonical components, and out-of-range tags", () => {
	for (const tag of [
		"0.1.1", " v0.1.1", "v0.1.1\n", "v01.1.1", "v1.02.3", "v1.2.03", "v1.2", "v1.2.3.4",
		"v1.2.3-rc.2", "v1.2.3-beta.1", "v1.2.3-alpha", "v1.2.3-01", "v1.2.3+build",
		"v1.2.3/notes", "v1.2.3\\notes", "v2147483648.0.0", "v0.2147483648.0", "v0.0.2147483648",
		"v9007199254740992.0.0",
	]) assert.throws(() => releaseVersion(tag), /Release tag must be v followed by numeric major\.minor\.patch/);
	assert.throws(() => releaseVersion(null as unknown as string), /Release tag must be v followed by numeric major\.minor\.patch/);
});

test("the source manifest requires a bare numeric Marketplace version", () => {
	for (const version of ["v1.2.3", "1.2.3-beta.1", "1.2.3+build", "1.02.3", "1.2.2147483648", 123, undefined]) {
		assert.throws(() => validatePackageVersion(version), /package\.json version must be numeric major\.minor\.patch/);
	}
});

test("without a stable tag, the changelog goes back to the root even after earlier prereleases", t => {
	const { root, git, runGit, commit } = repository(t);
	writeFileSync(join(root, "CHANGELOG.md"), ["# Changelog", "", "Placeholder text must not ship.", ""].join("\n"));
	git("add", "CHANGELOG.md");
	commit("Initialize the project");
	git("tag", "v0.1.0-beta.1");
	commit("feat: Open workspaces", morgan);
	commit("feat(editor): Keep editor state");
	git("tag", "v0.1.0-rc.1");
	assert.throws(() => renderReleaseNotes(root, manifest, "v0.1.0-rc.1"), /numeric major\.minor\.patch/);
	const dev = renderReleaseNotes(root, manifest);
	assert.deepEqual(sectionNames(dev.changelog), [`Unreleased (v${manifest.version})`]);
	assert.match(dev.notes, /Initialize the project/);
	assert.match(dev.notes, /Keep editor state/);

	commit("fix: Restore editor focus");
	runGit(["tag", "--annotate", "v0.1.0", "-m", "Tag annotation must not ship."], { GIT_COMMITTER_DATE: "2026-01-04T00:30:00+02:00" });

	const rendered = renderReleaseNotes(root, manifest, "v0.1.0");
	const groups = marked.lexer(rendered.notes).filter(token => token.type === "list");
	const features = groups.find(group => group.raw.includes("Open workspaces"));
	const fixes = groups.find(group => group.raw.includes("Restore editor focus"));
	const otherChanges = groups.find(group => group.raw.includes("Initialize the project"));
	assert.ok(features && fixes && otherChanges);
	assert.match(features.raw, /Keep editor state/);
	assert.equal(new Set([features, fixes, otherChanges]).size, 3);
	assert.match(rendered.notes, /Alex Rivera/);
	assert.match(rendered.notes, /Morgan Chen/);
	assert.doesNotMatch(rendered.changelog, /Placeholder text|Tag annotation|@example\.test|Fixture Committer/);
	assert.match(rendered.changelog, /^# Changelog\n/);
	assert.deepEqual(sectionNames(rendered.changelog), ["v0.1.0 (2026-01-03)"]);
	assert.deepEqual(sectionNames(rendered.notes), []);
	assert.ok(rendered.changelog.includes(rendered.notes));
	assert.ok(rendered.notes.endsWith("\n"));
	assert.ok(rendered.changelog.endsWith("\n"));
	assert.deepEqual(renderReleaseNotes(root, manifest), rendered);
});

test("stable sections follow first-parent tags and include prerelease changes without duplicating them", t => {
	const { root, git, commit } = repository(t);
	commit("feat: Add the command palette");
	git("tag", "v0.1.0");
	git("tag", "v0.1.0-rc.10");
	git("tag", "unversioned");
	git("switch", "--quiet", "--create", "unrelated");
	commit("fix: Exclude an unmerged change");
	git("tag", "v99.0.0");
	git("switch", "--quiet", "main");
	commit("refactor: Separate workspace settings");
	git("tag", "v0.2.0-rc.10");
	const devAfterCandidate = renderReleaseNotes(root, manifest);
	assert.deepEqual(sectionNames(devAfterCandidate.changelog), [`Unreleased (v${manifest.version})`, "v0.1.0 (2026-01-02)"]);
	assert.match(devAfterCandidate.notes, /Separate workspace settings/);
	assert.doesNotMatch(devAfterCandidate.notes, /Add the command palette/);
	git("switch", "--quiet", "--create", "feature");
	commit("feat: Pin sessions", morgan);
	git("tag", "v50.0.0");
	git("switch", "--quiet", "main");
	commit("fix: Open split editors");
	git("merge", "--quiet", "--no-ff", "-m", "Merge feature branch", "feature");
	git("tag", "v0.2.0");
	git("tag", "v0.10.0");

	const release = renderReleaseNotes(root, manifest, "v0.2.0");
	assert.deepEqual(sectionNames(release.changelog), ["v0.2.0 (2026-01-02)", "v0.1.0 (2026-01-02)"]);
	const [, current, first] = release.changelog.split(/^## .+$/gm);
	assert.ok(current && first);
	assert.equal(current.trim(), release.notes.trim());
	assert.match(release.notes, /Separate workspace settings/);
	assert.match(first, /Add the command palette/);
	assert.match(first, /Alex Rivera/);
	assert.doesNotMatch(first, /Separate workspace settings/);
	assert.match(release.notes, /Pin sessions/);
	assert.match(release.notes, /Open split editors/);
	assert.match(release.notes, /Morgan Chen/);
	assert.doesNotMatch(release.notes, /Add the command palette|Alex Rivera/);
	assert.doesNotMatch(release.changelog, /Exclude an unmerged change|Merge feature branch/);

	git("switch", "--quiet", "feature");
	commit("feat: Unpin sessions", "Morgan Chan <morgan@example.test>");
	commit("docs: Document keyboard shortcuts", lee);
	git("switch", "--quiet", "main");
	commit("fix: Retain the workspace after reload");
	git("tag", "v0.11.0-rc.1");
	git("merge", "--quiet", "--no-ff", "-m", "Merge follow-up", "feature");

	const dev = renderReleaseNotes(root, manifest);
	assert.deepEqual(sectionNames(dev.changelog), [`Unreleased (v${manifest.version})`, "v0.10.0 (2026-01-02)", "v0.1.0 (2026-01-02)"]);
	assert.match(dev.notes, /Retain the workspace after reload/);
	assert.match(dev.notes, /Unpin sessions/);
	assert.match(dev.notes, /Document keyboard shortcuts/);
	assert.match(dev.notes, /Lee Singh/);
	assert.doesNotMatch(dev.notes, /Pin sessions|Open split editors|Morgan Ch[ae]n|Alex Rivera/);
	assert.equal(Array.from(dev.changelog.matchAll(/Pin sessions/g)).length, 1);
	assert.equal(Array.from(dev.changelog.matchAll(/Morgan Chen/g)).length, 1);
});

test("VSCE preserves literal subjects and author names without creating links or images", async t => {
	const { root, commit } = repository(t);
	commit("fix: Show [open docs](/untrusted) beside <img src=x> and ftp://example.test/a", "Git Identity [maintainer](/author-profile) <profile@example.test>");

	const { changelog, notes } = renderReleaseNotes(root, manifest);
	const require = createRequire(join(process.cwd(), "package.json"));
	const { ChangelogProcessor } = require("@vscode/vsce/out/package.js") as {
		ChangelogProcessor: new (manifest: object) => {
			processFile(file: { path: string; contents: Buffer }): Promise<{ contents: Buffer }>;
		};
	};
	const processor = new ChangelogProcessor(manifest);
	const packed = await processor.processFile({ path: "extension/changelog.md", contents: Buffer.from(changelog) });
	assert.equal(marked.parse(packed.contents.toString(), { async: false }), marked.parse(changelog, { async: false }));
	const html = marked.parse(notes, { async: false });
	assert.match(html, /open docs/);
	assert.match(html, /\/untrusted/);
	assert.match(html, /&(?:lt|#60);img\b/);
	assert.match(html, /Git Identity/);
	assert.match(html, /\/author-profile/);
	assert.doesNotMatch(html, /<a\b[^>]*(?:\/untrusted|\/author-profile|ftp:)|<img\b/i);
});

test("release outputs include breaking footer descriptions and their continuations", t => {
	const { root, git, commit } = repository(t);
	git("commit", "--quiet", "--allow-empty", "-m", "feat: Replace commands", "-m", [
		"This ordinary commit body stays out of the notes.",
		"",
		"BREAKING CHANGE: Legacy Revert commands no longer write files.",
		"Use recorded restore in opted-in worktrees.",
		"Refs: #42",
		"BREAKING-CHANGE: Reset state before reopening old workspaces.",
	].join("\n"));
	commit("fix!: Require explicit confirmation");
	git("tag", "v1.0.0");

	const { notes, changelog } = renderReleaseNotes(root, manifest, "v1.0.0");
	assert.match(notes, /### Breaking Changes\n\n- feat: Replace commands — Legacy Revert commands no longer write files\. Use recorded restore in opted-in worktrees\.; Reset state before reopening old workspaces\./);
	assert.match(marked.parse(notes, { async: false }), /fix!: Require explicit confirmation/);
	assert.doesNotMatch(notes, /ordinary commit body|Refs:/);
	assert.ok(changelog.includes(notes));
});

test("without repository metadata, notes retain the plain commit hash", t => {
	const { root, git, commit } = repository(t);
	commit("feat: Open workspaces");
	const hash = git("rev-parse", "HEAD").slice(0, 7);
	const { notes, changelog } = renderReleaseNotes(root, { version: "2.4.0" });
	assert.deepEqual(sectionNames(changelog), ["Unreleased (v2.4.0)"]);
	assert.ok(notes.includes(`feat: Open workspaces (${hash})`));
	assert.doesNotMatch(marked.parse(notes, { async: false }), /<a\b/);
});

test("a tagged release requires an existing tag that points at HEAD", t => {
	const { root, git, commit } = repository(t);
	commit("feat: Add workspaces");
	git("tag", "v0.1.0");
	commit("fix: Keep active workspaces");
	git("branch", "v9.9.9");

	assert.throws(() => renderReleaseNotes(root, manifest, "v9.9.9"), /v9\.9\.9/);
	assert.throws(() => renderReleaseNotes(root, manifest, "v0.1.0"), /\bHEAD\b/);
});

test("release notes fail clearly when there is no commit history", t => {
	const { root } = repository(t);
	assert.throws(() => renderReleaseNotes(root, manifest), /HEAD|no commits|history/i);
});

test("a shallow checkout cannot publish an apparently complete changelog", t => {
	const { root, git, commit } = repository(t);
	commit("feat: Add workspaces");
	git("tag", "v0.1.0");
	commit("fix: Keep active workspaces");
	git("tag", "v0.2.0");
	const shallow = tempDirectory(t);
	git("clone", "--quiet", "--no-local", "--depth=1", root, shallow);

	assert.throws(() => renderReleaseNotes(shallow, manifest, "v0.2.0"), /shallow/i);
	assert.throws(() => renderReleaseNotes(shallow, manifest), /shallow/i);
});

test("the explicit checkout takes precedence over Git hook environment", t => {
	const checkout = repository(t);
	checkout.commit("feat: Include the requested checkout");
	const other = repository(t);
	other.commit("test: Exclude the caller's repository");
	for (const key of ["GIT_DIR", "Git_Dir"]) {
		const previous = process.env[key];
		process.env[key] = join(other.root, ".git");
		try {
			const { notes } = renderReleaseNotes(checkout.root, manifest);
			assert.match(notes, /Include the requested checkout/);
			assert.doesNotMatch(notes, /Exclude the caller's repository/);
		} finally {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		}
	}
});
