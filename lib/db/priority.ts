/**
 * Page loads first: while a page's data loader runs (a tab switch), its database transactions go ahead of the
 * background API requests already waiting for a connection, such as the widgets of the page just left
 * (the dashboard starts about 14). The order is applied in lib/db/index.ts (inTransaction).
 * Server-only (node:async_hooks); no other dependencies, so the frontend-only build can import it cheaply.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// One store for every server bundle that includes this file
const shared = globalThis as { __pmPageLoad?: AsyncLocalStorage<true> };
const store = (shared.__pmPageLoad ??= new AsyncLocalStorage<true>());

/** Runs a page's data loader with its database work ahead of background requests. */
export function asPageLoad<T>(fn: () => Promise<T>): Promise<T> {
  return store.run(true, fn);
}

/** True inside asPageLoad. */
export function isPageLoad(): boolean {
  return store.getStore() === true;
}
