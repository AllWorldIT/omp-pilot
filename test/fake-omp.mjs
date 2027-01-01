#!/usr/bin/env node
// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Scripted stand-in for `omp --mode rpc-ui`: speaks the JSONL RPC framing (ready, responses,
// agent/message/tool events stamped with messageId) without calling any model.
//
// Prompt text drives the behaviour:
//   echo <text>                     stream <text> back as assistant text
//   write <relpath> <content...>    `write` tool call that really writes the file
//   edit <relpath> <old> => <new>   `edit` tool call that really replaces the first <old>
//   ask                             `ask` dialog (alpha/beta); answers "chose <label>"
//   ask-form [with-timeout]         OMP 19.1 HTML `form` dialog, submitted by field name
//   ask-queued                      two built-in ask tool calls emitted together, forms opened serially
//   ask-concurrently                pending ask and form requests alongside a Todo
//   slow <ms>                       bash-like tool running <ms> with partial updates; abortable
//   /<word> ...                     slash command: command_output only, agentInvoked:false
//   fail [message]                  model request error: stopReason "error", prompt_result status "error"
//   rpc-delivery-failure            drop the policy ack, wait for .release-rpc-failure, then exit 1
//   rpc-delivery-failure-after-exit exit 1 while a helper holds RPC output open for teardown tests
//   rpc-burst                       emit .release-rpc-burst frames with an optional reader checkpoint, then settle
//   anything else                   echoed back
//   presentation [suffix]           native retained status/widget/title/composer/subagent updates
//   presentation-clear              remove native status/widget state
//   benchmark-composer <tasks> <rowsPerTask> [absolute gate path]  stream benchmark rows
//     With a gate, pause after 1, ceil(total/2), ceil(3*total/4), and total rows until its
//     numeric contents reach each count. Release the final gate before task completions.
//   [Task i/n from the queue] <title>…  (host task-queue wrapper) scripted by <title> as above
//
// Env:
//   FAKE_OMP_SESSIONS  directory for transcript files (default: <tmp>/fake-omp-pilot)
//   FAKE_OMP_POLICY_ROOT  required fixture-owned directory for policy synchronization files
//   FAKE_OMP_LOG       append argv and every received command (JSONL) here, for assertions
//   FAKE_OMP_DELAY     ms between streamed frames (default 15)
//   FAKE_OMP_CHUNK_BYTES  protocol-v2 payload size (1..256 KiB); physical limit remains 1 MiB
//   FAKE_OMP_TOOL_DELAY  ms between tool_execution_start and the tool touching files (default 30;
//                      0 = same tick, like a fast real tool)
//   FAKE_OMP_READY_DELAY  ms to wait before emitting `ready` (default 0), to simulate slow startup
//   FAKE_OMP_SILENT_FAILURE=1  skip the stderr diagnostic for rpc-delivery-failure
//   FAKE_OMP_DROP_ACK_ON_STOP=1  remove the policy acknowledgement on stdin close, like native shutdown
//   FAKE_OMP_NO_MODELS=1  `get_available_models` returns none (like a fresh install with no login)
//   .fake-omp-live-failure in --cwd: one-shot `alsa-with-end` or `alsa-without-end` start failure, then retry normally
//   FAKE_OMP_REPLIES      JSON file of scripted replies per prompt (see runReply), for demos
//   FAKE_OMP_DEMO=1       real-looking model names and token prices, for screenshots
//   FAKE_OMP_AUTO_TITLE=1 name the session after the first prompt ("Auto: <prompt>") unless a client
//                      set a name, like omp's title generator (which a user-set name disables)
//
// `--approval-mode always-ask` (what the host passes) makes write/edit/bash tool calls wait for an
// approval `select` ("Allow tool: <name>", Approve / … / Deny) like omp does.
//
// `--restore` with `--mode` exits 2 with omp's error, like real omp (restore is interactive-only).

import { spawn } from "node:child_process";
import { once } from "node:events";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

// ---------- args / env ----------
const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === "--version") {
	process.stdout.write("omp/19.0.0\n");
	process.exit(0);
}
function flag(name) {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
}
const cwd = path.resolve(flag("--cwd") ?? process.cwd());
if (argv[0] === "--rpc-exit-follower") {
	// The host closes this inherited input pipe when it observes the original fake's exit.
	const exited = once(process.stdin, "end");
	process.stdin.resume();
	await exited;
	process.stdout.write(`${JSON.stringify({ type: "notice", level: "info", message: "Fake OMP exited; output is still open" })}\n`);
	await waitForWorkspaceGate(".release-rpc-failure", AbortSignal.timeout(8000));
	await writeDeliveryFailure();
	process.exit(0);
}
const resumeFile = flag("--resume");
const forkFile = flag("--fork");
let approvalMode = flag("--approval-mode") ?? "yolo";
const sessionsDir = process.env.FAKE_OMP_SESSIONS || path.join(os.tmpdir(), "fake-omp-pilot");
const logFile = process.env.FAKE_OMP_LOG;
const DELAY = Number(process.env.FAKE_OMP_DELAY ?? 15);
const CHUNK_BYTES = Math.min(256 * 1024, Math.max(1, Number(process.env.FAKE_OMP_CHUNK_BYTES ?? 256 * 1024)));
const TOOL_DELAY = Number(process.env.FAKE_OMP_TOOL_DELAY ?? 30);
const READY_DELAY = Number(process.env.FAKE_OMP_READY_DELAY ?? 0);
fs.mkdirSync(sessionsDir, { recursive: true });

// `mono`: ms on the system's monotonic clock (process.hrtime), comparable across processes and immune to
// wall-clock steps (NTP, WSL2), for ordering and interval assertions.
function debug(entry) {
	if (logFile) fs.appendFileSync(logFile, `${JSON.stringify({ mono: Number(process.hrtime.bigint()) / 1e6, pid: process.pid, ...entry })}\n`);
}
// Session Settings lists configuration; host overlays query disabledExtensions.
if (argv[0] === "config") {
	debug({ kind: "config", argv });
	const value = argv[2] === "disabledExtensions" ? JSON.parse(process.env.FAKE_OMP_DISABLED_EXTENSIONS || "[]") : null;
	process.stdout.write(`${JSON.stringify(argv[1] === "list" ? {} : { key: argv[2], value })}\n`);
	process.exit(0);
}
debug({ kind: "argv", argv, cwd: process.cwd() });
if (argv[0] === "share") {
	// Desktop coverage verifies dispatch without publishing any transcript.
	process.stdout.write("Share request recorded locally by fake OMP.\n");
	process.exit(0);
}
if ((["login", "setup", "update"].includes(argv[0]) && argv.length === 1) || argv[0] === "cleanse") process.exit(0);
if (argv[1] === "list" && argv.length === 2 && (argv[0] === "plugin" || argv[0] === "skill")) {
	process.stdout.write(`@fixture/local-${argv[0]}\n`);
	process.exit(0);
}
if (argv[0] === "skill" && argv[1] === "search") {
	process.stdout.write(`@fixture/${argv[2]}\n`);
	process.exit(0);
}
if ((argv[0] === "plugin" || argv[0] === "skill") && ["install", "uninstall", "upgrade", "update", "doctor"].includes(argv[1])) process.exit(0);
if (argv[0] === "usage" || (argv[0] === "stats" && argv[1] === "--summary")) {
	process.stdout.write(argv[0] === "usage" ? "Fixture provider: 42 requests remaining\n" : "Fixture statistics: 8 completed turns\n");
	process.exit(0);
}
if (argv[0] === "skill" && argv[1] === "list" && argv.includes("--json")) {
	process.stdout.write(`${JSON.stringify({ skills: [] })}\n`);
	process.exit(0);
}
if (argv.includes("--restore") && argv.includes("--mode")) {
	process.stderr.write("Error: --restore requires an interactive terminal (not --print or --mode).\n");
	process.exit(2);
}

