import { getContext, setContext } from 'svelte';

const KEY = Symbol('list-panel');

/** Called by the cards that hold lists: a table inside them takes the shared look on its own. */
export const markListPanel = () => setContext(KEY, true);

export const inListPanel = () => getContext(KEY) === true;
