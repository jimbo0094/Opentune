import dns from 'node:dns';
import net from 'node:net';
import { Agent } from 'undici';
import { badRequest, forbidden } from './errors.js';

export interface SsrfOptions {
  /**
   * Internal test-only switch allowing http:// and loopback hosts in Vitest.
   * Never enabled in production.
   */
  allowUnsafeForTests?: boolean;
}

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

function inCidrV4(ipInt: number, baseIp: string, prefix: number): boolean {
  const base = parseIpv4ToInt(baseIp);
  if (base === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

function expandIpv6ToWords(ip: string): number[] | null {
  // Strip IPv6 zone index if present (e.g., fe80::1%eth0)
  const clean = ip.split('%')[0]?.toLowerCase() ?? '';
  if (!clean) return null;

  // Handle IPv4-embedded suffix (e.g., ::ffff:127.0.0.1)
  let normalized = clean;
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const v4Int = parseIpv4ToInt(clean.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    normalized = `${clean.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to any private, loopback,
 * link-local, cloud-metadata, CGNAT, documentation, multicast, or reserved range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(ip.split('%')[0] ?? ip);

  if (version === 4) {
    const n = parseIpv4ToInt(ip);
    if (n === null) return true;
    return (
      inCidrV4(n, '0.0.0.0', 8) || // "this network"
      inCidrV4(n, '10.0.0.0', 8) || // RFC1918
      inCidrV4(n, '100.64.0.0', 10) || // CGNAT (RFC6598)
      inCidrV4(n, '127.0.0.0', 8) || // loopback
      inCidrV4(n, '169.254.0.0', 16) || // link-local & cloud metadata (169.254.169.254)
      inCidrV4(n, '172.16.0.0', 12) || // RFC1918
      inCidrV4(n, '192.0.0.0', 24) || // IETF protocol assignments
      inCidrV4(n, '192.0.2.0', 24) || // TEST-NET-1
      inCidrV4(n, '192.168.0.0', 16) || // RFC1918
      inCidrV4(n, '198.18.0.0', 15) || // benchmarking
      inCidrV4(n, '198.51.100.0', 24) || // TEST-NET-2
      inCidrV4(n, '203.0.113.0', 24) || // TEST-NET-3
      inCidrV4(n, '224.0.0.0', 4) || // multicast
      inCidrV4(n, '240.0.0.0', 4) // reserved & broadcast 255.255.255.255
    );
  }

  if (version === 6) {
    const w = expandIpv6ToWords(ip);
    if (!w) return true;

    const isAllZeroPrefix = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        if (w[i] !== 0) return false;
      }
      return true;
    };

    // :: (unspecified) and ::1 (loopback)
    if (isAllZeroPrefix(7) && (w[7] === 0 || w[7] === 1)) return true;

    // ::ffff:0:0/96 (IPv4-mapped IPv6) & ::ffff:0:0:0/96 (IPv4-translated)
    if (isAllZeroPrefix(5) && w[5] === 0xffff) {
      const v4 = `${(w[6]! >>> 8) & 0xff}.${w[6]! & 0xff}.${(w[7]! >>> 8) & 0xff}.${w[7]! & 0xff}`;
      return isPrivateOrReservedIp(v4);
    }

    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
      return true;
    }

    // 100::/64 (discard-only)
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;

    // 2001:db8::/32 (documentation)
    if (w[0] === 0x2001 && w[1] === 0x0db8) return true;

    // fc00::/7 (Unique Local Address)
    if ((w[0]! & 0xfe00) === 0xfc00) return true;

    // fe80::/10 (Link-local) & fec0::/10 (deprecated site-local)
    if ((w[0]! & 0xffc0) === 0xfe80 || (w[0]! & 0xffc0) === 0xfec0) return true;

    // ff00::/8 (Multicast)
    if ((w[0]! & 0xff00) === 0xff00) return true;

    return false;
  }

  // Unrecognized IP syntax — fail closed.
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

export function parseAndValidateProxyUrl(rawUrl: string, opts: SsrfOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw badRequest('Invalid upstream URL', 'INVALID_URL');
  }

  const allowHttp = Boolean(opts.allowUnsafeForTests);
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw forbidden('Only HTTPS upstream URLs are permitted', 'SSRF_BLOCKED');
  }

  if (url.username || url.password) {
    throw forbidden('URL credentials are not permitted', 'SSRF_BLOCKED');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw badRequest('Upstream URL is missing hostname', 'INVALID_URL');
  }

  if (!opts.allowUnsafeForTests) {
    if (
      BLOCKED_HOSTNAMES.has(host) ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      throw forbidden('Access to private or local hostnames is blocked', 'SSRF_BLOCKED');
    }

    if (net.isIP(host) && isPrivateOrReservedIp(host)) {
      throw forbidden('Access to private or reserved IP addresses is blocked', 'SSRF_BLOCKED');
    }
  }

  return url;
}

export async function assertHostnameResolvesPublic(
  hostname: string,
  opts: SsrfOptions = {}
): Promise<dns.LookupAddress[]> {
  const cleanHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (opts.allowUnsafeForTests) {
    if (net.isIP(cleanHost)) {
      return [{ address: cleanHost, family: net.isIP(cleanHost) }];
    }
    return dns.promises.lookup(cleanHost, { all: true, verbatim: true });
  }

  if (net.isIP(cleanHost)) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw forbidden('Access to private or reserved IP addresses is blocked', 'SSRF_BLOCKED');
    }
    return [{ address: cleanHost, family: net.isIP(cleanHost) }];
  }

  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(cleanHost, { all: true, verbatim: true });
  } catch {
    throw badRequest(`Could not resolve hostname: ${cleanHost}`, 'DNS_LOOKUP_FAILED');
  }

  if (addresses.length === 0) {
    throw badRequest(`No DNS records found for hostname: ${cleanHost}`, 'DNS_LOOKUP_FAILED');
  }

  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw forbidden(
        `Blocked upstream host resolving to private or reserved IP`,
        'SSRF_BLOCKED'
      );
    }
  }

  return addresses;
}

/**
 * Creates an undici Agent whose TCP connect lookup validates every DNS result
 * against SSRF rules immediately before connecting (preventing DNS rebinding).
 */
export function createSsrfSafeDispatcher(
  timeoutMs: number,
  opts: SsrfOptions = {}
): Agent {
  return new Agent({
    connectTimeout: Math.min(timeoutMs, 15000),
    headersTimeout: timeoutMs,
    bodyTimeout: 0, // Allow long-lived audio streams; client disconnect aborts via AbortController
    connect: {
      lookup: (hostname, lookupOpts, callback) => {
        assertHostnameResolvesPublic(hostname, opts)
          .then((addresses) => {
            if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) {
              callback(null, addresses);
            } else {
              const first = addresses[0]!;
              callback(null, first.address, first.family);
            }
          })
          .catch((err: Error) => {
            callback(err as NodeJS.ErrnoException, '', 4);
          });
      },
    },
  });
}
