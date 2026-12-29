export interface FloatingPosition {
	left: number;
	top: number;
}

export function clampFloatingPosition(
	position: FloatingPosition,
	size: { width: number; height: number },
	viewport: { width: number; height: number; left?: number; top?: number }
): FloatingPosition {
	const left = (viewport.left ?? 0) + 8;
	const top = (viewport.top ?? 0) + 8;
	return {
		left: Math.max(left, Math.min(position.left, left + Math.max(0, viewport.width - size.width - 16))),
		top: Math.max(top, Math.min(position.top, top + Math.max(0, viewport.height - size.height - 16)))
	};
}

export function fitFloatingPanel(
	node: HTMLElement,
	options: { getPosition: () => FloatingPosition | null; onPositionChange: (position: FloatingPosition) => void }
) {
	let frame = 0;
	const fit = () => {
		const position = options.getPosition();
		if (!position) return;
		const viewport = window.visualViewport;
		const next = clampFloatingPosition(
			position,
			{ width: node.offsetWidth, height: node.offsetHeight },
			{
				width: viewport?.width ?? window.innerWidth,
				height: viewport?.height ?? window.innerHeight,
				left: viewport?.offsetLeft,
				top: viewport?.offsetTop
			}
		);
		if (next.left !== position.left || next.top !== position.top) options.onPositionChange(next);
	};
	const schedule = () => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(fit);
	};
	const observer = new ResizeObserver(schedule);
	observer.observe(node);
	window.addEventListener('resize', schedule);
	window.visualViewport?.addEventListener('resize', schedule);
	window.visualViewport?.addEventListener('scroll', schedule);
	schedule();
	return {
		destroy() {
			cancelAnimationFrame(frame);
			observer.disconnect();
			window.removeEventListener('resize', schedule);
			window.visualViewport?.removeEventListener('resize', schedule);
			window.visualViewport?.removeEventListener('scroll', schedule);
		}
	};
}
