import { createContext } from 'svelte';

/** What a Modal tells the header inside it, so no view passes it along by hand. */
export interface ViewNav {
	titleId: string;
	closable: boolean;
	close: () => void;
	/** One step back: to the previous page of the view, or out of it. */
	back: () => void;
}

export const [getViewNav, setViewNav] = createContext<ViewNav>();
