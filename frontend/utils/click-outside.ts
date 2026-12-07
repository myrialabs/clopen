/**
 * Click Outside Action
 * Svelte action for detecting clicks outside an element. A menu portaled out
 * of the element (see `portal`) still counts as inside it.
 */

import { logicallyContains } from './portal';

export function clickOutside(node: HTMLElement, callback: () => void) {
	const handleClick = (event: MouseEvent) => {
		if (!logicallyContains(node, event.target as Node)) {
			callback();
		}
	};

	document.addEventListener('click', handleClick, true);

	return {
		destroy() {
			document.removeEventListener('click', handleClick, true);
		}
	};
}
