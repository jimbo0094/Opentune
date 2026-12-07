import type { CloudKdf, VaultItemWire } from './types';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeKeyBase64(rawKey: Uint8Array): string {
  return toBase64(rawKey);
}

export function decodeKeyBase64(b64: string): Uint8Array<ArrayBuffer> {
  return fromBase64(b64);
}

/**
 * Derives a 256-bit Zero-Knowledge VaultKey locally in the browser using Web Crypto PBKDF2-SHA256.
 * Matches the server's per-user `kdf.salt` and `kdf.params.iterations` without ever sending the key.
 */
export async function deriveVaultKey(password: string, kdf: CloudKdf): Promise<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const rawIterations = Number(kdf.params.iterations ?? 600_000);
  const iterations = Number.isFinite(rawIterations) && rawIterations >= 10_000 ? Math.min(rawIterations, 1_500_000) : 600_000;
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: encoder.encode(kdf.salt),
      iterations,
    },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
}

async function importAesGcmKey(rawKey: Uint8Array): Promise<CryptoKey> {
  const copy = new Uint8Array(new ArrayBuffer(rawKey.byteLength));
  copy.set(rawKey);
  return crypto.subtle.importKey('raw', copy, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptVaultSlot(
  rawKey: Uint8Array,
  data: unknown,
  slot: string,
): Promise<{ ciphertext: string; iv: string; tag: string; aad: string }> {
  const key = await importAesGcmKey(rawKey);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aad = `neptune-vault:v1:${slot}`;
  const plaintext = new TextEncoder().encode(JSON.stringify(data));

  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: new TextEncoder().encode(aad),
        tagLength: 128,
      },
      key,
      plaintext,
    ),
  );

  // WebCrypto appends the 16-byte GCM authentication tag at the end
  const tagStart = sealed.length - 16;
  const ciphertextBytes = sealed.subarray(0, tagStart);
  const tagBytes = sealed.subarray(tagStart);

  return {
    ciphertext: toBase64(ciphertextBytes),
    iv: toBase64(iv),
    tag: toBase64(tagBytes),
    aad,
  };
}

export async function decryptVaultSlot<T>(rawKey: Uint8Array, item: Pick<VaultItemWire, 'ciphertext' | 'iv' | 'tag' | 'aad'>): Promise<T> {
  const key = await importAesGcmKey(rawKey);
  const iv = fromBase64(item.iv);
  const cipherBytes = fromBase64(item.ciphertext);
  const tagBytes = fromBase64(item.tag);

  const combined = new Uint8Array(new ArrayBuffer(cipherBytes.length + tagBytes.length));
  combined.set(cipherBytes, 0);
  combined.set(tagBytes, cipherBytes.length);

  const decrypted = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      ...(item.aad ? { additionalData: new TextEncoder().encode(item.aad) } : {}),
      tagLength: 128,
    },
    key,
    combined,
  );

  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
}

/** Extracts a named cookie value from a standard HTTP Cookie header string. */
export function extractCookieValue(cookieHeader: string, name: string): string | null {
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return part.slice(eq + 1).trim();
  }
  return null;
}

async function sha1Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Computes YouTube Music's SAPISIDHASH / SAPISID1PHASH / SAPISID3PHASH Authorization header
 * directly in the browser from the decrypted cookie string.
 */
export async function buildSapisidAuthorization(cookieHeader: string, origin = 'https://music.youtube.com'): Promise<string | null> {
  const sapisid = extractCookieValue(cookieHeader, 'SAPISID');
  const p1 = extractCookieValue(cookieHeader, '__Secure-1PAPISID');
  const p3 = extractCookieValue(cookieHeader, '__Secure-3PAPISID');
  const primary = sapisid ?? p3 ?? p1;
  if (!primary) return null;

  const ts = Math.floor(Date.now() / 1000);
  const schemes: string[] = [];
  schemes.push(`SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${primary} ${origin}`)}`);
  if (p1) schemes.push(`SAPISID1PHASH ${ts}_${await sha1Hex(`${ts} ${p1} ${origin}`)}`);
  if (p3) schemes.push(`SAPISID3PHASH ${ts}_${await sha1Hex(`${ts} ${p3} ${origin}`)}`);
  return schemes.join(' ');
}
