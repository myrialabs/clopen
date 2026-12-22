/**
 * Where a Files-panel search stands.
 * - `searching`: results are still streaming in
 * - `done`: the whole project was searched
 * - `limit`: stopped at the result cap — the query is too broad
 * - `stopped`: the user stopped it, or the connection dropped
 * - `error`: it could not run (e.g. an invalid regular expression)
 */
export type SearchStatus = 'idle' | 'searching' | 'done' | 'limit' | 'stopped' | 'error';
