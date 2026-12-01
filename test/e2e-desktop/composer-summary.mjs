// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

const counts = new Intl.NumberFormat("en-US");
const notMeasured = "not measured";
const count = value => value == null ? notMeasured : counts.format(value);
const ms = value => value == null ? notMeasured : `${value.toFixed(1)} ms`;
const timings = samples => `${ms(samples?.p95Ms)} / ${ms(samples?.maxMs)}`;
const sampleCount = samples => samples?.samples == null ? "sample count not measured" : `${samples.samples} samples`;

export function formatComposerSummary(jsonl) {
	return jsonl.trim().split("\n").filter(Boolean).map(line => {
		const report = JSON.parse(line);
		if (report.elapsedOnly) {
			const { vscode, historyRows, ticksPerSecond, idle, elapsedOnly, withOutput } = report;
			return [
				`Composer benchmark: ${count(historyRows)} retained child rows, ${ticksPerSecond} updates/s (VS Code ${vscode})`,
				...[["idle", idle], ["elapsed only", elapsedOnly], ["progress with new output", withOutput]].map(([label, samples]) =>
					`  Input p95 / max (${label}): ${timings(samples)} (${sampleCount(samples)})`),
			].join("\n");
		}
		const { tasks, messagesPerTask, vscode, progress, peakMountedRows, navigation, firstOverBudget, idle, live, all, maxLiveLatencyMs } = report;
		const milestones = report.milestones ?? [];
		const legacy = milestones.some(milestone => "receivedAtMs" in milestone) && !milestones.some(milestone => "appliedAtMs" in milestone);
		const expected = count(tasks * messagesPerTask);
		const lines = [
			`Composer benchmark: ${tasks} ${tasks === 1 ? "agent" : "agents"} × ${count(messagesPerTask)} messages (VS Code ${vscode})`,
			`  Received ${count(progress?.received)} / ${expected} messages`,
		];
		if (!legacy) {
			const checks = Object.entries(navigation ?? {}).map(([label, result]) => `${label}: ${result === true ? "yes" : result === false ? "no" : notMeasured}`);
			lines.push(
				`  Applied ${count(progress?.applied)} / ${expected} rows`,
				`  Applied rows per task: ${progress?.appliedCounts?.map(count).join(", ") || notMeasured}`,
				`  Peak mounted rows: ${count(peakMountedRows)}`,
				`  Peak rows received ahead of application: ${count(progress?.peakPendingRows)}`,
				`  Navigation: ${checks.join("; ") || notMeasured}`,
			);
		}
		if (!milestones.length) lines.push(`  Milestones: ${notMeasured}`);
		for (const { mark, messages, receivedAtMs, appliedAtMs, inputLatencyMs, sampledAtMessages, sampledAtIngress, sequence } of milestones) {
			const label = `  ${mark === "first" ? "First message" : mark === "total" ? "Total" : mark} (${count(messages)})`;
			if (legacy) {
				const sampleAt = sampledAtMessages != null && sampledAtMessages !== messages ? ` at message ${count(sampledAtMessages)}` : "";
				lines.push(receivedAtMs == null ? `${label}: not reached` : `${label}: delivered ${ms(receivedAtMs)}; input ${ms(inputLatencyMs)}${sampleAt}`);
				continue;
			}
			const sampleAt = inputLatencyMs != null || sampledAtMessages != null || sampledAtIngress != null || sequence != null
				? ` (sample sequence ${count(sequence)}; applied ${count(sampledAtMessages)}; received ${count(sampledAtIngress)})` : "";
			lines.push(`${label}: applied ${ms(appliedAtMs)}; input ${ms(inputLatencyMs)}${sampleAt}`);
		}
		lines.push(`  Input p95 / max: idle ${timings(idle)}; live ${timings(live)} (${sampleCount(live)})`);
		if (all != null) lines.push(`  Input p95 / max (all): ${timings(all)} (${sampleCount(all)})`);
		if (firstOverBudget) {
			const { latencyMs, received, applied, sequence } = firstOverBudget;
			const budget = maxLiveLatencyMs == null ? "budget" : `${maxLiveLatencyMs} ms`;
			const position = legacy ? `message ${count(received)}` : `${count(applied)} applied / ${count(received)} received (sample sequence ${count(sequence)})`;
			lines.push(`  First over ${budget}: ${ms(latencyMs)} at ${position}`);
		}
		return lines.join("\n");
	}).join("\n\n");
}
