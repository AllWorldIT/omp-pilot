// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NativePolicy } from "../../src/host/native-policy";
import { nativeApprovalMode, permissionModeInArgs, permissionModeOf, withoutApprovalArgs } from "../../src/shared/permissions";
import { effectiveNativeMode, safePlanTool, planCommandProblem } from "../../src/shared/native-policy";
import { validUiResponse } from "../../src/host/dialogs";

test("native launch intent preserves cached mode and yolo forcing semantics", () => {
	assert.equal(permissionModeInArgs(["--approval-mode", "always-ask", "--approval-mode=write"]), "edits");
	assert.equal(permissionModeInArgs(["--auto-approve", "--approval-mode", "plan"]), "auto");
	assert.equal(permissionModeOf("always-ask-cached"), "cached");
	assert.equal(nativeApprovalMode("cached"), "always-ask-cached");
	assert.equal(nativeApprovalMode("plan"), "always-ask");
	assert.deepEqual(withoutApprovalArgs(["--config", "user.yml", "--approval-mode", "yolo", "--yolo", "--no-extensions"]), ["--config", "user.yml", "--no-extensions"]);
});

test("effective native settings honor overlay, runtime and explicit null reset", () => {
	const state = { global: { tools: { approvalMode: "always-ask-cached" } }, project: {}, configOverlay: {}, overrides: {} };
	assert.equal(effectiveNativeMode(state), "always-ask-cached");
	assert.equal(effectiveNativeMode({ ...state, configOverlay: { tools: { approvalMode: "write" } } }), "write");
	assert.equal(effectiveNativeMode({ ...state, overrides: { tools: { approvalMode: null } } }), "yolo");
	assert.throws(() => effectiveNativeMode({}), /mirror/);
});

