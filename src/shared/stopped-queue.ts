// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as path from "node:path";
import { hostLockPath, readMeta, writeMetaFile } from "./launch";
import { claimLock, releaseLock } from "./process-lock";
import { type QueueMove, type QueueMoveResult, type SessionMeta, type TaskQueue, sessionDir } from "./protocol";
import { type QueueMovePlan, prepareQueueMove, queueSummary, readQueueFile, writeQueueFile } from "./queue";

export const STOPPED_QUEUE_BUSY = "The queue is busy, no longer stopped, or no longer exists. No stopped-queue write was attempted.";

export function queueFilePath(id: string): string {
	return path.join(sessionDir(id), "queue.json");
}

/** A stopped queue writer borrows the host's lock; read and save synchronously under it. */
export function withStoppedQueue<T>(id: string, update: (meta: SessionMeta, file: string) => T): T | undefined {
	const lock = hostLockPath(id);
	// Stopped meta may predate a starting host's lock. Never use it to evict a live lock owner.
	if (!claimLock(lock, { id, queueEdit: true })) return undefined;
	try {
		const meta = readMeta(id);
		if (meta?.status !== "stopped") return undefined;
		return update(meta, queueFilePath(id));
	} finally {
		releaseLock(lock);
	}
}

export function writeStoppedQueueSummary(meta: SessionMeta, queue: TaskQueue): void {
	writeMetaFile(meta.id, { ...meta, queue: queueSummary(queue), updatedAt: Date.now() });
}

export function moveStoppedQueue(id: string, move: QueueMove): QueueMoveResult {
	try {
		return withStoppedQueue(id, (meta, file): QueueMoveResult => {
			let planned: QueueMovePlan;
			let current: TaskQueue;
			try {
				current = readQueueFile(file);
				planned = prepareQueueMove(file, current, move);
			} catch (error) { return { kind: "unknown", message: `Could not inspect stopped queue storage: ${String(error)}` }; }
			if (!planned.next) return planned.result;
			try { writeQueueFile(file, planned.next, current); }
			catch (error) { return { kind: "unknown", message: `Could not confirm durable queue storage: ${String(error)}` }; }
			try { writeStoppedQueueSummary(meta, planned.next); }
			catch { /* queue.json is authoritative */ }
			return planned.result;
		}) ?? { kind: "unknown", message: STOPPED_QUEUE_BUSY };
	} catch (error) {
		return { kind: "unknown", message: `Could not lock the stopped queue: ${String(error)}` };
	}
}
