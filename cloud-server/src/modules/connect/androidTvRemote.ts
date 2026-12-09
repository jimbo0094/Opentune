import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export const ANDROID_TV_REMOTE_PORT = 6466;
export const ANDROID_TV_PAIRING_PORT = 6467;

// ---- Minimal ASN.1 DER encoder for zero-dependency self-signed X.509 v3 client certs ----

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(parts: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(parts));
}

function derSet(parts: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(parts));
}

function derInt(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start += 1;
  let trimmed = buf.subarray(start);
  if (trimmed[0]! & 0x80) trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  return derTag(0x02, trimmed);
}

function derOid(oid: number[]): Buffer {
  const out: number[] = [oid[0]! * 40 + oid[1]!];
  for (let i = 2; i < oid.length; i += 1) {
    const val = oid[i]!;
    if (val < 0x80) {
      out.push(val);
    } else {
      const tmp: number[] = [];
      let v = val;
      while (v > 0) {
        tmp.unshift(v & 0x7f);
        v >>= 7;
      }
      for (let j = 0; j < tmp.length - 1; j += 1) out.push(tmp[j]! | 0x80);
      out.push(tmp[tmp.length - 1]!);
    }
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derUtf8(s: string): Buffer {
  return derTag(0x0c, Buffer.from(s, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** Generates a 2048-bit RSA keypair and self-signed X.509 v3 client certificate in pure Node.js crypto. */
export function generateSelfSignedClientCert(commonName = 'NepTune Cloud'): {
  certPem: string;
  keyPem: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const sha256WithRsaOid = derSeq([derOid([1, 2, 840, 113549, 1, 1, 11]), derTag(0x05, Buffer.alloc(0))]);
  const cnAttr = derSeq([derOid([2, 5, 4, 3]), derUtf8(commonName)]);
  const name = derSeq([derSet([cnAttr])]);

  const serial = crypto.randomBytes(12);
  serial[0] = (serial[0]! & 0x7f) | 0x01; // positive non-zero serial

  const notBefore = new Date(Date.now() - 86_400_000);
  const notAfter = new Date(Date.now() + 20 * 365 * 86_400_000);
  const validity = derSeq([derUtcTime(notBefore), derUtcTime(notAfter)]);

  // X.509 v3 TBSCertificate
  const tbs = derSeq([
    derTag(0xa0, derInt(Buffer.from([0x02]))), // version v3
    derInt(serial),
    sha256WithRsaOid,
    name, // issuer
    validity,
    name, // subject
    spkiDer,
  ]);

  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq([tbs, sha256WithRsaOid, derBitString(signature)]);

  return {
    certPem: toPem('CERTIFICATE', certDer),
    keyPem,
  };
}

// ---- Minimal Protobuf wire helpers for Android TV Remote Protocol v2 ----

export function encodeVarint(value: number): Buffer {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

export function decodeVarint(buf: Buffer, offset = 0): { value: number; next: number } | null {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos]!;
    pos += 1;
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
    if (shift > 35) return null;
  }
  return null;
}

function pbVarint(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function pbBytes(fieldNumber: number, bytes: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function pbString(fieldNumber: number, s: string): Buffer {
  return pbBytes(fieldNumber, Buffer.from(s, 'utf8'));
}

export function frameMessage(payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint(payload.length), payload]);
}

/** Parses top-level protobuf fields into a map of fieldNumber -> { wireType, value } */
export function parseProtoFields(buf: Buffer): Array<{ field: number; wireType: number; varint?: number; bytes?: Buffer }> {
  const out: Array<{ field: number; wireType: number; varint?: number; bytes?: Buffer }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    if (!tag) break;
    pos = tag.next;
    const field = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      if (!v) break;
      pos = v.next;
      out.push({ field, wireType, varint: v.value });
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      if (!len || len.next + len.value > buf.length) break;
      const bytes = buf.subarray(len.next, len.next + len.value);
      pos = len.next + len.value;
      out.push({ field, wireType, bytes });
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      break;
    }
  }
  return out;
}

/** Buffered reader for varint-length-prefixed frames over a TLS socket. */
class LengthPrefixedReader {
  private buf = Buffer.alloc(0);
  private readonly queue: Buffer[] = [];
  private waiters: Array<{ resolve: (msg: Buffer) => void; reject: (err: Error) => void }> = [];
  private closedError: Error | null = null;

  constructor(socket: tls.TLSSocket) {
    socket.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new Error('Android TV socket closed')));
  }

  private drain(): void {
    while (this.buf.length > 0) {
      const len = decodeVarint(this.buf, 0);
      if (!len) return;
      if (this.buf.length < len.next + len.value) return;
      const msg = this.buf.subarray(len.next, len.next + len.value);
      this.buf = this.buf.subarray(len.next + len.value);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(msg);
      else this.queue.push(msg);
    }
  }

  private fail(err: Error): void {
    if (this.closedError) return;
    this.closedError = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  nextMessage(timeoutMs = 8_000): Promise<Buffer> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closedError) return Promise.reject(this.closedError);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== entry);
        reject(new Error('Timed out waiting for Android TV response'));
      }, timeoutMs);
      const entry = {
        resolve: (msg: Buffer) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.waiters.push(entry);
    });
  }
}

