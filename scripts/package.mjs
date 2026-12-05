// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { changelogPath, releaseNotesPath, vsceLinkOptions } from "./package-options.mjs";
import { releaseVersion, renderReleaseNotes, validatePackageVersion } from "./release-notes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vsce = path.join(root, "node_modules", "@vscode", "vsce", "vsce");
const args = process.argv.slice(2);
const [mode, tag] = args;
if (args.length !== 0 && (mode !== "--release" || args.length > 2)) {
	throw new Error("Usage: npm run package -- [--release [vTAG]]");
}
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
validatePackageVersion(manifest.version);
const { baseContentUrl, baseImagesUrl, rewriteRelativeLinks } = vsceLinkOptions(manifest);
const linkArgs = [];
if (baseContentUrl) {
	linkArgs.push("--baseContentUrl", baseContentUrl, "--baseImagesUrl", baseImagesUrl);
} else if (rewriteRelativeLinks === false) {
	linkArgs.push("--no-rewrite-relative-links");
}

const versionArgs = tag === undefined ? [] : [releaseVersion(tag), "--no-update-package-json"];
const channelArgs = mode === "--release" ? [] : ["--pre-release"];
const { notes, changelog } = renderReleaseNotes(root, manifest, tag);
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, changelogPath), changelog);
fs.writeFileSync(path.join(root, releaseNotesPath), notes);

const result = spawnSync(process.execPath, [
	vsce, "package", ...versionArgs, ...channelArgs, "--no-dependencies", "--allow-missing-repository",
	"--changelog-path", changelogPath, ...linkArgs, "-o", "dist/",
], { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
