// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Composer attachments: images go to omp as vision input; any other file (PDF, docs, …) is
// written next to the session on the remote and referenced in the prompt for omp's read tool.
import type { DraftAttachments, FileAttachment, ImageAttachment } from "../../../shared/webview";
import { WEBVIEW_LIMITS } from "../../../shared/webview-message";
import { h, icon } from "../../dom";
import { attachmentName } from "../../attachment-name";
import { zoomImage } from "../image-preview";
import { contextPill, filePillLabel } from "./context-pill";

const MAX_IMAGE_EDGE = 2048;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const VISION_TYPES: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true };

type Attachments = Omit<DraftAttachments, "ids">;
type Staged<T> = { id: string; item: T };

function inlineBytes(item: FileAttachment | ImageAttachment): number {
	const { data } = item;
	return data === undefined ? 0 : data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

function blobToBase64(blob: Blob): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const reader = new FileReader();
	reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
	reader.onerror = () => reject(reader.error);
	reader.onabort = () => reject(reader.error);
	reader.readAsDataURL(blob);
	return promise;
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
	const { promise, resolve } = Promise.withResolvers<Blob | null>();
	canvas.toBlob(resolve, type, quality);
	return promise;
}

function animatedPng(bytes: Uint8Array): boolean {
	if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return false;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let offset = 8, chunks = 0; offset + 12 <= bytes.length && chunks < 10_000; chunks++) {
		const size = view.getUint32(offset);
		const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
		if (type === "acTL") return true;
		if (type === "IDAT" || size > bytes.length - offset - 12) return false;
		offset += size + 12;
	}
	return false;
}

// Only images travel inline in the OMP prompt frame. Leave room for base64 expansion,
// task text and file references; the host stores inline files separately.
const TASK_IMAGE_BUDGET = 700 * 1024;

export function taskImagesNeedFitting(images: readonly ImageAttachment[]): boolean {
	return images.reduce((sum, image) => sum + inlineBytes(image), 0) > TASK_IMAGE_BUDGET;
}

/** Fit still screenshots under the host's prompt-frame limit without changing the saved draft. */
export async function prepareTaskImages(images: ImageAttachment[]): Promise<ImageAttachment[]> {
	const stillImages: Array<{ index: number; image: ImageAttachment; source: Uint8Array<ArrayBuffer>; bytes: number }> = [];
	let availableBytes = TASK_IMAGE_BUDGET;
	for (const [index, image] of images.entries()) {
		const bytes = inlineBytes(image);
		if (image.mimeType !== "image/png" && image.mimeType !== "image/jpeg") { availableBytes -= bytes; continue; }
		const decoded = atob(image.data);
		const source = new Uint8Array(decoded.length);
		for (let i = 0; i < decoded.length; i++) source[i] = decoded.charCodeAt(i);
		if (image.mimeType === "image/png" && animatedPng(source)) {
			availableBytes -= bytes;
			continue;
		}
		stillImages.push({ index, image, source, bytes });
	}
	if (!stillImages.length || availableBytes <= 0) return images;
	// Keep small images intact and spend the remaining space on the larger ones.
	stillImages.sort((a, b) => a.bytes - b.bytes);
	const fitted = images.slice();
	for (const [position, { index, image, source, bytes }] of stillImages.entries()) {
		const targetBytes = Math.floor(availableBytes / (stillImages.length - position));
		if (bytes <= targetBytes) { availableBytes -= bytes; continue; }
		let bitmap: ImageBitmap;
		try { bitmap = await createImageBitmap(new Blob([source], { type: image.mimeType })); } catch { return images; }
		const canvas = document.createElement("canvas");
		let output: Blob | null = null;
		try {
			const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
			canvas.width = Math.max(1, Math.round(bitmap.width * scale));
			canvas.height = Math.max(1, Math.round(bitmap.height * scale));
			const context = canvas.getContext("2d");
			if (!context) return images;
			context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
			let reduction = 1;
			for (let attempt = 0; attempt < 4; attempt++) {
				if (reduction < 1) {
					canvas.width = Math.max(1, Math.round(bitmap.width * scale * reduction));
					canvas.height = Math.max(1, Math.round(bitmap.height * scale * reduction));
					context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
				}
				output = await canvasBlob(canvas, image.mimeType === "image/png" ? "image/webp" : "image/jpeg", 0.82 - attempt * 0.1);
				if (output && output.size <= targetBytes) break;
				reduction *= output ? Math.min(0.8, Math.sqrt(targetBytes / output.size) * 0.9) : 0.7;
			}
		} catch { return images; }
		finally { bitmap.close(); }
		if (!output || output.size > targetBytes) return images;
		fitted[index] = { ...image, data: await blobToBase64(output), mimeType: output.type };
		availableBytes -= output.size;
	}
	return fitted;
}

