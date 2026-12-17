// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { POLICY_SYNC_COMMAND, acknowledgedMode, effectiveNativeMode, matchesPolicyAck, readPolicyState, record, safePlanTool, writePrivateJson, type PolicyAck, type PolicyToolInfo } from "../shared/native-policy";
import { nativeApprovalMode } from "../shared/permissions";

interface PolicyContext {
	cwd: string;
	agent?: { kind: "main" | "sub" };
	ui?: Record<string, unknown>;
	sessionManager: { getSessionId(): string; ensureOnDisk(): Promise<void> };
	getAsyncJobSnapshot(): { running: unknown[] } | null;
	isIdle(): boolean;
}
interface InjectedSettings {
	reloadFromDisk(): Promise<void>;
	mirrorState(): unknown;
	getCwd(): string;
	getConfigFiles(): string[];
	overlayParent(): unknown;
}
interface PolicyApi {
	pi: { settings: InjectedSettings };
	getAllTools(): PolicyToolInfo[];
	on(event: string, handler: (event: Record<string, unknown>, context: PolicyContext) => unknown): void;
	registerCommand(name: string, options: { handler(args: string, context: PolicyContext): Promise<void> }): void;
}

/** Loaded inside OMP, using only its injected SDK singleton. This is not an OS sandbox. */
export default function policyExtension(omp: PolicyApi): void {
	const stateFile = process.env.OMP_PILOT_POLICY_STATE;
	const ackFile = process.env.OMP_PILOT_POLICY_ACK;
	const configFile = process.env.OMP_PILOT_POLICY_CONFIG;
	if (!stateFile || !ackFile || !configFile) throw new Error("Pilot policy paths are missing");
	const extensionNonce = randomBytes(24).toString("hex");
	let syncing = false;
	const presentationToken = process.env.OMP_PILOT_PRESENTATION_TOKEN;
	const wrappedUi = new WeakSet<object>();
	function bindPresentation(context: PolicyContext): void {
		const ui = context.ui;
		if (context.agent?.kind === "sub") return;
		// Native contexts share this UI object and the live SessionManager. Tag at
		// mutation time: before-switch and committed switch hooks may both emit UI.
		if (!presentationToken || !ui || wrappedUi.has(ui) || typeof ui.setStatus !== "function") return;
		wrappedUi.add(ui);
		const setStatus = ui.setStatus;
		for (const method of ["setStatus", "setWidget", "setTitle", "setEditorText", "pasteToEditor"]) {
			const original = ui[method];
			if (typeof original !== "function") continue;
			ui[method] = function(this: unknown, ...args: unknown[]): unknown {
				Reflect.apply(setStatus, ui, ["__omp_pilot_session", `${presentationToken}:${context.sessionManager.getSessionId()}`]);
				return Reflect.apply(original, this, args);
			};
		}
	}
	async function synchronize(context: PolicyContext): Promise<void> {
		if (context.agent?.kind === "sub") return;
		if (syncing) throw new Error("Pilot policy synchronization is already running");
		syncing = true;
		fs.rmSync(ackFile!, { force: true });
		try {
			const policy = readPolicyState(stateFile!);
			const settings = omp.pi.settings;
			if (context.cwd !== policy.cwd || settings.getCwd() !== policy.cwd || settings.overlayParent() !== undefined || !settings.getConfigFiles().includes(configFile!)) throw new Error("Pilot policy settings scope does not match this CLI session");
			await settings.reloadFromDisk();
			const mirror = record(settings.mirrorState());
			const runtime = record(record(mirror?.overrides)?.tools);
			if (runtime && Object.hasOwn(runtime, "approvalMode")) throw new Error("Conflicting native runtime approval override");
			const nativeMode = effectiveNativeMode(mirror);
			if (policy.mode && nativeMode !== nativeApprovalMode(policy.mode)) throw new Error("Native OMP mode did not apply");
			const latest = readPolicyState(stateFile!);
			if (JSON.stringify(policy) !== JSON.stringify(latest)) throw new Error("Pilot policy changed during synchronization");
			const jobs = context.getAsyncJobSnapshot();
			const quiescent = context.isIdle() && jobs !== null && Array.isArray(jobs.running) && jobs.running.length === 0;
			if (policy.mode === "plan" && !quiescent) throw new Error("Cannot acknowledge Plan while asynchronous work may still run");
			writePrivateJson(ackFile!, { ...policy, ompPid: process.pid, ompSessionId: context.sessionManager.getSessionId(), nativeMode, quiescent, extensionNonce } satisfies PolicyAck);
		} catch (error) {
			try {
				const policy = readPolicyState(stateFile!);
				writePrivateJson(ackFile!, { ...policy, ompPid: process.pid, ompSessionId: context.sessionManager.getSessionId(), error: String(error), extensionNonce } satisfies PolicyAck);
			} catch { /* Missing/corrupt policy deliberately leaves no acknowledgement. */ }
		} finally {
			syncing = false;
		}
	}
	function checked(context: PolicyContext): PolicyAck {
		const policy = readPolicyState(stateFile!);
		const ack: unknown = JSON.parse(fs.readFileSync(ackFile!, "utf8"));
		if (context.agent?.kind === "sub") {
			// Native child sessions inherit this extension but use their parent's
			// acknowledged task admission; they must never own its acknowledgement.
			const meta = record(JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile!), "meta.json"), "utf8")));
			if (!meta || meta.id !== policy.sessionId || meta.cwd !== policy.cwd || meta.pid !== policy.hostPid || typeof meta.ompPid !== "number" || typeof meta.ompSessionId !== "string" || policy.blocked || !matchesPolicyAck(ack, policy, meta.ompPid, meta.ompSessionId) || ack.error) throw new Error("Parent Pilot policy is not acknowledged; subagent tools are denied");
			if (acknowledgedMode(ack) === "plan") throw new Error("Pilot Plan mode does not authorize subagent execution");
			// omp.pi.settings is the injected process-root singleton, even inside
			// child handlers. Native child overlays are separate and force yolo.
			const settings = omp.pi.settings;
			if (settings.overlayParent() !== undefined || settings.getCwd() !== policy.cwd || !settings.getConfigFiles().includes(configFile!) || effectiveNativeMode(settings.mirrorState()) !== ack.nativeMode) throw new Error("Subagent settings do not inherit the acknowledged parent policy");
			return ack;
		}
		if (policy.blocked || !matchesPolicyAck(ack, policy, process.pid, context.sessionManager.getSessionId()) || ack.extensionNonce !== extensionNonce || ack.error) throw new Error("Pilot policy is not acknowledged; tools are denied");
		acknowledgedMode(ack);
		if (effectiveNativeMode(omp.pi.settings.mirrorState()) !== ack.nativeMode) {
			writePrivateJson(ackFile!, { ...ack, error: "Native approval mode changed outside the acknowledged Pilot policy" });
			throw new Error("Native approval mode drift; tools denied until policy is synchronized");
		}
		return ack;
	}
	omp.on("session_start", async (_event, context) => {
		bindPresentation(context);
		if (context.agent?.kind !== "sub") {
			fs.rmSync(ackFile!, { force: true });
			// OMP otherwise defers creating an empty session's allocated transcript.
			await context.sessionManager.ensureOnDisk();
		}
		await synchronize(context);
	});
	omp.on("session_shutdown", (_event, context) => { if (context.agent?.kind !== "sub") fs.rmSync(ackFile!, { force: true }); });
	omp.registerCommand(POLICY_SYNC_COMMAND, { handler: async (_args, context) => synchronize(context) });
	omp.on("tool_call", (event, context) => {
		try {
			const ack = checked(context);
			if (acknowledgedMode(ack) !== "plan") return;
			const tool = omp.getAllTools().find(info => info.name === event.toolName);
			if (safePlanTool(tool, event.input, context.cwd)) return;
			return { block: true, reason: "Pilot Plan mode denies this tool or unsafe argument variant" };
		} catch (error) {
			const reason = error instanceof Error && !(error instanceof SyntaxError) && !("code" in error)
				? error.message : "Pilot policy acknowledgement is unavailable; tools are denied until the policy is synchronized";
			return { block: true, reason };
		}
	});
	for (const event of ["user_bash", "user_python"]) {
		omp.on(event, (_event, context) => {
			try { if (acknowledgedMode(checked(context)) !== "plan") return; } catch { /* Fail closed. */ }
			return { result: { output: "Pilot policy denies direct execution", exitCode: 1, cancelled: false, truncated: false } };
		});
	}
}
