// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { type CheckpointRestoreOptions, restoreCheckpoint } from "../../src/ext/checkpoint-restore";
import type { CheckpointFile } from "../../src/shared/checkpoints";
import { EMPTY_BLOB } from "../../src/shared/protocol";

function fixture(t: { after(fn: () => void): void }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-checkpoint-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const before = Buffer.from(["before", ""].join("\n"));
	const after = Buffer.from(["after", ""].join("\n"));
	const newer = Buffer.from(["newer user edit", ""].join("\n"));
	const beforeHash = crypto.createHash("sha1").update(before).digest("hex");
	const afterHash = crypto.createHash("sha1").update(after).digest("hex");
	const blobs = new Map([[beforeHash, before], [afterHash, after]]);
	const file: CheckpointFile = { path: path.join(dir, "file.txt"), before: beforeHash, after: afterHash };
	fs.writeFileSync(file.path, after);
	let switches = 0;
	const options: CheckpointRestoreOptions = {
		files: [file],
		side: "before",
		readBlob: hash => {
			const content = blobs.get(hash);
			if (!content) throw new Error(`Missing snapshot: ${hash}`);
			return content;
		},
		isDirty: () => false,
		confirm: async () => true,
		settle: async () => [file],
		switchConversation: async () => { switches++; },
	};
	return { dir, file, before, after, newer, blobs, options, switches: () => switches };
}

test("restores captured files and can redo their snapshots", async t => {
	const f = fixture(t);
	const restored = await restoreCheckpoint(f.options);
	assert.deepEqual(restored, { status: "applied", written: [f.file.path], failed: [] });
	assert.deepEqual(fs.readFileSync(f.file.path), f.before);
	const redone = await restoreCheckpoint({ ...f.options, side: "after" });
	assert.deepEqual(redone, { status: "applied", written: [f.file.path], failed: [] });
	assert.deepEqual(fs.readFileSync(f.file.path), f.after);
	assert.equal(f.switches(), 2);
});

test("confirmation can authorize an existing conflict, but cancellation mutates nothing", async t => {
	const f = fixture(t);
	fs.writeFileSync(f.file.path, f.newer);
	const cancelled = await restoreCheckpoint({ ...f.options, confirm: async conflicts => {
		assert.deepEqual(conflicts, [f.file.path]);
		return false;
	} });
	assert.equal(cancelled.status, "cancelled");
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.newer);
	const restored = await restoreCheckpoint({ ...f.options, confirm: async conflicts => {
		assert.deepEqual(conflicts, [f.file.path]);
		return true;
	} });
	assert.equal(restored.status, "applied");
	assert.deepEqual(fs.readFileSync(f.file.path), f.before);
});

for (const change of ["edit", "delete", "replace", "symlink"] as const) {
	test(`preserves a disk ${change} made while confirmation is open`, async t => {
		const f = fixture(t);
		const other = path.join(f.dir, "other.txt");
		fs.writeFileSync(other, f.newer);
		const result = await restoreCheckpoint({ ...f.options, confirm: async () => {
			if (change === "edit") fs.writeFileSync(f.file.path, f.newer);
			if (change === "delete") fs.unlinkSync(f.file.path);
			if (change === "replace") {
				const replacement = path.join(f.dir, "replacement.txt");
				fs.writeFileSync(replacement, f.after);
				fs.renameSync(replacement, f.file.path);
			}
			if (change === "symlink") {
				fs.unlinkSync(f.file.path);
				fs.symlinkSync(other, f.file.path);
			}
			return true;
		} });
		assert.equal(result.status, "rejected");
		assert.equal(f.switches(), 0);
		if (change === "edit") assert.deepEqual(fs.readFileSync(f.file.path), f.newer);
		if (change === "delete") assert.equal(fs.existsSync(f.file.path), false);
		if (change === "replace") assert.deepEqual(fs.readFileSync(f.file.path), f.after);
		if (change === "symlink") {
			assert.ok(fs.lstatSync(f.file.path).isSymbolicLink());
			assert.deepEqual(fs.readFileSync(other), f.newer);
		}
	});
}