function extractRsaModulusAndExponent(certOrPem: string | Buffer): { modulus: Buffer; exponent: Buffer } {
  const x509 = new crypto.X509Certificate(certOrPem);
  const jwk = x509.publicKey.export({ format: 'jwk' }) as { n?: string; e?: string };
  if (!jwk.n || !jwk.e) {
    throw new Error('Certificate does not contain an RSA public key');
  }
  const stripLeadingZeros = (b: Buffer): Buffer => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i += 1;
    return b.subarray(i);
  };
  return {
    modulus: stripLeadingZeros(Buffer.from(jwk.n, 'base64url')),
    exponent: stripLeadingZeros(Buffer.from(jwk.e, 'base64url')),
  };
}

/** Computes the Android TV Remote v2 pairing SHA-256 secret from client cert, TV cert, and 6-char hex code. */
export function computePairingSecret(
  clientCertPem: string,
  serverCertDer: Buffer,
  hexCode: string
): { secret: Buffer; expectedCheckByte: number; actualCheckByte: number } {
  const clean = hexCode.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (clean.length !== 6) {
    throw new Error('Pairing code must be 6 hexadecimal characters (e.g. A1B2C3)');
  }
  const codeBytes = Buffer.from(clean, 'hex');
  const clientKey = extractRsaModulusAndExponent(clientCertPem);
  const serverKey = extractRsaModulusAndExponent(serverCertDer);

  const hash = crypto.createHash('sha256');
  hash.update(clientKey.modulus);
  hash.update(clientKey.exponent);
  hash.update(serverKey.modulus);
  hash.update(serverKey.exponent);
  hash.update(codeBytes.subarray(1)); // last 2 bytes (4 hex chars)
  const digest = hash.digest();

  return {
    secret: digest,
    expectedCheckByte: codeBytes[0]!,
    actualCheckByte: digest[0]!,
  };
}

// ---- Pairing message builders (port 6467) ----

function buildPairingRequest(serviceName = 'NepTune Cloud', clientName = 'NepTune'): Buffer {
  const req = Buffer.concat([pbString(1, serviceName), pbString(2, clientName)]);
  return Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbBytes(10, req)]);
}

function buildPairingOption(): Buffer {
  // input_encodings: [{ type = ENCODING_TYPE_HEXADECIMAL(3), symbol_length = 6 }], preferred_role = INPUT(1)
  const enc = Buffer.concat([pbVarint(1, 3), pbVarint(2, 6)]);
  const opt = Buffer.concat([pbBytes(1, enc), pbVarint(3, 1)]);
  return Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbBytes(20, opt)]);
}

