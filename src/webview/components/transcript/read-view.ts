// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { supportedLinkKind } from "../../../shared/link-kind";
import { sameReceived } from "../../../shared/tool-result";
import { outputAvailability, type OutputAvailability } from "../../../shared/transcript-presentation";
import { copyButton, h, icon, rec, str } from "../../dom";
import { fileLink } from "../../links";

interface Target {
	label: string;
	path?: string;
	line?: number;
}

function lineNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// Display common line selectors without guessing about archive members, queries,
// timestamp selectors or literal filenames. Resolved result paths are not parsed.
function requestedTarget(value: string): { path: string; range?: string; line?: number; end?: number } {
	if (!value || value.includes("://") || /[;?\n]/.test(value)) return { path: value };
	const base = value.replace(/:raw$/i, "");
	const match = /^(.*?):((?:L?\d+(?:(?:-|\.\.)L?\d*|\+\d+)?|-\d+)(?:,(?:L?\d+(?:(?:-|\.\.)L?\d*|\+\d+)?|-\d+))*)$/i.exec(base);
	if (!match?.[1]) return { path: base };
	const range = match[2];
	const first = /^L?(\d+)(?:(-|\.\.|\+)L?(\d*)?)?$/i.exec(range.split(",", 1)[0]);
	const line = lineNumber(Number(first?.[1]));
	const bound = lineNumber(Number(first?.[3]));
	const end = !range.includes(",") && first?.[2] && line && bound
		? lineNumber(first[2] === "+" ? line + bound - 1 : bound)
		: undefined;
	return { path: match[1], range, line, end };
}

function localPath(path: string, cwd: string, home: string): string | undefined {
	if (supportedLinkKind(path) !== "path") return;
	if (/^(?:[a-z]:[\\/]|[\\/])/i.test(path)) return path;
	if (path.startsWith("~/")) return home ? `${home}/${path.slice(2)}` : undefined;
	return cwd ? `${cwd.replace(/[\\/]+$/, "")}/${path}` : undefined;
}

interface ReadProjection {
	text: string;
	lines: string[];
	numbers: (number | null)[];
}

function snapshotDetails(display: Record<string, unknown> | undefined): ReadProjection | undefined {
	if (typeof display?.text !== "string" || !Array.isArray(display.lineNumbers)) return;
	const { text, lineNumbers } = display;
	// OMP joins display rows with LF. The map distinguishes zero rows from a single blank row.
	const lines = text === "" && !lineNumbers.length ? [] : text.split(/\r?\n/);
	if (lineNumbers.length !== lines.length) return;
	const numbers: (number | null)[] = [];
	for (const entry of lineNumbers) {
		const number = entry === null ? null : lineNumber(entry);
		if (number === undefined) return;
		numbers.push(number);
	}
	return { text, lines, numbers };
}

