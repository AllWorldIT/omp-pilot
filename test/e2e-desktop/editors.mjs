// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import semver from "semver";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { request } from "node:https";
import { createRequire } from "node:module";

const { HttpsProxyAgent } = createRequire(import.meta.url)("https-proxy-agent");
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
const MAX_METADATA_BYTES = 32 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const INSECURE_ARCHIVE_PATH = /(?:^|\/)\.\.(?:\/|$)|^\//;
const proxyNames = ["npm_config_https_proxy", "npm_config_proxy", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

function throwIfAborted(signal) {
	if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Desktop editor resolution was cancelled");
}

function safeReleaseTag(tag) {
	return typeof tag === "string" && /^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z]+)*$/.test(tag);
}

function requestUrl(url, { agent, signal, maxBytes, redirects = 0 }) {
	return new Promise((resolve, reject) => {
		throwIfAborted(signal);
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" || !["github.com", "release-assets.githubusercontent.com", "raw.githubusercontent.com"].includes(parsed.hostname)) {
			return reject(new Error(`Refusing unexpected editor release URL: ${url}`));
		}
		const req = request(parsed, { agent, signal, headers: { "User-Agent": "omp-pilot-desktop-e2e" } }, response => {
			if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
				response.resume();
				if (!response.headers.location || redirects >= 5) return reject(new Error(`Invalid or excessive editor release redirect: ${url}`));
				return resolve(requestUrl(new URL(response.headers.location, parsed).href, { agent, signal, maxBytes, redirects: redirects + 1 }));
			}
			if (response.statusCode !== 200) {
				response.resume();
				return reject(new Error(`Release server returned HTTP ${response.statusCode} for ${url}`));
			}
			const length = Number(response.headers["content-length"]);
			if (Number.isFinite(length) && length > maxBytes) {
				response.destroy();
				return reject(new Error(`Release response exceeds ${maxBytes} bytes`));
			}
			resolve(response);
		});
		req.setTimeout(DOWNLOAD_TIMEOUT_MS, () => req.destroy(new Error(`Timed out downloading editor release: ${url}`)));
		req.once("error", reject);
		req.end();
	});
}

async function getText(url, options) {
	const response = await requestUrl(url, { ...options, maxBytes: MAX_METADATA_BYTES });
	let text = "";
	let received = 0;
	for await (const chunk of response) {
		received += chunk.length;
		if (received > MAX_METADATA_BYTES) throw new Error(`Editor release metadata exceeds ${MAX_METADATA_BYTES} bytes`);
		text += chunk;
	}
	return text;
}

async function downloadFile(url, destination, { agent, signal }) {
	const response = await requestUrl(url, { agent, signal, maxBytes: MAX_ARCHIVE_BYTES });
	const hash = createHash("sha256");
	let received = 0;
	const meter = new Transform({
		transform(chunk, encoding, callback) {
			received += chunk.length;
			if (received > MAX_ARCHIVE_BYTES) return callback(new Error(`VSCodium archive exceeds ${MAX_ARCHIVE_BYTES} bytes`));
			hash.update(chunk);
			callback(null, chunk);
		},
	});
	await pipeline(response, meter, createWriteStream(destination, { flags: "wx" }), { signal });
	return hash.digest("hex");
}

function platformInfo() {
	const os = process.platform;
	const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : undefined;
	if (!arch || !["linux", "darwin", "win32"].includes(os)) {
		throw new Error(`VSCodium release does not provide a supported native archive for ${os}/${process.arch}; set OMP_E2E_VSCODIUM_PATH to an installed executable`);
	}
	return { os, arch, platform: os === "win32" ? "win32" : os === "darwin" ? "darwin" : "linux", extension: os === "win32" || os === "darwin" ? "zip" : "tar.gz" };
}

function executablePath(root, os, macExecutable = "Electron") {
	if (os === "win32") return path.join(root, "VSCodium.exe");
	if (os === "darwin") return path.join(root, "VSCodium.app", "Contents", "MacOS", macExecutable);
	return path.join(root, "codium");
}

