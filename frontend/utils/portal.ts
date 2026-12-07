/**
 * Svelte action that teleports an element to document.body.
 *
 * Floating UI (modals, menus, popovers) has to live there: a panel clips its
 * descendants with `overflow: hidden`, a later sibling panel paints over an
 * earlier one's stacking context, and an ancestor with a transform, filter or
 * `content-visibility: auto` becomes the containing block that traps
 * `position: fixed`. Only the body is free of all three.
 *
 * Moving the node changes where it sits in the DOM, not who it belongs to, so
 * the element it was declared in is remembered as its OWNER. `logicallyContains`
 * follows that link, which keeps "click outside" checks honest: a click inside
 * a portaled menu is still a click inside the control that opened it.
 */

const owners = new WeakMap<Node, Element>();

export function portal(node: HTMLElement) {
	const owner = node.parentElement;
	if (owner && owner !== document.body) owners.set(node, owner);
	document.body.appendChild(node);

	return {
		destroy() {
			owners.delete(node);
			node.remove();
		}
	};
}

/** The element a portaled node was declared in, or null when it was never moved. */
export function portalOwner(node: Node): Element | null {
	return owners.get(node) ?? null;
}

/**
 * `container.contains(target)`, counting a portaled node as still living
 * inside the element it was declared in.
 */
export function logicallyContains(container: Node, target: Node | null): boolean {
	let current: Node | null = target;
	while (current) {
		if (current === container) return true;
		current = owners.get(current) ?? current.parentNode;
	}
	return false;
}
