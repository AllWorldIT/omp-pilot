#!/usr/bin/env node
// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// One build per invocation, one disposable editor per batch. No user profile or running editor is reused.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { finishBatchFiles, runDesktopBatch } from "./batch.mjs";
import { installExtension } from "./build-install.mjs";
import { withDesktopDisplay } from "./display.mjs";
import { resolveDesktopEditor } from "./editors.mjs";
import { configureDesktopRun, desktopTestFiles } from "./suite-config.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");

function readLiveModel(env) {
	const missing = ["PLEXUS_API_KEY", "PLEXUS_API_URL", "PI_SLOW_MODEL"].filter(name => !env[name]?.trim());
	if (missing.length) {
		console.log(`Skipping live AI desktop tests: missing ${missing.join(", ")}`);
		return undefined;
	}
	let url;
	try {
		url = new URL(env.PLEXUS_API_URL.trim());
	} catch {
		throw new Error("PLEXUS_API_URL must be a valid HTTPS API base URL");
	}
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
		throw new Error("PLEXUS_API_URL must be an HTTPS API base URL without credentials, query or fragment");
	}
	if (url.pathname === "/") url.pathname = "/v1";
	const selector = env.PI_SLOW_MODEL.trim().replace(/^plexus\//, "");
	const id = selector.replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
	if (!id || /\s/.test(id)) throw new Error("PI_SLOW_MODEL must name a Plexus model");
	return { id, selector: `plexus/${selector}`, baseUrl: url.href.replace(/\/+$/, "") };
}

async function main() {
	const { mode, env, editors, batches, displayMode } = configureDesktopRun(process.argv.slice(2), process.env);
	const liveModel = mode === "live" ? readLiveModel(process.env) : undefined;
	if (mode === "live" && !liveModel) return;
	const timeoutMs = Number(process.env.OMP_E2E_TIMEOUT_MS ?? 30 * 60_000);
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
		throw new Error("OMP_E2E_TIMEOUT_MS must be an integer from 1 to 2147483647");
	}
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-e2e-"));
	const artifacts = process.env.OMP_E2E_ARTIFACTS ? path.resolve(process.env.OMP_E2E_ARTIFACTS) : undefined;
	const summary = { mode, passed: false, batches: [] };
	const unmatched = [];
	const controller = new AbortController();
	const interrupted = signal => {
		process.exitCode = 128 + os.constants.signals[signal];
		controller.abort(new Error(`Desktop run interrupted by ${signal}`));
	};
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
	for (const signal of signals) process.on(signal, interrupted);
	try {
		const executables = new Map();
		for (const product of editors) {
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]);
			executables.set(product, await resolveDesktopEditor(product, { repo, env: process.env, signal }));
		}
		controller.signal.throwIfAborted();
		const installed = await installExtension(root, batches.flatMap(batch => desktopTestFiles(mode, batch)), controller.signal);
		const errors = [];
		await withDesktopDisplay(displayMode, controller.signal, async display => {
			const signal = display.signal ? AbortSignal.any([controller.signal, display.signal]) : controller.signal;
			for (const [product, executable] of executables) {
				let selected = 0;
				let failed = false;
				for (const batch of batches) {
					signal.throwIfAborted();
					const receipt = await runDesktopBatch({ root, repo, installed, executable, product, mode, batch, display, env, liveModel, timeoutMs, signal });
					summary.batches.push(receipt);
					if (receipt.passed && !receipt.selected) unmatched.push(receipt);
					else finishBatchFiles(root, artifacts, receipt);
					selected += receipt.selected;
					if (!receipt.passed) {
						failed = true;
						errors.push(`${product}/${batch}: ${receipt.error}`);
					}
					// Never start another editor unless we have finished teardown of the last one.
					if (receipt.teardownError) throw new Error(receipt.teardownError);
				}
				if (!failed && !selected) errors.push(`${product}: no desktop tests matched ${JSON.stringify(env.OMP_E2E_GREP ?? "")} in ${batches.join(", ")}`);
			}
		});
		controller.signal.throwIfAborted();
		if (errors.length) throw new Error(errors.join("\n"));
		summary.passed = true;
	} catch (error) {
		summary.error = error.message;
		throw error;
	} finally {
		for (const signal of signals) process.off(signal, interrupted);
		// Zero matches are valid in one batch, not across the whole product. Only now is its retention decision known.
		for (const receipt of unmatched) {
			const miss = !summary.passed && !summary.batches.some(other => other.product === receipt.product && other.selected > 0);
			finishBatchFiles(root, artifacts, receipt, miss);
		}
		let keep = !summary.passed || Boolean(process.env.OMP_E2E_KEEP);
		const json = artifacts || keep ? JSON.stringify(summary, null, 2) + "\n" : undefined;
		if (artifacts) {
			try {
				fs.mkdirSync(artifacts, { recursive: true });
				fs.writeFileSync(path.join(artifacts, "desktop-summary.json"), json);
			} catch (error) {
				keep = true;
				process.exitCode ||= 1;
				console.error(`Could not publish desktop summary: ${error.message}`);
			}
		}
		if (keep) {
			fs.writeFileSync(path.join(root, "desktop-summary.json"), json);
			console.log(`Desktop run retained in ${root}`);
		} else fs.rmSync(root, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	console.error(`Desktop tests failed: ${error.message}`);
	process.exitCode ||= 1;
}
