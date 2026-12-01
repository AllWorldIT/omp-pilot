// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { projectStructuredQuestions, questionSummaryText } from "../../src/shared/question-summary";

test("structured question summary retains only prompts, headers, choice labels and matching display answers", () => {
	const questions = projectStructuredQuestions({ questions: [
		{ id: "scope", header: "Scope", question: "What should be checked?", options: [{ label: "Tests", value: "tests-secret", description: "private details", preview: "secret preview" }] },
		{ id: "target", question: "Where should it run?", options: [{ label: "Preview", value: "preview-secret" }] },
	] }, new Map([["target", "Preview"]]));
	assert.deepEqual(questions, [
		{ prompt: "What should be checked?", heading: "Scope", choices: ["Tests"], answer: undefined },
		{ prompt: "Where should it run?", heading: "", choices: ["Preview"], answer: "Preview" },
	]);
	assert.deepEqual(questionSummaryText(questions), ["Scope", "What should be checked?", "Tests", "Where should it run?", "Preview", "Preview"]);
});

test("secret question records produce no summary", () => {
	assert.deepEqual(projectStructuredQuestions({ secret: true, question: "Password", options: ["secret choice"] }), []);
	assert.deepEqual(projectStructuredQuestions({ questions: [{ id: "secret", secret: true, question: "Password", options: [{ label: "secret choice" }] }] }), []);
});
