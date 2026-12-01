// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as esbuild from "esbuild";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");
const desktopOutDir = process.argv.find(arg => arg.startsWith("--desktop-outdir="))?.slice("--desktop-outdir=".length);
const outDir = desktopOutDir ?? "out";
if (desktopOutDir !== undefined && (!desktopOutDir || production || watch || path.resolve(outDir) === path.resolve("out"))) {
	throw new Error("The desktop build requires a fresh output directory outside the standard build path and cannot use --production or --watch");
}
const common = { bundle: true, sourcemap: !production, minify: production, logLevel: "info", target: "es2022" };
const node = { ...common, platform: "node", format: "cjs" };
const browser = { ...common, platform: "browser", format: "iife" };
const builds = [
	{ ...node, entryPoints: ["src/host/main.ts"], outfile: path.join(outDir, "host.js") },
	{ ...common, platform: "node", format: "esm", entryPoints: ["src/host/omp-policy.ts"], outfile: path.join(outDir, "omp-policy.mjs") },
	{ ...node, entryPoints: ["src/server/main.ts"], outfile: path.join(outDir, "server.js") },
	{ ...node, entryPoints: ["src/ext/extension.ts"], outfile: path.join(outDir, "extension.js"), external: ["vscode"] },
	{ ...node, entryPoints: ["src/bridge/mcp.ts"], outfile: path.join(outDir, "mcp.js") },
	{
		...browser, entryPoints: ["src/webview/main.ts"], outfile: path.join(outDir, "webview.js"),
		define: { __PILOT_DESKTOP_TEST__: String(desktopOutDir !== undefined) },
	},
	{ ...common, entryPoints: ["src/webview/style.css"], outfile: path.join(outDir, "webview.css") },
	{ ...browser, entryPoints: ["src/kanban/main.ts"], outfile: path.join(outDir, "kanban.js") },
	{ ...common, entryPoints: ["src/kanban/style.css"], outfile: path.join(outDir, "kanban.css") },
];

if (!desktopOutDir) fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir);
if (watch) {
	const contexts = await Promise.all(builds.map(options => esbuild.context(options)));
	let pending = true;
	let running = false;
	let stopping = false;
	let timer;
	const publish = () => {
		const buildMarker = path.join(outDir, "dev-build.json");
		fs.writeFileSync(`${buildMarker}.tmp`, JSON.stringify({ generation: randomUUID() }));
		fs.renameSync(`${buildMarker}.tmp`, buildMarker);
		console.log("[dev] build finished");
	};
	async function rebuild() {
		if (running || stopping) return;
		running = true;
		try {
			while (pending && !stopping) {
				pending = false;
				console.log("[dev] build started");
				const results = await Promise.allSettled(contexts.map(context => context.rebuild()));
				// A save during the cycle must be incorporated before notifying the debug window.
				if (!pending && !stopping && results.every(result => result.status === "fulfilled")) publish();
			}
		} finally {
			running = false;
		}
	}
	function changed() {
		pending = true;
		clearTimeout(timer);
		timer = setTimeout(() => void rebuild().catch(fatal), 100);
	}
	const sourceWatcher = fs.watch("src", { recursive: true }, changed);
	const configWatcher = fs.watch(".", (_event, filename) => {
		if (["tsconfig.json", "package.json", "package-lock.json"].includes(filename?.toString())) changed();
	});
	async function stop(code) {
		if (stopping) return;
		stopping = true;
		clearTimeout(timer);
		sourceWatcher.close();
		configWatcher.close();
		await Promise.allSettled(contexts.map(context => context.dispose()));
		process.exitCode = code;
	}
	function fatal(error) {
		console.error(error);
		void stop(1);
	}
	sourceWatcher.on("error", fatal);
	configWatcher.on("error", fatal);
	process.once("SIGINT", () => void stop(130));
	process.once("SIGTERM", () => void stop(143));
	await rebuild();
} else {
	await Promise.all(builds.map(options => esbuild.build(options)));
}