/** Downscales very large images so they stay within model limits; small ones pass untouched. */
async function prepareImage(file: Blob): Promise<{ data: string; mimeType: string }> {
	const type = file.type;
	try {
		const bitmap = await createImageBitmap(file);
		const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
		if (scale < 1 || file.size > MAX_IMAGE_BYTES) {
			const canvas = document.createElement("canvas");
			canvas.width = Math.round(bitmap.width * scale);
			canvas.height = Math.round(bitmap.height * scale);
			canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
			let out = await canvasBlob(canvas, "image/png");
			if (!out || out.size > MAX_IMAGE_BYTES) out = await canvasBlob(canvas, "image/jpeg", 0.9);
			if (out) return { data: await blobToBase64(out), mimeType: out.type };
		}
	} catch {
		/* not decodable here; send as-is */
	}
	return { data: await blobToBase64(file), mimeType: type };
}

export class AttachmentTray {
	readonly el = h("div", { class: "attachments hidden", role: "group", "aria-label": "Attachments" });
	private items: { images: Staged<ImageAttachment>[]; files: Staged<FileAttachment>[] } = { images: [], files: [] };
	private fileReads = { pending: 0 };

	constructor(
		private readonly onChange: () => void,
		private readonly onEdit: (previousIds: string[]) => void,
		private readonly notify: (msg: string) => void,
		private readonly shortPath: (path: string) => string,
		private readonly focusComposer: () => void,
		private readonly reselect: (id: string, button: HTMLElement) => void,
	) {}

	get count(): number {
		return this.items.images.length + this.items.files.length;
	}

	get readingFiles(): boolean {
		return this.fileReads.pending > 0;
	}

	private get ids(): string[] {
		const ids: string[] = [];
		for (const { id } of this.items.images) ids.push(id);
		for (const { id } of this.items.files) ids.push(id);
		return ids;
	}

	private get inlineSize(): number {
		return this.items.images.reduce((sum, { item }) => sum + inlineBytes(item), 0) + this.items.files.reduce((sum, { item }) => sum + inlineBytes(item), 0);
	}

	peek(): DraftAttachments {
		return { images: this.items.images.map(({ item }) => item), files: this.items.files.map(({ item }) => item), ids: this.ids };
	}

	matches(ids: readonly string[]): boolean {
		const { images, files } = this.items;
		return ids.length === this.count && images.every(({ id }, index) => ids[index] === id)
			&& files.every(({ id }, index) => ids[images.length + index] === id);
	}

	acknowledge(submitted: readonly string[]): void {
		if (!submitted.length || !this.items.images.some(({ id }) => submitted.includes(id)) && !this.items.files.some(({ id }) => submitted.includes(id))) return;
		const previousIds = this.ids;
		this.items.images = this.items.images.filter(({ id }) => !submitted.includes(id));
		this.items.files = this.items.files.filter(({ id }) => !submitted.includes(id));
		this.edited(previousIds);
	}

	/** Hydration and peer updates do not cancel file reads started in this session. */
	restore(draft: DraftAttachments | undefined, keepLocal = false): void {
		const local = keepLocal && this.count ? this.items : undefined;
		this.items = draft ? {
			images: draft.images.map((item, index) => ({ id: draft.ids[index], item })),
			files: draft.files.map((item, index) => ({ id: draft.ids[draft.images.length + index], item })),
		} : { images: [], files: [] };
		const count = this.count;
		if (local) {
			for (const { id, item } of local.images) this.stage("images", this.items.images, item, id);
			for (const { id, item } of local.files) this.stage("files", this.items.files, item, id);
		}
		if (this.count !== count) this.edited(draft?.ids ?? []);
		else this.render();
	}

	clear(): void {
		this.fileReads = { pending: 0 };
		this.restore(undefined);
	}

	add(att: Attachments): void {
		const previousIds = this.ids;
		for (const item of att.images) this.stage("images", this.items.images, item);
		for (const item of att.files) this.stage("files", this.items.files, item);
		if (previousIds.length !== this.count) this.edited(previousIds);
	}

	private stage<T extends FileAttachment | ImageAttachment>(kind: keyof Attachments, tray: Staged<T>[], item: T, id?: string): void {
		if (this.count >= WEBVIEW_LIMITS.attachments) {
			this.notify(`${attachmentName(item.name || "image")} was not attached: at most ${WEBVIEW_LIMITS.attachments} attachments can be sent at once. Remove an attachment and try again.`);
			return;
		}
		const prepared = this.prepare(kind, item, this.inlineSize);
		if (prepared) tray.push({ id: id ?? crypto.randomUUID(), item: prepared });
	}

	/** Replace the original record, not a filename or an index captured before the picker opened. */
	replace(id: string, replacement: Attachments): void {
		const index = this.items.files.findIndex(file => file.id === id);
		if (index < 0 || replacement.files.length + replacement.images.length !== 1) return;
		const bytes = this.inlineSize - inlineBytes(this.items.files[index].item);
		const previousIds = this.ids;
		if (replacement.files[0]?.path) {
			const item = this.prepare("files", replacement.files[0], bytes);
			if (!item) return;
			this.items.files[index] = { id: crypto.randomUUID(), item };
		} else if (replacement.images[0]) {
			const item = this.prepare("images", replacement.images[0], bytes);
			if (!item) return;
			this.items.files.splice(index, 1);
			this.items.images.push({ id: crypto.randomUUID(), item });
		} else return;
		this.edited(previousIds);
	}

