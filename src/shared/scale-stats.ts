// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

const counters = ["runtimeVisited", "diagnosticsCompared", "diagnosticTreeVisited", "diagnosticsMaterialized",
	"ompInputBytes", "ompInputFrames", "ompMessageFrames", "ompToolFrames", "ompSubagentFrames", "ompResponseFrames", "ompLifecycleFrames", "ompOtherFrames",
	"ompMessageBytes", "ompToolBytes", "ompSubagentBytes", "ompResponseBytes", "ompLifecycleBytes", "ompOtherBytes",
	"socketDrains"] as const;
const timingNames = [
	"hostStdoutIngest", "hostFrameHandle", "hostEventRetention", "hostEventBroadcast", "hostRootHistoryMerge",
	"hostRuntimeRebase", "hostRuntimeRetract", "hostChildRebase", "hostSnapshotBuild", "hostTranscriptPage",
	"hostHistoryReset", "hostHistoryLoadWall", "hostToolFileSnapshot",
	"hostFrameParse", "hostSocketDrain", "mirrorReduce", "dialogRoute", "panelDispatch", "panelFlush", "panelInit", "editIndex", "stoppedIndex", "stoppedPage",
	"postToReceive", "receiveToApply", "receiveToAck", "batchPostToReceive", "batchReceiveToApply", "batchApplyToAck",
	"toolMerge", "cardRender", "composerInputToFrame", "composerKeyDispatch",
	"orderedDrain", "orderedMessage", "transcriptReplaySlice", "transcriptReplayElapsed", "transcriptEarlierReplay",
	"rowIndexRebuild", "cardRenderSlice", "toolPreviewSettle",
] as const;
export type ScaleTiming = typeof timingNames[number];
type TimingTotals = Partial<Record<`${ScaleTiming}${"Count" | "Ms"}`, number>>;
export type ScaleWork = Record<typeof counters[number], number> & TimingTotals;
const workKeys = [...counters, ...timingNames.flatMap(name => [`${name}Count`, `${name}Ms`] as const)];

// One producer per process (detached host or chat renderer). Keep the disabled
// hot path to a single check; snapshots carry no history or evidence references.
let work: ScaleWork | undefined;

export function getScaleWork(): ScaleWork | undefined { return work; }

export function setScaleWorkEnabled(enabled: boolean): void {
	if (enabled === (work !== undefined)) return;
	work = enabled ? emptyWork() : undefined;
}

function emptyWork(): ScaleWork {
	return { runtimeVisited: 0, diagnosticsCompared: 0, diagnosticTreeVisited: 0, diagnosticsMaterialized: 0, ompInputBytes: 0, ompInputFrames: 0, ompMessageFrames: 0, ompToolFrames: 0, ompSubagentFrames: 0, ompResponseFrames: 0, ompLifecycleFrames: 0, ompOtherFrames: 0, ompMessageBytes: 0, ompToolBytes: 0, ompSubagentBytes: 0, ompResponseBytes: 0, ompLifecycleBytes: 0, ompOtherBytes: 0, socketDrains: 0, postToReceiveCount: 0, postToReceiveMs: 0, receiveToAckCount: 0, receiveToAckMs: 0, toolMergeCount: 0, toolMergeMs: 0, cardRenderCount: 0, cardRenderMs: 0 };
}

export function resetScaleWork(): void {
	if (work) work = emptyWork();
}

export function addScaleTiming(name: ScaleTiming, ms: number): void {
	if (work) recordScaleTiming(work, name, ms);
}

export function startScaleTiming(): number | undefined {
	return work ? performance.now() : undefined;
}

export function finishScaleTiming(name: ScaleTiming, startedAt: number | undefined): void {
	if (startedAt !== undefined && work) recordScaleTiming(work, name, performance.now() - startedAt);
}

