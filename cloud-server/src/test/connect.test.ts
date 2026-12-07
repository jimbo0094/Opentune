import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../app.js';
import { createTestServer, registerUser } from './helpers.js';

interface WsMessage {
  type: string;
  [key: string]: unknown;
}

class TestWsClient {
  private readonly queue: WsMessage[] = [];
  private readonly waiters: Array<(msg: WsMessage) => void> = [];
  public closedCode: number | null = null;
  private readonly closePromise: Promise<number>;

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

    this.closePromise = new Promise<number>((resolve) => {
      ws.on('close', (code) => {
        this.closedCode = code;
        resolve(code);
      });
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

  waitForClose(timeoutMs = 4000): Promise<number> {
    return Promise.race([
      this.closePromise,
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs)
      ),
    ]);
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

describe('NepTune Connect (WebSocket Hub, TV Remote, Sync Push & Guest PIN)', () => {
  let ctx: AppContext | null = null;
  const openClients: TestWsClient[] = [];

  afterEach(async () => {
    for (const c of openClients.splice(0)) {
      c.close();
    }
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('connects phone and Android TV on the same account, relays commands/state, and pushes sync/vault events', async () => {
    ctx = await createTestServer();
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (ctx.app.server.address() as AddressInfo).port;
    const wsBase = `ws://127.0.0.1:${port}/v1/connect/ws`;

    // Register phone, then login Android TV on same account
    const phoneAuth = await registerUser(ctx, {
      username: 'jimmy',
      deviceId: 'phone-1',
      deviceName: 'Jimmy Phone',
      platform: 'android',
    });
    const tvLogin = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        username: 'jimmy',
        password: 'SuperSecretPass123!',
        deviceId: 'tv-1',
        deviceName: 'Living Room TV',
        platform: 'android-tv',
      },
    });
    const tvToken = tvLogin.json().accessToken as string;
    const phoneToken = phoneAuth.body.accessToken as string;

    const tvWs = await openWs(`${wsBase}?token=${encodeURIComponent(tvToken)}`);
    openClients.push(tvWs);
    expect((await tvWs.nextOfType('welcome')).deviceId).toBe('tv-1');

    const phoneWs = await openWs(`${wsBase}?token=${encodeURIComponent(phoneToken)}`);
    openClients.push(phoneWs);
    expect((await phoneWs.nextOfType('welcome')).deviceId).toBe('phone-1');

    const presence = await phoneWs.nextOfType('presence.list');
    const devices = presence.devices as Array<{ deviceId: string }>;
    expect(devices.map((d) => d.deviceId).sort()).toEqual(['phone-1', 'tv-1']);

    // TV publishes playback state -> Phone receives it
    tvWs.send({
      type: 'playback.state',
      track: { id: 'abc12345678', title: 'Starlight', artist: 'Muse' },
      playing: true,
      pos: 42.5,
      volume: 70,
    });
    const stateMsg = await phoneWs.nextOfType('playback.state');
    expect(stateMsg.from).toBe('tv-1');
    expect((stateMsg.track as { title: string }).title).toBe('Starlight');
    expect(stateMsg.volume).toBe(70);

    // Phone controls TV volume and sends D-pad key -> TV receives & acks
    phoneWs.send({
      type: 'playback.command',
      to: 'tv-1',
      id: 'cmd-1',
      action: 'volume',
      value: 55,
    });
    const cmdOnTv = await tvWs.nextOfType('playback.command');
    expect(cmdOnTv.from).toBe('phone-1');
    expect(cmdOnTv.action).toBe('volume');
    expect(cmdOnTv.value).toBe(55);

    tvWs.send({ type: 'playback.ack', to: 'phone-1', id: 'cmd-1', ok: true });
    const ackOnPhone = await phoneWs.nextOfType('playback.ack');
    expect(ackOnPhone.ok).toBe(true);

    // Phone pushes a sync update and vault update -> TV receives real-time invalidations
    await ctx.app.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {
        settings: [{ section: 'theme', payload: { mode: 'dark' }, updatedAt: Date.now() }],
      },
    });
    const syncInvalid = await tvWs.nextOfType('sync.invalidate');
    expect(syncInvalid.scopes).toEqual(['settings']);
    expect(syncInvalid.originDeviceId).toBe('phone-1');

    await ctx.app.inject({
      method: 'PUT',
      url: '/v1/vault/spotify',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: { ciphertext: 'ZW5jcnlwdGVk', iv: 'MTIzNDU2Nzg5MDEy', tag: 'MTIzNDU2Nzg5MDEyMzQ1Ng==' },
    });
    const vaultUpdated = await tvWs.nextOfType('vault.updated');
    expect(vaultUpdated.slot).toBe('spotify');
    expect(vaultUpdated.version).toBe(1);
  });