	private prepare<T extends FileAttachment | ImageAttachment>(kind: keyof Attachments, item: T, stagedBytes: number): T | undefined {
		const originalName = item.name || "image";
		const name = attachmentName(originalName);
		if (kind === "images" && !VISION_TYPES[item.mimeType ?? ""]) {
			this.notify(`${name} was not attached: unsupported image format. Attach it as a file from the remote disk instead.`);
			return;
		}
		const bytes = inlineBytes(item);
		if (kind === "images" && bytes === 0) {
			this.notify(`${name} was not attached: the image is empty. Choose a non-empty image or attach the original file by path.`);
			return;
		}
		if (bytes > WEBVIEW_LIMITS.attachmentBytes) {
			this.notify(`${name} was not attached: inline attachments must be 20 MiB or smaller. Use 📎 to pick it by path from the remote disk instead.`);
			return;
		}
		if (stagedBytes + bytes > WEBVIEW_LIMITS.totalAttachmentBytes) {
			this.notify(`${name} was not attached: inline attachments total at most 40 MiB. Remove an attachment or use 📎 to pick it by path from the remote disk instead.`);
			return;
		}
		if (name !== originalName) this.notify(`Attachment name “${originalName}” will be sent as “${name}” for filesystem compatibility. The original file is unchanged.`);
		return item.name === name ? item : { ...item, name };
	}

	/** Accepts browser File objects from paste, drop or an <input type=file>. */
	async addFiles(list: readonly File[]): Promise<void> {
		const reads = this.fileReads;
		const batch: Attachments = { images: [], files: [] };
		let batchBytes = 0;
		if (++reads.pending === 1) this.onChange();
		try {
			for (const file of list) {
				if (file.size > WEBVIEW_LIMITS.attachmentBytes) {
					this.notify(`${file.name || "file"} was not attached: inline attachments must be 20 MiB or smaller. Use 📎 to pick it by path from the remote disk instead.`);
					continue;
				}
				if (this.count + batch.images.length + batch.files.length >= WEBVIEW_LIMITS.attachments) {
					this.notify(`${file.name || "file"} was not attached: at most ${WEBVIEW_LIMITS.attachments} attachments can be sent at once. Remove an attachment and try again.`);
					continue;
				}
				try {
					if (VISION_TYPES[file.type]) {
						const img = await prepareImage(file);
						if (reads !== this.fileReads) return;
						const item = this.prepare("images", { ...img, name: file.name || `pasted-${this.items.images.length + batch.images.length + 1}.png` }, this.inlineSize + batchBytes);
						if (item) { batch.images.push(item); batchBytes += inlineBytes(item); }
					} else {
						const data = await blobToBase64(file);
						if (reads !== this.fileReads) return;
						if (file.type.startsWith("image/")) this.notify(`${file.name || "image"} uses an unsupported vision format and will be attached as a file, not an image.`);
						const item = this.prepare("files", { name: file.name || "pasted-file", mimeType: file.type || undefined, size: file.size, data }, this.inlineSize + batchBytes);
						if (item) { batch.files.push(item); batchBytes += inlineBytes(item); }
					}
				} catch {
					if (reads !== this.fileReads) return;
					this.notify(`${file.name || "file"} could not be read and was not attached. Try again or use 📎 to pick it by path from the remote disk.`);
				}
			}
			// Stage a completed paste/drop together; posting each partial batch repeats the inline bytes.
			this.add(batch);
		} finally {
			if (reads === this.fileReads && --reads.pending === 0) this.onChange();
		}
	}

	private render(): void {
		this.el.classList.toggle("hidden", this.count === 0);
		const chips: HTMLElement[] = [];
		for (const { id, item: img } of this.items.images) {
			chips.push(
				h(
					"div",
					{ class: "att att-image", title: img.name ?? "image" },
					zoomImage(`data:${img.mimeType};base64,${img.data}`, img.name ?? "image"),
					this.removeImageBtn(img.name ?? "image", id),
				),
			);
		}
		for (const { id, item: f } of this.items.files) {
			const title = f.path ?? f.name;
			chips.push(contextPill({
				className: "att-file", label: f.name, location: f.path ? filePillLabel(this.shortPath(f.path)).location : undefined,
				glyph: "clip", title, removeLabel: `Remove ${title}`, remove: () => this.remove(id),
				reselect: button => this.reselect(id, button),
			}));
		}
		this.el.replaceChildren(...chips);
		this.onChange();
	}

	private removeImageBtn(label: string, id: string): HTMLElement {
		const name = `Remove ${label}`;
		return h("button", { class: "att-x", title: name, "aria-label": name, onclick: () => this.remove(id) }, icon("x"));
	}

	private remove(id: string): void {
		this.acknowledge([id]);
		this.focusComposer();
	}

	private edited(previousIds: string[]): void {
		this.render();
		this.onEdit(previousIds);
	}
}