if (process.env.FAKE_OMP_STARTUP_ERROR === "1") {
	process.stderr.write("Error: no usable provider api_");
	process.stderr.write(["key=sk-this-is-a-test-secret", "Run omp --help for usage information.", ""].join("\n"), () => process.exit(1));
	await new Promise(() => {});
}
// ---------- models ----------
const DEMO = process.env.FAKE_OMP_DEMO === "1";
const MODELS = DEMO
	? [
			{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", api: "fake", contextWindow: 200000, maxTokens: 64000, reasoning: true, input: ["text", "image"] },
			{ provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5", api: "fake", contextWindow: 200000, maxTokens: 64000, reasoning: true, input: ["text", "image"] },
			{ provider: "openai", id: "gpt-5.1", name: "GPT-5.1", api: "fake", contextWindow: 400000, maxTokens: 128000, reasoning: true, input: ["text", "image"] },
			{ provider: "google", id: "gemini-3-pro", name: "Gemini 3 Pro", api: "fake", contextWindow: 1000000, maxTokens: 64000, reasoning: true, input: ["text", "image"] },
		]
	: [
			{ provider: "fake", id: "fake-model", name: "Fake Model", api: "fake", contextWindow: 200000, maxTokens: 32000, reasoning: true, thinking: { mode: "effort", efforts: ["minimal", "low", "medium", "high"], defaultLevel: "low" }, input: ["text", "image"] },
			{ provider: "fake", id: "fake-mini", name: "Fake Mini", api: "fake", contextWindow: 100000, maxTokens: 8000, reasoning: false, input: ["text"] },
		];
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];
// `--model provider/id` (or a bare id) picks the starting model, like omp's flag.
let model = MODELS.find(m => [`${m.provider}/${m.id}`, m.id].includes(flag("--model") ?? "")) ?? MODELS[0];
let thinkingLevel = "medium";
// `omp models [find <pattern>] --json` (the omp-pilot models list).
if (argv[0] === "models") {
	const pattern = argv[1] === "find" ? (argv[2] ?? "").toLowerCase() : "";
	const models = MODELS.filter(m => !pattern || `${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(pattern)).map(m => ({ ...m, kind: "chat", selector: `${m.provider}/${m.id}` }));
	process.stdout.write(`${JSON.stringify({ models })}\n`);
	process.exit(0);
}

// ---------- session file ----------
let sessionFile = "";
let sessionId = "";
let sessionName;
let messages = [];
let entryIds = [];
let goal;
let subagentSnapshots = [];
let presentationSeq = 0;

function newId() {
	return crypto.randomBytes(4).toString("hex");
}

function createSessionFile(parentSession, entries = "") {
	sessionId = crypto.randomUUID();
	const timestamp = new Date().toISOString();
	sessionFile = path.join(sessionsDir, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
	const header = JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp, cwd, parentSession });
	fs.writeFileSync(sessionFile, `${header}\n${entries}`);
}

function startSession(initial = [], parentSession) {
	createSessionFile(parentSession);
	sessionName = undefined;
	messages = [];
	entryIds = [];
	subagentSnapshots = [];
	for (const m of initial) persistMessage(m);
}

function loadSession(file, fork = false) {
	const source = path.resolve(file);
	const contents = fs.readFileSync(source, "utf8");
	const delimiter = contents.indexOf("\n");
	const headerLine = delimiter < 0 ? contents : contents.slice(0, delimiter);
	const entries = delimiter < 0 ? "" : contents.slice(delimiter + 1);
	const header = headerLine ? JSON.parse(headerLine) : undefined;
	if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) throw new Error(`Could not ${fork ? "fork" : "resume"} transcript ${file}: invalid or empty session header`);
	messages = [];
	entryIds = [];
	sessionName = undefined;
	for (const line of entries.split("\n")) {
		if (!line) continue;
		const entry = JSON.parse(line);
		if (entry.type === "message") {
			messages.push(entry.message);
			entryIds.push(entry.id ?? newId());
		} else if (entry.type === "compaction" && entry.firstKeptEntryId === undefined) {
			// finishCompact replaces the live fake conversation with the summary.
			messages = [{ role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore, timestamp: Date.parse(entry.timestamp) }];
			entryIds = [entry.id ?? newId()];
		} else if (entry.type === "session_info") sessionName = entry.name;
	}
	if (fork) {
		// Preserve record IDs, timestamps and non-message history, without changing the source.
		createSessionFile(header.id, entries && !entries.endsWith("\n") ? `${entries}\n` : entries);
	} else {
		sessionFile = source;
		sessionId = header.id;
	}
}

function appendEntry(entry) {
	fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
}

function persistMessage(message) {
	const id = newId();
	messages.push(message);
	entryIds.push(id);
	appendEntry({ type: "message", id, timestamp: new Date().toISOString(), message });
}

if (forkFile) loadSession(forkFile, true);
else if (resumeFile) loadSession(resumeFile);
else startSession();
if (process.env.FAKE_OMP_ACTIVE_SUBAGENT === "1") {
	subagentSnapshots = [{ id: "writer", index: 0, agent: "writer", status: "running", ...(process.env.FAKE_OMP_ACTIVE_SUBAGENT_HISTORY ? { sessionFile: path.join(sessionsDir, "writer.jsonl") } : {}) }];
}

// The fake's policy files are fixture-owned; never infer authority from the pilot home or temp dir.
function policyPaths() {
	const names = ["OMP_PILOT_POLICY_STATE", "OMP_PILOT_POLICY_CONFIG", "OMP_PILOT_POLICY_ACK"];
	const values = names.map(name => process.env[name]);
	if (values.every(value => !value)) return undefined;
	const rootValue = process.env.FAKE_OMP_POLICY_ROOT;
	if (!rootValue || !path.isAbsolute(rootValue)) throw new Error("FAKE_OMP_POLICY_ROOT must be an explicit absolute fixture directory");
	const root = fs.realpathSync(rootValue);
	if (!fs.statSync(root).isDirectory()) throw new Error("FAKE_OMP_POLICY_ROOT must be a directory");
	const inside = (directory, candidate) => {
		const relative = path.relative(directory, candidate);
		return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
	};
	const checked = values.map((value, index) => {
		if (!value || !path.isAbsolute(value)) throw new Error(`Missing or relative ${names[index]}`);
		const resolved = path.resolve(value);
		// macOS temp roots can have both a /var and a canonical /private/var spelling.
		if (!inside(rootValue, resolved) && !inside(root, resolved)) throw new Error(`${names[index]} is outside FAKE_OMP_POLICY_ROOT`);
		if (index === 2) {
			const parent = fs.realpathSync(path.dirname(resolved));
			if (!inside(root, parent)) throw new Error(`${names[index]} parent is outside FAKE_OMP_POLICY_ROOT`);
			const target = path.join(parent, path.basename(resolved));
			if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${names[index]} must not be a symlink`);
			return target;
		}
		const actual = fs.realpathSync(resolved);
		if (!inside(root, actual)) throw new Error(`${names[index]} is outside FAKE_OMP_POLICY_ROOT`);
		return actual;
	});
	return { state: checked[0], config: checked[1], ack: checked[2] };
}

// Capability emulator: the host still requires the same session-bound acknowledgement as real OMP.
function synchronizePolicy() {
	const files = policyPaths();
	if (!files || process.env.FAKE_OMP_POLICY_MISSING === "1") return;
	const policy = JSON.parse(fs.readFileSync(files.state, "utf8"));
	const config = fs.readFileSync(files.config, "utf8");
	approvalMode = /approvalMode: (\S+)/.exec(config)?.[1] ?? process.env.FAKE_OMP_APPROVAL_DEFAULT ?? "yolo";
	const ack = { ...policy, ompPid: process.pid, ompSessionId: sessionId, nativeMode: approvalMode, quiescent: true, extensionNonce: `fake-policy-extension-${process.pid}` };
	if (process.env.FAKE_OMP_POLICY_STALE === "1") ack.nonce = "stale";
	if (process.env.FAKE_OMP_POLICY_ERROR === "1") ack.error = "Unsupported OMP policy capability: settings.mirrorState unavailable";
	// Replace the directory entry, not the contents of a potentially hard-linked ACK.
	const temporary = `${files.ack}.${crypto.randomUUID()}.tmp`;
	fs.writeFileSync(temporary, JSON.stringify(ack), { flag: "wx", mode: 0o600 });
	try {
		fs.renameSync(temporary, files.ack);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}
synchronizePolicy();

function removePolicyAck() {
	const files = policyPaths();
	if (files) fs.rmSync(files.ack, { force: true });
}

// ---------- output ----------
let protocolV2 = false;
let chunkSeq = 0;
function out(frame) {
	if (frame.type === "extension_ui_request" && ["setStatus", "setWidget", "setTitle", "set_editor_text"].includes(frame.method) && frame.statusKey !== "__omp_pilot_session" && process.env.OMP_PILOT_PRESENTATION_TOKEN) {
		out({ type: "extension_ui_request", id: `marker-${++presentationSeq}`, method: "setStatus", statusKey: "__omp_pilot_session", statusText: `${process.env.OMP_PILOT_PRESENTATION_TOKEN}:${sessionId}` });
	}
	const line = Buffer.from(JSON.stringify(frame));
	if (!protocolV2 || line.length + 1 <= 1024 * 1024) {
		process.stdout.write(`${line}\n`);
		return;
	}
	// Protocol v2: oversized frames go out as base64 rpc_chunk pieces, like real omp.
	const chunkId = `chunk-${++chunkSeq}`;
	const count = Math.ceil(line.length / CHUNK_BYTES);
	for (let index = 0; index < count; index++) {
		const data = line.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).toString("base64");
		process.stdout.write(`${JSON.stringify({ type: "rpc_chunk", chunkId, index, count, byteLength: line.length, data })}\n`);
	}
}
function respond(cmd, data, extra = {}) {
	out({ id: cmd.id, type: "response", command: cmd.type, success: true, ...(data === undefined ? {} : { data }), ...extra });
}
function fail(cmd, error) {
	out({ id: cmd.id, type: "response", command: cmd.type, success: false, error });
}

let msgSeq = 0;
function mintMessageId() {
	return `fake-${process.pid}-${++msgSeq}`;
}

// ---------- state ----------
let streaming = false;
let abortCtl = null;
const queue = [];
const uiWaiters = new Map();
let autoCompactionEnabled = true;
let heldCompact;

