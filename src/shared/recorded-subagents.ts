// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as path from "node:path";
import { ARCHIVED_SUFFIX, TRANSCRIPT_SUFFIX, archivedTranscriptPath, isArchivedTranscript, liveTranscriptPath, transcriptArtifactsDir } from "./omp-paths";
import type { OmpFrame } from "./protocol";
import { SubagentTranscriptStore, type SubagentTranscript } from "./subagent-transcript";
import { parseTranscriptLine, readTranscriptStart, scanLines } from "./transcript-files";

type Header = { id: string; parentSession: unknown };
type Child = { id: string; file: string; header: Header; parent?: Child };

function sessionHeader(record: Record<string, unknown> | undefined): Header | undefined {
	if (record?.type === "session" && typeof record.id === "string" && record.id) return { id: record.id, parentSession: record.parentSession };
}

function readHeader(file: string): Header | undefined {
	try {
		const [first, second] = readTranscriptStart(file, 8192).split("\n", 2);
		const record = parseTranscriptLine(first);
		return sessionHeader(record?.type === "title" && second !== undefined ? parseTranscriptLine(second) : record);
	} catch {
		return undefined;
	}
}

function withoutCompression(file: string): string {
	return isArchivedTranscript(file) ? file.slice(0, -3) : file;
}

/** Only the chosen conversation's archive and live paths are equivalent, including their artifact trees. */
function canonicalFiles(root: string): (file: string) => string {
	const live = liveTranscriptPath(root) ?? withoutCompression(root);
	const archived = archivedTranscriptPath(live);
	if (!archived) return file => withoutCompression(path.resolve(file));
	const archiveFile = withoutCompression(archived);
	const archiveDir = transcriptArtifactsDir(archived) + path.sep;
	const liveDir = transcriptArtifactsDir(live) + path.sep;
	return file => {
		const absolute = withoutCompression(path.resolve(file));
		if (absolute === archiveFile) return live;
		return absolute.startsWith(archiveDir) ? liveDir + absolute.slice(archiveDir.length) : absolute;
	};
}

async function discoverChildren(root: string, canonical: (file: string) => string): Promise<Child[]> {
	const children: Child[] = [];
	const visit = async (file: string, parent?: Child): Promise<void> => {
		const dir = transcriptArtifactsDir(file);
		let entries: fs.Dirent[];
		try {
			if (!parent && !(await fs.promises.lstat(dir)).isDirectory()) return;
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		const files = new Set<string>();
		const directories = new Set<string>();
		for (const entry of entries) {
			if (entry.isFile()) files.add(entry.name);
			else if (entry.isDirectory()) directories.add(entry.name);
		}
		const owner = canonical(file);
		for (const name of [...files].sort()) {
			const plain = withoutCompression(name);
			// OMP prefers the live copy while GC is compressing a transcript.
			if (!plain.endsWith(TRANSCRIPT_SUFFIX) || plain !== name && files.has(plain)) continue;
			const id = plain.slice(0, -TRANSCRIPT_SUFFIX.length);
			if (!id || id === "." || id === ".." || id.trim() !== id || /[\\/:<>"|?*\u0000-\u001f\u007f]/.test(id) || id === "Main" || id === "__advisor" || id.startsWith("__advisor.") || id.includes(".bak")) continue;
			const childFile = path.join(dir, name);
			const header = readHeader(childFile);
			if (!header || typeof header.parentSession !== "string" || !path.isAbsolute(header.parentSession) || canonical(header.parentSession) !== owner) continue;
			const child = { id, file: childFile, header, parent };
			children.push(child);
			if (directories.has(id)) await visit(childFile, child);
		}
	};
	await visit(root);
	return children;
}

/** Replay the last OMP branch; a late off-branch record can preserve a different active leaf. */
async function readBranch(child: Child): Promise<SubagentTranscript | undefined> {
	const entries = new Map<string, { parentId: string | null; message: unknown }>();
	const legacyMessages: unknown[] = [];
	let first = true;
	let verified = false;
	let leaf: string | null = null;
	let selfSelected: string | null = null;
	try {
		await scanLines(child.file, 0, line => {
			const record = parseTranscriptLine(line);
			if (first) {
				first = false;
				if (record?.type === "title") return;
			}
			if (!verified) {
				const header = sessionHeader(record);
				if (header?.id !== child.header.id || header.parentSession !== child.header.parentSession) throw new Error("Recorded child transcript header changed");
				verified = true;
				return;
			}
			if (!record || record.type === "session" || record.type === "title") return;
			const message = record.type === "message" ? record.message : record.type === "custom_message" ? { ...record, role: "custom" } : undefined;
			const { id, parentId, activeLeafId } = record;
			if (typeof id === "string" && (parentId === null || typeof parentId === "string")) {
				entries.set(id, { parentId, message });
				leaf = activeLeafId === null || typeof activeLeafId === "string" ? activeLeafId : id;
				if (leaf === id) selfSelected = id;
			} else if (!entries.size && message !== undefined) legacyMessages.push(message);
		});
	} catch {
		return undefined;
	}
	if (!verified) return undefined;
	const transcript = new SubagentTranscriptStore(undefined, false);
	if (!entries.size) {
		for (const message of legacyMessages) transcript.event({ type: "message_end", message });
		return transcript.capture();
	}
	if (leaf !== null && !entries.has(leaf)) leaf = selfSelected;
	const messages: unknown[] = [];
	while (leaf !== null) {
		const entry = entries.get(leaf);
		if (!entry) break;
		entries.delete(leaf); // Also prevents a malformed parent cycle from looping.
		if (entry.message !== undefined) messages.push(entry.message);
		leaf = entry.parentId;
	}
	for (let index = messages.length - 1; index >= 0; index--) transcript.event({ type: "message_end", message: messages[index] });
	return transcript.capture();
}

/** Recover only native child evidence, without guessing launch calls, chronology, or outcomes. */
export async function loadRecordedSubagents(root: string, conversationId: string, excludedFiles?: ReadonlySet<string>): Promise<OmpFrame[]> {
	root = path.resolve(root);
	if (!conversationId || !root.endsWith(TRANSCRIPT_SUFFIX) && !root.endsWith(ARCHIVED_SUFFIX)) return [];
	try {
		if (!(await fs.promises.lstat(root)).isFile() || readHeader(root)?.id !== conversationId) return [];
	} catch {
		return [];
	}
	const canonical = canonicalFiles(root);
	const children = await discoverChildren(root, canonical);
	const owners = new Map<string, number>();
	const sessions = new Map<string, number>([[conversationId, 1]]);
	for (const child of children) {
		owners.set(child.id, (owners.get(child.id) ?? 0) + 1);
		sessions.set(child.header.id, (sessions.get(child.header.id) ?? 0) + 1);
	}
	const excluded = excludedFiles && new Set(Array.from(excludedFiles, canonical));
	const trusted = new Set<Child>();
	const frames: OmpFrame[] = [];
	for (const child of children) {
		// Do not let a duplicate identity take ownership of another transcript or its descendants.
		if (owners.get(child.id) !== 1 || sessions.get(child.header.id) !== 1 || child.parent && !trusted.has(child.parent)) continue;
		if (excluded?.has(canonical(child.file))) {
			trusted.add(child);
			continue;
		}
		const transcript = await readBranch(child);
		if (!transcript) continue;
		trusted.add(child);
		frames.push({ type: "subagent_progress", payload: {
			id: child.id,
			sessionFile: child.file,
			...(child.parent ? { parentAgentId: child.parent.id } : {}),
			transcript,
			historyAvailability: "partial",
		} });
	}
	return frames;
}
