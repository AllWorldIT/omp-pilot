// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveDesktopEditor } from "../e2e-desktop/editors.mjs";
import { validateRunningEditor } from "../e2e-desktop/editor-identity.mjs";

const engine = "^1.143.0";

test("desktop editor identity accepts compatible VS Code and VSCodium API versions", () => {
	validateRunningEditor("vscode", { name: "Visual Studio Code", version: "1.150.0" }, engine);
	validateRunningEditor("vscodium", { name: "VSCodium", version: "1.143.17232" }, engine);
	validateRunningEditor("vscodium", { name: "VSCodium", version: "1.143.02345" }, engine);
});

test("desktop editor identity rejects unknown products, mismatches, malformed versions, and incompatible APIs", () => {
	assert.throws(() => validateRunningEditor("other", { name: "Visual Studio Code", version: "1.150.0" }, engine), /Unknown desktop editor product/);
	assert.throws(() => validateRunningEditor("vscode", { name: "VSCodium", version: "1.150.0" }, engine), /Expected Visual Studio Code/);
	assert.throws(() => validateRunningEditor("vscode", { name: "Visual Studio Code", version: "not-a-version" }, engine), /invalid version/);
	assert.throws(() => validateRunningEditor("vscodium", { name: "VSCodium", version: "1.130.0" }, engine), /does not satisfy engines\.vscode/);
});

test("explicit executable paths resolve from repo and take precedence over downloads", async t => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "desktop-editor-"));
	t.after(() => rm(repo, { recursive: true, force: true }));
	const executable = path.join(repo, "editor");
	await writeFile(executable, ["#!/bin/sh", "exit 0", ""].join("\n"), { mode: 0o700 });
	assert.equal(await resolveDesktopEditor("vscodium", { repo, env: { OMP_E2E_VSCODIUM_PATH: "editor", OMP_E2E_VSCODIUM_VERSION: "not-a-release" } }), executable);
});

test("invalid explicit executable paths fail instead of falling back to downloads", async t => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "desktop-editor-"));
	t.after(() => rm(repo, { recursive: true, force: true }));
	await assert.rejects(resolveDesktopEditor("vscode", { repo, env: { OMP_E2E_VSCODE_PATH: "missing", OMP_E2E_VSCODE_VERSION: "stable" } }), /OMP_E2E_VSCODE_PATH does not name a usable editor executable/);
});
