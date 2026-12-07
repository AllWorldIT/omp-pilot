// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export function retryStatus(event: Record<string, unknown>): string {
	return `Retrying (${String(event.attempt)}/${String(event.maxAttempts)}) in ${Number(event.delayMs) / 1000}s`;
}

export function isVisibleAssistantFailure(message: unknown): message is Record<string, unknown> & { errorMessage: string } {
	if (message === null || typeof message !== "object" || Array.isArray(message)) return false;
	const assistant = message as Record<string, unknown>;
	return assistant.role === "assistant" && assistant.stopReason === "error" && assistant.display !== false && assistant.customType !== "async-result" &&
		typeof assistant.errorMessage === "string" && assistant.errorMessage !== "";
}

/** Compare diagnostics only after the caller establishes that the retry belongs to this assistant. */
export function matchesAssistantRetry(message: unknown, event: Record<string, unknown>): boolean {
	return isVisibleAssistantFailure(message) && message.errorMessage === event.errorMessage &&
		(message.errorId == null || event.errorId == null || message.errorId === event.errorId);
}
