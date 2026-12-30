import { settings } from '$frontend/stores/features/settings.svelte';

/**
 * A rem in pixels, for the sizes code has to calculate with: the height of a
 * row in a virtual list, the width at which a layout changes. Everything else
 * is a class. Follows Settings → Font Size, so read it where a change is seen —
 * in the markup, a `$derived` or an effect — not once into a constant.
 */
export const rem = (value: number): number => value * settings.fontSize;