function contextUsage() {
	const tokens = (messages.reduce((n, m) => n + JSON.stringify(m).length / 4, 0) | 0) + (DEMO ? 46_000 : 0);
	return { tokens, contextWindow: model.contextWindow, percent: Math.round((tokens / model.contextWindow) * 1000) / 10 };
}

let stateOverrides = {};
function getState() {
	return {
		model,
		thinkingLevel,
		isStreaming: streaming,
		isCompacting: heldCompact?.type === "prompt" || heldCompact?.testHoldAfterStart === true,
		...(DEMO ? { tokensPerSecond: 84.6 } : {}),
		isSettled: process.env.FAKE_OMP_UNSETTLED_STARTUP !== "1" && !streaming && queue.length === 0,
		hasPendingAsyncWork: process.env.FAKE_OMP_UNSETTLED_STARTUP === "1",
		sessionFile,
		sessionId,
		sessionName,
		autoCompactionEnabled,
		fastModeEnabled: false,
		messageCount: messages.length,
		queuedMessages: { steering: [], followUp: queue.map(q => q.text) },
		todoPhases: [],
		contextUsage: contextUsage(),
		goal: goal ? { enabled: true, mode: "active", goal } : null,
		...stateOverrides,
	};
}

let testAssistantCost;

function usage(text) {
	const output = Math.max(1, Math.ceil(text.length / 4));
	if (testAssistantCost !== undefined) {
		return { input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output, cost: { input: 0, output: testAssistantCost, cacheRead: 0, cacheWrite: 0, total: testAssistantCost } };
	}
	if (DEMO) {
		// FAKE_OMP_DEMO: plausible token counts and prices for screenshots.
		const input = 18_000 + messages.length * 900;
		const cost = { input: input * 3e-6, output: output * 15e-6, cacheRead: 0, cacheWrite: 0 };
		return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { ...cost, total: cost.input + cost.output } };
	}
	return { input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output, cost: { input: 0.0001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0003 } };
}

function assistant(content, stopReason = "stop", extra = {}) {
	const text = content.filter(c => c.type === "text").map(c => c.text).join("");
	return { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage: usage(text), stopReason, timestamp: Date.now(), ...extra };
}

class Aborted extends Error {}
/** A failed model request: prompt_result status "error". */
class ModelError extends Error {}

function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Aborted());
		const t = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(t);
			reject(new Aborted());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function waitForComposerGate(file, emitted, signal) {
	while (!signal.aborted) {
		try {
			const released = Number(await fs.promises.readFile(file, { encoding: "utf8", signal }));
			if (signal.aborted) break;
			if (Number.isFinite(released) && released >= emitted) return;
		} catch (error) {
			if (signal.aborted) break;
			if (error.code !== "ENOENT") throw new ModelError(`Cannot read composer gate: ${error.message}`);
		}
		await sleep(10, signal);
	}
	throw new Aborted();
}

function waitForWorkspaceGate(name, signal) {
	const file = path.join(cwd, name);
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(new Aborted());
		const close = () => {
			watcher.close();
			signal.removeEventListener("abort", onAbort);
		};
		const check = () => {
			if (!fs.existsSync(file)) return;
			close();
			resolve(file);
		};
		const onAbort = () => {
			close();
			reject(new Aborted());
		};
		const watcher = fs.watch(cwd, (_event, entry) => {
			if (!entry || entry === name) check();
		});
		watcher.once("error", error => {
			close();
			reject(error);
		});
		signal.addEventListener("abort", onAbort, { once: true });
		check(); // Arm the watcher first so an already-present or concurrently created gate is not lost.
	});
}

function writeDeliveryFailure() {
	// Exercise final stderr without a newline, including credential and terminal-style sanitization.
	const diagnostic = "\u001b[31mFatal: RPC output delivery failed: RPC output spool limit exceeded\u001b[0m: invalid key\tsk-tab-fixture-secret; api_key=fixture-rpc-credential" +
		"; reset\t\u001b(Bsk-reset-fixture-secret; color\t\u009b31msk-color-fixture-secret; repeat\t\u001b[1bsk-repeat-fixture-secret" +
		"; utf8\t\u001b%Gsk-utf8-fixture-secret; labelsk-adjacent-fixture-secret";
	return new Promise(resolve => process.stderr.write(diagnostic, resolve));
}

/** message_start → message_end for a complete (non-streamed) message. */
function emitWhole(message) {
	const messageId = mintMessageId();
	out({ type: "message_start", messageId, message });
	out({ type: "message_end", messageId, message });
	persistMessage(message);
}

/** Streams assistant text in up to three chunks. */
async function streamText(text, signal) {
	const messageId = mintMessageId();
	const partial = assistant([{ type: "text", text: "" }]);
	out({ type: "message_start", messageId, message: partial });
	const size = Math.max(1, Math.ceil(text.length / 3));
	let sent = "";
	try {
		for (let i = 0; i < text.length; i += size) {
			await sleep(DELAY, signal);
			const delta = text.slice(i, i + size);
			sent += delta;
			const message = assistant([{ type: "text", text: sent }]);
			out({ type: "message_update", messageId, message, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message } });
		}
	} catch (err) {
		if (err instanceof Aborted) {
			const message = assistant([{ type: "text", text: sent }], "aborted", { errorMessage: "Request was aborted" });
			out({ type: "message_end", messageId, message });
			persistMessage(message);
		}
		throw err;
	}
	const message = assistant([{ type: "text", text }]);
	out({ type: "message_end", messageId, message });
	persistMessage(message);
	return message;
}

/** Assistant tool call + tool execution events around `run`, which returns {text, details, isError?}. */
async function toolCall(toolName, args, run, signal) {
	const toolCallId = `call_${newId()}`;
	emitWhole(assistant([{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }], "toolUse"));
	return executeToolCall(toolCallId, toolName, args, run, signal);
}

async function executeToolCall(toolCallId, toolName, args, run, signal) {
	out({ type: "tool_execution_start", toolCallId, toolName, args });
	// Gap between announcing the tool and touching files; 0 runs the tool in the same tick.
	if (TOOL_DELAY > 0) await sleep(TOOL_DELAY);
	let result;
	let isError = false;
	let abortedErr;
	try {
		const denied = await approve(toolName, args, signal ?? new AbortController().signal);
		const r = denied ? { text: `Tool call denied: ${toolName}`, isError: true } : await run(toolCallId, signal);
		result = { content: [{ type: "text", text: r.text }], details: r.details };
		isError = !!r.isError;
	} catch (err) {
		if (!(err instanceof Aborted)) throw err;
		abortedErr = err;
		result = { content: [{ type: "text", text: "Tool execution was aborted" }] };
		isError = true;
	}
	out({ type: "tool_execution_end", toolCallId, toolName, args, result, isError });
	emitWhole({ role: "toolResult", toolCallId, toolName, content: result.content, details: result.details, isError, timestamp: Date.now() });
	if (abortedErr) throw abortedErr;
	return result;
}

// `--approval-mode always-ask`: like omp, ask before write- and exec-tier tools (read-only ones run).
const APPROVAL_TIER = { write: "write", edit: "write", bash: "exec" };
/** True when the call was denied; resolves once the host answers the approval select. */
async function approve(toolName, args, signal) {
	const files = policyPaths();
	if (files) {
		try {
			const policy = JSON.parse(fs.readFileSync(files.state, "utf8"));
			const ack = JSON.parse(fs.readFileSync(files.ack, "utf8"));
			if (policy.blocked || policy.revision !== ack.revision || policy.nonce !== ack.nonce || policy.mode === "plan") return true;
		} catch { return true; }
	}
	const tier = APPROVAL_TIER[toolName];
	if (!tier || approvalMode === "yolo" || (approvalMode === "write" && tier === "write")) return false;
	const id = `approve-${newId()}`;
	const detail = toolName === "bash" ? `Command: ${args.command}` : `Path: ${args.path ?? "(edit)"}`;
	out({ type: "extension_ui_request", id, method: "select", title: `Allow tool: ${toolName}\n${detail}`, options: ["Approve", `Approve ${toolName} for this session`, "Deny"] });
	const res = await waitUi(id, signal);
	return !(typeof res.value === "string" && res.value.startsWith("Approve"));
}

function waitUi(id, signal) {
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			uiWaiters.delete(id);
			out({ type: "extension_ui_request", id: `cancel-${id}`, method: "cancel", targetId: id });
			reject(new Aborted());
		};
		uiWaiters.set(id, res => {
			signal.removeEventListener("abort", onAbort);
			resolve(res);
		});
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

// FAKE_OMP_REPLIES=<file.json>: { "<prompt>": [step…] } with steps {text}, {write: [rel, content]},
// {edit: [rel, old, new]}, {bash: [command, output]}, {ask: [question, [option…]]},
// {askForms: [{question, options: [{label, value?}], html}, …]}, {uiRequest: {method, …}}, {sleep: ms},
// {gate: name} waits for .release-<name> in the fixture workspace or cancellation.
const REPLIES = process.env.FAKE_OMP_REPLIES ? JSON.parse(fs.readFileSync(process.env.FAKE_OMP_REPLIES, "utf8")) : {};

