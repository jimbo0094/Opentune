/**
 * Lightweight localStorage stale-while-revalidate cache for web UI queries
 * (e.g., Home shelves and Add-on playlist groups) so reloads render instantly
 * while TanStack Query refreshes fresh data in the background.
 */

export function readSwrCache<T>(key: string): T | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return undefined;
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function writeSwrCache<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota / private mode errors.
  }
}
