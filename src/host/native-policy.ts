// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { POLICY_BUNDLE, POLICY_CONTRACT_VERSION, acknowledgedMode, matchesPolicyAck, readPolicyState, writePrivateJson, type PolicyAck, type PolicyState } from "../shared/native-policy";
import { nativeApprovalMode, type PermissionMode } from "../shared/permissions";

export class NativePolicy {
	readonly stateFile: string;
	readonly ackFile: string;
	readonly configFile: string;
	readonly extensionFile: string;
	state: PolicyState;
	private extensionNonce?: string;
	constructor(dir: string, cwd: string, sessionId: string, mode: PermissionMode | undefined, hostScript: string) {
		this.stateFile = path.join(dir, "policy.json");
		this.ackFile = path.join(dir, "policy-ack.json");
		this.configFile = path.join(dir, "policy.yml");
		this.extensionFile = path.join(path.dirname(hostScript), POLICY_BUNDLE);
		this.state = { contractVersion: POLICY_CONTRACT_VERSION, sessionId, nonce: crypto.randomBytes(24).toString("hex"), revision: 1, cwd, hostPid: process.pid, mode, blocked: false };
		if (!fs.statSync(this.extensionFile).isFile()) throw new Error("Packaged OMP policy extension is missing");
		this.publish();
	}
	publish(): void {
		fs.rmSync(this.ackFile, { force: true });
		writePrivateJson(this.stateFile, this.state);
		const temporary = `${this.configFile}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(temporary, this.state.mode ? `tools:\n  approvalMode: ${nativeApprovalMode(this.state.mode)}\n` : "{}\n", { mode: 0o600 });
			fs.renameSync(temporary, this.configFile);
		} finally { fs.rmSync(temporary, { force: true }); }
	}
	block(): void {
		this.state = { ...this.state, revision: this.state.revision + 1, blocked: true };
		this.publish();
	}
	prepare(mode: PermissionMode | undefined): void {
		this.extensionNonce = undefined;
		this.state = { ...this.state, revision: this.state.revision + 1, mode, blocked: false };
		this.publish();
	}
	ack(ompPid: number, ompSessionId: string): PolicyAck {
		let state: PolicyState;
		try { state = readPolicyState(this.stateFile); }
		catch { throw new Error("Pilot policy state is missing, unreadable or invalid"); }
		if (JSON.stringify(state) !== JSON.stringify(this.state) || state.blocked) throw new Error("Pilot policy state was changed or blocked");
		let ack: unknown;
		try { ack = JSON.parse(fs.readFileSync(this.ackFile, "utf8")); }
		catch { throw new Error("OMP policy acknowledgement is missing, unreadable or invalid"); }
		if (!matchesPolicyAck(ack, state, ompPid, ompSessionId)) throw new Error("Missing or stale OMP policy acknowledgement");
		if (ack.error) throw new Error("OMP could not confirm the requested permission mode; check native policy support");
		if (typeof ack.extensionNonce !== "string" || (this.extensionNonce !== undefined && this.extensionNonce !== ack.extensionNonce)) throw new Error("OMP policy extension reloaded; fresh acknowledgement required");
		this.extensionNonce = ack.extensionNonce;
		acknowledgedMode(ack);
		return ack;
	}
	async wait(ompPid: number, ompSessionId: string, timeout: number): Promise<PermissionMode> {
		const end = performance.now() + timeout;
		let error = "OMP policy extension did not acknowledge initialization";
		while (performance.now() < end) {
			try { return acknowledgedMode(this.ack(ompPid, ompSessionId)); }
			catch (cause) { if (cause instanceof Error) error = cause.message; }
			await delay(25);
		}
		throw new Error(`Unsupported OMP policy capability: ${error}`);
	}
}
