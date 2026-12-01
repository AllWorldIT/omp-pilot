// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Node-only: root assistant responses from OMP's canonical transcripts, never side calls/subagents.
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { locateTranscript } from "./omp-paths";
import { type ResponseUsage, type ResponseUsageSummary, responseUsage, summarizeResponseUsage } from "./response-usage";
import { TranscriptCache, isRecord, parseTranscriptLine } from "./transcript-files";

interface ResponseRecord {
	identity?: string;
	usage: ResponseUsage;
}

/** Incremental root-only reader. Forks retain entry IDs, unlike RPC's process-local msg-N IDs. */
export class TranscriptResponses {
	private readonly cache = new TranscriptCache<ResponseRecord[]>(
		() => [],
		(records, line) => {
			const entry = parseTranscriptLine(line);
			if (entry?.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") return;
			const message = entry.message;
			// The timestamp disambiguates native short IDs minted independently in different sessions.
			const identity = typeof entry.id === "string" ? JSON.stringify([entry.id, entry.timestamp, message.timestamp, message.provider, message.model]) : undefined;
			records.push({ identity, usage: responseUsage(message) });
		},
	);

	get cacheSize(): number { return this.cache.size; }

	/** All mapped root files, oldest first, including gc archives. Copied entries count once. */
	async summary(files: readonly string[]): Promise<ResponseUsageSummary> {
		const responses: ResponseUsage[] = [];
		const seen = new Set<string>();
		const done = new Set<string>();
		let readableFiles = 0;
		let unavailableFiles = 0;
		for (const listed of files) {
			const file = locateTranscript(listed);
			const key = file ?? listed;
			if (done.has(key)) continue;
			done.add(key);
			const transcript = file ? await this.cache.get(file) : undefined;
			if (!transcript || transcript.readFailed) {
				unavailableFiles++;
				continue;
			}
			readableFiles++;
			for (const response of transcript.data) {
				if (response.identity !== undefined) {
					if (seen.has(response.identity)) continue;
					seen.add(response.identity);
				}
				responses.push(response.usage);
			}
			await yieldToLoop();
		}
		return summarizeResponseUsage(responses, { readableFiles, unavailableFiles });
	}
}
