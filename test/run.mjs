// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Test runner: bundles the session host and the TypeScript tests with esbuild into .test-out/,
// then runs them with `node --test`. Usage: node test/run.mjs [unit|host]...
// TEST_OUT=<dir> bundles elsewhere (parallel runs); TEST_FILTER=<regex> keeps only matching test files.
// Browser regressions require Chromium; select explicitly with TEST_FILTER matching .browser.test.ts.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.env.TEST_OUT ? path.resolve(process.env.TEST_OUT) : path.join(root, ".test-out");
const filter = process.env.TEST_FILTER ? new RegExp(process.env.TEST_FILTER) : undefined;
const suites = process.argv.slice(2).filter(a => !a.startsWith("-"));
const selected = suites.length ? suites : ["unit", "host"];
for (const s of selected) if (s !== "unit" && s !== "host") throw new Error(`unknown suite ${s}`);

const entryPoints = selected.flatMap(s =>
	fs
		.readdirSync(path.join(root, "test", s))
		.filter(f => f.endsWith(".test.ts") && (filter ? filter.test(f) : !f.endsWith(".browser.test.ts")))
		.map(f => path.join(root, "test", s, f)),
);
if (entryPoints.length === 0) {
	throw new Error(`No test files matched suites [${selected.join(", ")}] with TEST_FILTER=${JSON.stringify(process.env.TEST_FILTER ?? "<unset>")}. Choose a filter matching .test.ts filenames in the selected suites.`);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const common = { bundle: true, platform: "node", target: "es2022", sourcemap: "inline", logLevel: "warning", absWorkingDir: root };
await esbuild.build({ ...common, entryPoints, outdir: outDir, outbase: path.join(root, "test"), format: "esm", outExtension: { ".js": ".mjs" }, entryNames: "[dir]/[name]" });
// Same options as build.mjs's host bundle, but into .test-out/ so a running `npm run watch` keeps out/.
const hostJs = path.join(outDir, "host.js");
const serverJs = path.join(outDir, "server.js");
if (selected.includes("host")) {
	await esbuild.build({ ...common, entryPoints: [path.join(root, "src/host/main.ts")], outfile: hostJs, format: "cjs" });
	await esbuild.build({ ...common, entryPoints: [path.join(root, "src/host/omp-policy.ts")], outfile: path.join(outDir, "omp-policy.mjs"), format: "esm" });
	await esbuild.build({ ...common, entryPoints: [path.join(root, "src/bridge/mcp.ts")], outfile: path.join(outDir, "mcp.js"), format: "cjs" });
	// Next to host.js: the scheduler launches the host bundle beside it.
	await esbuild.build({ ...common, entryPoints: [path.join(root, "src/server/main.ts")], outfile: serverJs, format: "cjs" });
}

// Windows can't start a script by its shebang: there omp is an npm `.cmd` shim, and so is the fake.
let fakeOmp = path.join(root, "test", "fake-omp.mjs");
if (process.platform === "win32") {
	const shim = path.join(outDir, "fake-omp.cmd");
	fs.writeFileSync(shim, `@"${process.execPath}" "${fakeOmp}" %*\r\n`);
	fakeOmp = shim;
}
const files = entryPoints.map(f => path.join(outDir, path.relative(path.join(root, "test"), f)).replace(/\.ts$/, ".mjs"));
// node:test applies --test-timeout to each test file as a whole, not only to its tests: it must cover the
// slowest retained host suite on a loaded machine. Hangs show up sooner through the
// harness's own waits, which time out after seconds.
// In watch mode, keep browser windows from competing for focus across test files.
const concurrency = process.env.USE_HEADLESS_TESTS === "no" ? ["--test-concurrency=1"] : [];
const res = spawnSync(process.execPath, ["--enable-source-maps", "--test", "--test-reporter=spec", "--test-timeout=120000", ...concurrency, ...files], {
	stdio: "inherit",
	env: { ...process.env, OMP_TEST_HOST_JS: hostJs, OMP_TEST_SERVER_JS: serverJs, OMP_TEST_FAKE_OMP: fakeOmp },
});
process.exit(res.status ?? 1);
