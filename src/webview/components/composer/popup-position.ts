// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

/** Reveal a choice without scrolling the surrounding chat shell. */
export function revealPopupItem(popup: HTMLElement, item: Element): void {
	const inset = 6; // Leave room for the choice's focus outline.
	const top = popup.getBoundingClientRect().top + popup.clientTop + inset;
	const bottom = top + popup.clientHeight - 2 * inset;
	const bounds = item.getBoundingClientRect();
	if (bounds.top < top && bounds.bottom > bottom) return;
	if (bounds.top < top) popup.scrollTop += bounds.top - top;
	else if (bounds.bottom > bottom) popup.scrollTop += Math.min(bounds.top - top, bounds.bottom - bottom);
}

/** A fixed popup follows its trigger while open. Match the draft width or align to the trigger's right edge. */
export function createPopupPosition(popup: HTMLElement, activeItem: () => Element | null | undefined, onAnchorHidden: () => void,
	{ widthAnchor, scrollport = popup }: { widthAnchor?: HTMLElement; scrollport?: HTMLElement } = {}) {
	let anchor: HTMLElement | undefined;
	let cleanup: (() => void) | undefined;

	function close(): void {
		cleanup?.();
		cleanup = undefined;
		anchor = undefined;
	}

	function position(): void {
		if (!anchor) return;
		if (!anchor.isConnected || !popup.isConnected) { onAnchorHidden(); return; }
		const viewport = document.documentElement;
		const visual = window.visualViewport;
		const x = visual?.offsetLeft ?? 0;
		const y = visual?.offsetTop ?? 0;
		const viewportRight = Math.min(viewport.clientWidth, x + (visual?.width ?? viewport.clientWidth));
		const viewportBottom = Math.min(viewport.clientHeight, y + (visual?.height ?? viewport.clientHeight));
		const trigger = anchor.getBoundingClientRect();
		if (Math.min(trigger.right, viewportRight) <= Math.max(trigger.left, x)
			|| Math.min(trigger.bottom, viewportBottom) <= Math.max(trigger.top, y)) {
			onAnchorHidden();
			return;
		}
		const margin = 8;
		const gap = 4;
		const left = x + margin;
		const right = viewportRight - margin;
		const top = y + margin;
		const bottom = viewportBottom - margin;
		const match = widthAnchor === anchor ? trigger : widthAnchor?.getBoundingClientRect();
		const scrollTop = scrollport.scrollTop;
		const item = activeItem();
		const itemBounds = item?.getBoundingClientRect();
		const oldBounds = itemBounds && scrollport.getBoundingClientRect();
		const keepVisible = itemBounds && oldBounds && itemBounds.bottom > oldBounds.top && itemBounds.top < oldBounds.bottom;

		popup.style.maxWidth = `${Math.max(0, right - left)}px`;
		if (match) popup.style.width = `${match.width}px`;
		// Measure with only the stylesheet cap before choosing a side.
		popup.style.maxHeight = "";
		const bounds = popup.getBoundingClientRect();
		const above = Math.max(0, trigger.top - gap - top);
		const below = Math.max(0, bottom - trigger.bottom - gap);
		const useAbove = bounds.height <= above || (bounds.height > below && above >= below);
		// If neither side has room for a choice, overlap the trigger rather than clipping every choice.
		const room = Math.max(useAbove ? above : below, 56);
		const height = Math.max(0, Math.min(bounds.height, room, bottom - top));
		const targetTop = useAbove ? trigger.top - gap - height : trigger.bottom + gap;
		popup.style.maxHeight = `${height}px`;
		popup.style.top = `${Math.max(top, Math.min(targetTop, bottom - height))}px`;
		popup.style.left = `${Math.max(left, Math.min(match?.left ?? trigger.right - bounds.width, right - bounds.width))}px`;
		scrollport.scrollTop = scrollTop;
		if (item && keepVisible) revealPopupItem(scrollport, item);
	}

	function open(trigger: HTMLElement): void {
		if (trigger !== anchor) {
			close();
			anchor = trigger;
			const lifetime = new AbortController();
			let frame = 0;
			const schedule = (): void => {
				if (frame) return;
				frame = requestAnimationFrame(() => { frame = 0; position(); });
			};
			const resize = new ResizeObserver(schedule);
			resize.observe(trigger);
			if (widthAnchor && widthAnchor !== trigger) resize.observe(widthAnchor);
			if (trigger.parentElement) resize.observe(trigger.parentElement);
			// Questions, Help, and other shell siblings can move the trigger without resizing it.
			const shell = trigger.closest(".composer")?.parentElement;
			if (shell) for (const child of shell.children) resize.observe(child);
			// Use the local document's viewport and include clipping by intermediate scrollports.
			const visibility = new IntersectionObserver(entries => {
				const visible = entries.at(-1)?.intersectionRect;
				if (!lifetime.signal.aborted && visible && (!visible.width || !visible.height)) onAnchorHidden();
			}, { root: document, threshold: Number.EPSILON });
			visibility.observe(trigger);
			window.addEventListener("resize", schedule, { signal: lifetime.signal });
			window.visualViewport?.addEventListener("resize", schedule, { signal: lifetime.signal });
			window.visualViewport?.addEventListener("scroll", schedule, { signal: lifetime.signal });
			document.addEventListener("scroll", event => {
				if (event.target === document || event.target instanceof Element && event.target.contains(trigger)) schedule();
			}, { capture: true, signal: lifetime.signal });
			cleanup = () => {
				lifetime.abort();
				resize.disconnect();
				visibility.disconnect();
				cancelAnimationFrame(frame);
			};
		}
		position();
	}

	return { open, close, position };
}