async function runReply(steps, signal) {
	for (const step of steps) {
		if (typeof step.text === "string") await streamText(step.text, signal);
		else if (Array.isArray(step.write)) await writeTool(step.write[0], step.write[1], signal);
		else if (Array.isArray(step.edit)) await editTool(step.edit[0], step.edit[1], step.edit[2], signal);
		else if (Array.isArray(step.bash)) {
			const [command, output] = step.bash;
			await toolCall("bash", { command }, async () => ({ text: output, details: { exitCode: 0 } }), signal);
		} else if (Array.isArray(step.ask)) await askTool(step.ask[0], step.ask[1], signal);
		else if (Array.isArray(step.askQuestions)) await askQuestionsTool(step.askQuestions, signal);
		else if (Array.isArray(step.askForms)) await askFormsInOrder(step.askForms, signal);
		else if (step.uiRequest) {
			const id = `fixture-ui-${newId()}`;
			out({ ...step.uiRequest, id, type: "extension_ui_request" });
			await waitUi(id, signal);
		} else if (typeof step.gate === "string") {
			if (!/^[a-z0-9-]+$/.test(step.gate)) throw new Error("Invalid fixture gate name");
			await waitForWorkspaceGate(`.release-${step.gate}`, signal);
		} else if (typeof step.sleep === "number") await sleep(step.sleep, signal);
	}
}

/** An `ask` tool call with one question; resolves to the label the user chose (or typed). */
async function askTool(question, options, signal) {
	let label = "";
	const questions = [{ id: "q1", question, options: options.map(o => ({ label: o })) }];
	await toolCall(
		"ask",
		{ questions },
		async (_id, sig) => {
			const id = `ui-${newId()}`;
			out({ type: "extension_ui_request", id, method: "ask", questions });
			const res = await waitUi(id, sig);
			label = res.cancelled ? "nothing" : (res.answers?.[0]?.selectedOptions?.[0] ?? res.answers?.[0]?.customInput ?? "nothing");
			return { text: `User chose: ${label}`, details: { answers: res.answers ?? [] } };
		},
		signal,
	);
	return label;
}

/** A scripted ask with several independently answered questions. */
async function askQuestionsTool(questions, signal) {
	await toolCall("ask", { questions }, async (_id, sig) => {
		const id = `ui-${newId()}`;
		out({ type: "extension_ui_request", id, method: "ask", questions });
		const response = await waitUi(id, sig);
		return { text: response.cancelled ? "Questions dismissed" : "Questions answered", details: { answers: response.answers ?? [] } };
	}, signal);
}

const ASK_FORM_HTML = [
	"<form>",
	"  <h2>Preview rollout</h2>",
	"  <p>Preview deploys expire automatically. Choose where it should run and which checks to include.</p>",
	'  <img src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" alt="Preview environment diagram">',
	"  <fieldset>",
	"    <legend>Target environment</legend>",
	'    <label><input type="radio" name="environment" value="preview-east" checked> East preview</label>',
	'    <label><input type="radio" name="environment" value="preview-west"> West preview</label>',
	"  </fieldset>",
	"  <fieldset>",
	"    <legend>Release checks</legend>",
	'    <label><input type="checkbox" name="checks" value="smoke" checked> Smoke test</label>',
	'    <label><input type="checkbox" name="checks" value="a11y"> Accessibility review</label>',
	'    <label><input type="checkbox" name="checks" value="perf"> Performance test</label>',
	"  </fieldset>",
	'  <label>Retention days <input type="number" name="retention" min="1" max="30" value="7" required></label>',
	'  <label>Release name <input name="release" value="pilot-preview"></label>',
	"</form>",
].join("\n");

/** OMP 19.1's built-in ask emits a form without a legacy set_ask_dialog opt-in. */
async function askFormTool(signal, timeout) {
	await toolCall("ask", { html: ASK_FORM_HTML }, async (_id, sig) => {
		const id = `form-${newId()}`;
		out({ type: "extension_ui_request", id, method: "form", html: ASK_FORM_HTML, timeout });
		const res = await waitUi(id, sig);
		if (res.cancelled === true || !res.data) throw new Aborted();
		return { text: `User submitted the form:\n${JSON.stringify(res.data, null, 2)}` };
	}, signal);
}

function choiceForm(title, question, name, options) {
	return {
		question, options,
		html: [
			"<form>",
			`<h2>${title}</h2>`,
			`<fieldset><legend>${question}</legend>`,
			...options.map(({ value, label }, i) => `<label><input type="radio" name="${name}" value="${value}"${i ? "" : " checked"}>${label}</label>`),
			"</fieldset>",
			"</form>",
		].join("\n"),
	};
}

/** Advertise every ask in the assistant turn before opening the first form, like OMP's exclusive tools. */
async function askFormsInOrder(forms, signal) {
	const calls = forms.map(({ html }) => ({ type: "toolCall", id: `call_${newId()}`, name: "ask", arguments: { html } }));
	emitWhole(assistant(calls, "toolUse"));
	for (const [i, { id: callId, arguments: args }] of calls.entries()) {
		if (signal.aborted) throw new Aborted();
		const { question, options } = forms[i];
		await executeToolCall(callId, "ask", args, async (_id, sig) => {
			const id = `form-${newId()}`;
			out({ type: "extension_ui_request", id, method: "form", html: args.html });
			const res = await waitUi(id, sig);
			if (res.cancelled === true || !res.data) throw new Aborted();
			const answers = Object.entries(res.data).map(([name, value]) => ({ name, question,
				answer: options.find(option => (option.value ?? option.label) === value)?.label ?? String(value),
			}));
			return { text: `User answers:\n${JSON.stringify(res.data, null, 2)}\n`, details: { answers } };
		}, signal);
	}
}

async function writeTool(rel, content, signal) {
	const abs = path.resolve(cwd, rel);
	await toolCall("write", { path: rel, content }, async () => {
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content);
		return { text: `Wrote ${Buffer.byteLength(content)} bytes to ${rel}`, details: { resolvedPath: abs } };
	}, signal);
}

/** `edit` tool call replacing the first `oldText` (one line) with `newText`, with omp-style diff details. */
async function editTool(rel, oldText, newText, signal) {
	const abs = path.resolve(cwd, rel);
	const before = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
	const at = before.indexOf(oldText);
	const lineNo = at >= 0 ? before.slice(0, at).split("\n").length : 1;
	const oldLines = before.split("\n");
	const added = (oldLines[lineNo - 1] ?? "").replace(oldText, () => newText).split("\n");
	const input = `[${rel}#ABCD]\nPUT ${lineNo}.=${lineNo}:\n+${added.join("\n+")}`;
	await toolCall("edit", { input }, async () => {
		if (!oldText || at < 0) return { text: `Text not found in ${rel}: ${oldText}`, isError: true };
		const after = before.slice(0, at) + newText + before.slice(at + oldText.length);
		fs.writeFileSync(abs, after);
		const rows = [];
		if (lineNo > 1) rows.push(` ${lineNo - 1}|${oldLines[lineNo - 2]}`);
		rows.push(`-${lineNo}|${oldLines[lineNo - 1]}`);
		for (const [index, line] of added.entries()) rows.push(`+${lineNo + index}|${line}`);
		if (oldLines[lineNo]) rows.push(` ${lineNo + added.length}|${oldLines[lineNo]}`);
		return {
			text: `Updated ${rel}`,
			details: { path: abs, diff: rows.join("\n"), oldText: before, newText: after, firstChangedLine: lineNo, op: "update" },
		};
	}, signal);
}

