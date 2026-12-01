// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Detached hosts and opt-in login services must keep their original bundles across upgrades.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { stateRoot } from "../shared/protocol";

const RUNTIME_FILES = ["host.js", "server.js", "omp-policy.mjs", "mcp.js"];

/** Publish one complete, immutable snapshot; changed bundles never reuse an installed path. */
export function installRuntime(outDir: string, version: string): string {
	// Hash and publish the same bytes even if a development build replaces out/ meanwhile.
	const bundles = RUNTIME_FILES.map(file => fs.readFileSync(path.join(outDir, file)));
	const hash = createHash("sha256").update(JSON.stringify([version, ...bundles.map(bytes => bytes.length)]));
	for (const bytes of bundles) hash.update(bytes);
	const dir = path.join(stateRoot(), "runtime", `${encodeURIComponent(version)}-${hash.digest("hex")}`);
	const metadata = JSON.stringify({ name: "omp-pilot-runtime", version, private: true });
	const installed = (): boolean => {
		try {
			return fs.readFileSync(path.join(dir, "package.json"), "utf8") === metadata &&
				RUNTIME_FILES.every((file, index) => fs.readFileSync(path.join(dir, file)).equals(bundles[index]));
		} catch {
			return false;
		}
	};
	if (installed()) return dir;
	fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
	const staging = fs.mkdtempSync(`${dir}.`);
	try {
		for (const [index, file] of RUNTIME_FILES.entries()) fs.writeFileSync(path.join(staging, file), bundles[index]);
		fs.writeFileSync(path.join(staging, "package.json"), metadata);
		try {
			fs.renameSync(staging, dir);
		} catch (err) {
			// A competing installer may have won. Never remove or rewrite its published directory.
			if (!installed()) throw err;
		}
	} finally {
		fs.rmSync(staging, { recursive: true, force: true });
	}
	return dir;
}
