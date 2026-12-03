/**
 * Short-lived memory of who is signed in, so the many API requests one page makes (the dashboard makes about 19 at
 * once) do not each ask Supabase Auth again and reload the same profile from the database.
 *
 *   - The verified user is kept per sign-in session (key: a hash of the session cookie), for 30 seconds. A new or
 *     refreshed session has a different cookie, so it is always verified fresh.
 *   - The profile with roles is kept per user, for 30 seconds.
 * Effect: signing out elsewhere or a role change applies within 30 seconds rather than at once; a deactivation,
 * suspension or department change applies at once (forgetUser, called through clearPermissionCache).
 * One process serves the API (Render), so a process-level map is enough. Nothing sensitive leaves the server.
 */
import { createHash } from 'crypto';

const TTL_MS = 30 * 1000;
const MAX = 2000;
type Entry<T> = { at: number; value: T };

// The maps live on globalThis so every server bundle that includes this file shares one memory
const shared = globalThis as { __pmAuthCache?: Record<string, Map<string, Entry<unknown>>> };
function makeCache<T>(name: string) {
  shared.__pmAuthCache ??= {};
  const store = (shared.__pmAuthCache[name] ??= new Map()) as Map<string, Entry<T>>;
  return {
    get(key: string): T | undefined {
      const hit = store.get(key);
      if (!hit) return undefined;
      if (Date.now() - hit.at > TTL_MS) { store.delete(key); return undefined; }
      return hit.value;
    },
    set(key: string, value: T) {
      if (store.size >= MAX) { const first = store.keys().next().value; if (first !== undefined) store.delete(first); }
      store.set(key, { at: Date.now(), value });
    },
    delete(key: string) { store.delete(key); },
    deleteWhere(match: (value: T) => boolean) {
      for (const [key, entry] of store) if (match(entry.value)) store.delete(key);
    },
    clear() { store.clear(); },
  };
}

export const verifiedUsers = makeCache<unknown>('verifiedUsers');
export const loadedProfiles = makeCache<unknown>('loadedProfiles');

/**
 * Forget a user at once (deactivated, suspended, roles or departments changed): their profile and every
 * remembered session of theirs, so their next request is checked fresh. With no id, forget everyone.
 */
export function forgetUser(userId?: string) {
  if (!userId) { verifiedUsers.clear(); loadedProfiles.clear(); return; }
  loadedProfiles.delete(userId);
  verifiedUsers.deleteWhere((user) => (user as { id?: string } | null)?.id === userId);
}

// clearPermissionCache (lib/permission-checker.ts, which also runs in the browser and so cannot import this
// server file) calls this hook, so every place that already clears a user's permissions also forgets them here.
(globalThis as { __pmForgetUser?: (userId?: string) => void }).__pmForgetUser = forgetUser;

/** A stable key for the request's sign-in session (the auth cookie or bearer token), or null when there is none. */
export function sessionKey(cookieHeader: string, authorization?: string | null): string | null {
  const parts = (cookieHeader || '').split(';').map((c) => c.trim()).filter((c) => c.startsWith('sb-'));
  const material = [...parts.sort(), authorization || ''].join('|');
  if (!material.replace(/\|/g, '')) return null;
  return createHash('sha256').update(material).digest('hex');
}
