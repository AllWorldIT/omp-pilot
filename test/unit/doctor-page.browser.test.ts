// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=doctor-page.browser npm run test:unit
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";
import type { Report } from "../../src/ext/doctor-report";
import { reportToHtml } from "../../src/ext/views/doctor-page";

async function verifyDoctorPage(longPath: string): Promise<void> {
	const report: Report = {
		generatedAt: Date.now(),
		sections: [{
			title: "omp",
			checks: [
				{ level: "error", title: "ompPilot.path points to a missing file", detail: longPath, fixes: [{ label: "Set path…", command: "ompPilot.setOmpPath" }] },
				{ level: "info", title: "Long output", code: "long-code-token-".repeat(80) },
			],
		}],
	};
	const nonce = randomBytes(18).toString("base64");
	const html = reportToHtml(report).replace(
		`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">`,
		`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline';">`,
	);
	const script = `<script nonce="${nonce}">document.documentElement.dataset.browserStep="viewport-320";document.addEventListener("test-browser-step",()=>{try{document.querySelector("#test-result").textContent=JSON.stringify((${verifyRenderedPage.toString()})(${JSON.stringify(longPath)}));}catch(error){document.querySelector("#test-result").textContent=JSON.stringify({error:String(error?.stack??error)});}});</script>`;
	const pageHtml = html.replace("</body>", '<pre id="test-result" hidden>PENDING</pre>' + script + "</body>");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-doctor-page-"));
	try {
		const page = path.join(dir, "index.html");
		fs.writeFileSync(page, pageHtml);
		const chromium = process.env.CHROMIUM_BIN ?? (process.env.PATH ?? "").split(path.delimiter)
			.flatMap(entry => ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome.exe"].map(name => path.join(entry, name)))
			.find(file => fs.existsSync(file));
		assert.ok(chromium, "Chromium is required; set CHROMIUM_BIN to its executable");
		const url = pathToFileURL(page).href;
		const profile = path.join(dir, "profile");
		const steps: BrowserStep[] = [["viewport-320", "Emulation.setDeviceMetricsOverride", { width: 320, height: 700, deviceScaleFactor: 1, mobile: false }]];
		const controller = new AbortController();
		const resultPromise = readBrowserResult(chromium, url, profile, "#test-result");
		const driving = driveBrowser(url, profile, steps, controller.signal).catch(error => {
			if (!controller.signal.aborted) throw error;
		});
		const [encoded] = await Promise.all([resultPromise.finally(() => controller.abort()), driving]);
		const browserResult = JSON.parse(encoded) as { error?: string; width: number; pathFragments: number; suffixVisible: boolean; pathWithinViewport: boolean; pageHasNoHorizontalOverflow: boolean; codeScrollsLocally: boolean; setPathFocusable: boolean };
		assert.equal(browserResult.error, undefined, browserResult.error);
		assert.equal(browserResult.width, 320);
		assert.ok(browserResult.pathFragments > 1, "The long path must wrap into multiple rendered text fragments");
		assert.ok(browserResult.suffixVisible, "The complete diagnostic suffix must have visible text bounds");
		assert.ok(browserResult.pathWithinViewport, "Every path text fragment must fit within the narrow viewport");
		assert.ok(browserResult.pageHasNoHorizontalOverflow, "The document must not pan horizontally");
		assert.ok(browserResult.codeScrollsLocally, "Long code must scroll inside its own preformatted block");
		assert.ok(browserResult.setPathFocusable, "Set path must remain a reachable native link");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
function verifyRenderedPage(longPath: string): { width: number; pathFragments: number; suffixVisible: boolean; pathWithinViewport: boolean; pageHasNoHorizontalOverflow: boolean; codeScrollsLocally: boolean; setPathFocusable: boolean } {
	const width = document.documentElement.clientWidth;
	const setPath = [...document.querySelectorAll<HTMLAnchorElement>("a.button")].find(anchor => anchor.textContent === "Set path…");
	const check = setPath?.closest("li");
	const detail = check?.querySelector<HTMLElement>(".detail");
	const pre = document.querySelector<HTMLElement>("li pre");
	if (!detail || !setPath || !pre) throw new Error("Missing rendered diagnostic detail, Set path link, or code block");
	const walker = document.createTreeWalker(detail, NodeFilter.SHOW_TEXT);
	let pathNode: Text | null = null;
	while (walker.nextNode()) {
		if (walker.currentNode.textContent?.includes(longPath)) {
			pathNode = walker.currentNode as Text;
			break;
		}
	}
	if (!pathNode) throw new Error("The complete missing path is not present in the rendered detail");
	const pathRange = document.createRange();
	pathRange.selectNodeContents(pathNode);
	const fragments = [...pathRange.getClientRects()];
	const detailBounds = detail.getBoundingClientRect();
	const pathWithinViewport = fragments.length > 1 && fragments.every(rect => rect.left >= detailBounds.left - 1 && rect.right <= detailBounds.right + 1 && rect.left >= -1 && rect.right <= width + 1);
	const suffix = longPath.slice(-16);
	const suffixRange = document.createRange();
	suffixRange.setStart(pathNode, pathNode.textContent!.indexOf(suffix));
	suffixRange.setEnd(pathNode, pathNode.textContent!.length);
	const suffixBounds = suffixRange.getBoundingClientRect();
	pre.scrollLeft = pre.scrollWidth;
	setPath.focus();
	return {
		width,
		pathFragments: fragments.length,
		suffixVisible: suffixBounds.width > 0 && suffixBounds.left >= -1 && suffixBounds.right <= width + 1,
		pathWithinViewport,
		pageHasNoHorizontalOverflow: document.documentElement.scrollWidth <= width && document.body.scrollWidth <= document.body.clientWidth + 1,
		codeScrollsLocally: pre.scrollWidth > pre.clientWidth && pre.scrollLeft > 0 && document.documentElement.scrollLeft === 0,
		setPathFocusable: document.activeElement === setPath && setPath.getAttribute("href") === "command:ompPilot.setOmpPath",
	};
}

test("Doctor report wraps long paths and confines code scrolling at 320px", async () => {
	const longPath = `/home/alice/${"a".repeat(180)}/omp-distinctive-suffix`;
	await verifyDoctorPage(longPath);
});
