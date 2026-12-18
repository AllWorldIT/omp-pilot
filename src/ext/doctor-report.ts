// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// OMP Pilot Doctor: diagnostic facts, checks, and the redacted Markdown export.
// Pure: facts are gathered by doctor.ts; everything here is unit-tested without VS Code.

import { HOST_CRASHED, HOST_DIED, isOutdated, settleDeadHost } from "../shared/health";
import type { SessionMeta } from "../shared/protocol";
import { type ServerFacts, serverChecks } from "./doctor-server";

export type Level = "ok" | "warn" | "error" | "info";

/** A button in the report: runs `command` with `args`. */
export interface Fix {
	label: string;
	command: string;
	args?: unknown[];
}

export interface Check {
	level: Level;
	title: string;
	detail?: string;
	/** Preformatted text (log tail). */
	code?: string;
	fixes?: Fix[];
}

export interface Section {
	title: string;
	checks: Check[];
}

export interface Report {
	generatedAt: number;
	sections: Section[];
}

/** What doctor.ts found about one session folder. */
export interface SessionFacts {
	/** meta.json as written (not settled). */
	meta: SessionMeta;
	hostAlive: boolean;
	/** Whether the host answered on its socket; only probed for live hosts. */
	socketOk?: boolean;
	blobBytes: number;
}

export interface DoctorFacts {
	now: number;
	extensionVersion: string;
	vscodeVersion: string;
	nodeVersion: string;
	platform: string;
	arch: string;
	osRelease: string;
	/** `vscode.env.remoteName` (ssh-remote, wsl, …); undefined for a local window. */
	remoteName?: string;
	omp: {
		/** `ompPilot.path` setting, when set. */
		configured?: string;
		/** Executable that would be launched. */
		resolved?: string;
		exists: boolean;
		version?: string;
		versionError?: string;
	};
	bun?: string;
	stateDir: string;
	writable: boolean;
	writeError?: string;
	socket: { platform: string; sessionsRoot: string; tmpdir: string };
	sessions: SessionFacts[];
	cleanupDays: number;
	/** Local server, login service, OMP executable and scheduler overview. */
	server?: ServerFacts;
}

export const ICON: Record<Level, string> = { ok: "✅", warn: "⚠️", error: "❌", info: "ℹ️" };