function buildPairingConfig(): Buffer {
  const enc = Buffer.concat([pbVarint(1, 3), pbVarint(2, 6)]);
  const cfg = Buffer.concat([pbBytes(1, enc), pbVarint(2, 1)]);
  return Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbBytes(30, cfg)]);
}

function buildPairingSecretMsg(secret: Buffer): Buffer {
  const sec = pbBytes(1, secret);
  return Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbBytes(40, sec)]);
}

// ---- Remote message builders (port 6466) ----
// Matches official Android TV Remote Protocol v2 (androidtvremote2):
// PING=1, KEY=2, POWER=32, VOLUME=64, APP_LINK=512
const FEATURE_PING = 1 << 0;
const FEATURE_KEY = 1 << 1;
const FEATURE_POWER = 1 << 5;
const FEATURE_VOLUME = 1 << 6;
const FEATURE_APP_LINK = 1 << 9;
const REQUESTED_FEATURES =
  FEATURE_PING | FEATURE_KEY | FEATURE_POWER | FEATURE_VOLUME | FEATURE_APP_LINK; // 611

const KEYCODE_POWER = 26;
const KEYCODE_WAKEUP = 224;

function buildRemoteConfigure(activeFeatures: number): Buffer {
  const deviceInfo = Buffer.concat([
    pbVarint(3, 1),
    pbString(4, '1'),
    pbString(5, 'com.opentune.cloud'),
    pbString(6, '1.0.0'),
  ]);
  const cfg = Buffer.concat([pbVarint(1, activeFeatures), pbBytes(2, deviceInfo)]);
  return pbBytes(1, cfg);
}

function buildRemoteSetActive(activeFeatures: number): Buffer {
  return pbBytes(2, pbVarint(1, activeFeatures));
}

function buildRemotePingResponse(val: number): Buffer {
  return pbBytes(9, pbVarint(1, val));
}

export function buildRemoteKeyInject(keyCode: number, direction = 3): Buffer {
  // direction: 1 = START_LONG, 2 = END_LONG, 3 = SHORT
  return pbBytes(10, Buffer.concat([pbVarint(1, keyCode), pbVarint(2, direction)]));
}

export function buildRemoteAppLinkLaunch(appLink: string): Buffer {
  return pbBytes(90, pbString(1, appLink));
}