async function withCacheLock(cacheDir, signal, action) {
	const lock = `${cacheDir}.lock`;
	const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS;
	while (true) {
		throwIfAborted(signal);
		let handle;
		try {
			handle = await open(lock, "wx", 0o600);
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			try {
				if (Date.now() - (await stat(lock)).mtimeMs > DOWNLOAD_TIMEOUT_MS * 2) await rm(lock, { force: true });
			} catch (statError) { if (statError.code !== "ENOENT") throw statError; }
			if (Date.now() > deadline) throw new Error(`Timed out waiting for VSCodium cache lock ${lock}`);
			await delay(200, undefined, { signal });
			continue;
		}
		try { return await action(); }
		finally { await handle.close(); await rm(lock, { force: true }); }
	}
}

async function pathResolvesInside(root, candidate) {
	const rootPath = await realpath(root);
	const candidatePath = await realpath(candidate);
	const relative = path.relative(rootPath, candidatePath);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function cacheIsUsable(directory, tag, os) {
	try {
		const marker = JSON.parse(await readFile(path.join(directory, ".complete.json"), "utf8"));
		if (marker.version !== tag || (os === "darwin" && (!marker.executable || path.basename(marker.executable) !== marker.executable))) return false;
		const executable = executablePath(directory, os, marker.executable);
		const info = await stat(executable);
		return info.isFile() && (os === "win32" || Boolean(info.mode & 0o111)) && await pathResolvesInside(directory, executable);
	} catch { return false; }
}

function runCommand(command, args, { signal, timeoutMs = 5 * 60_000 } = {}) {
	return new Promise((resolve, reject) => {
		throwIfAborted(signal);
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", text => { stdout += text; });
		child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
		const abort = () => child.kill("SIGTERM");
		const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
		signal?.addEventListener("abort", abort, { once: true });
		child.once("error", error => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			reject(error);
		});
		child.once("close", code => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			if (signal?.aborted) reject(signal.reason ?? new Error("Desktop editor resolution was cancelled"));
			else if (code !== 0) reject(new Error(`Failed to inspect or extract verified VSCodium archive: ${stderr.trim()}`));
			else resolve(stdout);
		});
	});
}

async function extractArchive(archive, destination, os, signal) {
	const names = await runCommand("tar", os === "linux" ? ["-tzf", archive] : ["-tf", archive], { signal, timeoutMs: 60_000 });
	for (const name of names.split(/\r?\n/).filter(Boolean)) {
		const normalized = name.replaceAll("\\", "/");
		if (INSECURE_ARCHIVE_PATH.test(normalized) || /^[A-Za-z]:/.test(normalized)) throw new Error(`Unsafe path in VSCodium archive: ${name}`);
	}
	const args = os === "linux"
		? ["-xzf", archive, "--no-same-owner", "--no-same-permissions", "-C", destination]
		: ["-xf", archive, "-C", destination];
	await runCommand("tar", args, { signal });
}

async function latestReleaseTag({ agent, signal }) {
	return new Promise((resolve, reject) => {
		const url = new URL("https://github.com/VSCodium/vscodium/releases/latest");
		const req = request(url, { method: "HEAD", agent, signal, headers: { "User-Agent": "omp-pilot-desktop-e2e" } }, response => {
			response.resume();
			const location = response.headers.location;
			if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0) || !location) {
				return reject(new Error(`Could not resolve latest VSCodium release (HTTP ${response.statusCode})`));
			}
			const target = new URL(location, url);
			const match = target.pathname.match(/^\/VSCodium\/vscodium\/releases\/tag\/([0-9A-Za-z.-]+)$/);
			if (target.protocol !== "https:" || target.hostname !== "github.com" || !match) {
				return reject(new Error(`Refusing unexpected VSCodium latest-release redirect: ${location}`));
			}
			resolve(match[1]);
		});
		req.setTimeout(30_000, () => req.destroy(new Error("Timed out resolving latest VSCodium release")));
		req.once("error", reject);
		req.end();
	});
}

