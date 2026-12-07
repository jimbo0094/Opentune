import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { unauthorized } from './errors.js';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function deriveSubkey(secret: string, info: string): Uint8Array {
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(secret, 'utf8'),
    Buffer.from('neptune-cloud-salt-v1', 'utf8'),
    Buffer.from(info, 'utf8'),
    32
  );
  return new Uint8Array(derived);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      SCRYPT_KEYLEN,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltB64 = parts[4];
  const expectedB64 = parts[5];
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || !saltB64 || !expectedB64) {
    return false;
  }

  const salt = Buffer.from(saltB64, 'base64url');
  const expected = Buffer.from(expectedB64, 'base64url');
  const actual = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      expected.length,
      { N, r, p, maxmem: SCRYPT_MAXMEM },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });

  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function generateNumericPin(digits = 6): string {
  const max = 10 ** digits;
  return crypto.randomInt(0, max).toString().padStart(digits, '0');
}

export function formatPin(pin: string): string {
  if (pin.length === 6) {
    return `${pin.slice(0, 3)}-${pin.slice(3)}`;
  }
  return pin;
}

export function generateInviteCode(): string {
  const pick = (len: number) => {
    let out = '';
    for (let i = 0; i < len; i += 1) {
      out += INVITE_ALPHABET[crypto.randomInt(0, INVITE_ALPHABET.length)];
    }
    return out;
  };
  return `NEPTUNE-${pick(4)}-${pick(4)}`;
}

export type PlatformType = 'android' | 'android-tv' | 'ios' | 'web' | 'desktop' | 'unknown';

export interface AccessTokenPayload {
  typ: 'access';
  sub: string; // userId
  sid: string; // sessionId
  role: 'admin' | 'user';
  did: string; // deviceId
  dname: string; // deviceName
  plat: PlatformType;
}

export interface GuestTokenPayload {
  typ: 'guest';
  gsid: string; // guestSessionId
  hostUid: string; // hostUserId
  hostDid: string; // hostDeviceId
  gname: string; // guestName
}

export async function signAccessToken(
  payload: AccessTokenPayload,
  secretKey: Uint8Array,
  ttlSeconds: number
): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .setIssuer('neptune-cloud')
    .sign(secretKey);
}

export async function verifyAccessToken(
  token: string,
  secretKey: Uint8Array
): Promise<AccessTokenPayload> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      issuer: 'neptune-cloud',
      algorithms: ['HS256'],
    });
    if (
      payload.typ !== 'access' ||
      typeof payload.sub !== 'string' ||
      typeof payload.sid !== 'string' ||
      typeof payload.did !== 'string' ||
      typeof payload.dname !== 'string' ||
      (payload.role !== 'admin' && payload.role !== 'user')
    ) {
      throw unauthorized('Invalid access token claims', 'INVALID_TOKEN');
    }
    return {
      typ: 'access',
      sub: payload.sub,
      sid: payload.sid,
      role: payload.role,
      did: payload.did,
      dname: payload.dname,
      plat: (typeof payload.plat === 'string' ? payload.plat : 'unknown') as PlatformType,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AppError') throw err;
    throw unauthorized('Invalid or expired access token', 'INVALID_TOKEN');
  }
}

export async function signGuestToken(
  payload: GuestTokenPayload,
  secretKey: Uint8Array,
  ttlSeconds: number
): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .setIssuer('neptune-cloud')
    .sign(secretKey);
}

export async function verifyGuestToken(
  token: string,
  secretKey: Uint8Array
): Promise<GuestTokenPayload> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      issuer: 'neptune-cloud',
      algorithms: ['HS256'],
    });
    if (
      payload.typ !== 'guest' ||
      typeof payload.gsid !== 'string' ||
      typeof payload.hostUid !== 'string' ||
      typeof payload.hostDid !== 'string' ||
      typeof payload.gname !== 'string'
    ) {
      throw unauthorized('Invalid guest token claims', 'INVALID_TOKEN');
    }
    return {
      typ: 'guest',
      gsid: payload.gsid,
      hostUid: payload.hostUid,
      hostDid: payload.hostDid,
      gname: payload.gname,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AppError') throw err;
    throw unauthorized('Invalid or expired guest token', 'INVALID_TOKEN');
  }
}

export async function verifyConnectToken(
  token: string,
  secretKey: Uint8Array
): Promise<AccessTokenPayload | GuestTokenPayload> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      issuer: 'neptune-cloud',
      algorithms: ['HS256'],
    });
    if (payload.typ === 'access') {
      return verifyAccessToken(token, secretKey);
    }
    if (payload.typ === 'guest') {
      return verifyGuestToken(token, secretKey);
    }
    throw unauthorized('Unsupported token type', 'INVALID_TOKEN');
  } catch (err) {
    if (err instanceof Error && err.name === 'AppError') throw err;
    throw unauthorized('Invalid or expired token', 'INVALID_TOKEN');
  }
}

export interface StreamTicketPayload {
  uid: string;
  url: string;
  profile: string;
  headers?: Record<string, string>;
  exp: number; // unix ms
}

export function signStreamTicket(payload: StreamTicketPayload, secretKey: Uint8Array): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', Buffer.from(secretKey))
    .update(encoded, 'utf8')
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyStreamTicket(ticket: string, secretKey: Uint8Array): StreamTicketPayload {
  const dot = ticket.indexOf('.');
  if (dot <= 0 || dot === ticket.length - 1) {
    throw unauthorized('Malformed stream ticket', 'INVALID_STREAM_TICKET');
  }
  const encoded = ticket.slice(0, dot);
  const sig = ticket.slice(dot + 1);
  const expectedSig = crypto
    .createHmac('sha256', Buffer.from(secretKey))
    .update(encoded, 'utf8')
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw unauthorized('Invalid stream ticket signature', 'INVALID_STREAM_TICKET');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw unauthorized('Corrupt stream ticket payload', 'INVALID_STREAM_TICKET');
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as StreamTicketPayload).uid !== 'string' ||
    typeof (parsed as StreamTicketPayload).url !== 'string' ||
    typeof (parsed as StreamTicketPayload).profile !== 'string' ||
    typeof (parsed as StreamTicketPayload).exp !== 'number'
  ) {
    throw unauthorized('Invalid stream ticket fields', 'INVALID_STREAM_TICKET');
  }

  const typed = parsed as StreamTicketPayload;
  if (Date.now() > typed.exp) {
    throw unauthorized('Stream ticket expired', 'STREAM_TICKET_EXPIRED');
  }
  return typed;
}