  it('allows living-room guests to control Android TV via 6-digit PIN with strict isolation & revocation', async () => {
    ctx = await createTestServer();
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (ctx.app.server.address() as AddressInfo).port;
    const wsBase = `ws://127.0.0.1:${port}/v1/connect/ws`;

    const tvAuth = await registerUser(ctx, {
      username: 'jimmy',
      deviceId: 'tv-living',
      deviceName: 'Living Room TV',
      platform: 'android-tv',
    });
    const tvToken = tvAuth.body.accessToken as string;

    const tvWs = await openWs(`${wsBase}?token=${encodeURIComponent(tvToken)}`);
    openClients.push(tvWs);
    await tvWs.nextOfType('welcome');

    // TV sets current playback state
    tvWs.send({
      type: 'playback.state',
      track: { id: 'vid12345678', title: 'Midnight City', artist: 'M83' },
      playing: true,
      volume: 60,
    });

    // TV creates 6-digit guest PIN
    const pinRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/connect/guest-pin',
      headers: { authorization: `Bearer ${tvToken}` },
      payload: {},
    });
    expect(pinRes.statusCode).toBe(201);
    const { id: pinId, formattedPin } = pinRes.json();
    expect(formattedPin).toMatch(/^\d{3}-\d{3}$/);

    // Guest joins without an account using the formatted PIN
    const joinRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/connect/guest-join',
      payload: { pin: formattedPin, guestName: 'Alex iPhone' },
    });
    expect(joinRes.statusCode).toBe(200);
    const { guestToken, hostDeviceId } = joinRes.json();
    expect(hostDeviceId).toBe('tv-living');

    // TV gets notified that guest joined
    const joinedNotif = await tvWs.nextOfType('guest.joined');
    expect((joinedNotif.guest as { guestName: string }).guestName).toBe('Alex iPhone');

    // Guest connects using first-frame auth (no token in URL!)
    const guestWs = await openWs(wsBase);
    openClients.push(guestWs);
    guestWs.send({ type: 'auth', token: guestToken });

    const guestWelcome = await guestWs.nextOfType('welcome');
    expect(guestWelcome.role).toBe('guest');
    expect(guestWelcome.hostDeviceId).toBe('tv-living');

    // Guest immediately receives cached TV playback state
    const cachedState = await guestWs.nextOfType('playback.state');
    expect((cachedState.track as { title: string }).title).toBe('Midnight City');

    // Guest sends playback command & TV remote input -> TV receives them
    guestWs.send({
      type: 'playback.command',
      to: 'tv-living',
      id: 'g-cmd-1',
      action: 'pause',
    });
    const cmd = await tvWs.nextOfType('playback.command');
    expect(cmd.action).toBe('pause');
    expect(cmd.fromGuestName).toBe('Alex iPhone');

    guestWs.send({ type: 'remote.input', to: 'tv-living', key: 'DOWN' });
    const dpad = await tvWs.nextOfType('remote.input');
    expect(dpad.key).toBe('DOWN');

    // Guest CANNOT target another device or transfer playback
    guestWs.send({
      type: 'playback.command',
      to: 'other-phone',
      id: 'g-bad-1',
      action: 'play',
    });
    const targetErr = await guestWs.nextOfType('error');
    expect(targetErr.code).toBe('GUEST_TARGET_FORBIDDEN');

    guestWs.send({
      type: 'playback.transfer',
      to: 'tv-living',
      id: 'g-bad-2',
      playing: true,
    });
    const actionErr = await guestWs.nextOfType('error');
    expect(actionErr.code).toBe('GUEST_ACTION_FORBIDDEN');

    // TV revokes PIN -> Guest socket is forcibly disconnected with 4003
    const revokeRes = await ctx.app.inject({
      method: 'DELETE',
      url: `/v1/connect/guests/${pinId}`,
      headers: { authorization: `Bearer ${tvToken}` },
    });
    expect(revokeRes.statusCode).toBe(204);

    const closeCode = await guestWs.waitForClose();
    expect(closeCode).toBe(4003);
  });
});