test("Plan allows only known builtin filesystem reads and searches", t => {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pilot-plan-read-")));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	fs.writeFileSync(path.join(cwd, "file.ts"), ["const value = 1;", ""].join("\n"));
	const builtin = { name: "read", sourceInfo: { source: "builtin", path: "<builtin:read>" } };
	assert.equal(safePlanTool(builtin, { path: "file.ts:10-20" }, cwd), true);
	assert.equal(safePlanTool(builtin, { path: "." }, cwd), true);
	for (const target of ["xd://bash", "@xd://bash", "agent://Writer", "https://example.com", "report.pdf/page-1.png", "report.docx", ":/tmp/a", "missing.txt"]) assert.equal(safePlanTool(builtin, { path: target }, cwd), false, target);
	assert.equal(safePlanTool({ ...builtin, sourceInfo: { source: "builtin", path: "/custom/read.ts" } }, { path: "file.ts" }, cwd), false);
	assert.equal(safePlanTool({ ...builtin, sourceInfo: { source: "extension", path: "<builtin:read>" } }, { path: "file.ts" }, cwd), false);
	for (const name of ["write", "edit", "ast_edit", "task", "eval", "bash", "browser", "computer", "lsp", "mcp__read"]) assert.equal(safePlanTool({ name, sourceInfo: { source: "builtin", path: `<builtin:${name}>` } }, {}, cwd), false, name);
	assert.equal(safePlanTool({ name: "grep", sourceInfo: { source: "builtin", path: "<builtin:grep>" } }, { pattern: "x" }, cwd), true);
	for (const [name, bytes] of [["renamed.txt", Buffer.from("SQLite format 3\0")], ["binary.txt", Buffer.from([0xff, 0xfe])], ["drawing.txt", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")], ["large.txt", Buffer.alloc(1024 * 1024 + 1, 65)]] as const) {
		fs.writeFileSync(path.join(cwd, name), bytes);
		assert.equal(safePlanTool(builtin, { path: name }, cwd), false, name);
	}
	if (process.platform !== "win32") {
		fs.symlinkSync(path.join(cwd, "renamed.txt"), path.join(cwd, "linked.db"));
		assert.equal(safePlanTool(builtin, { path: "linked.db" }, cwd), false);
		assert.equal(safePlanTool(builtin, { path: "/dev/null" }, cwd), false);
	}
});

test("Plan rejects paths OMP would normalize onto a different SQLite file", t => {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pilot-plan-normalization-")));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const builtin = { name: "read", sourceInfo: { source: "builtin", path: "<builtin:read>" } };
	fs.writeFileSync(path.join(cwd, "data .db"), Buffer.from("SQLite format 3\0"));
	for (const space of ["\u00a0", ...Array.from({ length: 11 }, (_, index) => String.fromCharCode(0x2000 + index)), "\u202f", "\u205f", "\u3000"]) {
		const spelling = `data${space}.db`;
		fs.writeFileSync(path.join(cwd, spelling), ["Harmless UTF-8 text", ""].join("\n"));
		assert.equal(safePlanTool(builtin, { path: spelling }, cwd), false, `U+${space.charCodeAt(0).toString(16)}`);
	}
	assert.equal(safePlanTool(builtin, { path: "data .db" }, cwd), false);
	fs.mkdirSync(path.join(cwd, "~"));
	fs.writeFileSync(path.join(cwd, "~", "plain.txt"), ["Not the user's home file", ""].join("\n"));
	assert.equal(safePlanTool(builtin, { path: "~/plain.txt" }, cwd), false);
});

test("Plan direct execution and delegation shortcuts are denied", () => {
	for (const cmd of [{ type: "bash", command: "touch a" }, { type: "python", code: "x" }, { type: "steer_subagent", message: "write" }, { type: "live_start" }, { type: "prompt", message: "  !touch a" }, { type: "prompt", message: "$print(1)" }, { type: "prompt", message: "/shell touch a" }]) assert.ok(planCommandProblem(cmd));
	assert.equal(planCommandProblem({ type: "prompt", message: "Explore the project" }), undefined);
});

test("dialog responses require the pending method and exact offered option", () => {
	const request = { type: "extension_ui_request" as const, id: "dialog", method: "select", options: ["Approve", "Deny"] };
	assert.equal(validUiResponse(request, { id: "dialog", value: "Approve" }), true);
	assert.equal(validUiResponse(request, { id: "dialog", value: "Approve Once" }), false);
	assert.equal(validUiResponse(request, { id: "dialog", confirmed: true }), false);
	assert.equal(validUiResponse(request, { id: "other", value: "Approve" }), false);
	assert.equal(validUiResponse(request, { id: "dialog", cancelled: true }), true);
});

test("Ask answers preserve native question order and single-select exclusivity", () => {
	const request = { type: "extension_ui_request" as const, id: "ask", method: "ask", questions: [{ id: "first", options: [{ label: "A" }] }, { id: "second", options: [{ label: "B" }] }] };
	const answers = [{ id: "first", selectedOptions: ["A"] }, { id: "second", selectedOptions: ["B"] }];
	assert.equal(validUiResponse(request, { id: "ask", answers }), true);
	assert.equal(validUiResponse(request, { id: "ask", answers: [...answers].reverse() }), false);
	assert.equal(validUiResponse(request, { id: "ask", answers: [{ ...answers[0], customInput: "other" }, answers[1]] }), false);
	assert.equal(validUiResponse(request, { id: "ask", answers: [{ ...answers[0], customInput: "  " }, answers[1]] }), true);
	assert.equal(validUiResponse({ ...request, questions: [{ ...request.questions[0], multi: true }, request.questions[1]] }, { id: "ask", answers: [{ ...answers[0], customInput: "other" }, answers[1]] }), true);
});

test("policy acknowledgement binds session nonce, revision, cwd and process identity", t => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-policy-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	fs.writeFileSync(path.join(directory, "omp-policy.mjs"), ["// packaged gate", ""].join("\n"));
	const policy = new NativePolicy(directory, directory, "pilot-session", "plan", path.join(directory, "host.js"));
	const ack = { ...policy.state, ompPid: 123, ompSessionId: "native-session", nativeMode: "always-ask", extensionNonce: "extension-incarnation-one", quiescent: true };
	fs.writeFileSync(policy.ackFile, JSON.stringify(ack));
	assert.equal(policy.ack(123, "native-session").mode, "plan");
	for (const patch of [{ nonce: "stale" }, { revision: 0 }, { cwd: "/wrong" }, { ompPid: 999 }, { ompSessionId: "wrong" }, { quiescent: false }, { nativeMode: "yolo" }, { extensionNonce: "extension-incarnation-two" }]) {
		fs.writeFileSync(policy.ackFile, JSON.stringify({ ...ack, ...patch }));
		assert.throws(() => policy.ack(123, "native-session"));
	}
	fs.writeFileSync(policy.stateFile, "corrupt");
	assert.throws(() => policy.ack(123, "native-session"));
});
