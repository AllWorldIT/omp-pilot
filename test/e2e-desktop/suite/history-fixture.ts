// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as path from "node:path";

/** Create benchmark data just before the benchmark, without populating the desktop fixture suites. */
export function writeHistoryFixtures(dirs: { fakeSessions: string; workspace: string; ompHome: string }, rowCount: number) {
	const epoch = Date.UTC(2025, 0, 1);
	return [0, rowCount].map((rows, index) => {
		const id = index ? "history-long" : "history-empty";
		const ompSessionId = `ee41b097-6724-47b5-994e-00000000000${index}`;
		const timestamp = new Date(epoch).toISOString();
		const file = path.join(dirs.fakeSessions, `2025-01-01T00-00-00-000Z_${ompSessionId}.jsonl`);
		const fd = fs.openSync(file, "wx");
		try {
			fs.writeFileSync(fd, `${JSON.stringify({ type: "session", version: 3, id: ompSessionId, timestamp, cwd: dirs.workspace })}\n`);
			for (let start = 1; start <= rows; start += 512) {
				const lines = [];
				for (let n = start; n <= Math.min(rows, start + 511); n++) {
					const time = epoch + n * 1000;
					const role = n % 2 ? "user" : "assistant";
					const marker = `Persisted benchmark row ${n}.`;
					const text = `${marker} Inspect section ${n} and preserve the ordering of its recorded output.`;
					const message = { role, content: [{ type: "text", text }], timestamp: time,
						...(role === "assistant" ? { provider: "fake", api: "fake", model: "fake-model", stopReason: "stop" } : {}) };
					const entryId = n.toString(16).padStart(8, "0");
					const parentId = n === 1 ? null : (n - 1).toString(16).padStart(8, "0");
					lines.push(JSON.stringify({ type: "message", id: entryId, parentId, timestamp: new Date(time).toISOString(), message }));
				}
				fs.writeFileSync(fd, `${lines.join("\n")}\n`);
			}
		} finally {
			fs.closeSync(fd);
		}
		const dir = path.join(dirs.ompHome, "sessions", id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
			id, cwd: dirs.workspace, title: `History benchmark (${rows} rows)`, status: "stopped", exitReason: "stopped",
			pid: 0, socket: "", ompSessionFile: file, ompSessionId, createdAt: epoch, updatedAt: epoch, changedFiles: 0,
		}));
		return { id, file, ompSessionId, rows, bytes: fs.statSync(file).size };
	});
}