/** Record totals on a process-local or session-local accumulator. */
export function recordScaleTiming(target: TimingTotals, name: ScaleTiming, ms: number): void {
	if (!Number.isFinite(ms) || ms < 0) return;
	const count = `${name}Count` as const;
	const elapsed = `${name}Ms` as const;
	target[count] = (target[count] ?? 0) + 1;
	target[elapsed] = (target[elapsed] ?? 0) + ms;
}

export type ScaleStats = Readonly<Partial<ScaleWork>> & Readonly<Record<string, number | undefined>>;

const gaugeKeys = [
	"rootRows", "childRows", "runtimeSlots", "invocationEntries", "jobEntries", "previewEntries",
	"pageEntries", "transcriptEntries", "priorOutputs", "priorDiagnostics", "childPriorOutputs",
	"childPriorDiagnostics", "socketPendingBytes",
	"clientSocketPendingBytes", "ompStdinPendingBytes", "ompStdoutBufferedBytes", "ompLargestFrameBytes", "socketPendingHighWaterBytes", "startupTraceFrames", "clientTraceQueuedFrames", "queuedSocketBytes", "slowClients", "deliveryGaps",
	"pendingTransitionFrames", "pendingOmpRequests", "pendingPromptAdmissions", "pendingBashRequests", "pendingModelRequests",
	"pendingThinkingRequests", "pendingSubagentSteering", "pendingDialogs", "historyLoads", "historyLoadingRows",
	"usageCacheEntries", "responseCacheEntries", "rootToolOwners", "rootToolPlacements", "runningTools", "endedTools",
	"childInvocations", "completedMessageEntries", "rootStreamEntries", "childStreamEntries", "settledChildStreamEntries",
	"childSnapshotEntries", "subagentRevisionEntries", "btwRevisionEntries", "retainedNotificationEntries",
	"pendingToolSnapshots", "fileChangeEntries", "taskQueueEntries",
	"loadedRows", "mountedRows", "childAgents", "cards", "mountedCards", "invocationIndex",
	"previewIndex", "backgroundJobs", "transcriptCache", "diffCache", "pendingPages", "queueDepth",
	"queuedEvents", "queuedCards",
	"receivedRuntimeFrames", "rawVoiceEvents", "rawVoiceRows", "canonicalVoiceMessages", "inlineDiffSources", "changedToolEntries",
	"laterFindMatches", "queuedMessageSlots", "activeReplay", "activeBatchSlots", "messageVersions", "messageAliases",
	"hiddenIrcKeys", "hiddenToolOwners", "deferredToolOwners", "deferredToolFrames", "toolReplayAnchors", "unresolvedToolRows",
	"stagedRows", "replayAnchorRows", "rowGaps", "assistantCallOwners", "detachedToolOwners", "viewportCards", "clockCards",
	"afterCardRenderCallbacks", "childViews", "childLaunchAssignments", "childPendingRows", "childPendingRegistrations",
	"childRawEvidence", "childStructuredGroups", "childDeliveryIndex", "childPendingDeliveryOwners", "childPendingDeliveries",
] as const;
const sampleKeys = new Set<string>([...gaugeKeys, ...workKeys]);

/** The diagnostic wire carries fixed numeric data only, even from an old or untrusted peer. */
export function validScaleStats(value: unknown): value is ScaleStats {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
	const stats = value as Record<string, unknown>;
	for (const key in stats) {
		const metric = stats[key];
		if (!sampleKeys.has(key) || typeof metric !== "number" || metric < 0 ||
			!(key.endsWith("Ms") ? Number.isFinite(metric) : Number.isSafeInteger(metric))) return false;
	}
	return true;
}

/** Replace cumulative work with the samples' per-interval delta. Counts and
 * elapsed totals use the same interval, even when a reply missed a tick. */
export function intervalScaleStats(stats: ScaleStats, previous: ScaleStats | undefined): ScaleStats {
	const result = { ...stats };
	for (const key of workKeys) {
		const current = stats[key];
		if (current === undefined) continue;
		const before = previous?.[key] ?? 0;
		result[key] = current >= before ? current - before : current;
	}
	return result;
}
