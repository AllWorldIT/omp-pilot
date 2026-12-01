// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { ChatSettingDefaults, SlimState } from "../shared/webview";
import type { SessionMeta } from "../shared/protocol";

/** Live view of transport-owned state. Components read these values only when updating. */
export interface SessionState {
	readonly meta: SessionMeta | null;
	readonly state: SlimState | null;
	readonly connected: boolean;
	/** An authoritative live snapshot or stopped-session read has populated the transcript. */
	readonly transcriptReady?: boolean;
	/** An authoritative snapshot is being installed across render frames. */
	readonly restoringTranscript?: boolean;
	readonly home: string;
	readonly agentBusy: boolean;
	readonly settingDefaults: ChatSettingDefaults;
}