async function fetchVSCodium({ repo, env, signal }) {
	const { os, arch, platform, extension } = platformInfo();
	const requested = env.OMP_E2E_VSCODIUM_VERSION || "stable";
	if (requested !== "stable" && !safeReleaseTag(requested)) {
		throw new Error(`OMP_E2E_VSCODIUM_VERSION must be "stable" or an official VSCodium release tag; received ${JSON.stringify(requested)}`);
	}
	const proxy = proxyNames.map(name => env[name]).find(Boolean);
	const agent = proxy ? new HttpsProxyAgent(proxy, { timeout: 15_000 }) : undefined;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(new Error("Timed out resolving or downloading VSCodium")), DOWNLOAD_TIMEOUT_MS);
	const abort = () => controller.abort(signal.reason);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const tag = requested === "stable" ? await latestReleaseTag({ agent, signal: controller.signal }) : requested;
		if (!safeReleaseTag(tag)) throw new Error(`Invalid VSCodium release tag: ${tag}`);
		const filename = `VSCodium-${platform}-${arch}-${tag}.${extension}`;
		const cacheDir = path.resolve(repo, ".vscode-test", "vscodium", tag, `${os}-${arch}`);
		await mkdir(path.dirname(cacheDir), { recursive: true });
		return await withCacheLock(cacheDir, controller.signal, async () => {
			if (await cacheIsUsable(cacheDir, tag, os)) {
				const marker = JSON.parse(await readFile(path.join(cacheDir, ".complete.json"), "utf8"));
				return executablePath(cacheDir, os, marker.executable);
			}
			const temp = path.join(path.dirname(cacheDir), `.install-${process.pid}-${randomUUID()}`);
			await mkdir(temp);
			try {
				const metadataUrl = `https://raw.githubusercontent.com/VSCodium/vscodium/${encodeURIComponent(tag)}/upstream/stable.json`;
				const upstream = JSON.parse(await getText(metadataUrl, { agent, signal: controller.signal }));
				if (typeof upstream.tag !== "string" || !semver.valid(upstream.tag)) {
					throw new Error(`VSCodium release ${tag} has invalid upstream VS Code version metadata`);
				}
				const base = `https://github.com/VSCodium/vscodium/releases/download/${encodeURIComponent(tag)}/${filename}`;
				const [checksumText, archiveHash] = await Promise.all([
					getText(`${base}.sha256`, { agent, signal: controller.signal }),
					downloadFile(base, path.join(temp, filename), { agent, signal: controller.signal }),
				]);
				const checksum = checksumText.trim().match(/^([a-fA-F0-9]{64})\s+\*?([^\s]+)$/);
				if (!checksum || checksum[2] !== filename) throw new Error(`Official VSCodium release did not provide a valid SHA-256 for ${filename}`);
				if (archiveHash !== checksum[1].toLowerCase()) throw new Error(`SHA-256 mismatch for official VSCodium archive ${filename}`);
				throwIfAborted(controller.signal);
				const contents = path.join(temp, "contents");
				await mkdir(contents);
				await extractArchive(path.join(temp, filename), contents, os, controller.signal);
				let macExecutable;
				if (os === "darwin") {
					const info = await readFile(path.join(contents, "VSCodium.app", "Contents", "Info.plist"), "utf8");
					macExecutable = info.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
					if (!macExecutable || path.basename(macExecutable) !== macExecutable) throw new Error("VSCodium app bundle has an unsafe or missing executable name");
				}
				const executable = executablePath(contents, os, macExecutable);
				const productFile = os === "darwin"
					? path.join(contents, "VSCodium.app", "Contents", "Resources", "app", "product.json")
					: path.join(contents, "resources", "app", "product.json");
				if (!await pathResolvesInside(contents, executable) || !await pathResolvesInside(contents, productFile)) {
					throw new Error("VSCodium archive contains an executable or product file outside its installation root");
				}
				const product = JSON.parse(await readFile(productFile, "utf8"));
				if (product.nameLong !== "VSCodium" || product.version !== tag) throw new Error(`VSCodium archive identity mismatch: expected VSCodium ${tag}, received ${product.nameLong} ${product.version}`);
				await access(executable);
				if (os !== "win32" && !((await stat(executable)).mode & 0o111)) throw new Error(`VSCodium executable is not executable: ${executable}`);
				await writeFile(path.join(contents, ".complete.json"), JSON.stringify({ version: tag, platform, executable: macExecutable, upstreamVersion: upstream.tag, archiveSha256: archiveHash }), { flag: "wx" });
				await rm(cacheDir, { recursive: true, force: true });
				await rename(contents, cacheDir);
				return executablePath(cacheDir, os, macExecutable);
			} finally { await rm(temp, { recursive: true, force: true }); }
		});
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
		agent?.destroy();
	}
}

