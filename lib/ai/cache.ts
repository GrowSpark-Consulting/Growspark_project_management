/**
 * A small in-memory cache of tool results, per user (the key starts with the user's id, so one person's answer is
 * never served to another, and permissions cannot leak). Entries live 2 minutes, which covers the usual "click the
 * same suggestion again" or a follow-up that needs the same data, without showing stale numbers for long.
 * One Render instance runs the API, so a process-level map is enough; nothing here touches Redis.
 */
const TTL_MS = 2 * 60 * 1000;
const MAX_ENTRIES = 300;
const store = new Map<string, { at: number; value: unknown }>();

export function cacheKey(userId: string, tool: string, args: unknown): string {
  return `${userId}:${tool}:${JSON.stringify(args ?? {})}`;
}

export function cacheGet<T>(key: string): T | undefined {
  const hit = store.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > TTL_MS) { store.delete(key); return undefined; }
  return hit.value as T;
}

export function cacheSet(key: string, value: unknown): void {
  if (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, { at: Date.now(), value });
}
