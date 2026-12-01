// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { record } from "../shared/native-policy";
import type { UiRequest } from "../shared/protocol";
import { fields, validFormData } from "../shared/webview-message";

/** Validate before consuming a pending request; display text never authorizes an answer. */
export function validUiResponse(request: UiRequest, response: Record<string, unknown>): boolean {
	if (response.id !== request.id || (response.cancelled !== undefined && typeof response.cancelled !== "boolean")) return false;
	if (request.method === "form") return response.cancelled === true
		? fields(response, ["id", "cancelled"])
		: typeof request.html === "string" && fields(response, ["id", "data"]) && validFormData(response.data);
	if (response.cancelled === true) return !["value", "confirmed", "answers", "data"].some(key => Object.hasOwn(response, key));
	if (Object.hasOwn(response, "data")) return false;
	if (request.method === "confirm") return typeof response.confirmed === "boolean" && response.value === undefined && response.answers === undefined;
	if (request.method === "input" || request.method === "editor") return typeof response.value === "string" && response.confirmed === undefined && response.answers === undefined;
	if (request.method === "select") return typeof response.value === "string" && Array.isArray(request.options) && request.options.includes(response.value) && response.confirmed === undefined && response.answers === undefined;
	if (request.method !== "ask" || !Array.isArray(request.questions) || !Array.isArray(response.answers) || response.answers.length !== request.questions.length) return false;
	const questions = request.questions.map(record);
	const seen = new Set<string>();
	return response.answers.every((value, index) => {
		const answer = record(value);
		if (!answer || typeof answer.id !== "string" || seen.has(answer.id) || !Array.isArray(answer.selectedOptions) || (answer.customInput !== undefined && typeof answer.customInput !== "string")) return false;
		seen.add(answer.id);
		const question = questions[index];
		if (!question || question.id !== answer.id || !Array.isArray(question.options) || (question.multi !== true && (answer.selectedOptions.length > 1 || (answer.selectedOptions.length > 0 && typeof answer.customInput === "string" && answer.customInput.trim().length > 0)))) return false;
		const options = question.options.map(record).map(option => option?.label);
		return new Set(answer.selectedOptions).size === answer.selectedOptions.length && answer.selectedOptions.every(option => typeof option === "string" && options.includes(option));
	});
}