async function resolveOverride(product, repo, env) {
	const variable = product === "vscode" ? "OMP_E2E_VSCODE_PATH" : "OMP_E2E_VSCODIUM_PATH";
	if (!env[variable]) return undefined;
	const executable = path.resolve(repo, env[variable]);
	try {
		const info = await stat(executable);
		if (!info.isFile() || (process.platform !== "win32" && !(info.mode & 0o111))) throw new Error(`${variable} must name an executable file: ${executable}`);
		return executable;
	} catch (error) {
		if (error.message.startsWith(`${variable} must name`)) throw error;
		throw new Error(`${variable} does not name a usable editor executable: ${executable}`, { cause: error });
	}
}

export async function resolveDesktopEditor(product, { repo, env = process.env, signal } = {}) {
	if (product !== "vscode" && product !== "vscodium") throw new Error(`Unknown desktop editor product ${JSON.stringify(product)}`);
	if (typeof repo !== "string" || !path.isAbsolute(repo)) throw new Error("resolveDesktopEditor requires an absolute repo path");
	throwIfAborted(signal);
	const override = await resolveOverride(product, repo, env);
	if (override) return override;
	if (product === "vscodium") return fetchVSCodium({ repo, env, signal });
	const version = env.OMP_E2E_VSCODE_VERSION || "stable";
	if (typeof version !== "string" || !version.trim()) throw new Error("OMP_E2E_VSCODE_VERSION must be a non-empty VS Code version");
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(new Error("Timed out resolving or downloading VS Code")), DOWNLOAD_TIMEOUT_MS);
	const abort = () => controller.abort(signal.reason);
	signal?.addEventListener("abort", abort, { once: true });
	const proxy = proxyNames.map(name => env[name]).find(Boolean);
	const previousHttpsProxy = process.env.npm_config_https_proxy;
	const previousProxy = process.env.npm_config_proxy;
	if (proxy) {
		process.env.npm_config_https_proxy ??= proxy;
		process.env.npm_config_proxy ??= proxy;
	}
	try {
		const { downloadAndUnzipVSCode } = await import("@vscode/test-electron");
		const executable = await Promise.race([
			downloadAndUnzipVSCode({ version, cachePath: path.join(repo, ".vscode-test"), timeout: 15_000 }),
			new Promise((_, reject) => {
				const rejectOnAbort = () => reject(controller.signal.reason);
				if (controller.signal.aborted) rejectOnAbort();
				else controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
			}),
		]);
		throwIfAborted(signal);
		return path.resolve(executable);
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
		if (proxy && !previousHttpsProxy && process.env.npm_config_https_proxy === proxy) delete process.env.npm_config_https_proxy;
		if (proxy && !previousProxy && process.env.npm_config_proxy === proxy) delete process.env.npm_config_proxy;
	}
}
