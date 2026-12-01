// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs/promises";
import * as path from "node:path";


/** Preserve native line selectors while opening a regular editor file at its first position. */
export function fileLinkPosition(value: string): { file: string; line?: number; column?: number } {
	const match = /^(.*?)(?::(\d+)(?:-\d+)?(?::(\d+))?|#L?(\d+)(?:-L?\d+)?)?$/.exec(value);
	const line = Number(match?.[2] ?? match?.[4]);
	const column = Number(match?.[3]);
	return { file: match?.[1] ?? value, ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}), ...(Number.isSafeInteger(column) && column > 0 ? { column } : {}) };
}

async function canonicalWithMissingParents(file: string): Promise<string> {
	try { return await fs.realpath(file); } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// A dangling symlink is not a missing regular path and must never be followed implicitly.
		try {
			const stat = await fs.lstat(file);
			if (stat.isSymbolicLink()) throw new Error("Artifact path contains a dangling symbolic link");
		} catch (statError) {
			if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
		}
		const parent = path.dirname(file);
		if (parent === file) throw error;
		return path.join(await canonicalWithMissingParents(parent), path.basename(file));
	}
}

/** Decode once and contain both lexical and canonical targets, including nonexistent children. */
export async function resolveArtifactPath(root: string, encodedRelativePath: string): Promise<string> {
	let relative: string;
	try { relative = decodeURIComponent(encodedRelativePath); } catch { throw new Error("Invalid artifact path encoding"); }
	if (!relative || /[\\\x00-\x1f\x7f]/.test(relative) || path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) throw new Error("Invalid artifact path");
	const absoluteRoot = path.resolve(root);
	const target = path.resolve(absoluteRoot, relative);
	const lexical = path.relative(absoluteRoot, target);
	if (lexical === ".." || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) throw new Error("Artifact path escapes this session");
	const realRoot = await canonicalWithMissingParents(absoluteRoot);
	const realTarget = await canonicalWithMissingParents(target);
	const canonical = path.relative(realRoot, realTarget);
	if (canonical === ".." || canonical.startsWith(`..${path.sep}`) || path.isAbsolute(canonical)) throw new Error("Artifact symbolic link escapes this session");
	return realTarget;
}
