// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Root assistant response accounting. OMP input/cache buckets are disjoint; totalTokens is not a bucket.
export interface ResponseUsageTotals {
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	cacheReadPercent: number | null;
	cacheWritePercent: number | null;
	cacheSavingsPercent: number | null;
}

export interface ResponseUsageSummary {
	/** Completeness of mapped root transcripts, independently of missing usage buckets. */
	coverage: "complete" | "partial" | "unavailable";
	unavailableFiles: number;
	/** Counts observed in readable files; lower bounds unless coverage is complete. */
	responseCount: number;
	missingUsageResponses: number;
	totals: ResponseUsageTotals;
	latest?: ResponseUsageTotals;
}

/** Observed usage can be displayed without a live OMP session. */
export interface SessionUsage {
	contextUsage?: { tokens: number; contextWindow: number; percent: number };
	/** Canonical root assistant responses across every transcript this Pilot session used. */
	responseUsage?: ResponseUsageSummary;
}

/** Unrounded accounting inputs, including costs needed for weighted savings. */
export interface ResponseUsage {
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	baselineInputCost: number | null;
	actualInputCost: number | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function amount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Reads native usage without coercing absent fields to zero. Pricing is only for this response's model. */
export function responseUsage(message: unknown, model?: unknown): ResponseUsage {
	const msg = record(message);
	const usage = record(msg?.usage);
	const input = amount(usage?.input);
	const output = amount(usage?.output);
	const cacheRead = amount(usage?.cacheRead);
	const cacheWrite = amount(usage?.cacheWrite);
	const cost = record(usage?.cost);
	const inputCost = amount(cost?.input);
	const readCost = amount(cost?.cacheRead);
	const writeCost = amount(cost?.cacheWrite);
	const orchestration = record(usage?.orchestration);
	// These buckets can include non-conversation charges: do not infer a conversation token price.
	const separateInputCosts = !orchestration || ((orchestration.input === undefined || orchestration.input === 0) && (orchestration.cacheRead === undefined || orchestration.cacheRead === 0));
	let baselineInputCost: number | null = null;
	let actualInputCost: number | null = null;
	if (separateInputCosts && input !== null && cacheRead !== null && cacheWrite !== null && inputCost !== null && readCost !== null && writeCost !== null) {
		const descriptor = record(model);
		const suppliedRate = descriptor?.provider === msg?.provider && descriptor?.id === msg?.model ? amount(record(descriptor?.cost)?.input) : null;
		const rate = input > 0 ? inputCost / input : suppliedRate === null ? null : suppliedRate / 1_000_000;
		if (rate !== null) {
			baselineInputCost = (input + cacheRead + cacheWrite) * rate;
			actualInputCost = inputCost + readCost + writeCost;
		}
	}
	return { input, output, cacheRead, cacheWrite, baselineInputCost, actualInputCost };
}

function totals(usage: ResponseUsage): ResponseUsageTotals {
	const denominator = usage.input === null || usage.cacheRead === null || usage.cacheWrite === null ? null : usage.input + usage.cacheRead + usage.cacheWrite;
	return {
		input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
		cacheReadPercent: denominator !== null && denominator > 0 ? usage.cacheRead! / denominator * 100 : null,
		cacheWritePercent: denominator !== null && denominator > 0 ? usage.cacheWrite! / denominator * 100 : null,
		cacheSavingsPercent: usage.baselineInputCost !== null && usage.baselineInputCost > 0 && usage.actualInputCost !== null ? (usage.baselineInputCost - usage.actualInputCost) / usage.baselineInputCost * 100 : null,
	};
}

/** Sums before calculating percentages. Missing buckets null dependent fields; missing files null every aggregate and omit latest. */
export function summarizeResponseUsage(responses: readonly ResponseUsage[], transcripts?: { readableFiles: number; unavailableFiles: number }): ResponseUsageSummary {
	const sum: ResponseUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, baselineInputCost: 0, actualInputCost: 0 };
	let missingUsageResponses = 0;
	for (const usage of responses) {
		if (usage.input === null || usage.output === null || usage.cacheRead === null || usage.cacheWrite === null) missingUsageResponses++;
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "baselineInputCost", "actualInputCost"] as const) {
			const value = usage[key];
			sum[key] = sum[key] === null || value === null ? null : sum[key] + value;
		}
	}
	const unavailableFiles = transcripts?.unavailableFiles ?? 0;
	const coverage = unavailableFiles === 0 ? "complete" : (transcripts?.readableFiles ?? 0) > 0 ? "partial" : "unavailable";
	const aggregate = coverage === "complete" ? sum : { input: null, output: null, cacheRead: null, cacheWrite: null, baselineInputCost: null, actualInputCost: null };
	return { coverage, unavailableFiles, responseCount: responses.length, missingUsageResponses, totals: totals(aggregate), ...(coverage === "complete" && responses.length ? { latest: totals(responses[responses.length - 1]) } : {}) };
}
