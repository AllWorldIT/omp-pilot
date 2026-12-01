// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export interface QuestionSummary {
	prompt: string;
	choices: readonly string[];
	heading?: string;
	answer?: string;
}

/** Display-only question projection. Neither option values nor answer controls are retained. */
export function projectStructuredQuestions(args: Record<string, unknown>, answers?: ReadonlyMap<string, string>): QuestionSummary[] {
	if (args.secret === true || args.redacted === true) return [];
	const questions = Array.isArray(args.questions) ? args.questions : [args];
	return questions.flatMap(raw => {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
		const question = raw as Record<string, unknown>;
		if (question.secret === true || question.redacted === true) return [];
		const prompt = typeof question.question === "string" ? question.question.trim() : "";
		const heading = typeof question.header === "string" ? question.header.trim() : "";
		const choices = Array.isArray(question.options) ? question.options.flatMap(option => {
			const label = typeof option === "string" ? option.trim()
				: option !== null && typeof option === "object" && !Array.isArray(option) && typeof (option as Record<string, unknown>).label === "string"
					? ((option as Record<string, unknown>).label as string).trim() : "";
			return label ? [label] : [];
		}) : [];
		const answer = answers?.get(typeof question.id === "string" ? question.id : "");
		return prompt || heading || choices.length || answer ? [{ prompt, heading, choices, answer }] : [];
	});
}

export function questionSummaryText(questions: readonly QuestionSummary[]): string[] {
	return questions.flatMap(({ heading, prompt, choices, answer }) => [heading ?? "", prompt, answer ?? "", ...choices].filter(Boolean));
}