const SEVERITY: Record<Level, number> = { info: 0, ok: 0, warn: 1, error: 2 };

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let v = n / 1024;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	// URL credentials
	[/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[REDACTED]@"],
	// Authorization headers
	[/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]"],
	// key: value / key=value / "key": "value" for secret-looking keys
	[/\b([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|passwd|credential|authorization|cookie)[A-Za-z0-9_.-]*)("?\s*[:=]\s*"?)([^\s"',;}]{4,})/gi, "$1$2[REDACTED]"],
	// Well-known token shapes
	[/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
	[/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "[REDACTED]"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
	[/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED]"],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED]"],
];

/** Strips secrets (API keys, tokens, passwords, URL credentials) and shortens the home folder to `~`. */
export function redact(text: string, home?: string): string {
	let out = text;
	for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
	if (home && home.length > 1) out = out.replace(new RegExp(`${escapeRegExp(home)}(?=$|[\\\\/\\s"'\`:)\\]])`, "g"), "~");
	return out;
}

/** Last `lines` non-empty lines of a log. */
export function tail(text: string, lines = 20): string {
	return text.split(/\r?\n/).filter(l => l.trim()).slice(-lines).join("\n");
}

/** Stopped for a reason other than the user stopping it or omp exiting normally. */
export function abnormalStop(meta: SessionMeta): boolean {
	return meta.status === "stopped" && !!meta.exitReason && meta.exitReason !== "stopped" && meta.exitReason !== "exited";
}

/** Sessions whose snapshots can go: stopped and untouched for `days` days. */
export function cleanupCandidates(sessions: readonly SessionFacts[], days: number, now: number): SessionFacts[] {
	const cutoff = now - days * 86_400_000;
	return sessions.filter(s => settleDeadHost(s.meta, s.hostAlive).status === "stopped" && s.meta.updatedAt < cutoff && s.blobBytes > 0);
}

/**
 * Unix socket paths are capped at ~104 bytes; the host uses `<session>/s.sock` when it fits and
 * falls back to a short temp path otherwise. Windows uses named pipes.
 */
export function socketCheck(platform: string, sessionsRoot: string, tmpdir: string, join: (...parts: string[]) => string): Check {
	if (platform === "win32") return { level: "ok", title: "Session sockets: Windows named pipes" };
	const sampleId = "x".repeat(16);
	const preferred = join(sessionsRoot, sampleId, "s.sock");
	if (Buffer.byteLength(preferred) < 100) return { level: "ok", title: `Session socket path length OK (${Buffer.byteLength(preferred)} bytes)` };
	const fallback = join(tmpdir, "ompv-0000", `${sampleId}.sock`);
	if (Buffer.byteLength(fallback) < 100) {
		return { level: "info", title: "Session sockets use the temp folder", detail: `The state folder path is too long for a Unix socket (${Buffer.byteLength(preferred)} bytes); hosts listen under ${join(tmpdir, "ompv-<uid>")} instead.` };
	}
	return { level: "error", title: "Socket paths are too long", detail: `Both ${preferred} and ${fallback} exceed the ~104-byte Unix socket limit. Set OMP_PILOT_HOME or TMPDIR to a shorter folder.` };
}

/** One line per session: is it what meta.json claims, and what to do about it. */
export function assessSession(s: SessionFacts, extensionVersion: string): Check {
	const m = s.meta;
	const settled = settleDeadHost(m, s.hostAlive);
	const name = `${m.title} (${m.id})`;
	const lines = [`Folder: ${m.cwd}`, `Snapshots: ${formatBytes(s.blobBytes)}`];
	const failure = m.lastFailure;
	if (failure && (m.status !== "stopped" || failure.reason !== m.exitReason)) {
		lines.push(`Previous failure: ${failure.reason}${typeof failure.code === "number" ? ` (exit code ${failure.code})` : ""}`);
	}
	const showOutput: Fix = { label: "Show Output", command: "ompPilot.showOutput" };
	const stop: Fix = { label: "Stop", command: "ompPilot.stopSession", args: [m.id] };
	if (settled !== m) {
		const crashed = settled.exitReason === HOST_CRASHED;
		lines.unshift(`meta.json says "${m.status}" but host process ${m.pid} is gone${crashed ? " — it died mid-turn" : ""}.`);
		if (crashed && settled.ompSessionFile) lines.push("Resume asks omp to continue the interrupted turn (an interrupted queued task goes back to the queue instead).");
		return {
			level: "error",
			title: `${name}: host died while ${m.status}`,
			detail: lines.join("\n"),
			fixes: [{ label: "Mark stopped", command: "ompPilot.doctor.markStopped", args: [m.id] }, { label: crashed ? "Resume and continue" : "Resume", command: "ompPilot.resumeSession", args: [m.id] }, showOutput],
		};
	}
	if (m.status === "stopped") {
		lines.unshift(`Stopped${m.exitReason ? `: ${m.exitReason}` : ""}${typeof m.exitCode === "number" ? ` (exit code ${m.exitCode})` : ""}.`);
		if (m.exitReason === HOST_CRASHED && m.ompSessionFile) lines.push("Resume asks omp to continue the interrupted turn (an interrupted queued task goes back to the queue instead).");
		if (abnormalStop(m) || m.exitReason === HOST_DIED) {
			return { level: "warn", title: `${name}: stopped unexpectedly`, detail: lines.join("\n"), fixes: [{ label: "Resume", command: "ompPilot.resumeSession", args: [m.id] }, showOutput] };
		}
		return { level: "ok", title: `${name}: stopped`, detail: lines.join("\n") };
	}
	lines.unshift(`Running (${m.status}), host pid ${m.pid}, host version ${m.hostVersion ?? "unknown (older than 0.4)"}.`);
	if (s.socketOk === false) {
		return { level: "warn", title: `${name}: host is not answering`, detail: `${lines.join("\n")}\nThe host process is alive but does not accept connections on ${m.socket}.`, fixes: [showOutput, stop] };
	}
	const policy = m.permissionState;
	if (policy?.status === "error") {
		lines.unshift(policy.error ?? "Permission policy acknowledgement failed", "Prompts and queued work are blocked. Stop the session, then resume to retry.");
		return { level: "error", title: `${name}: permission policy blocked`, detail: lines.join("\n"), fixes: [stop, showOutput] };
	}
	const fixes: Fix[] = [];
	let level: Level = "ok";
	let title = `${name}: ${m.status}`;
	if (m.authProblem) {
		level = "warn";
		title = `${name}: omp can't use a model`;
		lines.push(`omp reported: ${m.authProblem}`);
		fixes.push({ label: "Log in", command: "ompPilot.login" });
	}
	if (isOutdated(m, extensionVersion)) {
		level = "warn";
		if (!m.authProblem) title = `${name}: update available`;
		lines.push(`Started by extension ${m.hostVersion ?? "< 0.4"}; this is ${extensionVersion}. Restart it on the current host when idle.`);
		fixes.push({ label: "Upgrade host", command: "ompPilot.upgradeSession", args: [m.id] });
	}
	return { level, title, detail: lines.join("\n"), fixes: fixes.length ? fixes : undefined };
}

export function buildReport(f: DoctorFacts, join: (...parts: string[]) => string): Report {
	const omp: Check[] = [];
	const install: Fix = { label: "Install omp", command: "ompPilot.installOmp" };
	const setPath: Fix = { label: "Set path…", command: "ompPilot.setOmpPath" };
	if (!f.omp.resolved) {
		omp.push({ level: "error", title: "omp is not installed", detail: "No `omp` executable on PATH, in ~/.bun/bin, ~/.local/bin, ~/.npm-global/bin, /opt/homebrew/bin or /usr/local/bin.", fixes: [install, setPath] });
	} else if (!f.omp.exists) {
		omp.push({ level: "error", title: "ompPilot.path points to a missing file", detail: f.omp.resolved, fixes: [setPath, install] });
	} else if (f.omp.versionError) {
		const bunHint = /bun/i.test(f.omp.versionError) && !f.bun ? "\nomp runs on Bun (≥ 1.3.14), which was not found." : "";
		omp.push({ level: "error", title: "`omp --version` failed", detail: `${f.omp.resolved}\n${f.omp.versionError}${bunHint}`, fixes: [install, setPath] });
	} else {
		omp.push({ level: "ok", title: `omp ${f.omp.version ?? "(unknown version)"}`, detail: `${f.omp.resolved}${f.omp.configured ? " (from ompPilot.path)" : ""}` });
	}
	omp.push(f.bun ? { level: "ok", title: "Bun found", detail: f.bun } : { level: f.omp.exists && !f.omp.versionError ? "info" : "warn", title: "Bun not found on PATH", detail: "omp runs on Bun; the installer sets it up." });
	const unauthenticated = f.sessions.filter(s => s.hostAlive && s.meta.status !== "stopped" && s.meta.authProblem);
	omp.push(
		unauthenticated.length
			? { level: "warn", title: `${unauthenticated.length} running session(s) can't use a model`, detail: "Not logged in to a provider, or the API key is missing or rejected.", fixes: [{ label: "Log in", command: "ompPilot.login" }] }
			: { level: "info", title: "Model providers", detail: "No running session reports a login problem.", fixes: [{ label: "Log in to a provider", command: "ompPilot.login" }] },
	);

	const env: Check[] = [
		{ level: "info", title: `OMP Pilot ${f.extensionVersion}` },
		{ level: "info", title: `VS Code ${f.vscodeVersion}, Node ${f.nodeVersion}` },
		{ level: "info", title: `Platform ${f.platform} ${f.arch} (${f.osRelease})` },
		{ level: "info", title: f.remoteName ? `Remote: ${f.remoteName}` : "Local window", detail: f.remoteName ? "omp and the session hosts run on the remote machine." : undefined },
	];

	const storage: Check[] = [
		f.writable ? { level: "ok", title: "Sessions folder is writable", detail: f.stateDir } : { level: "error", title: "Sessions folder is not writable", detail: `${f.stateDir}\n${f.writeError ?? ""}`.trim() },
		socketCheck(f.socket.platform, f.socket.sessionsRoot, f.socket.tmpdir, join),
	];

	const sessions = [...f.sessions].sort((a, b) => b.meta.updatedAt - a.meta.updatedAt).map(s => assessSession(s, f.extensionVersion));
	sessions.sort((a, b) => SEVERITY[b.level] - SEVERITY[a.level]);
	const outdated = f.sessions.filter(s => s.hostAlive && isOutdated(s.meta, f.extensionVersion));
	if (outdated.length > 1) sessions.unshift({ level: "warn", title: `${outdated.length} sessions run an older host`, fixes: [{ label: "Upgrade idle sessions", command: "ompPilot.doctor.upgradeIdleSessions" }] });
	if (sessions.length === 0) sessions.push({ level: "info", title: "No sessions yet" });

	const total = f.sessions.reduce((n, s) => n + s.blobBytes, 0);
	const old = cleanupCandidates(f.sessions, f.cleanupDays, f.now);
	const oldBytes = old.reduce((n, s) => n + s.blobBytes, 0);
	const disk: Check[] = [
		{ level: "info", title: `File snapshots: ${formatBytes(total)} in ${f.sessions.length} session(s)` },
		old.length
			? { level: oldBytes > 512 * 1024 * 1024 ? "warn" : "info", title: `${formatBytes(oldBytes)} in ${old.length} session(s) stopped for over ${f.cleanupDays} days`, detail: "Deleting snapshots only loses the diffs/reverts of those sessions; transcripts stay.", fixes: [{ label: "Clean up…", command: "ompPilot.cleanUpSnapshots" }] }
			: { level: "ok", title: `Nothing to clean up (no stopped session older than ${f.cleanupDays} days with snapshots)` },
	];

	return {
		generatedAt: f.now,
		sections: [
			{ title: "omp", checks: omp },
			...(f.server ? [{ title: "omp-pilot server", checks: serverChecks(f.server) }] : []),
			{ title: "Environment", checks: env },
			{ title: "Storage", checks: storage },
			{ title: `Sessions (${f.sessions.length})`, checks: sessions },
			{ title: "Disk", checks: disk },
		],
	};
}

/** Error and warning counts, for the summary line. */
export function summary(report: Report): { errors: number; warnings: number } {
	let errors = 0;
	let warnings = 0;
	for (const s of report.sections)
		for (const c of s.checks) {
			if (c.level === "error") errors++;
			else if (c.level === "warn") warnings++;
		}
	return { errors, warnings };
}

/** Plain Markdown for local diagnostics, redacted and without executable command links. */
export function reportToMarkdown(report: Report, home?: string): string {
	const { errors, warnings } = summary(report);
	const out = [`# OMP Pilot Doctor`, "", `${new Date(report.generatedAt).toISOString()} — ${errors} error(s), ${warnings} warning(s)`, ""];
	for (const section of report.sections) {
		out.push(`## ${section.title}`, "");
		for (const c of section.checks) {
			out.push(`- ${ICON[c.level]} ${c.title}`);
			if (c.detail) for (const line of c.detail.split("\n")) out.push(`  ${line}`);
			if (c.code) out.push("  ```", ...c.code.split("\n").map(l => `  ${l}`), "  ```");
		}
		out.push("");
	}
	return redact(out.join("\n"), home);
}

export const OMP_PACKAGE = "@oh-my-pi/pi-coding-agent";

function shQuote(s: string): string {
	return /^[A-Za-z0-9_./:@%+=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function psQuote(s: string): string {
	return `"${s.replace(/[`"$]/g, "`$&")}"`;
}

/**
 * The command that installs omp, by what is available: Bun's global install (omp runs on Bun);
 * else npm, which can install Bun alongside; else Bun's official installer, then Bun.
 * Windows commands are PowerShell.
 */
export function installCommand(platform: string, bun: string | undefined, npm: string | undefined): string {
	const win = platform === "win32";
	const run = (exe: string) => (win ? `& ${psQuote(exe)}` : shQuote(exe));
	if (bun) return `${run(bun)} install -g ${OMP_PACKAGE}`;
	if (npm) return `${run(npm)} install -g bun ${OMP_PACKAGE}`;
	if (win) return `irm bun.sh/install.ps1 | iex; & "$env:USERPROFILE\\.bun\\bin\\bun.exe" install -g ${OMP_PACKAGE}`;
	return `curl -fsSL https://bun.sh/install | bash && "$HOME/.bun/bin/bun" install -g ${OMP_PACKAGE}`;
}

