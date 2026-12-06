// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { ChatSettingDefaults, SlimState } from "../shared/webview";
import type { SessionMeta } from "../shared/protocol";

export type SessionLifecycle = "connecting" | "loading" | "live" | "disconnected" | "stopped";

export function getSessionLifecycle(status: SessionMeta["status"] | undefined, connected: boolean, hasConnected: boolean, transcriptReady: boolean): SessionLifecycle {
	if (status === "stopped") return "stopped";
	if (!connected) return hasConnected ? "disconnected" : "connecting";
	return transcriptReady && status !== "starting" ? "live" : "loading";
}

/** Live view of transport-owned state. Components read these values only when updating. */
export interface SessionState {
	readonly meta: SessionMeta | null;
	readonly state: SlimState | null;
	readonly connected: boolean;
	readonly lifecycle: SessionLifecycle;
	readonly hasPendingInput: boolean;
	/** An authoritative live snapshot or stopped-session read has populated the transcript. */
	readonly transcriptReady?: boolean;
	/** An authoritative snapshot is being installed across render frames. */
	readonly restoringTranscript?: boolean;
	readonly home: string;
	readonly agentBusy: boolean;
	readonly settingDefaults: ChatSettingDefaults;
}
