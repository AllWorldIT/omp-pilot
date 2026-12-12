// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Test runner: bundles the session host and the TypeScript tests with esbuild into .test-out/,
// then runs them with `node --test`. Usage: node test/run.mjs [unit|host]...
// TEST_OUT=<dir> bundles elsewhere (parallel runs); TEST_FILTER=<regex> keeps only matching test files.
// Browser regressions require Chromium; select explicitly with TEST_FILTER matching .browser.test.ts.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { fixtureDisplayEnv, fixtureProcessEnv } from "./fixture-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(root, "test");
const outDir = process.env.TEST_OUT ? path.resolve(process.env.TEST_OUT) : path.join(root, ".test-out");
const filter = process.env.TEST_FILTER ? new RegExp(process.env.TEST_FILTER) : undefined;
const suites = process.argv.slice(2).filter(a => !a.startsWith("-"));
const selected = suites.length ? suites : ["unit", "host"];
for (const s of selected) if (s !== "unit" && s !== "host") throw new Error(`unknown suite ${s}`);

const entryPoints = selected.flatMap(s =>
	fs
		.readdirSync(path.join(testDir, s))
		.filter(f => f.endsWith(".test.ts") && (filter ? filter.test(f) : !f.endsWith(".browser.test.ts")))
		.map(f => path.join(testDir, s, f)),
);
if (entryPoints.length === 0) {
	throw new Error(`No test files matched suites [${selected.join(", ")}] with TEST_FILTER=${JSON.stringify(process.env.TEST_FILTER ?? "<unset>")}. Choose a filter matching .test.ts filenames in the selected suites.`);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const common = { bundle: true, platform: "node", target: "es2022", sourcemap: "inline", logLevel: "warning", absWorkingDir: root };
await esbuild.build({ ...common, entryPoints, outdir: outDir, outbase: testDir, format: "esm", outExtension: { ".js": ".mjs" }, entryNames: "[dir]/[name]" });

// Fixtures that use the production webview unchanged. Custom browser bundles stay in their tests.
const webviewTests = new Set([
	"host/event-output.browser.test.ts",
	"unit/last-prompt.browser.test.ts",
	"unit/webview-dialogs.browser.test.ts",
	"unit/webview-events.browser.test.ts",
	"unit/webview-menus.browser.test.ts",
	"unit/webview-streaming.browser.test.ts",
].map(file => path.join(testDir, file)));
const webviewJs = entryPoints.some(file => webviewTests.has(file)) ? path.join(outDir, "webview.js") : undefined;
if (webviewJs) {
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: ["src/webview/main.ts"],
		outfile: webviewJs,
		bundle: true,
		platform: "browser",
		target: "es2022",
		format: "iife",
		logLevel: "silent",
	});
}

// Same options as build.mjs's host bundle, but into .test-out/ so a running `npm run watch` keeps out/.
const hostJs = path.join(outDir, "host.js");
const serverJs = path.join(outDir, "server.js");
if (entryPoints.some(file => path.dirname(file) === path.join(testDir, "host"))) {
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
const files = entryPoints.map(f => path.join(outDir, path.relative(testDir, f)).replace(/\.ts$/, ".mjs"));
// node:test applies --test-timeout to each test file as a whole, not only to its tests: it must cover the
// slowest retained host suite on a loaded machine. Hangs show up sooner through the
// harness's own waits, which time out after seconds.
// Host and Chromium fixtures launch multiple processes per file. Cap the file count so they
// can service IPC deadlines under load; keep visible browser runs serial to preserve focus.
const fileConcurrency = process.env.USE_HEADLESS_TESTS === "no" ? 1 : Math.min(4, Math.max(1, os.availableParallelism() - 1));
// Some tests exercise production launchers that inherit their caller's environment.
// Give the existing Node workers an owned home instead of spawning a second test runner.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-node-tests-"));
try {
	const env = fixtureProcessEnv(home, { OMP_TEST_HOST_JS: hostJs, OMP_TEST_SERVER_JS: serverJs, OMP_TEST_FAKE_OMP: fakeOmp, OMP_TEST_WEBVIEW_JS: webviewJs });
	if (entryPoints.some(file => file.endsWith(".browser.test.ts"))) {
		Object.assign(env, fixtureDisplayEnv());
		for (const name of ["CHROMIUM_BIN", "USE_HEADLESS_TESTS", "PRESENTATION_BROWSER_DIR", "OMP_EVENT_BROWSER_PROOF_DIR", "OMP_EVENT_BROWSER_SCREENSHOT", "PROGRAMFILES", "PROGRAMFILES(X86)"]) {
			if (process.env[name] !== undefined) env[name] = process.env[name];
		}
		// Forward the executable, not the developer's application-data directory.
		if (process.platform === "win32" && !env.CHROMIUM_BIN && process.env.LOCALAPPDATA) {
			const chrome = path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe");
			if (fs.existsSync(chrome)) env.CHROMIUM_BIN = chrome;
		}
	}
	const res = spawnSync(process.execPath, ["--enable-source-maps", "--test", "--test-reporter=spec", "--test-timeout=120000", `--test-concurrency=${fileConcurrency}`, ...files], { stdio: "inherit", env });
	if (res.error) throw res.error;
	process.exitCode = res.status ?? 1;
} finally {
	fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