/** Match the complete source body before moving its remainder out of Original tool output. */
function readOutputRemainder(content: unknown, projection: ReadProjection, details: Record<string, unknown>): string | undefined {
	const block = Array.isArray(content) && content.length === 1 ? rec(content[0]) : undefined;
	const text = typeof content === "string" ? content : block?.type === "text" ? block.text : undefined;
	if (typeof text !== "string") return;
	if (projection.text === text) return "";
	if (!projection.lines.length) return;
	const original = text.split(/\r?\n/);
	const correction = rec(details.suffixResolution);
	const from = str(correction?.from);
	const to = str(correction?.to);
	const source = rec(rec(details.meta)?.source);
	const resolved = str(details.resolvedPath);
	// OMP adds this receipt line outside the skill body. Only skip it when verifying a projection.
	const skillReceipt = source?.type === "internal" && str(source.value).startsWith("skill://") && resolved && original[0] === `[Skill file: ${resolved}]`;
	let start = skillReceipt ? 1 : 0;
	if (details.raw !== true && correction?.raw !== true && from && to && original[start] === `[Path '${from}' not found; resolved to '${to}' via suffix match]`) start++;
	const matches = (offset: number, prefix: "" | ":" | "|") => projection.lines.every((line, i) => {
		const number = projection.numbers[i];
		return original[offset + i] === (prefix && number != null ? `${number}${prefix}${line}` : line);
	});
	let bodyStart = start;
	if (!matches(start, "")) {
		if (details.rowPrefixes === false || !projection.numbers.some(number => number !== null)) return;
		if (/^\[.+#[0-9a-f]{4}\]$/i.test(original[start] ?? "")) bodyStart++;
		if (!matches(bodyStart, ":") && (bodyStart !== start || !matches(start, "|"))) return;
	}
	return original.slice(bodyStart + projection.lines.length).join("\n").trim();
}

function returnedRange(numbers: readonly (number | null)[]): string {
	const spans: string[] = [];
	let first: number | undefined;
	let last: number | undefined;
	for (const number of numbers) {
		if (number !== null && last !== undefined && number === last + 1) {
			last = number;
			continue;
		}
		if (first !== undefined) spans.push(first === last ? String(first) : `${first}–${last}`);
		first = last = number ?? undefined;
	}
	if (first !== undefined) spans.push(first === last ? String(first) : `${first}–${last}`);
	if (spans.length > 3) return `${spans.length} line ranges`;
	return spans.length ? `${spans.length === 1 && !spans[0].includes("–") ? "line" : "lines"} ${spans.join(", ")}` : "";
}

/** Spotlight maps delivered lines to original windows; blank separators alone cannot establish ownership. */
function mappedBatch(content: unknown, details: Record<string, unknown>, targetPaths: readonly (string | undefined)[], cwd: string, home: string): { targets: Map<number, string>; additional: string } | undefined {
	const spotlight = rec(details.spotlight);
	const original = rec(spotlight?.original);
	if (!original || spotlight?.holdout === true || spotlight?.gated === true || !Array.isArray(original.windows) || !Array.isArray(original.map)) return;
	const block = Array.isArray(content) && content.length === 1 ? rec(content[0]) : undefined;
	const text = typeof content === "string" ? content : block?.type === "text" && Object.keys(block).every(key => key === "type" || key === "text") ? block.text : undefined;
	if (typeof text !== "string" || text.length !== spotlight?.outChars) return;
	const lines = text.split("\n");
	if (lines.length !== original.map.length) return;
	const windows: { end: number; target: number }[] = [];
	let end = 0;
	for (const raw of original.windows) {
		const window = rec(raw);
		const count = lineNumber(window?.lines);
		if (!count || window?.at !== end) return;
		const path = str(window.path);
		const index = path ? targetPaths.indexOf(localPath(path, cwd, home)) : -1;
		const target = index >= 0 && targetPaths[index] !== undefined && targetPaths.lastIndexOf(targetPaths[index]) === index ? index : -1;
		end += count;
		windows.push({ end, target });
	}
	if (end !== original.lines) return;
	const targets = new Map<number, string[]>();
	const additional: string[] = [];
	let windowIndex = 0;
	let previous = 0;
	for (const [index, entry] of original.map.entries()) {
		if (entry === null) { additional.push(lines[index]); continue; }
		const first = lineNumber(Array.isArray(entry) ? entry[0] : entry);
		const last = Array.isArray(entry) && entry.length === 2 ? lineNumber(entry[1]) : !Array.isArray(entry) ? first : undefined;
		if (!first || !last || first <= previous || last < first || last > end) return;
		previous = last;
		while (windows[windowIndex].end < first) windowIndex++;
		const window = windows[windowIndex];
		if (last > window.end) return;
		if (window.target < 0) { additional.push(lines[index]); continue; }
		const held = targets.get(window.target);
		if (held) held.push(lines[index]); else targets.set(window.target, [lines[index]]);
	}
	if (!targets.size) return;
	return { targets: new Map(Array.from(targets, ([index, rows]) => [index, rows.join("\n")])), additional: additional.join("\n") };
}

function outputSection(label: string, text: string): HTMLElement {
	return h("section", { class: "read-source", "aria-label": label }, h("div", { class: "read-target" }, label, copyButton(() => text, `Copy ${label.toLowerCase()}`)), h("pre", { class: "out", tabindex: "0" }, text));
}

function artifactReferences(details: Record<string, unknown>, availability: OutputAvailability): { id: string; label: string }[] {
	const originals = rec(rec(details.spotlight)?.original);
	const captures = [
		...availability.facts.flatMap(fact => fact.kind === "truncation" || fact.kind === "minimized" ? [{ id: str(rec(fact.value)?.artifactId), label: fact.kind === "minimized" ? "Raw capture" : "Output capture" }] : []),
		{ id: str(originals?.url), label: "Original artifact" },
		{ id: str(originals?.shapedUrl), label: "Shaped artifact" },
	];
	const seen = new Set<string>();
	return captures.filter(({ id }) => {
		if (!id || seen.has(id)) return false;
		seen.add(id);
		return true;
	});
}

function isArtifactUri(ref: string): boolean {
	// Captures name a session artifact or a local spill, never a remote URL or a raw id.
	return supportedLinkKind(ref) === "native" && (/^artifact:\/\/[\w-]+$/i.test(ref) ||
		/^local:\/\/[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/i.test(ref));
}

interface ReadViewInput {
	args: Record<string, unknown>;
	details?: Record<string, unknown>;
	content?: unknown;
	cwd: string;
	home: string;
	fileLinks: boolean;
}

interface ReadView {
	summary: string;
	failures: number;
	useOriginalDisclosure: boolean;
	combinedFallback: boolean;
	fallbackLabel?: string;
}

const rendered = new WeakMap<HTMLElement, ReadView & { action: HTMLElement; input: ReadViewInput }>();

function projectRead(input: ReadViewInput) {
	const { args, cwd, home, fileLinks, details = {} } = input;
	const raw = str(args.path) || str(args.file) || str(args.file_path);
	const requested = requestedTarget(raw);
	const availability = outputAvailability(details);
	const sourcePath = availability.source?.type === "path" ? str(availability.source.value) : "";
	const resolved = str(details.resolvedPath) || str(details.displayTarget) || sourcePath;
	const corrected = str(rec(details.suffixResolution)?.to);
	const displayCwd = str(details.cwd) || cwd;
	const links = Array.isArray(details.displayReadTargetLinks) ? details.displayReadTargetLinks : [];
	const batch = Array.isArray(details.displayReadTargets) ? details.displayReadTargets.flatMap((label, index): Target[] => {
		if (typeof label !== "string" || !label) return [];
		const path = fileLinks ? localPath(str(links[index]), displayCwd, home) : undefined;
		return [{ label, path, line: path && !label.includes("://") ? requestedTarget(label).line : undefined }];
	}) : [];
	const pathLabel = corrected || resolved || requested.path;
	const label = cwd && pathLabel.startsWith(`${cwd}/`) ? pathLabel.slice(cwd.length + 1) : pathLabel;
	const display = batch.length || details.isDirectory === true ? undefined : rec(details.displayContent);
	const structural = rec(details.summary);
	const structuralText = structural && typeof display?.text === "string" ? display.text : undefined;
	const candidate = structural ? undefined : snapshotDetails(display);
	const projection = candidate ?? (structuralText === undefined ? undefined : { text: structuralText, lines: structuralText.split(/\r?\n/), numbers: [] });
	const remainder = projection && readOutputRemainder(input.content, projection, details);
	const snapshot = remainder === undefined ? undefined : candidate;
	const firstLine = snapshot?.numbers.find(n => n !== null);
	const range = snapshot ? returnedRange(snapshot.numbers) : "";
	const offset = lineNumber(args.offset);
	const limit = lineNumber(args.limit);
	const requestedLines = requested.range
		? requested.end && requested.line ? `lines ${requested.line}–${requested.end}` : requested.line && /^L?\d+(?:-|\.\.)?$/i.test(requested.range) ? `from line ${requested.line}` : `lines ${requested.range}`
		: offset && limit ? `lines ${offset}–${offset + limit - 1}` : offset ? `from line ${offset}` : limit ? `first ${limit} lines` : "";
	// Do not promote a combined request string, unsupported URI or query to a file action.
	const fallback = /[:;?\n]/.test(requested.path.replace(/^[a-z]:[\\/]/i, "")) ? "" : requested.path;
	const path = fileLinks && details.kind !== "url" ? localPath(resolved || corrected || fallback, displayCwd, home) : undefined;
	const notes = Array.isArray(details.notes) ? details.notes.filter((note): note is string => typeof note === "string") : [];
	const failures = new Set(notes.filter(note => note.startsWith("Could not read "))).size;
	const summary = [
		batch.length ? `${batch.length} ${batch.length === 1 ? "target" : "targets"}` : label,
		structuralText !== undefined && "Structural summary",
		!batch.length && (range || (requestedLines && `${requestedLines} requested`)),
	].filter(Boolean).join(" · ");

	const line = firstLine ?? requested.line ?? offset;
	const mapped = batch.length ? mappedBatch(input.content, details, batch.map(target => target.path), displayCwd, home) : undefined;
	const facts = [
		corrected && `Resolved from ${str(rec(details.suffixResolution)?.from) || requested.path}`,
		typeof details.totalLines === "number" && `${details.totalLines} lines in source`,
		typeof details.fileSize === "number" && `${details.fileSize} bytes`,
		str(details.contentType),
		typeof details.conflictCount === "number" && details.conflictCount > 0 && `${details.conflictCount} unresolved conflicts`,
	].filter(Boolean).join(" · ");
	const elision = [
		lineNumber(structural?.elidedSpans) && `${structural?.elidedSpans} spans elided`,
		lineNumber(structural?.elidedLines) && `${structural?.elidedLines} lines elided`,
	].filter(Boolean).join(" · ");
	const useOriginalDisclosure = remainder !== undefined || mapped !== undefined;
	const combinedFallback = !useOriginalDisclosure && batch.length > 0;
	const fallbackLabel = useOriginalDisclosure || input.content === undefined ? undefined : combinedFallback ? "Combined read output" : "Received output";
	return { raw, path, batch, label, line, notes, summary, failures, mapped, facts, elision, structuralText, snapshot, remainder,
		artifacts: artifactReferences(details, availability), useOriginalDisclosure, combinedFallback, fallbackLabel };
}

/** Index the displayed Read evidence, independently of the optional original output. */
export function readSearchProjection(input: ReadViewInput): { text: string[]; useOriginalDisclosure: boolean } {
	const { summary, batch, mapped, notes, snapshot, structuralText, facts, elision, remainder, artifacts, useOriginalDisclosure } = projectRead(input);
	return { useOriginalDisclosure, text: [summary, ...batch.map(target => target.label), ...notes,
		...(mapped?.targets.values() ?? []), mapped?.additional ?? "", snapshot?.text ?? "", structuralText ?? "", facts, elision, remainder ?? "", ...artifacts.map(artifact => artifact.id)] };
}

/** Present retained read evidence without executing the tool or opening its target. */
export function renderReadView(host: HTMLElement, action: HTMLElement, input: ReadViewInput): ReadView {
	const before = rendered.get(host);
	if (before?.action === action && sameReceived(before.input, input)) return before;
	const { fileLinks, details = {} } = input;
	const { raw, path, batch, label, line, notes, summary, failures, mapped, facts, elision, structuralText, snapshot, remainder,
		artifacts, useOriginalDisclosure, combinedFallback, fallbackLabel } = projectRead(input);
	const urlKind = supportedLinkKind(raw);
	const open = batch.length ? undefined : path
		? fileLink(path, "", line)
		: fileLinks && urlKind && urlKind !== "path" ? h("a", { class: "ext-link", role: "link", tabindex: "0", "data-url": raw }) : undefined;
	if (open) {
		const actionName = path ? details.isDirectory === true ? "Reveal folder" : "Open current file" : "Open source";
		open.title = actionName;
		open.setAttribute("aria-label", `${actionName}: ${label}${path && line ? `, line ${line}` : ""}`);
		open.append(icon(path ? "file" : "link"));
	}
	// Keep the header link focused if the result corrects its destination.
	const existing = action.firstElementChild;
	if (existing && open && existing.className === open.className) {
		for (const attr of ["data-path", "data-line", "data-url", "title", "aria-label"]) {
			const value = open.getAttribute(attr);
			if (value === null) existing.removeAttribute(attr); else existing.setAttribute(attr, value);
		}
	} else action.replaceChildren(...(open ? [open] : []));
	action.hidden = !open;

	const targets = batch.length ? h("ul", { class: "read-targets" }, ...batch.map((target, index) => {
		const link = target.path ? fileLink(target.path, "", target.line) : undefined;
		if (link) {
			link.title = "Open current file";
			link.setAttribute("aria-label", `Open current file: ${target.label}`);
			link.append(icon("file"));
		}
		const text = mapped?.targets.get(index);
		const failure = notes.find(note => note.startsWith(`Could not read ${target.label}: `));
		return h("li", {}, h("section", { class: "read-source", "aria-label": target.label },
			h("div", { class: "read-target" }, h("span", {}, target.label), link, text !== undefined ? copyButton(() => text, "Copy retained source output") : undefined),
			failure ? h("div", { class: "dim" }, failure) : undefined,
			text !== undefined ? h("pre", { class: "out", tabindex: "0" }, text) : undefined));
	})) : undefined;
	const structuralView = structuralText === undefined ? undefined : h("section", { class: "read-structural-summary", "aria-label": "Structural summary" },
		h("div", { class: "read-snapshot-head" }, "Structural summary", copyButton(() => structuralText, "Copy structural summary")),
		elision ? h("div", { class: "dim" }, elision) : undefined,
		h("pre", { class: "out", tabindex: "0" }, structuralText),
	);
	const result = snapshot ? h("section", { class: "read-snapshot", "aria-label": "Retained read snapshot" },
		h("div", { class: "read-snapshot-head" }, "Retained snapshot", copyButton(() => snapshot.text, "Copy read snapshot")),
		snapshot.lines.length === 0 ? h("p", { class: "dim" }, "Empty snapshot") : h("pre", { class: "read-code", tabindex: "0" },
			...snapshot.lines.map((text, index) => {
				const number = snapshot.numbers[index];
				return h("span", { class: "read-code-row" }, h("span", { class: "read-gutter" }, number ? String(number) : ""), h("code", {}, text));
			})),
	) : undefined;
	const notices = remainder ? h("section", { class: "read-notices", "aria-label": "Additional read output" },
		h("div", {}, "Additional read output"), h("pre", { class: "out", tabindex: "0" }, remainder),
	) : undefined;
	const diagnostics = notes.length ? h("ul", { class: "read-notes" }, ...notes.map(note => h("li", {}, note))) : undefined;
	const source = result || structuralView || facts ? h("section", { class: "read-source", "aria-label": label || "Read source" }, facts ? h("div", { class: "dim" }, facts) : undefined, result, structuralView, notices) : undefined;
	const additional = mapped?.additional.trim() ? outputSection("Unattributed read output", mapped.additional) : undefined;
	const artifactSections = artifacts.map(({ id, label }) => {
		const reference = h("code", {}, id);
		const link = fileLinks && isArtifactUri(id) ? h("a", { class: "ext-link", role: "link", tabindex: "0", "data-url": id, "aria-label": `Open ${label.toLowerCase()}: ${id}` }, reference) : reference;
		return h("section", { class: "read-source read-artifact", "aria-label": label }, h("div", { class: "read-target" }, label, copyButton(() => id, "Copy artifact reference")), link);
	});
	host.replaceChildren(...[targets, source, ...artifactSections, diagnostics, additional].filter(el => el !== undefined));
	const view = { action, input, summary, failures, useOriginalDisclosure, combinedFallback, fallbackLabel };
	rendered.set(host, view);
	return view;
}
