const MULTI_PART_TLDS = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.nz',
  'co.jp',
  'ne.jp',
  'com.br',
  'co.za',
  'com.mx',
  'co.kr',
  'com.sg',
  'com.tr',
  'co.in',
]);

function isIpLiteral(hostname: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.includes(':') || hostname.startsWith('[')) return true;
  return false;
}

/**
 * Derives `https://nepapi.<root-domain>` from the current page's hostname.
 * Examples:
 *  - music.example.com         -> https://nepapi.example.com
 *  - neptune.mydomain.org      -> https://nepapi.mydomain.org
 *  - example.com               -> https://nepapi.example.com
 *  - localhost / *.github.io   -> null (skipped)
 */
export function deriveAutoDiscoveryUrl(rawHostname: string): string | null {
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return null;
  }
  if (host === 'github.io' || host.endsWith('.github.io')) {
    return null;
  }
  if (isIpLiteral(host)) {
    return null;
  }

  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return null;

  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  let rootDomain = lastTwo;
  if (MULTI_PART_TLDS.has(lastTwo) && labels.length >= 3) {
    rootDomain = `${labels[labels.length - 3]}.${lastTwo}`;
  }

  return `https://nepapi.${rootDomain}`;
}

export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export async function probeServerHealth(baseUrl: string, timeoutMs = 3500): Promise<boolean> {
  const clean = normalizeServerUrl(baseUrl);
  if (!clean) return false;
  try {
    const res = await fetch(`${clean}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const json = (await res.json().catch(() => null)) as { status?: string } | null;
    return json?.status === 'ok';
  } catch {
    return false;
  }
}

export interface DiscoveryResult {
  serverUrl: string | null;
  /** True when `nepapi.<root-domain>` responded OK and the URL field should stay hidden in login UI. */
  autoDiscovered: boolean;
  healthy: boolean;
  candidateUrl: string | null;
}

export async function discoverCloudServer(opts: {
  savedUrl: string | null;
  manualOverride: boolean;
  hostname?: string;
}): Promise<DiscoveryResult> {
  const hostname = opts.hostname ?? (typeof window !== 'undefined' ? window.location.hostname : '');
  const candidateUrl = deriveAutoDiscoveryUrl(hostname);

  // If the user hasn't manually overridden the server URL, probe nepapi.<root-domain> first
  if (!opts.manualOverride && candidateUrl) {
    const ok = await probeServerHealth(candidateUrl);
    if (ok) {
      return {
        serverUrl: candidateUrl,
        autoDiscovered: true,
        healthy: true,
        candidateUrl,
      };
    }
  }

  // Fall back to a previously saved server URL
  if (opts.savedUrl) {
    const clean = normalizeServerUrl(opts.savedUrl);
    if (clean) {
      const ok = await probeServerHealth(clean);
      return {
        serverUrl: clean,
        autoDiscovered: false,
        healthy: ok,
        candidateUrl,
      };
    }
  }

  return {
    serverUrl: null,
    autoDiscovered: false,
    healthy: false,
    candidateUrl,
  };
}
