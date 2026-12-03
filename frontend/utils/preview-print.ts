/**
 * Prints what a preview drew when File Viewer's own print can't: its print
 * copies the renderer's markup out of the page, which comes out blank for a
 * preview in a shadow root, a sandboxed frame or a canvas. A drawing is
 * printed as its SVG and a picture as itself, alone on the page, scaled to
 * fit it.
 */

const PRINT_STYLE = `
@page { margin: 12mm; }
html, body { margin: 0; background: #fff; color-scheme: light; }
body { display: flex; align-items: flex-start; justify-content: center; }
svg { display: block; width: 100%; height: auto; max-height: 100vh; }
img { display: block; max-width: 100%; max-height: 100vh; width: auto; height: auto; }
`;

/** Print a fragment of markup (an `<svg>` or an `<img>`) on its own. */
export function printMarkup(markup: string, title: string): void {
	const frame = document.createElement('iframe');
	frame.setAttribute('aria-hidden', 'true');
	frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
	document.body.appendChild(frame);
	const target = frame.contentWindow;
	const page = frame.contentDocument;
	if (!target || !page) {
		frame.remove();
		return;
	}
	page.open();
	page.write(`<!doctype html><html><head><meta charset="utf-8"><title></title><style>${PRINT_STYLE}</style></head><body>${markup}</body></html>`);
	page.close();
	page.title = title;
	const remove = () => setTimeout(() => frame.remove(), 0);
	target.addEventListener('afterprint', remove, { once: true });
	const images = Array.from(page.images);
	void Promise.all(images.map((image) => (image.complete ? Promise.resolve() : new Promise((resolve) => image.addEventListener('load', resolve, { once: true }))))).then(() => {
		target.focus();
		target.print();
	});
}

/**
 * A copy of `svg` sized to its own drawing, for an SVG a renderer pans and
 * zooms with a transform on an inner group (bpmn.io's `.viewport`).
 */
export function croppedSvg(svg: SVGSVGElement, viewportSelector?: string): string {
	const copy = svg.cloneNode(true) as SVGSVGElement;
	const viewport = viewportSelector ? svg.querySelector<SVGGraphicsElement>(viewportSelector) : null;
	if (viewport) {
		const box = viewport.getBBox();
		const margin = 12;
		copy.querySelector(viewportSelector!)?.removeAttribute('transform');
		copy.setAttribute('viewBox', `${box.x - margin} ${box.y - margin} ${box.width + margin * 2} ${box.height + margin * 2}`);
		copy.setAttribute('width', String(box.width + margin * 2));
		copy.setAttribute('height', String(box.height + margin * 2));
	}
	copy.removeAttribute('style');
	if (!copy.getAttribute('xmlns')) copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
	return new XMLSerializer().serializeToString(copy);
}
