// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { configureDesktopRun } from "../test/e2e-desktop/suite-config.mjs";
import { changelogPath, releaseNotesPath, vsceLinkOptions } from "./package-options.mjs";
import { releaseVersion, renderReleaseNotes, validatePackageVersion } from "./release-notes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const versions = { node: "22.23.4", npm: "12.2.1" };
const reportPath = path.join(root, "dist", "release-check.json");
const commands = [];

function npm(args, { capture = false, env = process.env } = {}) {
	const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
		cwd: root,
		env,
		encoding: "utf8",
		stdio: capture ? "pipe" : "inherit",
		// Windows npm is a command script; all arguments here are fixed by this file.
		shell: process.platform === "win32",
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`npm ${args.join(" ")} failed (${result.signal ?? result.status}): ${result.stderr ?? ""}`);
	commands.push(`npm ${args.join(" ")}`);
	return result.stdout?.trim();
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

async function readVsix(bytes) {
	const require = createRequire(import.meta.url);
	const requireDesktop = createRequire(require.resolve("@vscode/test-electron"));
	const JSZip = requireDesktop("jszip");
	return JSZip.loadAsync(bytes, { checkCRC32: true });
}

async function inspectVsix(vsixPath, sourceManifest, { expectedVersion = sourceManifest.version, tag, expectedPreRelease } = {}) {
	const bytes = await fs.readFile(vsixPath);
	const zip = await readVsix(bytes);
	const required = new Map([
		["extension/package.json", "package.json"],
		["extension/out/extension.js", "out/extension.js"],
		["extension/out/host.js", "out/host.js"],
		["extension/out/omp-policy.mjs", "out/omp-policy.mjs"],
		["extension/out/server.js", "out/server.js"],
		["extension/out/mcp.js", "out/mcp.js"],
		["extension/out/webview.js", "out/webview.js"],
		["extension/out/webview.css", "out/webview.css"],
		["extension/out/kanban.js", "out/kanban.js"],
		["extension/out/kanban.css", "out/kanban.css"],
		["extension/media/icon.png", "media/icon.png"],
		["extension/media/pilot.svg", "media/pilot.svg"],
		["extension/media/pilot-color.svg", "media/pilot-color.svg"],
		["extension/media/auto-run.svg", "media/auto-run.svg"],
		["extension/media/best-of-n-light.svg", "media/best-of-n-light.svg"],
		["extension/media/best-of-n-dark.svg", "media/best-of-n-dark.svg"],
		["extension/readme.md", "README.md"],
		["extension/changelog.md", changelogPath],
		["extension/LICENSE.txt", "LICENSE"],
		["extension/THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
	]);
	for (const source of [
		"docs/README.md", "docs/getting-started.md", "docs/sessions-and-chat.md", "docs/tasks-and-reviews.md",
		"docs/how-it-works.md", "docs/reference.md", "docs/troubleshooting.md",
		"docs/images/pilot-banner.png", "docs/images/pilot-banner.svg",
		"docs/screenshots/session-chat.png", "docs/screenshots/sessions-board.png", "docs/screenshots/changed-files.png", "docs/screenshots/review-diff.png",
		"docs/screenshots/empty-chat.png", "docs/screenshots/chat-context.png", "docs/screenshots/chat-questions.png", "docs/screenshots/prewalk.png",
		"docs/screenshots/prompt-navigation.png", "docs/screenshots/context-usage.png", "docs/screenshots/draft-context.png",
		"docs/screenshots/send-options-idle.png", "docs/screenshots/send-options-working.png", "docs/screenshots/project-actions.png",
	]) required.set(`extension/${source}`, source);
	for (const name of await fs.readdir(path.join(root, "media", "walkthrough"))) {
		if (name.endsWith(".md")) required.set(`extension/media/walkthrough/${name}`, `media/walkthrough/${name}`);
	}
	const allowed = new Set(["[Content_Types].xml", "extension.vsixmanifest", ...required.keys()]);
	const forbiddenSegments = new Set([
		".dev", "ref", "src", "test", "tests", "node_modules", ".git", ".test-out", ".vscode-test",
		".cache", "cache", "caches", "coverage", "ao", "hermes", "phone", "phone-service", "cli",
	]);
	const entries = [];
	for (const entry of Object.values(zip.files)) {
		const name = entry.unsafeOriginalName ?? entry.name;
		const segments = name.replace(/\/$/, "").split("/");
		if (name !== entry.name || name.includes("\\") || name.startsWith("/") || segments.some(segment => !segment || segment === "." || segment === "..")) {
			throw new Error(`Unsafe VSIX path: ${JSON.stringify(name)}`);
		}
		if (segments.some(segment => forbiddenSegments.has(segment.toLowerCase()))) throw new Error(`Forbidden VSIX path: ${name}`);
		if (entry.dir) {
			if (![...allowed].some(file => file.startsWith(name))) throw new Error(`Unexpected VSIX directory: ${name}`);
			continue;
		}
		if (!allowed.has(name)) throw new Error(`Unexpected VSIX file: ${name}`);
		if ((await entry.async("nodebuffer")).length === 0) throw new Error(`Empty VSIX file: ${name}`);
		entries.push(name);
	}
	for (const name of allowed) if (!zip.file(name)) throw new Error(`Missing required VSIX file: ${name}`);
	for (const [name, source] of required) {
		if (source === "package.json" || source === "README.md" || source === changelogPath) continue;
		const packed = await zip.file(name).async("nodebuffer");
		if (!packed.equals(await fs.readFile(path.join(root, source)))) throw new Error(`VSIX differs from current release input: ${source}`);
	}
	const packedManifest = JSON.parse(await zip.file("extension/package.json").async("string"));
	for (const key of ["name", "publisher", "main", "license", "engines", "extensionKind", "contributes"]) {
		if (JSON.stringify(packedManifest[key]) !== JSON.stringify(sourceManifest[key])) throw new Error(`Packaged manifest mismatch: ${key}`);
	}
	const preRelease = await checkArchiveIdentity(zip, packedManifest, expectedVersion);
	if (expectedPreRelease !== undefined && preRelease !== expectedPreRelease) {
		throw new Error(`VSIX pre-release mismatch: expected ${expectedPreRelease}, found ${preRelease}`);
	}
	const { notes, changelog } = renderReleaseNotes(root, sourceManifest, tag);
	const packed = await zip.file("extension/changelog.md").async("string");
	if (packed !== await expectedPackedChangelog(changelog, sourceManifest)) throw new Error("Packaged changelog does not match Git history");
	if (tag !== undefined && await fs.readFile(path.join(root, releaseNotesPath), "utf8") !== notes) {
		throw new Error("GitHub Release notes do not match Git history");
	}
	return { path: path.relative(root, vsixPath), sha256: sha256(bytes), preRelease, entries: entries.sort() };
}

async function expectedPackedChangelog(changelog, manifest) {
	const require = createRequire(import.meta.url);
	// VSCE rewrites relative links and issue references before storing Markdown.
	// Use the pinned packager's transformation rather than duplicate its rules.
	const { ChangelogProcessor } = require("@vscode/vsce/out/package.js");
	const processor = new ChangelogProcessor(manifest, vsceLinkOptions(manifest));
	const processed = await processor.processFile({ path: "extension/changelog.md", contents: Buffer.from(changelog) });
	return processed.contents.toString("utf8");
}

async function checkArchiveIdentity(zip, manifest, expectedVersion) {
	if (manifest.version !== expectedVersion) throw new Error(`Packaged manifest version mismatch: expected ${expectedVersion}, found ${manifest.version}`);
	const require = createRequire(import.meta.url);
	const { parseStringPromise } = createRequire(require.resolve("@vscode/vsce/package.json"))("xml2js");
	const xml = await parseStringPromise(await zip.file("extension.vsixmanifest").async("string"));
	const metadata = xml.PackageManifest.Metadata[0];
	const identity = metadata.Identity[0].$;
	if (identity.Version !== expectedVersion) throw new Error(`VSIX identity version mismatch: expected ${expectedVersion}, found ${identity.Version}`);
	return metadata.Properties?.[0]?.Property?.some(property => property.$.Id === "Microsoft.VisualStudio.Code.PreRelease") ?? false;
}

async function inspectMarketplaceImages(vsixPath, expectedVersion) {
	const { marked } = await import("marked");
	const zip = await readVsix(await fs.readFile(vsixPath));
	await checkArchiveIdentity(zip, JSON.parse(await zip.file("extension/package.json").async("string")), expectedVersion);
	const images = new Set();
	for (const name of ["readme.md", "changelog.md"]) {
		const entry = zip.file(`extension/${name}`);
		if (!entry) throw new Error(`Missing packaged ${name}`);
		marked.walkTokens(marked.lexer(await entry.async("string")), token => {
			if (token.type === "image") images.add(token.href);
			if (token.type === "html" && /<(?:img|picture|source)\b/i.test(token.text)) {
				throw new Error(`Use Markdown image links in packaged ${name}`);
			}
		});
	}
	for (const href of images) {
		let url;
		try { url = new URL(href); } catch { throw new Error(`Marketplace images must use HTTPS URLs: ${href}`); }
		if (url.protocol !== "https:" || url.username || url.password) throw new Error(`Marketplace images must use HTTPS URLs: ${href}`);
	}
	console.log(`Verified ${images.size} HTTPS marketplace image URLs in ${path.relative(root, vsixPath)}`);
}

async function main() {
	const manifestBytes = await fs.readFile(path.join(root, "package.json"));
	const manifest = JSON.parse(manifestBytes);
	if (manifest.name !== "omp-pilot") throw new Error("Unexpected package identity");
	validatePackageVersion(manifest.version);
	const args = process.argv.slice(2);
	const inspectMode = args[0] === "--inspect" || args[0] === "--inspect-marketplace";
	if ((inspectMode && args.length > 2) || (!inspectMode && (args.length > 1 || args.some(arg => arg !== "--desktop")))) {
		throw new Error("Usage: node scripts/release-check.mjs [--desktop | --inspect [vTAG] | --inspect-marketplace [vTAG]]");
	}
	const tag = inspectMode ? args[1] : undefined;
	const expectedVersion = tag === undefined ? manifest.version : releaseVersion(tag);
	const vsixPath = path.join(root, "dist", `${manifest.name}-${expectedVersion}.vsix`);
	if (args[0] === "--inspect-marketplace") {
		await inspectMarketplaceImages(vsixPath, expectedVersion);
		return;
	}
	if (args[0] === "--inspect") {
		const inspected = await inspectVsix(vsixPath, manifest, { expectedVersion, tag, expectedPreRelease: tag === undefined ? undefined : false });
		console.log(`Inspected ${inspected.path}: ${inspected.entries.length} files; prerelease: ${inspected.preRelease}; SHA-256 ${inspected.sha256}`);
		return;
	}
	await fs.mkdir(path.dirname(reportPath), { recursive: true });
	await fs.rm(reportPath, { force: true });
	if (process.versions.node !== versions.node) throw new Error(`Required Node ${versions.node}; found ${process.versions.node}`);
	if ((await fs.readFile(path.join(root, ".node-version"), "utf8")).trim() !== versions.node) throw new Error(".node-version must match the release gate");
	const npmVersion = npm(["--version"], { capture: true });
	if (npmVersion !== versions.npm) throw new Error(`Required npm ${versions.npm}; found ${npmVersion}`);
	if (manifest.scripts?.["vscode:prepublish"] !== "npm run typecheck && node build.mjs --production") {
		throw new Error("Review the release gate: vscode:prepublish must run typecheck and production build exactly once");
	}
	const lockBytes = await fs.readFile(path.join(root, "package-lock.json"));
	npm(["ci", "--include=dev"]);
	const testEnv = { ...process.env };
	delete testEnv.TEST_FILTER;
	npm(["test"], { env: testEnv });
	const desktop = args.includes("--desktop");
	let desktopFixtureGate = { status: "not-run", products: [] };
	if (desktop) {
		const desktopArtifacts = await fs.mkdtemp(path.join(os.tmpdir(), "omp-release-desktop-"));
		npm(["run", "test:e2e:desktop", "--", "--editor", "both"], {
			env: {
				...testEnv,
				OMP_E2E_VSCODE_VERSION: testEnv.OMP_E2E_VSCODE_VERSION || "stable",
				OMP_E2E_VSCODIUM_VERSION: testEnv.OMP_E2E_VSCODIUM_VERSION || "stable",
				OMP_E2E_GREP: "",
				OMP_E2E_ARTIFACTS: desktopArtifacts,
			},
		});
		const summary = JSON.parse(await fs.readFile(path.join(desktopArtifacts, "desktop-summary.json"), "utf8"));
		const { batches: expectedBatches, editors } = configureDesktopRun(["--editor", "both"], {});
		if (summary.mode !== "default" || summary.passed !== true || summary.error) {
			throw new Error(`Desktop summary did not pass: ${summary.error ?? summary.mode ?? "unknown mode"}`);
		}
		const products = editors.map(name => {
			const runs = summary.batches.filter(run => run.product === name);
			if (runs.length !== expectedBatches.length || expectedBatches.some(batch => !runs.some(run => run.batch === batch && run.passed === true && run.selected > 0 && run.editor?.name && run.editor?.version && run.editor?.executable))) {
				throw new Error(`Desktop summary is missing a successful full batch and editor identity for ${name}`);
			}
			return {
				name,
				editor: runs[0].editor,
				batches: expectedBatches.map(batch => ({ name: batch, selected: runs.find(run => run.batch === batch).selected })),
			};
		});
		if (summary.batches.some(run => !editors.includes(run.product) || run.passed !== true)) {
			throw new Error("Desktop summary contains a failed or unexpected product batch");
		}
		desktopFixtureGate = { status: "passed", products };
		await fs.rm(desktopArtifacts, { recursive: true, force: true });
	}
	// Package last: its existing lifecycle performs the final typecheck/production build.
	await fs.rm(vsixPath, { force: true });
	npm(["run", "package", "--", "--release"]);
	if (!(await fs.readFile(path.join(root, "package-lock.json"))).equals(lockBytes)) throw new Error("Lockfile changed during release checks");
	if (!(await fs.readFile(path.join(root, "package.json"))).equals(manifestBytes)) throw new Error("Manifest changed during release checks");
	const vsix = await inspectVsix(vsixPath, manifest, { expectedPreRelease: false });
	const report = {
		generatedAt: new Date().toISOString(),
		runtime: { node: process.versions.node, npm: npmVersion, platform: process.platform, arch: process.arch },
		inputs: { manifestSha256: sha256(manifestBytes), lockSha256: sha256(lockBytes) },
		commands,
		staticGate: "passed",
		desktopFixtureGate,
		realOmpGate: "not-run: requires isolated installed-VSIX walkthrough and actual provider",
		platformClaims: "not-certified: requires platform-specific runtime verification",
		vsix,
	};
	await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
	console.log(`Static release gate passed: ${vsix.path} SHA-256 ${vsix.sha256}`);
	console.log(`Desktop fixture gate: ${desktop ? "passed for VS Code and VSCodium" : "NOT RUN"}. Real OMP/installed VSIX/platform gates remain separate; this is not release approval.`);
	console.log(`Receipt: ${path.relative(root, reportPath)}`);
}

main().catch(error => {
	console.error(error instanceof Error ? error.stack : error);
	process.exitCode = 1;
});