test("recomputes changes after abort and requires new consent for an expanded checkpoint", async t => {
	const f = fixture(t);
	const added = { path: path.join(f.dir, "added.txt"), before: null, after: f.file.after };
	fs.writeFileSync(added.path, f.after);
	const result = await restoreCheckpoint({ ...f.options, settle: async () => [f.file, added] });
	assert.equal(result.status, "rejected");
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.after);
	assert.deepEqual(fs.readFileSync(added.path), f.after);
});

test("preserves disk edits made as the working turn finishes aborting", async t => {
	const f = fixture(t);
	const result = await restoreCheckpoint({ ...f.options, settle: async () => {
		fs.writeFileSync(f.file.path, f.newer);
		return [f.file];
	} });
	assert.equal(result.status, "rejected");
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.newer);
});

for (const stage of ["initial", "dialog", "switch"] as const) {
	test(`rejects dirty editor buffers at the ${stage} stage`, async t => {
		const f = fixture(t);
		let dirty = stage === "initial";
		const result = await restoreCheckpoint({ ...f.options,
			isDirty: () => dirty,
			confirm: async () => { dirty = stage === "dialog"; return true; },
			switchConversation: async () => { dirty = true; },
		});
		if (stage === "switch") {
			assert.equal(result.status, "applied");
			if (result.status === "applied") {
				assert.deepEqual(result.written, []);
				assert.match(result.failed[0]?.error ?? "", /Unsaved editor changes/);
			}
		} else assert.equal(result.status, "rejected");
		assert.deepEqual(fs.readFileSync(f.file.path), f.after);
	});
}

test("preflights every needed blob before consent or conversation changes", async t => {
	const f = fixture(t);
	const second = { ...f.file, path: path.join(f.dir, "second.txt"), before: "a".repeat(40) };
	fs.writeFileSync(second.path, f.after);
	let asked = false;
	const result = await restoreCheckpoint({ ...f.options, files: [f.file, second], confirm: async () => { asked = true; return true; } });
	assert.equal(result.status, "rejected");
	assert.equal(asked, false);
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.after);
	assert.deepEqual(fs.readFileSync(second.path), f.after);
});

test("rejects corrupt snapshot content before switching", async t => {
	const f = fixture(t);
	f.blobs.set(f.file.before!, f.newer);
	const result = await restoreCheckpoint(f.options);
	assert.equal(result.status, "rejected");
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.after);
});

test("redo conflict confirmation never authorizes later edits", async t => {
	const f = fixture(t);
	fs.writeFileSync(f.file.path, f.newer);
	const later = Buffer.from(["later edit", ""].join("\n"));
	const result = await restoreCheckpoint({ ...f.options, side: "after", confirm: async conflicts => {
		assert.deepEqual(conflicts, [f.file.path]);
		fs.writeFileSync(f.file.path, later);
		return true;
	} });
	assert.equal(result.status, "rejected");
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), later);
});

test("redo refuses a missing target blob before switching", async t => {
	const f = fixture(t);
	fs.writeFileSync(f.file.path, f.before);
	f.blobs.delete(f.file.after!);
	const result = await restoreCheckpoint({ ...f.options, side: "after" });
	assert.equal(result.status, "rejected");
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.before);
});

test("per-file checks preserve late edits and report a partial restore", async t => {
	const f = fixture(t);
	const second = { ...f.file, path: path.join(f.dir, "second.txt") };
	fs.writeFileSync(second.path, f.after);
	const result = await restoreCheckpoint({ ...f.options,
		files: [f.file, second],
		settle: async () => [f.file, second],
		switchConversation: async () => { fs.writeFileSync(second.path, f.newer); },
	});
	assert.equal(result.status, "applied");
	if (result.status === "applied") {
		assert.deepEqual(result.written, [f.file.path]);
		assert.equal(result.failed[0]?.path, second.path);
		assert.match(result.failed[0]?.error ?? "", /changed since confirmation/);
	}
	assert.deepEqual(fs.readFileSync(f.file.path), f.before);
	assert.deepEqual(fs.readFileSync(second.path), f.newer);
});