/** Fast TCP reachability probe on the TV's Android TV Remote v2 port (6466). */
export function probeAndroidTvPort(
  ip: string,
  port = ANDROID_TV_REMOTE_PORT,
  timeoutMs = 1_500
): Promise<boolean> {
  return new Promise((resolve) => {
    const clean = ip.trim();
    if (!clean) {
      resolve(false);
      return;
    }
    let settled = false;
    const socket = net.createConnection({ host: clean, port });
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** Holds an active TLS pairing session on TCP port 6467 while the TV displays the 6-hex-char code. */
export class AndroidTvPairingSession {
  private socket: tls.TLSSocket | null = null;
  private reader: LengthPrefixedReader | null = null;
  private serverCertDer: Buffer | null = null;
  public readonly certPem: string;
  public readonly keyPem: string;
  public readonly expiresAt: number;

  constructor(public readonly ip: string) {
    const generated = generateSelfSignedClientCert('NepTune Cloud');
    this.certPem = generated.certPem;
    this.keyPem = generated.keyPem;
    this.expiresAt = Date.now() + 120_000;
  }

  async start(): Promise<void> {
    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s = tls.connect(
        {
          host: this.ip,
          port: ANDROID_TV_PAIRING_PORT,
          cert: this.certPem,
          key: this.keyPem,
          rejectUnauthorized: false,
        },
        () => resolve(s)
      );
      s.setTimeout(8_000, () => {
        s.destroy();
        reject(new Error(`Could not reach Android TV pairing service at ${this.ip}:${ANDROID_TV_PAIRING_PORT}`));
      });
      s.once('error', reject);
    });

    this.socket = socket;
    const peer = socket.getPeerCertificate(true);
    if (!peer || !peer.raw || peer.raw.length === 0) {
      this.close();
      throw new Error('Android TV did not present a TLS certificate');
    }
    this.serverCertDer = Buffer.from(peer.raw);
    const reader = new LengthPrefixedReader(socket);
    this.reader = reader;

    // 1. Pairing Request -> Ack
    socket.write(frameMessage(buildPairingRequest()));
    const reqAck = parseProtoFields(await reader.nextMessage(6_000));
    if (reqAck.find((f) => f.field === 2)?.varint !== 200) {
      this.close();
      throw new Error('Android TV rejected pairing request');
    }

    // 2. Pairing Option -> Option
    socket.write(frameMessage(buildPairingOption()));
    const optAck = parseProtoFields(await reader.nextMessage(6_000));
    if (optAck.find((f) => f.field === 2)?.varint !== 200) {
      this.close();
      throw new Error('Android TV rejected pairing options');
    }

    // 3. Pairing Configuration -> Ack (TV now displays 6-character hex code on screen!)
    socket.write(frameMessage(buildPairingConfig()));
    const cfgAck = parseProtoFields(await reader.nextMessage(6_000));
    if (cfgAck.find((f) => f.field === 2)?.varint !== 200) {
      this.close();
      throw new Error('Android TV rejected pairing configuration');
    }

    // Keep open up to 2 minutes while user types the code shown on TV
    socket.setTimeout(120_000, () => this.close());
  }

  async confirm(hexCode: string): Promise<{ certPem: string; keyPem: string }> {
    if (!this.socket || !this.reader || !this.serverCertDer) {
      throw new Error('Pairing session is no longer active; start pairing again');
    }

    const { secret, expectedCheckByte, actualCheckByte } = computePairingSecret(
      this.certPem,
      this.serverCertDer,
      hexCode
    );
    if (expectedCheckByte !== actualCheckByte) {
      throw new Error('Wrong pairing code — check the 6 characters shown on your TV');
    }

    this.socket.write(frameMessage(buildPairingSecretMsg(secret)));
    const ack = parseProtoFields(await this.reader.nextMessage(8_000));
    const status = ack.find((f) => f.field === 2)?.varint;
    this.close();

    if (status !== 200) {
      throw new Error('Android TV did not accept the pairing code');
    }
    return { certPem: this.certPem, keyPem: this.keyPem };
  }

  close(): void {
    try {
      this.socket?.destroy();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.reader = null;
  }
}

/**
 * Connects to a paired Android TV on TLS port 6466, wakes it from standby if asleep,
 * and launches OpenTune TV via `appLink` (default `opentune://open`).
 */
export async function wakeAndLaunchAndroidTv(opts: {
  ip: string;
  certPem: string;
  keyPem: string;
  appLink?: string;
}): Promise<{ wokeFromStandby: boolean }> {
  const appLink = opts.appLink?.trim() || 'opentune://open';

  const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const s = tls.connect(
      {
        host: opts.ip,
        port: ANDROID_TV_REMOTE_PORT,
        cert: opts.certPem,
        key: opts.keyPem,
        rejectUnauthorized: false,
      },
      () => resolve(s)
    );
    s.setTimeout(8_000, () => {
      s.destroy();
      reject(new Error(`Could not connect to Android TV at ${opts.ip}:${ANDROID_TV_REMOTE_PORT}`));
    });
    s.once('error', reject);
  });

  const reader = new LengthPrefixedReader(socket);
  let wokeFromStandby = false;
  let configured = false;
  let activated = false;
  let activeFeatures = REQUESTED_FEATURES;
  let startedState: boolean | null = null;

  const processFrame = (raw: Buffer) => {
    const fields = parseProtoFields(raw);
    for (const f of fields) {
      if (f.field === 1 && !configured) {
        configured = true;
        const serverFeatures = f.bytes
          ? (parseProtoFields(f.bytes).find((p) => p.field === 1)?.varint ?? REQUESTED_FEATURES)
          : REQUESTED_FEATURES;
        const masked = REQUESTED_FEATURES & serverFeatures;
        activeFeatures = masked !== 0 ? masked : REQUESTED_FEATURES;
        socket.write(frameMessage(buildRemoteConfigure(activeFeatures)));
      } else if (f.field === 2 && !activated) {
        activated = true;
        socket.write(frameMessage(buildRemoteSetActive(activeFeatures)));
      } else if (f.field === 8 && f.bytes) {
        const pingFields = parseProtoFields(f.bytes);
        const v = pingFields.find((p) => p.field === 1)?.varint ?? 0;
        socket.write(frameMessage(buildRemotePingResponse(v)));
      } else if (f.field === 40 && f.bytes !== undefined) {
        // In proto3, bool started = false is omitted (0-byte message), started = true has field 1 = 1
        const startFields = parseProtoFields(f.bytes);
        startedState = (startFields.find((p) => p.field === 1)?.varint ?? 0) === 1;
      } else if (f.field === 3) {
        console.warn(`[tv-wake] Android TV ${opts.ip} returned remote_error during wake`);
      }
    }
  };

  const pumpUntil = async (maxWaitMs: number, stopWhen: () => boolean) => {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline && !stopWhen()) {
      const remaining = Math.max(50, deadline - Date.now());
      try {
        const raw = await reader.nextMessage(Math.min(remaining, 1_500));
        processFrame(raw);
      } catch {
        // Timeout waiting for next message — re-check condition / deadline
        if (socket.destroyed) break;
      }
    }
  };

  try {
    // 1. Complete TV-initiated handshake: remote_configure -> remote_set_active -> remote_start
    await pumpUntil(6_000, () => configured && activated && startedState !== null);

    console.info(
      `[tv-wake] Handshake with ${opts.ip}: configured=${configured} activated=${activated} features=${activeFeatures} started=${startedState}`
    );

    // 2. Wake TV from standby if asleep (KEYCODE_POWER is standard for Android TV Remote v2)
    if (startedState === false) {
      wokeFromStandby = true;
      socket.write(frameMessage(buildRemoteKeyInject(KEYCODE_POWER, 3)));
      await pumpUntil(3_500, () => startedState === true);

      // Belt-and-suspenders fallback: some TVs ignore KEYCODE_POWER in deep standby; try WAKEUP + HOME
      if (!startedState) {
        socket.write(frameMessage(buildRemoteKeyInject(KEYCODE_WAKEUP, 3)));
        await pumpUntil(1_500, () => startedState === true);
      }
      if (!startedState) {
        socket.write(frameMessage(buildRemoteKeyInject(3, 3))); // KEYCODE_HOME triggers HDMI-CEC One Touch Play on many TVs
        await pumpUntil(1_500, () => startedState === true);
      }
      // Give Android TV ActivityManager a brief moment after display wake before launching app link
      await pumpUntil(450, () => false);
    } else if (startedState === null) {
      // Unknown power state: KEYCODE_WAKEUP is safe (never turns off an already-awake TV)
      socket.write(frameMessage(buildRemoteKeyInject(KEYCODE_WAKEUP, 3)));
      await pumpUntil(1_000, () => startedState === true);
    }

    // 3. Launch OpenTune TV via deep link
    socket.write(frameMessage(buildRemoteAppLinkLaunch(appLink)));
    await pumpUntil(750, () => false);

    console.info(
      `[tv-wake] Sent launch (${appLink}) to ${opts.ip} (wokeFromStandby=${wokeFromStandby}, startedNow=${startedState})`
    );
    return { wokeFromStandby };
  } finally {
    socket.destroy();
  }
}
