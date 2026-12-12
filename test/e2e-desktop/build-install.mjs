// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureProcessEnv } from "../fixture-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const timeoutMs = 120_000;

/** Build and stage the disposable extension in an owned process group. */
export async function installExtension(root, files, signal) {
	const absoluteRoot = path.resolve(root);
	signal?.throwIfAborted();
	const home = path.join(absoluteRoot, "build-home");
	fs.mkdirSync(home);
	const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), "--worker", absoluteRoot, ...files], {
		stdio: "inherit", env: fixtureProcessEnv(home),
		detached: true,
		windowsHide: true,
	});

	let failure;
	let deadline;
	const stop = reason => {
		failure ??= reason;
		killWorkerTree(worker);
	};
	const abort = () => stop(signal.reason ?? new Error("Extension installation cancelled"));
	if (signal) signal.addEventListener("abort", abort, { once: true });
	deadline = setTimeout(() => stop(new Error(`Extension install exceeded ${timeoutMs} ms`)), timeoutMs);

	try {
		const { code, signal: exitSignal } = await new Promise(resolve => {
			worker.once("error", error => { failure ??= error; });
			worker.once("close", (code, signal) => resolve({ code, signal }));
		});
		if (failure) throw failure;
		if (code !== 0) throw new Error(`Extension install worker exited with ${code ?? exitSignal}`);
		return path.join(absoluteRoot, "pilot-extension");
	} finally {
		clearTimeout(deadline);
		if (signal) signal.removeEventListener("abort", abort);
	}
}

function killWorkerTree(worker) {
	if (!worker.pid) return;
	if (process.platform === "win32") {
		const result = spawnSync("taskkill", ["/pid", String(worker.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
		if (!result.error && result.status === 0) return;
	}
	try {
		if (process.platform === "win32") worker.kill("SIGKILL");
		else process.kill(-worker.pid, "SIGKILL");
	} catch {
		worker.kill("SIGKILL");
	}
}

async function installInWorker(root, files) {
	const { build } = await import("esbuild");
	const installed = path.join(root, "pilot-extension");
	fs.mkdirSync(installed);

	const child = spawn(process.execPath, ["build.mjs", `--desktop-outdir=${path.join(installed, "out")}`], {
		cwd: repo, stdio: "inherit",
	});
	const { code, signal } = await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	if (code !== 0) throw new Error(`Extension build exited with ${code ?? signal}`);

	fs.cpSync(path.join(repo, "media"), path.join(installed, "media"), { recursive: true });
	const banner = path.join("docs", "images", "pilot-banner.svg");
	fs.mkdirSync(path.join(installed, path.dirname(banner)), { recursive: true });
	fs.copyFileSync(path.join(repo, banner), path.join(installed, banner));
	await build({
		entryPoints: ["native-entry", ...files].map(file => path.join(here, "suite", `${file}.ts`)),
		outdir: path.join(installed, "desktop-tests"), bundle: true, platform: "node", format: "cjs",
		target: "es2022", sourcemap: "inline", external: ["vscode", "mocha"], logLevel: "warning",
	});
	fs.symlinkSync(path.join(repo, "node_modules"), path.join(installed, "node_modules"), "junction");
	const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	fs.writeFileSync(path.join(installed, "package.json"), JSON.stringify({ ...manifest, main: "./desktop-tests/native-entry.js" }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "--worker") {
	try {
		await installInWorker(process.argv[3], process.argv.slice(4));
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	}
}
