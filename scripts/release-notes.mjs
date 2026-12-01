// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";

const maxVersionPart = 2_147_483_647;
const versionFormat = `numeric major.minor.patch without leading zeroes (each part 0 to ${maxVersionPart})`;
const versionPattern = /^(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})$/;

function parseVersion(version) {
	if (typeof version !== "string") return null;
	const match = versionPattern.exec(version);
	if (!match) return null;
	const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
	return parts.some(part => part > maxVersionPart) ? null : parts;
}

function parseReleaseTag(tag) {
	return typeof tag === "string" && tag.startsWith("v") ? parseVersion(tag.slice(1)) : null;
}

export function validatePackageVersion(version) {
	if (parseVersion(version) === null) throw new Error(`package.json version must be ${versionFormat}`);
}

export function releaseVersion(tag) {
	if (parseReleaseTag(tag) === null) throw new Error(`Release tag must be v followed by ${versionFormat}`);
	return tag.slice(1);
}

const changeGroups = new Map([
	["breaking", "Breaking Changes"],
	["feat", "Features"],
	["fix", "Bug Fixes"],
	["perf", "Performance"],
	["refactor", "Refactoring"],
	["docs", "Documentation"],
	["test", "Tests"],
	["build", "Build"],
	["ci", "CI"],
	["style", "Style"],
	["chore", "Chores"],
	["revert", "Reverts"],
	["other", "Other Changes"],
]);

function gitReader(root) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
	Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C", TZ: "UTC0" });
	return (...args) => {
		const result = spawnSync("git", ["--no-pager", "--no-replace-objects", ...args], {
			cwd: root,
			encoding: "utf8",
			env,
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status === 0 || (args[0] === "show-ref" && result.status === 1 && !result.stdout && !result.stderr)) {
			return result.stdout;
		}
		const detail = result.error?.message ?? result.stderr?.trim();
		throw new Error(`Could not read Git release history (${args[0]})${detail ? `: ${detail}` : ""}`, { cause: result.error });
	};
}

function releaseBoundaries(git, version, requestedTag) {
	if (git("rev-parse", "--is-shallow-repository").trim() === "true") {
		throw new Error("Cannot render release notes from a shallow Git repository; fetch the full history and tags.");
	}
	const firstParent = git("rev-list", "--first-parent", "HEAD", "--").trimEnd().split("\n");
	const head = firstParent[0];
	const tags = new Map();
	// show-ref lists recursive peels as ^{} records alongside annotated tag objects.
	for (const line of git("show-ref", "--tags", "--dereference").split("\n")) {
		const [commit, ref] = line.split(" refs/tags/");
		if (!ref) continue;
		const peeled = ref.endsWith("^{}");
		const tag = peeled ? ref.slice(0, -3) : ref;
		const parts = parseReleaseTag(tag);
		if (parts !== null && (peeled || !tags.has(tag))) tags.set(tag, { commit, tag, parts });
	}
	if (requestedTag !== undefined) {
		const requested = tags.get(requestedTag);
		if (!requested) throw new Error(`Release tag ${requestedTag} does not exist in local Git history`);
		if (requested.commit !== head) throw new Error(`Release tag ${requestedTag} must point to HEAD`);
	}
	const byCommit = new Map();
	for (const candidate of tags.values()) {
		if (candidate.commit === head && requestedTag !== undefined && candidate.tag !== requestedTag) continue;
		const previous = byCommit.get(candidate.commit);
		if (previous) {
			const [major, minor, patch] = candidate.parts;
			const [previousMajor, previousMinor, previousPatch] = previous.parts;
			if ((major - previousMajor || minor - previousMinor || patch - previousPatch) <= 0) continue;
		}
		byCommit.set(candidate.commit, candidate);
	}
	// Git's creator date is the tagger date on an annotated tag and the committer date on a lightweight tag.
	const dates = byCommit.size === 0 ? new Map() : new Map(git("for-each-ref",
		"--format=%(refname:strip=2)%09%(creatordate:format-local:%Y-%m-%d)", "refs/tags/v*")
		.trimEnd().split("\n").map(line => line.split("\t")));
	const boundaries = [];
	for (let index = firstParent.length - 1; index >= 0; index--) {
		const release = byCommit.get(firstParent[index]);
		if (release) {
			const date = dates.get(release.tag);
			if (!date) throw new Error(`Could not read the Git date for release tag ${release.tag}`);
			boundaries.push({ commit: release.commit, title: `${release.tag} (${date})` });
		}
	}
	if (!byCommit.has(head)) boundaries.push({ commit: head, title: `Unreleased (v${version})` });
	return boundaries;
}