test("preserves a late parent-directory symlink substitution", async t => {
	const f = fixture(t);
	const original = path.join(f.dir, "original");
	const moved = path.join(f.dir, "moved");
	const other = path.join(f.dir, "other");
	fs.mkdirSync(original);
	fs.mkdirSync(other);
	const nested = { ...f.file, path: path.join(original, "nested.txt") };
	fs.writeFileSync(nested.path, f.after);
	fs.writeFileSync(path.join(other, "nested.txt"), f.newer);
	const result = await restoreCheckpoint({ ...f.options, files: [nested], settle: async () => [nested], switchConversation: async () => {
		fs.renameSync(original, moved);
		fs.symlinkSync(other, original, "dir");
	} });
	assert.equal(result.status, "applied");
	if (result.status === "applied") assert.equal(result.failed.length, 1);
	assert.deepEqual(fs.readFileSync(path.join(other, "nested.txt")), f.newer);
	assert.deepEqual(fs.readFileSync(path.join(moved, "nested.txt")), f.after);
});

test("restores creations, deletions, empty files and shared missing parents", async t => {
	const f = fixture(t);
	const remove = { ...f.file, before: null };
	const empty = { path: path.join(f.dir, "missing", "empty"), before: EMPTY_BLOB, after: null };
	const create = { path: path.join(f.dir, "missing", "new"), before: f.file.before, after: null };
	const files = [remove, empty, create];
	const result = await restoreCheckpoint({ ...f.options, files, settle: async () => files });
	assert.equal(result.status, "applied");
	if (result.status === "applied") assert.deepEqual(result.failed, []);
	assert.equal(fs.existsSync(f.file.path), false);
	assert.equal(fs.readFileSync(empty.path).length, 0);
	assert.deepEqual(fs.readFileSync(create.path), f.before);
});

for (const change of ["delete", "replace", "symlink"] as const) {
	test(`per-file validation preserves a ${change} after the conversation switches`, async t => {
		const f = fixture(t);
		const other = path.join(f.dir, "other.txt");
		fs.writeFileSync(other, f.newer);
		const result = await restoreCheckpoint({ ...f.options, switchConversation: async () => {
			if (change === "replace") {
				const replacement = path.join(f.dir, "replacement.txt");
				fs.writeFileSync(replacement, f.after);
				fs.renameSync(replacement, f.file.path);
			} else {
				fs.unlinkSync(f.file.path);
				if (change === "symlink") fs.symlinkSync(other, f.file.path);
			}
		} });
		assert.equal(result.status, "applied");
		if (result.status === "applied") {
			assert.deepEqual(result.written, []);
			assert.equal(result.failed.length, 1);
		}
		if (change === "delete") assert.equal(fs.existsSync(f.file.path), false);
		if (change === "replace") assert.deepEqual(fs.readFileSync(f.file.path), f.after);
		if (change === "symlink") {
			assert.ok(fs.lstatSync(f.file.path).isSymbolicLink());
			assert.deepEqual(fs.readFileSync(other), f.newer);
		}
	});
}

test("a failed abort cannot branch or write snapshots", async t => {
	const f = fixture(t);
	const result = await restoreCheckpoint({ ...f.options, settle: async () => { throw new Error("omp did not stop"); } });
	assert.deepEqual(result, { status: "rejected", error: "omp did not stop" });
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.after);
});

test("revalidates after an awaited history lookup before branching", async t => {
	const f = fixture(t);
	let branched = false;
	const result = await restoreCheckpoint({ ...f.options, switchConversation: async revalidate => {
		await Promise.resolve();
		fs.writeFileSync(f.file.path, f.newer);
		revalidate();
		branched = true;
	} });
	assert.equal(result.status, "rejected");
	assert.equal(branched, false);
	assert.deepEqual(fs.readFileSync(f.file.path), f.newer);
});

