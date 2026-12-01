// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { QuestionSummary } from "../../../shared/question-summary";
import { h } from "../../dom";

export function renderQuestionSummary(questions: readonly QuestionSummary[]): HTMLElement | undefined {
	if (!questions.length) return;
	return h("div", { class: "question-summary" }, ...questions.map(({ prompt, heading, choices, answer }) => h("section", { class: "question-summary-item" },
		heading ? h("div", { class: "question-summary-heading" }, heading) : null,
		prompt ? h("div", { class: "question-summary-prompt" }, prompt) : null,
		answer ? h("div", { class: "question-summary-answer" }, answer) : null,
		choices.length ? h("ul", { class: "question-summary-choices" }, ...choices.map(choice => h("li", { class: "question-summary-choice" }, choice))) : null,
	)));
}
