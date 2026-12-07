// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Composer attachments: images go to omp as vision input; any other file (PDF, docs, …) is
// written next to the session on the remote and referenced in the prompt for omp's read tool.
import type { FileAttachment, ImageAttachment } from "../../../shared/webview";
import { WEBVIEW_LIMITS } from "../../../shared/webview-message";
import { h, icon } from "../../dom";
import { attachmentName } from "../../attachment-name";
import { zoomImage } from "../image-preview";
import { contextPill, filePillLabel } from "./context-pill";

const MAX_IMAGE_EDGE = 2048;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const VISION_TYPES: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true };

export interface Attachments {
	images: ImageAttachment[];
	files: FileAttachment[];
}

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

/** Tray records have distinct identities even when their names and bytes match. */
function removeSubmitted<T>(tray: T[], submitted: T[]): void {
	for (const item of submitted) {
		const i = tray.indexOf(item);
		if (i !== -1) tray.splice(i, 1);
	}
}

export class AttachmentTray {
	readonly el = h("div", { class: "attachments hidden", role: "group", "aria-label": "Attachments" });
	private items: Attachments = { images: [], files: [] };
	private fileReads = { pending: 0 };
	private onChange: () => void;
	private notify: (msg: string) => void;

	constructor(onChange: () => void, notify: (msg: string) => void, private readonly shortPath: (path: string) => string, private readonly focusComposer: () => void, private readonly reselect: (file: FileAttachment, button: HTMLElement) => void) {
		this.onChange = onChange;
		this.notify = notify;
	}

	get count(): number {
		return this.items.images.length + this.items.files.length;
	}

	get readingFiles(): boolean {
		return this.fileReads.pending > 0;
	}

	peek(): Attachments {
		return { images: [...this.items.images], files: [...this.items.files] };
	}

	acknowledge(submitted: Attachments): void {
		const count = this.count;
		removeSubmitted(this.items.images, submitted.images);
		removeSubmitted(this.items.files, submitted.files);
		if (count !== this.count) this.render();
	}

	clear(): void {
		this.items = { images: [], files: [] };
		this.fileReads = { pending: 0 };
		this.render();
	}

	add(att: Partial<Attachments>): void {
		this.addToTray("images", this.items.images, att.images);
		this.addToTray("files", this.items.files, att.files);
		this.render();
	}

	private addToTray<T extends FileAttachment | ImageAttachment>(kind: keyof Attachments, tray: T[], items: T[] | undefined): void {
		if (!items) return;
		for (const item of items) {
			if (this.count >= WEBVIEW_LIMITS.attachments) {
				this.notify(`${attachmentName(item.name || "image")} was not attached: at most ${WEBVIEW_LIMITS.attachments} attachments can be sent at once. Remove an attachment and try again.`);
				continue;
			}
			const prepared = this.prepare(kind, item);
			if (!prepared) continue;
			tray.push(prepared);
		}
	}

	/** Replace the original record, not a filename or an index captured before the picker opened. */
	replace(file: FileAttachment, replacement: Attachments): void {
		const index = this.items.files.indexOf(file);
		if (index < 0 || replacement.files.length + replacement.images.length !== 1) return;
		if (replacement.files[0]?.path) {
			const prepared = this.prepare("files", replacement.files[0], file);
			if (!prepared) return;
			this.items.files[index] = prepared;
		} else if (replacement.images[0]) {
			const prepared = this.prepare("images", replacement.images[0], file);
			if (!prepared) return;
			this.items.files.splice(index, 1);
			this.items.images.push(prepared);
		} else return;
		this.render();
	}

	private prepare<T extends FileAttachment | ImageAttachment>(kind: keyof Attachments, item: T, replaced?: FileAttachment): T | undefined {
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
		const total = this.items.images.reduce((sum, image) => sum + inlineBytes(image), bytes) + this.items.files.reduce((sum, file) => sum + (file === replaced ? 0 : inlineBytes(file)), 0);
		if (total > WEBVIEW_LIMITS.totalAttachmentBytes) {
			this.notify(`${name} was not attached: inline attachments total at most 40 MiB. Remove an attachment or use 📎 to pick it by path from the remote disk instead.`);
			return;
		}
		if (name !== originalName) this.notify(`Attachment name “${originalName}” will be sent as “${name}” for filesystem compatibility. The original file is unchanged.`);
		return { ...item, name };
	}

	/** Accepts browser File objects from paste, drop or an <input type=file>. */
	async addFiles(list: readonly File[]): Promise<void> {
		const reads = this.fileReads;
		if (++reads.pending === 1) this.onChange();
		try {
			for (const file of list) {
				if (file.size > WEBVIEW_LIMITS.attachmentBytes) {
					this.notify(`${file.name || "file"} was not attached: inline attachments must be 20 MiB or smaller. Use 📎 to pick it by path from the remote disk instead.`);
					continue;
				}
				if (this.count >= WEBVIEW_LIMITS.attachments) {
					this.notify(`${file.name || "file"} was not attached: at most ${WEBVIEW_LIMITS.attachments} attachments can be sent at once. Remove an attachment and try again.`);
					continue;
				}
				try {
					if (VISION_TYPES[file.type]) {
						const img = await prepareImage(file);
						if (reads !== this.fileReads) return;
						this.add({ images: [{ ...img, name: file.name || `pasted-${this.items.images.length + 1}.png` }] });
					} else {
						const data = await blobToBase64(file);
						if (reads !== this.fileReads) return;
						if (file.type.startsWith("image/")) this.notify(`${file.name || "image"} uses an unsupported vision format and will be attached as a file, not an image.`);
						this.add({ files: [{ name: file.name || "pasted-file", mimeType: file.type || undefined, size: file.size, data }] });
					}
				} catch {
					if (reads !== this.fileReads) return;
					this.notify(`${file.name || "file"} could not be read and was not attached. Try again or use 📎 to pick it by path from the remote disk.`);
				}
			}
		} finally {
			if (reads === this.fileReads && --reads.pending === 0) this.onChange();
		}
	}

	private render(): void {
		this.el.classList.toggle("hidden", this.count === 0);
		const chips: HTMLElement[] = [];
		this.items.images.forEach((img, i) => {
			chips.push(
				h(
					"div",
					{ class: "att att-image", title: img.name ?? "image" },
					zoomImage(`data:${img.mimeType};base64,${img.data}`, img.name ?? "image"),
					this.removeImageBtn(img.name ?? "image", () => this.items.images.splice(i, 1)),
				),
			);
		});
		this.items.files.forEach((f, i) => {
			const title = f.path ?? f.name;
			chips.push(contextPill({
				className: "att-file", label: f.name, location: f.path ? filePillLabel(this.shortPath(f.path)).location : undefined,
				glyph: "clip", title, removeLabel: `Remove ${title}`, remove: () => this.remove(() => this.items.files.splice(i, 1)),
				reselect: button => this.reselect(f, button),
			}));
		});
		this.el.replaceChildren(...chips);
		this.onChange();
	}

	private removeImageBtn(label: string, remove: () => void): HTMLElement {
		const name = `Remove ${label}`;
		return h("button", { class: "att-x", title: name, "aria-label": name, onclick: () => this.remove(remove) }, icon("x"));
	}

	private remove(remove: () => void): void {
		remove();
		this.render();
		this.focusComposer();
	}
}