function markdownText(text) {
	const entity = (char) => `&#${char.charCodeAt(0)};`;
	// VSCE rewrites raw Markdown before parsing it, including backslash-escaped links.
	return text.replace(/\p{Cc}/gu, " ")
		.replace(/[\\`*_\[\]<>~&@#$|]/g, entity)
		.replace(/^(?:[+-]|\d+[.)])(?=\s|$)|\b(?:(?:https?|ftp):\/\/|www\.)/gi, (match) => match.replace(/[-+.:)]/, entity));
}

function changeGroup(subject, breaking) {
	const conventional = /^([a-z][a-z0-9-]*)(?:\([^)]+\))?(!)?: /i.exec(subject);
	if (conventional?.[2] || breaking) return "breaking";
	const type = conventional?.[1].toLowerCase();
	return changeGroups.has(type) ? type : "other";
}

function breakingDescription(body) {
	if (!body.includes("BREAKING")) return "";
	// Conventional Commits footer values can wrap across lines, up to the next trailer.
	const footers = body.matchAll(/^BREAKING[ -]CHANGE:[ \t]+(\S[^\n]*(?:\n(?!(?:BREAKING CHANGE|[A-Za-z0-9-]+)(?::[ \t]| #))[^\n]*)*)/gm);
	return Array.from(footers, ([, value]) => value.trim().replace(/\s*\n\s*/g, " ")).join("; ");
}

function renderRange(git, revision, seenAuthors, repositoryUrl) {
	const fields = git("log", "--no-merges", "--topo-order", "--reverse", "--no-patch", "--no-ext-diff", "--no-show-signature",
		"--no-notes", "--no-decorate", "--no-color", "--encoding=UTF-8", "-z", "--format=%H%x00%an%x00%ae%x00%s%x00%b", revision, "--").split("\0");
	const changes = new Map();
	const contributors = [];
	for (let index = 0; index < fields.length - 1; index += 5) {
		const [commit, author, email, subject, body] = fields.slice(index, index + 5);
		const breaking = breakingDescription(body);
		const group = changeGroup(subject, breaking);
		const entries = changes.get(group) ?? [];
		const shortHash = commit.slice(0, 7);
		const reference = repositoryUrl ? `[${shortHash}](${repositoryUrl}/commit/${commit})` : shortHash;
		const description = breaking ? ` — ${markdownText(breaking)}` : "";
		entries.push(`- ${markdownText(subject || "(no subject)")}${description} (${reference})`);
		changes.set(group, entries);

		const name = author.trim();
		const address = email.toLowerCase();
		const identity = address ? `<${address}>` : name;
		if (name && name.toLowerCase() !== address && !seenAuthors.has(identity)) {
			seenAuthors.add(identity);
			contributors.push(`- ${markdownText(name)}`);
		}
	}
	const parts = [];
	for (const [group, heading] of changeGroups) {
		const entries = changes.get(group);
		if (entries) parts.push(`### ${heading}\n\n${entries.join("\n")}`);
	}
	if (contributors.length) parts.push(`### New Contributors\n\n${contributors.join("\n")}`);
	return parts.length ? parts.join("\n\n") : "No non-merge commits.";
}

export function renderReleaseNotes(root, { version, repository }, tag) {
	if (tag !== undefined) releaseVersion(tag);
	const git = gitReader(root);
	const boundaries = releaseBoundaries(git, version, tag);
	const repositoryUrl = repository?.url?.replace(/\.git$/, "");
	const seenAuthors = new Set();
	const sections = [];
	let previous;
	let current;
	for (const { commit, title } of boundaries) {
		current = renderRange(git, previous ? `${previous}..${commit}` : commit, seenAuthors, repositoryUrl);
		sections.push(`## ${title}\n\n${current}`);
		previous = commit;
	}
	return { notes: `${current}\n`, changelog: `# Changelog\n\n${sections.reverse().join("\n\n")}\n` };
}
