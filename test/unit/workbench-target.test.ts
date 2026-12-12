// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { selectPrimaryWorkbench } from "../e2e-desktop/suite/workbench-target";

const primary = { id: "primary", type: "page", url: "vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html", webSocketDebuggerUrl: "ws://primary" };
const second = { id: "second", type: "page", url: "vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html", webSocketDebuggerUrl: "ws://second" };

test("primary workbench pin rejects ambiguous startup targets", () => {
	assert.throws(() => selectPrimaryWorkbench([primary, second]), /ambiguous targets primary, second/);
});

test("pinned primary remains selected when another workbench is listed first", () => {
	assert.equal(selectPrimaryWorkbench([second, primary], "primary").webSocketDebuggerUrl, "ws://primary");
});

test("a secondary workbench cannot replace a missing pinned primary", () => {
	assert.throws(() => selectPrimaryWorkbench([second], "primary"), /Pinned desktop workbench primary is no longer available/);
});