for (const recreated of [false, true]) {
	test(`deletion quarantines an atomic replacement and preserves concurrent recreation (${recreated})`, async t => {
		const f = fixture(t);
		const originalRename = fsDefault.renameSync;
		const replacement = path.join(f.dir, "replacement");
		fs.writeFileSync(replacement, f.newer);
		const concurrent = Buffer.from(["concurrent recreation", ""].join("\n"));
		const mocked = t.mock.method(fsDefault, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (from === f.file.path) {
				originalRename(replacement, from);
				originalRename(from, to);
				if (recreated) fs.writeFileSync(f.file.path, concurrent);
				return;
			}
			originalRename(from, to);
		});
		syncBuiltinESMExports();
		t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
		const file = { ...f.file, before: null };
		const result = await restoreCheckpoint({ ...f.options, files: [file], settle: async () => [file] });
		assert.equal(result.status, "applied");
		if (result.status === "applied") {
			assert.deepEqual(result.written, []);
			assert.equal(result.failed.length, 1);
			if (recreated) {
				assert.match(result.failed[0]?.error ?? "", /Preserved the moved file at/);
				const recovery = fs.readdirSync(f.dir).find(name => name.startsWith(".pilot-checkpoint-"));
				assert.ok(recovery);
				assert.deepEqual(fs.readFileSync(path.join(f.dir, recovery, "captured")), f.newer);
			} else assert.match(result.failed[0]?.error ?? "", /recovered/);
		}
		assert.deepEqual(fs.readFileSync(f.file.path), recreated ? concurrent : f.newer);
	});
}

test("oversized current files are rejected before allocation or confirmation", async t => {
	const f = fixture(t);
	fs.truncateSync(f.file.path, 8 * 1024 * 1024 + 1);
	let confirmed = false;
	const result = await restoreCheckpoint({ ...f.options, confirm: async () => { confirmed = true; return true; } });
	assert.equal(result.status, "rejected");
	if (result.status === "rejected") assert.match(result.error, /8 MiB checkpoint limit/);
	assert.equal(confirmed, false);
	assert.equal(f.switches(), 0);
	assert.equal(fs.statSync(f.file.path).size, 8 * 1024 * 1024 + 1);
});

test("growth between lstat and open is rejected before reading", async t => {
	const f = fixture(t);
	const originalOpen = fsDefault.openSync;
	const mocked = t.mock.method(fsDefault, "openSync", (...args: Parameters<typeof fsDefault.openSync>) => {
		if (args[0] === f.file.path) {
			const writer = originalOpen(f.file.path, "r+");
			try { fs.ftruncateSync(writer, 8 * 1024 * 1024 + 1); } finally { fs.closeSync(writer); }
		}
		return originalOpen(...args);
	});
	const read = t.mock.method(fsDefault, "readSync", () => { throw new Error("Oversized file must not be read"); });
	syncBuiltinESMExports();
	t.after(() => { mocked.mock.restore(); read.mock.restore(); syncBuiltinESMExports(); });
	const result = await restoreCheckpoint(f.options);
	assert.equal(result.status, "rejected");
	if (result.status === "rejected") assert.match(result.error, /8 MiB checkpoint limit/);
	assert.equal(read.mock.callCount(), 0);
	assert.equal(f.switches(), 0);
});

test("a new checkpoint file fence while confirming prevents both rewind and disk writes", async t => {
	const f = fixture(t);
	let allowed = true;
	const result = await restoreCheckpoint({ ...f.options,
		assertAllowed: () => { if (!allowed) throw new Error("File checkpoint disabled"); },
		confirm: async () => { allowed = false; return true; },
	});
	assert.deepEqual(result, { status: "rejected", error: "File checkpoint disabled" });
	assert.equal(f.switches(), 0);
	assert.deepEqual(fs.readFileSync(f.file.path), f.after);
});
