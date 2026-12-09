import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../app.js';
import {
  buildRemoteAppLinkLaunch,
  buildRemoteKeyInject,
  computePairingSecret,
  decodeVarint,
  encodeVarint,
  frameMessage,
  generateSelfSignedClientCert,
  parseProtoFields,
} from '../modules/connect/androidTvRemote.js';
import { createTestServer, registerUser } from './helpers.js';

interface WsMessage {
  type: string;
  [key: string]: unknown;
}

class TestWsClient {
  private readonly queue: WsMessage[] = [];
  private readonly waiters: Array<(msg: WsMessage) => void> = [];

  constructor(public readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8')) as WsMessage;
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(msg);
      } else {
        this.queue.push(msg);
      }
    });
  }

  send(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  async nextOfType(type: string, timeoutMs = 4000): Promise<WsMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = this.queue.findIndex((m) => m.type === type);
      if (idx !== -1) {
        return this.queue.splice(idx, 1)[0]!;
      }
      const remaining = Math.max(10, deadline - Date.now());
      const msg = await new Promise<WsMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          const pos = this.waiters.indexOf(onMsg);
          if (pos !== -1) this.waiters.splice(pos, 1);
          reject(new Error(`Timed out waiting for WS message type '${type}'`));
        }, remaining);
        const onMsg = (m: WsMessage) => {
          clearTimeout(timer);
          resolve(m);
        };
        this.waiters.push(onMsg);
      });
      if (msg.type === type) return msg;
    }
    throw new Error(`Timed out waiting for WS message type '${type}'`);
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

async function openWs(url: string): Promise<TestWsClient> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
  return new TestWsClient(ws);
}

