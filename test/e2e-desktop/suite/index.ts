// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Desktop suite entry point, run by the disposable VS Code extension host.
import { appendFileSync } from "node:fs";
import * as path from "node:path";
import Mocha from "mocha";
import { desktopTestFiles } from "../suite-config.mjs";

export async function run(): Promise<{ selected: number; error?: string }> {
	const grep = process.env.OMP_E2E_GREP || undefined;
	const mocha = new Mocha({ ui: "bdd", color: true, timeout: 60_000, grep, parallel: false, forbidOnly: true, failZero: !grep });
	for (const file of desktopTestFiles(process.env.OMP_E2E_SUITE, process.env.OMP_E2E_BATCH)) {
		mocha.addFile(path.join(__dirname, `${file}.js`));
	}
	const { promise, resolve } = Promise.withResolvers<number>();
	const diagnostics: string[] = [];
	const progressFile = process.env.OMP_E2E_PROGRESS;
	// Extension-host console output is not reliably forwarded to the launcher.
	const report = (line: string) => {
		if (progressFile) appendFileSync(progressFile, `Desktop tests: ${line}\n`);
	};
	let started = 0;
	const runner = mocha.run(resolve);
	runner.on("start", () => report(`${runner.total} selected`));
	runner.on("test", test => report(`[${++started}/${runner.total}] ${test.fullTitle()}`));
	runner.on("fail", (test, error: Error) => {
		const testFrame = error.stack?.split("\n").find(line => /(?:\.test\.ts|\.test\.js):\d+/.test(line));
		diagnostics.push(`${test.fullTitle()}: ${error.message}${testFrame ? `\n${testFrame}` : ""}`);
		report(`FAIL ${test.fullTitle()}: ${error.message.replace(/\s*\n\s*/g, " ")}`);
	});
	const failures = await promise;
	report(`finished (${failures} Mocha failure${failures === 1 ? "" : "s"}); waiting for the editor to exit`);
	if (failures > 0) {
		const error = runner.total === 0
			? "No desktop e2e tests registered for this batch"
			: [`${failures} desktop e2e test(s) failed`, ...diagnostics].join("\n");
		return { selected: runner.total, error };
	}
	return { selected: runner.total };
}
