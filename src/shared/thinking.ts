// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

/** Configured thinking levels supported by the session selector. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;

/** Read only the model catalogue default, never configured or effective session effort. */
export function modelDefaultThinkingLevel(model: unknown): string | undefined {
	if (!model || typeof model !== "object") return undefined;
	const thinking = Reflect.get(model, "thinking");
	if (!thinking || typeof thinking !== "object") return undefined;
	const level: unknown = Reflect.get(thinking, "defaultLevel");
	return typeof level === "string" && level !== "auto" && THINKING_LEVELS.some(known => known === level) ? level : undefined;
}