describe('Android TV Remote v2 protocol & Standby Wake-to-Play', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('generates a valid self-signed X.509 v3 RSA client cert and computes pairing secret', () => {
    const clientCert = generateSelfSignedClientCert('NepTune Cloud');
    const serverCert = generateSelfSignedClientCert('Living Room TV');

    const parsedClient = new crypto.X509Certificate(clientCert.certPem);
    const parsedServer = new crypto.X509Certificate(serverCert.certPem);
    expect(parsedClient.subject).toContain('CN=NepTune Cloud');
    expect(parsedClient.verify(parsedClient.publicKey)).toBe(true);

    // Pick arbitrary last 4 hex chars (nonce), derive valid check byte, then verify match
    const probe = computePairingSecret(clientCert.certPem, parsedServer.raw, '00ABCD');
    const validCheckHex = probe.actualCheckByte.toString(16).padStart(2, '0').toUpperCase();
    const valid = computePairingSecret(clientCert.certPem, parsedServer.raw, `${validCheckHex}ABCD`);
    expect(valid.expectedCheckByte).toBe(valid.actualCheckByte);
    expect(valid.secret.length).toBe(32);
  });

  it('encodes varint-framed protobuf wake key & app link messages accurately', () => {
    const v = encodeVarint(300);
    expect(decodeVarint(v)).toEqual({ value: 300, next: 2 });

    const keyMsg = buildRemoteKeyInject(224, 3);
    const framedKey = frameMessage(keyMsg);
    const len = decodeVarint(framedKey)!;
    const keyFields = parseProtoFields(framedKey.subarray(len.next, len.next + len.value));
    expect(keyFields[0]?.field).toBe(10);
    const innerKey = parseProtoFields(keyFields[0]!.bytes!);
    expect(innerKey.find((f) => f.field === 1)?.varint).toBe(224);
    expect(innerKey.find((f) => f.field === 2)?.varint).toBe(3);

    const launchMsg = buildRemoteAppLinkLaunch('opentune://open');
    const launchFields = parseProtoFields(launchMsg);
    expect(launchFields[0]?.field).toBe(90);
    const innerLaunch = parseProtoFields(launchFields[0]!.bytes!);
    expect(innerLaunch.find((f) => f.field === 1)?.bytes?.toString('utf8')).toBe('opentune://open');
  });

  it('lists offline registered TVs in presence, triggers wake, and delivers buffered transfer on TV connect', async () => {
    const wakeCalls: Array<{ ip: string; appLink?: string }> = [];
    const probeFn = vi.fn(async () => true);
    const wakeFn = vi.fn(async (opts: { ip: string; certPem: string; keyPem: string; appLink?: string }) => {
      wakeCalls.push({ ip: opts.ip, appLink: opts.appLink });
      return { wokeFromStandby: true };
    });

    ctx = await createTestServer({
      tvStoreOptions: { probeFn, wakeFn },
    });

    const phone = await registerUser(ctx, {
      username: 'jimmy',
      deviceId: 'dev-phone-1',
      deviceName: 'Pixel Phone',
      platform: 'android',
    });
    expect(phone.statusCode).toBe(201);

    // Log in a second device representing the Android TV
    const tvLogin = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        username: 'jimmy',
        password: 'SuperSecretPass123!',
        deviceId: 'dev-living-tv',
        deviceName: 'Living Room TV',
        platform: 'android-tv',
      },
    });
    expect(tvLogin.statusCode).toBe(200);
    const tvToken = tvLogin.json().accessToken as string;

    // TV registers its LAN IP
    const regRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/connect/tv/register',
      headers: { authorization: `Bearer ${tvToken}` },
      payload: {
        lanIp: '192.168.1.55',
        appLink: 'opentune://open',
      },
    });
    expect(regRes.statusCode).toBe(200);
    expect(regRes.json().tv).toMatchObject({
      deviceId: 'dev-living-tv',
      deviceName: 'Living Room TV',
      lanIp: '192.168.1.55',
      pairedForWake: false,
      serverCanWake: true,
    });

    // Save paired certificate credentials
    const creds = generateSelfSignedClientCert('NepTune Cloud');
    const saveCreds = await ctx.app.inject({
      method: 'PUT',
      url: '/v1/connect/tv/dev-living-tv/credentials',
      headers: { authorization: `Bearer ${phone.body.accessToken}` },
      payload: creds,
    });
    expect(saveCreds.statusCode).toBe(200);
    expect(saveCreds.json().tv.pairedForWake).toBe(true);

    // Verify wake-config returns credentials for authorized owner
    const cfgRes = await ctx.app.inject({
      method: 'GET',
      url: '/v1/connect/tv/dev-living-tv/wake-config',
      headers: { authorization: `Bearer ${phone.body.accessToken}` },
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().tv.certPem).toContain('BEGIN CERTIFICATE');

    // Start HTTP/WS listener
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (ctx.app.server.address() as AddressInfo).port;
    const baseWsUrl = `ws://127.0.0.1:${port}/v1/connect/ws`;

    // Phone connects while TV is offline (standby)
    const phoneWs = await openWs(`${baseWsUrl}?token=${encodeURIComponent(phone.body.accessToken)}`);
    try {
      await phoneWs.nextOfType('welcome');
      const presence = await phoneWs.nextOfType('presence.list');
      const devices = presence.devices as Array<Record<string, unknown>>;
      const standbyTv = devices.find((d) => d.deviceId === 'dev-living-tv');
      expect(standbyTv).toMatchObject({
        deviceId: 'dev-living-tv',
        deviceName: 'Living Room TV',
        platform: 'android-tv',
        online: false,
        wakeable: true,
        pairedForWake: true,
        serverCanWake: true,
      });

      // Phone transfers playback to offline Standby TV
      phoneWs.send({
        type: 'playback.transfer',
        to: 'dev-living-tv',
        id: 'wake-tx-1',
        queue: [{ id: 'song-42', title: 'Midnight City', artist: 'M83' }],
        index: 0,
        pos: 12.5,
        playing: true,
      });

      const ack = await phoneWs.nextOfType('playback.ack');
      expect(ack).toMatchObject({
        from: 'dev-living-tv',
        id: 'wake-tx-1',
        ok: true,
        reason: 'waking-tv',
      });
      expect(wakeCalls).toEqual([{ ip: '192.168.1.55', appLink: 'opentune://open' }]);

      // TV wakes up and connects to Connect WS — should receive buffered playback.transfer!
      const tvWs = await openWs(`${baseWsUrl}?token=${encodeURIComponent(tvToken)}`);
      try {
        await tvWs.nextOfType('welcome');
        const delivered = await tvWs.nextOfType('playback.transfer', 3000);
        expect(delivered).toMatchObject({
          type: 'playback.transfer',
          from: 'dev-phone-1',
          id: 'wake-tx-1',
          index: 0,
          pos: 12.5,
          playing: true,
        });
      } finally {
        tvWs.close();
      }
    } finally {
      phoneWs.close();
    }
  });
});