// ---------- scripts ----------
async function runScript(text, signal) {
	const reply = REPLIES[text.trim()];
	if (reply) return runReply(reply, signal);
	const [word, ...rest] = text.trim().split(/\s+/);
	const arg = text.trim().slice(word.length).trim();
	switch (word) {
		case "rpc-delivery-failure":
			removePolicyAck();
			await waitForWorkspaceGate(".release-rpc-failure", signal);
			if (process.env.FAKE_OMP_SILENT_FAILURE !== "1") await writeDeliveryFailure();
			debug({ kind: "exit" });
			process.exit(1);
		case "rpc-delivery-failure-after-exit":
			spawn(process.execPath, [process.argv[1], "--rpc-exit-follower", "--cwd", cwd], { stdio: "inherit" });
			await new Promise(resolve => process.stdout.write("", resolve));
			debug({ kind: "exit" });
			process.exit(1);
		case "rpc-burst": {
			const gate = await waitForWorkspaceGate(".release-rpc-burst", signal);
			const { frames, pauseAfter } = JSON.parse(fs.readFileSync(gate, "utf8"));
			if (!Array.isArray(frames)) throw new ModelError("RPC burst gate must contain an array of frames");
			for (let index = 0; index < frames.length; index++) {
				if (index === pauseAfter) await waitForWorkspaceGate(".continue-rpc-burst", signal);
				if (signal.aborted) throw new Aborted();
				out(frames[index]);
				if (process.stdout.writableNeedDrain) await once(process.stdout, "drain", { signal });
			}
			return;
		}
		case "presentation": {
			const suffix = arg || "retained";
			if (process.env.FAKE_OMP_PRESENTATION_DELAY) await sleep(Number(process.env.FAKE_OMP_PRESENTATION_DELAY), signal);
			const emitUi = (method, fields) => out({ type: "extension_ui_request", id: `presentation-${++presentationSeq}`, method, ...fields });
			emitUi("setStatus", { statusKey: "build", statusText: `Building ${suffix}` });
			emitUi("setWidget", { widgetKey: "summary", widgetLines: ["Summary", suffix], widgetPlacement: "aboveEditor" });
			emitUi("setWidget", { widgetKey: "checks", widgetLines: ["Checks", suffix], widgetPlacement: "belowEditor" });
			if (process.env.PI_RPC_EMIT_TITLE === "1") emitUi("setTitle", { title: `Runtime ${suffix}` });
			emitUi("set_editor_text", { text: `Draft ${suffix}` });
			subagentSnapshots = ["worker-a", "worker-b"].map(id => ({ id, index: 0, agent: "writer", parentToolCallId: "same-parent", status: "running", progress: { id, status: "running", text: `Working ${suffix}` } }));
			for (const snapshot of subagentSnapshots) {
				out({ type: "subagent_lifecycle", payload: { ...snapshot, progress: undefined, status: "started" } });
				out({ type: "subagent_progress", payload: snapshot });
			}
			await streamText("Presentation updated", signal);
			return;
		}
		case "presentation-clear":
			out({ type: "extension_ui_request", id: `presentation-${++presentationSeq}`, method: "setStatus", statusKey: "build" });
			out({ type: "extension_ui_request", id: `presentation-${++presentationSeq}`, method: "setWidget", widgetKey: "summary" });
			out({ type: "extension_ui_request", id: `presentation-${++presentationSeq}`, method: "setWidget", widgetKey: "checks" });
			await streamText("Presentation cleared", signal);
			return;
		case "echo":
			await streamText(arg, signal);
			return;
		case "safety": {
			const id = `safety-${newId()}`;
			out({ type: "extension_ui_request", id, method: "select", title: "Allow tool: write\nRestricted folder / forced policy prompt", options: ["Approve", "Deny"] });
			await waitUi(id, signal);
			await streamText("Safety prompt remained interactive", signal);
			return;
		}
		case "write": {
			const [rel, ...words] = rest;
			await writeTool(rel, `${words.join(" ")}\n`, signal);
			await streamText(`Wrote ${rel}`, signal);
			return;
		}
		case "edit": {
			const rel = rest[0];
			const body = arg.slice(rel.length).trim();
			const sep = body.indexOf(" => ");
			await editTool(rel, sep >= 0 ? body.slice(0, sep) : body, sep >= 0 ? body.slice(sep + 4) : "", signal);
			await streamText(`Edited ${rel}`, signal);
			return;
		}
		case "ask": {
			const label = await askTool("Pick one", ["alpha", "beta"], signal);
			await streamText(`chose ${label}`, signal);
			return;
		}
		case "ask-form":
			await askFormTool(signal, arg === "with-timeout" ? 120_000 : undefined);
			await streamText("Rollout choices recorded", signal);
			return;
		case "ask-queued":
			await askFormsInOrder([
				choiceForm("Rollout region", "Which region should receive the rollout?", "region", [
					{ value: "east", label: "East preview" }, { value: "west", label: "West preview" },
				]),
				choiceForm("Verification plan", "Which checks should run?", "checks", [
					{ value: "smoke", label: "Smoke test" }, { value: "full", label: "Full verification" },
				]),
			], signal);
			await streamText("Rollout questions settled", signal);
			return;
		case "ask-concurrently": {
			const unfinished = { content: "Prepare the rollout", status: "in_progress" };
			stateOverrides.todoPhases = [{ name: "Rollout", tasks: [{ content: "Review rollout scope", status: "completed" }, unfinished] }];
			out({ type: "todo_reminder", todos: [unfinished], attempt: 1, maxAttempts: 5 });
			await Promise.all([askQuestionsTool([
				{ id: "q1", question: "Pick a release window", options: [{ label: "Today" }, { label: "Tomorrow" }] },
				{ id: "q2", question: "Pick a verification lane", options: [{ label: "Smoke" }, { label: "Full" }] },
			], signal), askFormTool(signal)]);
			await streamText("Rollout questions settled", signal);
			return;
		}
		case "benchmark-composer": {
			// The gate path is the rest of the prompt, so temp directories can contain spaces.
			const [, taskArg, messagesArg, gateFile] = /^(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(arg) ?? [];
			const taskCount = Number(taskArg);
			const messagesPerTask = Number(messagesArg);
			if (!Number.isInteger(taskCount) || taskCount < 1 || taskCount > 10 ||
				!Number.isInteger(messagesPerTask) || messagesPerTask < 24 || messagesPerTask > 100_000) {
				await streamText(text, signal);
				return;
			}
			if (gateFile && !path.isAbsolute(gateFile)) throw new ModelError("Composer gate path must be absolute");
			const total = taskCount * messagesPerTask;
			const gates = gateFile ? [1, Math.ceil(total / 2), Math.ceil(3 * total / 4), total] : undefined;
			let emitted = 0;
			let nextGate = 0;
			const ids = Array.from({ length: taskCount }, (_, index) => `ComposerLoad-${index + 1}`);
			for (const id of ids) out({ type: "subagent_lifecycle", payload: { id, status: "started", description: `Stream output for ${id}` } });
			const timestamp = Date.now();
			let sequence = 0;
			for (let burst = 1; burst <= 24; burst++) {
				// Pace the small case too, so typing can span several live bursts rather than only the drain.
				await sleep(80, signal);
				const end = Math.floor(messagesPerTask * burst / 24);
				for (; sequence < end; sequence++) {
					for (const id of ids) {
						const message = assistant([{ type: "text", text: `Checked **${id}** segment ${sequence + 1}.` }], "stop", { timestamp: timestamp + sequence });
						out({ type: "subagent_event", payload: { id, event: {
							type: "message_end", messageId: `composer-${sequence + 1}`, message,
						} } });
						if (process.stdout.writableNeedDrain) {
							try { await once(process.stdout, "drain", { signal }); }
							catch (error) { if (signal.aborted) throw new Aborted(); throw error; }
						}
						if (gates && ++emitted === gates[nextGate]) {
							await waitForComposerGate(gateFile, emitted, signal);
							nextGate++;
						}
					}
				}
			}
			for (const id of ids) out({ type: "subagent_lifecycle", payload: { id, status: "completed", result: { output: `${id} finished`, exitCode: 0 } } });
			return;
		}
		case "benchmark-stream": {
			if (!process.env.OMP_E2E_BENCHMARK_ROWS) {
				await streamText(text, signal);
				return;
			}
			const [revisions, paceMs, subagents] = rest.map(Number);
			const started = performance.now();
			const command = "printf 'history benchmark'";
			let toolRevisions = 0;
			await toolCall("bash", { command }, async (toolCallId, sig) => {
				let text = "";
				for (let revision = 1; revision <= revisions; revision++) {
					await sleep(paceMs, sig);
					text += `benchmark.log:${revision}: checked segment ${revision}\n`;
					out({ type: "tool_execution_update", toolCallId, toolName: "bash", args: { command }, partialResult: { content: [{ type: "text", text }] } });
					toolRevisions++;
				}
				return { text, details: { exitCode: 0 } };
			}, signal);
			const toolMs = performance.now() - started;
			const workers = Array.from({ length: subagents }, (_, index) => ({ name: `BenchWorker${String(index + 1).padStart(2, "0")}`, task: "Check recorded offsets" }));
			await toolCall("task", { tasks: workers }, async (parentToolCallId, sig) => {
				const child = (id, event) => out({ type: "subagent_event", payload: { id, event } });
				const segment = (id, n) => `${id}: verified segment ${n}\n`;
				const tool = { toolCallId: "inspect", toolName: "bash", args: { command: "printf 'checked offsets'" } };
				for (const { name: id, task: description } of workers) {
					out({ type: "subagent_lifecycle", payload: { id, parentToolCallId, description, status: "started" } });
					child(id, { ...tool, type: "tool_execution_start" });
					child(id, { type: "message_start", messageId: "reply", message: assistant([]) });
				}
				for (let revision = 1; revision <= 4; revision++) {
					await sleep(paceMs, sig);
					for (const { name: id } of workers) {
						const text = Array.from({ length: revision }, (_, index) => segment(id, index + 1)).join("");
						const result = { content: [{ type: "text", text }], details: { exitCode: 0 } };
						const final = revision === 4;
						child(id, final ? { ...tool, type: "tool_execution_end", result } : { ...tool, type: "tool_execution_update", partialResult: result });
						child(id, { type: final ? "message_end" : "message_update", messageId: "reply",
							message: assistant([{ type: "text", text: `### ${id} revision ${revision}\n\n${text}` }]) });
						if (final) out({ type: "subagent_lifecycle", payload: { id, parentToolCallId, status: "completed", result: { output: `${id} finished`, exitCode: 0 } } });
					}
				}
				return { text: `Checked offsets with ${workers.length} subagents` };
			}, signal);
			const messageId = mintMessageId();
			let body = "";
			let assistantRevisions = 0;
			const current = () => assistant([{ type: "text", text: body }]);
			out({ type: "message_start", messageId, message: current() });
			for (let revision = 1; revision <= revisions; revision++) {
				await sleep(paceMs, signal);
				body += `### Benchmark revision ${revision}\n\nChecked the **recorded offsets** for segment ${revision}.\n\n`;
				out({ type: "message_update", messageId, message: current() });
				assistantRevisions++;
			}
			const message = current();
			out({ type: "message_end", messageId, message });
			persistMessage(message);
			debug({ kind: "history-benchmark-stream", toolRevisions, assistantRevisions, toolMs, totalMs: performance.now() - started });
			return;
		}
		case "slow": {
			const ms = Number(rest[0]) || 1000;
			const command = `sleep ${ms / 1000}`;
			await toolCall(
				"bash",
				{ command },
				async (toolCallId, sig) => {
					const started = Date.now();
					let output = "";
					let tick = 0;
					while (Date.now() - started < ms) {
						await sleep(Math.min(100, ms - (Date.now() - started)), sig);
						output += `tick ${++tick}\n`;
						out({ type: "tool_execution_update", toolCallId, toolName: "bash", args: { command }, partialResult: { content: [{ type: "text", text: output }] } });
					}
					return { text: output, details: { exitCode: 0 } };
				},
				signal,
			);
			await streamText(`slept ${ms}ms`, signal);
			return;
		}
		case "fail":
			throw new ModelError(arg || "fake provider error");
		default:
			await streamText(word === undefined ? "" : text.trim(), signal);
	}
}

async function runPrompt(cmd, text) {
	streaming = true;
	testAssistantCost = Number.isFinite(cmd.testAssistantCost) ? cmd.testAssistantCost : undefined;
	abortCtl = new AbortController();
	const signal = abortCtl.signal;
	out({ type: "agent_start" });
	const turnStart = messages.length;
	emitWhole({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
	out({ type: "turn_start" });
	let status = "completed";
	let error;
	try {
		// Queue tasks arrive wrapped: "[Task i/n from the queue] <title>\n…" → script on the title;
		// plan-mode prompts carry the host's "[Plan mode: …]" preamble first.
		const unplanned = text.replace(/^\[Plan mode:[^\]]*\]\n\n/, "");
		const task = /^\[Task \d+\/\d+[^\]]*\] (.*)/.exec(unplanned);
		await runScript(task ? task[1] : unplanned, signal);
	} catch (err) {
		if (err instanceof ModelError) {
			status = "error";
			error = { message: err.message, provider: model.provider, model: model.id, retryable: false };
			emitWhole(assistant([], "error", { errorMessage: err.message }));
		} else if (err instanceof Aborted) {
			status = "aborted";
			const last = messages[messages.length - 1];
			if (last?.role !== "assistant" || last.stopReason !== "aborted") {
				emitWhole(assistant([], "aborted", { errorMessage: "Request was aborted" }));
			}
		} else throw err;
	}
	const turn = messages.slice(turnStart);
	const lastAssistant = [...turn].reverse().find(m => m.role === "assistant");
	out({ type: "turn_end", message: lastAssistant, toolResults: turn.filter(m => m.role === "toolResult") });
	testAssistantCost = undefined;
	streaming = false;
	abortCtl = null;
	const next = queue.shift();
	out({ type: "agent_end", messages: turn });
	if (!cmd.testOmitPromptResult) out({ type: "prompt_result", id: cmd.id, agentInvoked: true, status, ...(error ? { error } : {}), sessionSettled: !next });
	if (next) {
		out({ type: "queue_update", steering: [], followUp: queue.map(q => q.text) });
		void runPrompt(next.cmd, next.text);
	} else out({ type: "session_settled" });
}

let heldPrompt;

function onPrompt(cmd) {
	const text = typeof cmd.message === "string" ? cmd.message : "";
	if (text === "/omp-pilot-policy-sync") {
		synchronizePolicy();
		respond(cmd, { agentInvoked: false });
		return;
	}
	if (/^\/\w/.test(text)) {
		const name = text.slice(1).split(/\s+/)[0];
		out({ type: "command_output", text: `fake /${name}: session ${sessionId}\nfile ${sessionFile}` });
		respond(cmd, { agentInvoked: false });
		out({ type: "prompt_result", id: cmd.id, agentInvoked: false, status: "completed", sessionSettled: !streaming });
		return;
	}
	if (cmd.testHoldAdmission) {
		heldPrompt = cmd;
		if (cmd.testEarlyAcknowledgement) respond(cmd, { agentInvoked: true });
		return;
	}
	if (!cmd.testEarlyAcknowledgement) respond(cmd);
	// omp's title generator names an unnamed session from its first prompt; a client-set name stops it.
	if (process.env.FAKE_OMP_AUTO_TITLE === "1" && sessionName === undefined) {
		sessionName = `Auto: ${text.split("\n")[0].slice(0, 40)}`;
		appendEntry({ type: "session_info", name: sessionName, timestamp: new Date().toISOString() });
	}
	if (streaming) {
		queue.push({ cmd, text });
		out({ type: "queue_update", steering: [], followUp: queue.map(q => q.text) });
		return;
	}
	void runPrompt(cmd, text);
}

// ---------- commands ----------
function runBash(cmd) {
	const child = spawn("/bin/sh", ["-c", String(cmd.command ?? "")], { cwd, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", d => (output += d));
	child.stderr.on("data", d => (output += d));
	child.on("close", code => {
		const data = { output, exitCode: code ?? 1, cancelled: false };
		persistMessage({ role: "bashExecution", command: cmd.command, ...data, timestamp: Date.now() });
		respond(cmd, data);
	});
}

function textOfMessage(m) {
	if (typeof m.content === "string") return m.content;
	return (m.content ?? []).filter(c => c.type === "text").map(c => c.text).join("");
}

let startupDialog = process.env.FAKE_OMP_STARTUP_ASK === "1";
const startupCommands = [];
let closedInputForTest = false;
let btwHistory = JSON.parse(process.env.FAKE_OMP_BTW_HISTORY ?? "[]");
let btwHistoryDelay = 0;
let btwHistoryFrames = [];
let btwHistoryError = process.env.FAKE_OMP_BTW_UNAVAILABLE === "1" ? "BTW history is unavailable" : undefined;
let holdBtwHistory = false;
const heldBtwReplies = [];
let holdNextState = false;
let heldState;
let holdNextHistoryPage = false;

function compact(cmd) {
	out({ type: "manual_compaction_start" });
	if (cmd.testHoldAfterStart) {
		heldCompact = cmd;
		return;
	}
	finishCompact(cmd);
}

function finishCompact(cmd) {
	const tokensBefore = contextUsage().tokens;
	const summary = `Fake summary of ${messages.length} messages`;
	messages = [{ role: "compactionSummary", summary, tokensBefore, timestamp: Date.now() }];
	entryIds = [newId()];
	appendEntry({ type: "compaction", id: entryIds[0], summary, tokensBefore, timestamp: new Date().toISOString() });
	if (cmd.type === "compact") respond(cmd, { summary, firstKeptEntryId: entryIds[0], tokensBefore });
	out({ type: "manual_compaction_end", result: { summary, tokensBefore }, aborted: false });
}

function handle(cmd) {
	if (cmd.type === process.env.FAKE_OMP_IGNORE_COMMAND) return;
	if (startupDialog && cmd.type !== "set_ask_dialog" && cmd.type !== "extension_ui_response") {
		startupCommands.push(cmd);
		return;
	}
	switch (cmd.type) {
		case "test_btw_history":
			btwHistory = cmd.records ?? btwHistory;
			btwHistoryDelay = cmd.delay ?? 0;
			btwHistoryFrames = cmd.frames ?? [];
			btwHistoryError = cmd.error;
			holdBtwHistory = cmd.hold === true;
			return respond(cmd, { configured: true });
		case "test_release_btw_history":
			for (const reply of heldBtwReplies.splice(0)) reply();
			return respond(cmd, { released: true });
		case "get_btw_history": {
			const records = structuredClone(btwHistory);
			const error = btwHistoryError;
			for (const frame of btwHistoryFrames) out(frame);
			btwHistoryFrames = [];
			const reply = () => error ? fail(cmd, error) : respond(cmd, { records });
			if (holdBtwHistory) heldBtwReplies.push(reply);
			else if (btwHistoryDelay) setTimeout(reply, btwHistoryDelay);
			else reply();
			return;
		}
		case "get_test_release_compact": {
			const request = heldCompact;
			if (!request) return fail(cmd, "No compaction request held");
			heldCompact = undefined;
			if (cmd.error) {
				if (request.type === "compact") fail(request, cmd.error);
				if (request.type === "prompt" || request.testHoldAfterStart) out({ type: "manual_compaction_end", aborted: false, errorMessage: cmd.error });
			} else if (request.testHoldAfterStart) finishCompact(request);
			else compact(request);
			return respond(cmd);
		}
		case "get_test_hold_history_page":
			holdNextHistoryPage = true;
			return respond(cmd);
		case "get_test_hold_state":
			holdNextState = true;
			return respond(cmd);
		case "get_test_release_state":
			if (!heldState) return fail(cmd, "No state reply held");
			respond(heldState.cmd, heldState.state);
			heldState = undefined;
			return respond(cmd);
		case "get_test_release_prompt": {
			if (!heldPrompt) return fail(cmd, "No prompt held before admission");
			const prompt = heldPrompt;
			heldPrompt = undefined;
			onPrompt({ ...prompt, testHoldAdmission: false });
			return respond(cmd);
		}
		case "test_close_input":
			respond(cmd, { closing: true });
			closedInputForTest = true;
			rl.close();
			process.stdin.once("close", () => {
				// Detach libuv's watcher before closing fd 0; it can remain open after destroy().
				try { fs.closeSync(0); } catch (error) { if (error.code !== "EBADF") throw error; }
				const keepAlive = setInterval(() => {}, 1000);
				if (cmd.frameOnSignal) process.once("SIGUSR2", () => {
					out(cmd.frameOnSignal);
					if (cmd.exitAfterSignal) clearInterval(keepAlive);
				});
				out({ type: "notice", level: "info", message: "Fake input pipe closed" });
			});
			process.stdin.destroy();
			return;
		case "get_test_emit":
		case "test_emit":
			if (cmd.state) stateOverrides = { ...stateOverrides, ...cmd.state };
			if (Array.isArray(cmd.subagents)) subagentSnapshots = cmd.subagents;
			if (typeof cmd.stderr === "string") process.stderr.write(`${cmd.stderr}\n`);
			for (const frame of cmd.frames ?? []) out(frame);
			if (cmd.largeContent) {
				const message = { role: "assistant", content: "完整 output ".repeat(cmd.largeContent) };
				out({ type: "message_end", messageId: "large", message });
				if (cmd.persistLargeContent === true) persistMessage(message);
			}
			return respond(cmd, { emitted: (cmd.frames ?? []).length });
		case "negotiate_protocol":
			if (cmd.protocolVersion !== 2) return fail(cmd, `Unsupported protocol version: ${cmd.protocolVersion}`);
			respond(cmd, { protocolVersion: 2 });
			protocolV2 = true;
			return;
		case "set_ask_dialog":
			respond(cmd, { enabled: cmd.enabled !== false });
			if (process.env.FAKE_OMP_STARTUP_HOST_REQUEST) out({ type: process.env.FAKE_OMP_STARTUP_HOST_REQUEST, id: "startup-request", targetId: "startup-target", toolName: "missing", toolCallId: "startup-call", arguments: {}, operation: "read", url: "missing://resource" });
			for (const notice of JSON.parse(process.env.FAKE_OMP_STARTUP_NOTICES ?? "[]")) out({ ...notice, type: "notice" });
			if (startupDialog) out({ type: "extension_ui_request", id: "startup-ask", method: "input", title: "Startup question" });
			return;
		case "set_subagent_subscription":
			return respond(cmd, { level: cmd.level ?? "off" });
		case "get_state": {
			const state = getState();
			if (holdNextState && cmd.id?.startsWith("h:")) {
				holdNextState = false;
				heldState = { cmd, state };
				return;
			}
			return respond(cmd, state);
		}
		case "get_subagents": {
			if (process.env.FAKE_OMP_SUBAGENTS_UNAVAILABLE === "1") return fail(cmd, "Subagent event bus is unavailable");
			const snapshot = structuredClone(subagentSnapshots);
			if (process.env.FAKE_OMP_SUBAGENT_SNAPSHOT_RACE === "1") {
				out({ type: "subagent_progress", payload: { id: "writer", index: 0, agent: "writer", progress: { id: "writer", status: "running", text: "newer live progress" } } });
			}
			return respond(cmd, { subagents: snapshot });
		}
		case "get_subagent_messages": {
			const snapshot = subagentSnapshots.find(agent => agent.id === cmd.subagentId);
			if (!snapshot?.sessionFile || !process.env.FAKE_OMP_ACTIVE_SUBAGENT_HISTORY) return fail(cmd, "Unknown subagent");
			const messages = JSON.parse(process.env.FAKE_OMP_ACTIVE_SUBAGENT_HISTORY);
			out({ type: "subagent_event", payload: { id: snapshot.id, event: { type: "message_update", message: { role: "assistant", timestamp: 12, content: "live child output" } } } });
			return respond(cmd, { sessionFile: snapshot.sessionFile, fromByte: 0, nextByte: 12, reset: false, entries: [], messages });
		}
		case "steer_subagent":
			return subagentSnapshots.some(subagent => subagent.id === cmd.subagentId && subagent.status === "running") && typeof cmd.message === "string" && cmd.message.trim()
				? respond(cmd) : fail(cmd, "No running recipient or no message");
		case "get_messages":
			return respond(cmd, { messages });
		case "get_messages_page": {
			if (holdNextHistoryPage) {
				holdNextHistoryPage = false;
				return;
			}
			if (cmd.cursor && process.env.FAKE_OMP_STALE_CURSOR === "1") {
				return out({ type: "response", id: cmd.id, command: cmd.type, success: false, code: "stale_cursor", error: "RPC message cursor is stale" });
			}
			if (streaming) {
				const busy = () => out({ type: "response", id: cmd.id, command: cmd.type, success: false, code: "session_busy", error: "Cannot page messages while the session is changing" });
				if (process.env.FAKE_OMP_BUSY_RESYNC_PROMPT) setTimeout(busy, 100);
				else busy();
				return;
			}
			let offset = 0;
			if (cmd.cursor) {
				const cursor = JSON.parse(Buffer.from(cmd.cursor, "base64url").toString("utf8"));
				if (cursor.sessionId !== sessionId || cursor.messageCount !== messages.length || cursor.leafId !== (entryIds.at(-1) ?? null)) {
					return out({ type: "response", id: cmd.id, command: cmd.type, success: false, code: "stale_cursor", error: "RPC message cursor is stale" });
				}
				offset = cursor.offset;
			}
			const limit = cmd.limit ?? 100;
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) return fail(cmd, "RPC message page limit must be between 1 and 256");
			const page = [];
			let bytes = 2;
			for (const message of messages.slice(offset, offset + limit)) {
				const size = Buffer.byteLength(JSON.stringify(message)) + (page.length ? 1 : 0);
				if (page.length && bytes + size > 768 * 1024) break;
				page.push(message);
				bytes += size;
			}
			const nextOffset = offset + page.length;
			const nextCursor = nextOffset < messages.length ? Buffer.from(JSON.stringify({ version: 1, sessionId, leafId: entryIds.at(-1) ?? null, messageCount: messages.length, offset: nextOffset })).toString("base64url") : undefined;
			return respond(cmd, { messages: page, totalMessages: messages.length, ...(nextCursor ? { nextCursor } : {}) });
		}
		case "set_session_name":
			sessionName = String(cmd.name ?? "");
			appendEntry({ type: "session_info", name: sessionName, timestamp: new Date().toISOString() });
			return respond(cmd);
		case "get_available_models":
			return respond(cmd, { models: process.env.FAKE_OMP_NO_MODELS === "1" ? [] : MODELS });
		case "get_available_thinking_levels":
			return respond(cmd, { levels: model.id === "fake-mini" ? [] : THINKING_LEVELS });
		case "set_model": {
			const next = MODELS.find(m => m.provider === cmd.provider && m.id === cmd.modelId);
			if (!next) return fail(cmd, `Model not found: ${cmd.provider}/${cmd.modelId}`);
			model = next;
			respond(cmd, model);
			return out({ type: "model_changed", model });
		}
		case "set_auto_compaction":
			if (process.env.FAKE_OMP_REFUSE_AUTO_COMPACTION === "1") return fail(cmd, "Auto-compaction override refused");
			if (typeof cmd.enabled !== "boolean") return fail(cmd, "Expected an explicit boolean");
			autoCompactionEnabled = cmd.enabled;
			return respond(cmd);
		case "set_thinking_level":
			if (cmd.level !== "auto" && !THINKING_LEVELS.includes(cmd.level)) return fail(cmd, `Invalid thinking level: ${cmd.level}`);
			thinkingLevel = cmd.level === "auto" ? model.id === "fake-mini" ? "off" : "high" : cmd.level;
			respond(cmd);
			return out({ type: "thinking_level_changed", thinkingLevel, ...(cmd.level === "auto" ? { configured: "auto", resolved: thinkingLevel } : {}) });
		case "prompt":
			if (process.env.FAKE_OMP_HOLD_COMPACT === "1" && cmd.message === "/compact snapcompact") {
				heldCompact = cmd;
				return respond(cmd, { agentInvoked: false });
			}
			return onPrompt(cmd);
		case "abort":
			queue.length = 0;
			abortCtl?.abort();
			return respond(cmd);
		case "bash":
			return runBash(cmd);
		case "get_branch_messages":
			return respond(cmd, {
				messages: messages.flatMap((m, i) => (m.role === "user" ? [{ entryId: entryIds[i], text: textOfMessage(m) }] : [])),
			});
		case "switch_session":
			if (typeof cmd.sessionPath !== "string" || !fs.existsSync(cmd.sessionPath)) return fail(cmd, `Session file not found: ${cmd.sessionPath}`);
			loadSession(cmd.sessionPath);
			return respond(cmd, { cancelled: false });
		case "branch":
		case "fork": {
			const idx = cmd.entryId === undefined ? messages.length : entryIds.indexOf(cmd.entryId);
			if (idx < 0) return fail(cmd, `Entry not found: ${cmd.entryId}`);
			const text = cmd.entryId === undefined ? "" : textOfMessage(messages[idx]);
			const parent = sessionFile;
			// branch: retry from before that user message; fork: copy up to and including it.
			const keep = messages.slice(0, cmd.type === "branch" ? idx : cmd.entryId === undefined ? idx : idx + 1);
			startSession(keep, parent);
			return respond(cmd, cmd.type === "branch" ? { text, cancelled: false } : { cancelled: false });
		}
		case "new_session":
			if (process.env.FAKE_OMP_PRESWITCH_UI === "1") {
				out({ type: "extension_ui_request", id: "outgoing-status", method: "setStatus", statusKey: "outgoing", statusText: "Old hook" });
				out({ type: "extension_ui_request", id: "outgoing-widget", method: "setWidget", widgetKey: "outgoing", widgetLines: ["Old hook"] });
				out({ type: "extension_ui_request", id: "outgoing-composer", method: "set_editor_text", text: "Old hook draft" });
			}
			if (process.env.FAKE_OMP_CANCEL_NEW_SESSION === "1") return respond(cmd, { cancelled: true });
			if (process.env.FAKE_OMP_FAIL_NEW_SESSION === "1") return fail(cmd, "Session transition rejected");
			startSession([], sessionFile);
			if (process.env.FAKE_OMP_POSTSWITCH_UI === "1") {
				out({ type: "extension_ui_request", id: "incoming-status", method: "setStatus", statusKey: "incoming", statusText: "New hook" });
				out({ type: "extension_ui_request", id: "incoming-widget", method: "setWidget", widgetKey: "incoming", widgetLines: ["New hook"] });
				out({ type: "extension_ui_request", id: "incoming-composer", method: "set_editor_text", text: "New hook draft" });
			}
			respond(cmd, { cancelled: false });
			if (process.env.FAKE_OMP_TRANSITION_HOST_REQUEST) out({ type: process.env.FAKE_OMP_TRANSITION_HOST_REQUEST, id: "transition-request", toolCallId: "transition-tool", toolName: "missing", arguments: {}, operation: "read", url: "missing://resource" });
			for (const notice of JSON.parse(process.env.FAKE_OMP_TRANSITION_NOTICES ?? "[]")) out({ ...notice, type: "notice" });
			if (process.env.FAKE_OMP_BUSY_RESYNC_PROMPT) onPrompt({ type: "prompt", id: "extension-prompt", message: process.env.FAKE_OMP_BUSY_RESYNC_PROMPT });
			return;
		case "get_session_stats": {
			const count = role => messages.filter(m => m.role === role).length;
			const toolCalls = messages.reduce((n, m) => n + (m.role === "assistant" ? m.content.filter(c => c.type === "toolCall").length : 0), 0);
			const cost = messages.reduce((n, m) => n + (m.usage?.cost?.total ?? 0), 0);
			return respond(cmd, {
				sessionFile,
				sessionId,
				userMessages: count("user"),
				assistantMessages: count("assistant"),
				toolCalls,
				toolResults: count("toolResult"),
				totalMessages: messages.length,
				tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				premiumRequests: 0,
				cost,
			});
		}
		case "get_last_assistant_text": {
			const last = [...messages].reverse().find(m => m.role === "assistant" && textOfMessage(m));
			return respond(cmd, { text: last ? textOfMessage(last) : null });
		}
		case "compact":
			if (process.env.FAKE_OMP_HOLD_COMPACT === "1" && !cmd.testHoldAfterStart) {
				heldCompact = cmd;
				return;
			}
			return compact(cmd);
		case "goal":
			if (cmd.op === "create") {
				goal = { objective: String(cmd.objective ?? ""), status: "active" };
				const state = { enabled: true, mode: "active", goal };
				respond(cmd, { goal, state });
				return out({ type: "goal_updated", goal, state });
			}
			return fail(cmd, `Unsupported goal op: ${cmd.op}`);
		case "live_start":
			return liveStart(cmd);
		case "live_stop":
			return liveStop(cmd);
		case "live_mute":
			if (!live) return fail(cmd, "No live session is active");
			live.muted = typeof cmd.muted === "boolean" ? cmd.muted : !live.muted;
			respond(cmd, { muted: live.muted });
			return out({ type: "live_phase", phase: live.muted ? "muted" : "listening" });
		case "extension_ui_response": {
			if (startupDialog && cmd.id === "startup-ask") {
				startupDialog = false;
				for (const queued of startupCommands.splice(0)) handle(queued);
				return;
			}
			const waiter = uiWaiters.get(cmd.id);
			uiWaiters.delete(cmd.id);
			waiter?.(cmd);
			return;
		}
		default:
			return fail(cmd, `Unknown command: ${cmd.type}`);
	}
}

// ---------- live voice (FAKE_OMP_NO_LIVE=1: unsupported, like an omp without it) ----------
let live = null;
let duplicateFailedEndOnRetry = false;
function liveStart(cmd) {
	if (process.env.FAKE_OMP_NO_LIVE === "1") return fail(cmd, `Unknown command: ${cmd.type}`);
	if (live) return fail(cmd, "A live session is already active");
	if (duplicateFailedEndOnRetry) {
		duplicateFailedEndOnRetry = false;
		out({ type: "live_end", error: "ALSA: cannot open default audio device" });
	}
	const failureFile = path.join(cwd, ".fake-omp-live-failure");
	if (fs.existsSync(failureFile)) {
		const mode = fs.readFileSync(failureFile, "utf8").trim();
		fs.unlinkSync(failureFile);
		if (mode === "alsa-with-end" || mode === "alsa-without-end") {
			duplicateFailedEndOnRetry = mode === "alsa-with-end";
			const error = "ALSA: cannot open default audio device";
			out({ type: "live_phase", phase: "connecting" });
			out({ type: "live_phase", phase: "error" });
			if (mode === "alsa-with-end") out({ type: "live_end", error });
			return fail(cmd, error);
		}
	}
	live = { muted: false, timer: undefined };
	out({ type: "live_phase", phase: "connecting" });
	respond(cmd, { voice: typeof cmd.voice === "string" && cmd.voice ? cmd.voice : "sol" });
	out({ type: "live_phase", phase: "listening" });
	let tick = 0;
	live.timer = setInterval(() => {
		tick++;
		out({ type: "live_levels", input: live?.muted ? 0 : (tick % 5) / 10, output: tick % 7 === 0 ? 0.3 : 0 });
		if (tick === 3) out({ type: "live_transcript", role: "user", turn: 1, text: "fake spoken words", final: true });
		if (tick === 5) {
			out({ type: "live_phase", phase: "speaking" });
			out({ type: "live_transcript", role: "assistant", turn: 1, text: "fake spoken reply", final: true });
		}
		if (tick === 7) out({ type: "live_phase", phase: "listening" });
	}, 50);
}
function liveStop(cmd) {
	if (live) {
		clearInterval(live.timer);
		live = null;
		out({ type: "live_end" });
	}
	respond(cmd);
}

// ---------- main ----------
const readyFrame = { type: "ready", protocolVersion: 1, supportedProtocolVersions: process.env.FAKE_OMP_V1_ONLY === "1" ? [1] : [1, 2], maxFrameBytes: 1024 * 1024, maxReassembledFrameBytes: 64 * 1024 * 1024, supportsBashExcludeFromContext: true };
function announceReady() {
	out(readyFrame);
	if (DEMO) out({ type: "available_commands_update", commands: [{ name: "prewalk", source: "builtin" }] });
}
if (READY_DELAY > 0) setTimeout(announceReady, READY_DELAY);
else announceReady();
if (process.env.FAKE_OMP_BAD_FRAME === "1") process.stdout.write(`${JSON.stringify({ type: "rpc_chunk", chunkId: "bad", index: 1, count: 5, byteLength: 1048576, data: "eA==" })}\n`);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", line => {
	if (!line.trim()) return;
	let cmd;
	try {
		cmd = JSON.parse(line);
	} catch {
		out({ type: "response", command: "parse", success: false, error: `Invalid JSON: ${line.slice(0, 100)}` });
		return;
	}
	debug({ kind: "cmd", cmd });
	try {
		handle(cmd);
	} catch (err) {
		fail(cmd, String(err?.message ?? err));
	}
});
rl.on("close", () => {
	if (closedInputForTest) return;
	if (process.env.FAKE_OMP_DROP_ACK_ON_STOP === "1") removePolicyAck();
	debug({ kind: "exit" });
	if (process.env.FAKE_OMP_FINAL_NOTICE === "1") out({ type: "notice", level: "info", message: "Final output drained" });
	process.stdout.write("", () => process.exit(0));
});
process.on("SIGTERM", () => process.exit(0));
