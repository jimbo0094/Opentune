/**
 * Zero-dependency bridge for Protocol v2 add-on auth tokens, preventing
 * circular module initialization between `cloud/store.ts` and `addons/client.ts`.
 */
let addonAuthTokenLookup: (addonId: string) => string | null = () => null;

export function registerAddonAuthTokenProvider(fn: (addonId: string) => string | null): void {
  addonAuthTokenLookup = fn;
}

export function getAddonAuthToken(addonId: string): string | null {
  const clean = addonId.trim().toLowerCase();
  if (!clean) return null;
  return addonAuthTokenLookup(clean);
}
