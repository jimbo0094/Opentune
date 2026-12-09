import type { WebSocket } from 'ws';
import type {
  AccessTokenPayload,
  GuestTokenPayload,
  PlatformType,
} from '../../lib/crypto.js';
import type { RealtimeNotifier } from '../../lib/realtime.js';
import {
  connectClientMessageSchema,
  type PlaybackStateMessage,
} from './schemas.js';
import type { RegisteredTvRecord, RegisteredTvStore } from './tvStore.js';

interface AccountPeer {
  kind: 'account';
  socket: WebSocket;
  userId: string;
  sessionId: string;
  deviceId: string;
  deviceName: string;
  platform: PlatformType;
  capabilities: string[];
  active: boolean;
  connectedAt: number;
  lastSeenAt: number;
  lastState: Omit<PlaybackStateMessage, 'type'> | null;
}

interface GuestPeer {
  kind: 'guest';
  socket: WebSocket;
  guestSessionId: string;
  pinId?: string;
  hostUserId: string;
  hostDeviceId: string;
  guestName: string;
  connectedAt: number;
  lastSeenAt: number;
}

interface PendingWakeFrame {
  payload: Record<string, unknown>;
  fromDeviceId: string;
  expiresAt: number;
}

type ConnectedPeer = AccountPeer | GuestPeer;

const PENDING_WAKE_TTL_MS = 35_000;
const AUTO_WAKE_COOLDOWN_MS = 5_000;
const WAKE_DELIVERY_DELAY_MS = 350;

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

export class ConnectHub implements RealtimeNotifier {
  private readonly accountRooms = new Map<string, Map<string, AccountPeer>>();
  private readonly guestPeers = new Map<string, GuestPeer>();
  private readonly pendingWakeFrames = new Map<string, PendingWakeFrame>();
  private readonly lastAutoWakeAt = new Map<string, number>();
  private readonly wakeDeliveryTimers = new Set<NodeJS.Timeout>();
  private readonly heartbeatTimer: NodeJS.Timeout;
  private tvStore: RegisteredTvStore | null;

  constructor(
    private readonly isGuestActive: (guestSessionId: string) => boolean,
    tvStore?: RegisteredTvStore
  ) {
    this.tvStore = tvStore ?? null;
    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeat();
    }, 25_000);
    this.heartbeatTimer.unref();
  }

  setTvStore(tvStore: RegisteredTvStore): void {
    this.tvStore = tvStore;
  }

  private runHeartbeat(): void {
    const now = Date.now();
    const staleThreshold = 75_000;

    for (const [, room] of this.accountRooms) {
      for (const [, peer] of room) {
        if (now - peer.lastSeenAt > staleThreshold) {
          peer.socket.terminate();
        } else if (peer.socket.readyState === peer.socket.OPEN) {
          peer.socket.ping();
        }
      }
    }

    for (const [gsid, guest] of this.guestPeers) {
      if (!this.isGuestActive(gsid)) {
        guest.socket.close(4003, 'Guest session expired or revoked');
        this.guestPeers.delete(gsid);
      } else if (now - guest.lastSeenAt > staleThreshold) {
        guest.socket.terminate();
      } else if (guest.socket.readyState === guest.socket.OPEN) {
        guest.socket.ping();
      }
    }

    for (const [key, pending] of this.pendingWakeFrames) {
      if (now > pending.expiresAt) {
        this.pendingWakeFrames.delete(key);
      }
    }
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    for (const timer of this.wakeDeliveryTimers) {
      clearTimeout(timer);
    }
    this.wakeDeliveryTimers.clear();
    this.pendingWakeFrames.clear();
    this.lastAutoWakeAt.clear();
    for (const [, room] of this.accountRooms) {
      for (const [, peer] of room) {
        peer.socket.close(1001, 'Server shutting down');
      }
    }
    this.accountRooms.clear();
    for (const [, guest] of this.guestPeers) {
      guest.socket.close(1001, 'Server shutting down');
    }
    this.guestPeers.clear();
  }

  attachAccountPeer(
    socket: WebSocket,
    claims: AccessTokenPayload,
    capabilities: string[] = ['playback', 'queue', 'volume']
  ): AccountPeer {
    let room = this.accountRooms.get(claims.sub);
    if (!room) {
      room = new Map();
      this.accountRooms.set(claims.sub, room);
    }

    const previous = room.get(claims.did);
    if (previous && previous.socket !== socket) {
      previous.socket.close(4009, 'Superseded by newer connection from same device');
    }

    const now = Date.now();
    const peer: AccountPeer = {
      kind: 'account',
      socket,
      userId: claims.sub,
      sessionId: claims.sid,
      deviceId: claims.did,
      deviceName: claims.dname,
      platform: claims.plat,
      capabilities,
      active: false,
      connectedAt: now,
      lastSeenAt: now,
      lastState: previous?.lastState ?? null,
    };

    room.set(claims.did, peer);
    this.bindSocketEvents(peer);

    // Send welcome + full device presence list + cached playback states
    sendJson(socket, {
      type: 'welcome',
      role: 'account',
      deviceId: peer.deviceId,
      serverTime: now,
    });
    this.sendPresenceList(peer);

    for (const other of room.values()) {
      if (other.deviceId !== peer.deviceId && other.lastState) {
        sendJson(socket, {
          type: 'playback.state',
          from: other.deviceId,
          serverTime: now,
          ...other.lastState,
        });
      }
    }

    this.broadcastPresence(claims.sub);

    // Deliver any buffered Wake-to-Play transfer/command once the TV finishes welcome handling
    const wakeKey = `${claims.sub}:${claims.did}`;
    const pending = this.pendingWakeFrames.get(wakeKey);
    if (pending) {
      this.pendingWakeFrames.delete(wakeKey);
      if (now <= pending.expiresAt) {
        const timer = setTimeout(() => {
          this.wakeDeliveryTimers.delete(timer);
          if (peer.socket.readyState === peer.socket.OPEN) {
            sendJson(peer.socket, {
              ...pending.payload,
              serverTime: Date.now(),
            });
          }
        }, WAKE_DELIVERY_DELAY_MS);
        timer.unref();
        this.wakeDeliveryTimers.add(timer);
      }
    }

    return peer;
  }

  attachGuestPeer(socket: WebSocket, claims: GuestTokenPayload, pinId?: string): GuestPeer {
    const previous = this.guestPeers.get(claims.gsid);
    if (previous && previous.socket !== socket) {
      previous.socket.close(4009, 'Superseded by newer connection');
    }

    const now = Date.now();
    const peer: GuestPeer = {
      kind: 'guest',
      socket,
      guestSessionId: claims.gsid,
      pinId,
      hostUserId: claims.hostUid,
      hostDeviceId: claims.hostDid,
      guestName: claims.gname,
      connectedAt: now,
      lastSeenAt: now,
    };

    this.guestPeers.set(claims.gsid, peer);
    this.bindSocketEvents(peer);

    sendJson(socket, {
      type: 'welcome',
      role: 'guest',
      guestSessionId: peer.guestSessionId,
      hostDeviceId: peer.hostDeviceId,
      serverTime: now,
    });

    const hostPeer = this.accountRooms.get(peer.hostUserId)?.get(peer.hostDeviceId);
    sendJson(socket, {
      type: 'presence.list',
      devices: hostPeer
        ? [this.serializeDevice(hostPeer)]
        : [
            {
              deviceId: peer.hostDeviceId,
              deviceName: 'Host Device',
              platform: 'android-tv',
              online: false,
              active: false,
              capabilities: [],
            },
          ],
      serverTime: now,
    });

    if (hostPeer?.lastState) {
      sendJson(socket, {
        type: 'playback.state',
        from: hostPeer.deviceId,
        serverTime: now,
        ...hostPeer.lastState,
      });
    }

    return peer;
  }

  private bindSocketEvents(peer: ConnectedPeer): void {
    peer.socket.on('pong', () => {
      peer.lastSeenAt = Date.now();
    });

    peer.socket.on('message', (raw) => {
      peer.lastSeenAt = Date.now();
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(peer.socket, { type: 'error', code: 'INVALID_JSON', message: 'Invalid JSON frame' });
        return;
      }

      const parsed = connectClientMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        sendJson(peer.socket, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Unsupported or malformed message',
        });
        return;
      }

      this.handleMessage(peer, parsed.data);
    });

    peer.socket.on('close', () => {
      if (peer.kind === 'account') {
        const room = this.accountRooms.get(peer.userId);
        if (room && room.get(peer.deviceId) === peer) {
          room.delete(peer.deviceId);
          if (room.size === 0) {
            this.accountRooms.delete(peer.userId);
          } else {
            this.broadcastPresence(peer.userId);
          }
          // Inform guests watching this host device that host went offline
          this.notifyHostGuests(peer.userId, peer.deviceId, {
            type: 'presence.list',
            devices: [],
            serverTime: Date.now(),
          });
        }
      } else {
        if (this.guestPeers.get(peer.guestSessionId) === peer) {
          this.guestPeers.delete(peer.guestSessionId);
        }
      }
    });
  }

  private handleMessage(peer: ConnectedPeer, msg: ReturnType<typeof connectClientMessageSchema.parse>): void {
    const now = Date.now();

    if (msg.type === 'ping') {
      sendJson(peer.socket, { type: 'pong', c: msg.c, serverTime: now });
      return;
    }

    if (msg.type === 'auth') {
      // Already authenticated
      return;
    }

    // --- Guest Peer Handling (strictly isolated to hostDeviceId) ---
    if (peer.kind === 'guest') {
      if (!this.isGuestActive(peer.guestSessionId)) {
        peer.socket.close(4003, 'Guest session expired or revoked');
        return;
      }

      if (msg.type === 'playback.command' || msg.type === 'remote.input') {
        if (msg.to !== peer.hostDeviceId) {
          sendJson(peer.socket, {
            type: 'error',
            code: 'GUEST_TARGET_FORBIDDEN',
            message: 'Guest may only control the paired host device',
          });
          return;
        }
        const host = this.accountRooms.get(peer.hostUserId)?.get(peer.hostDeviceId);
        if (!host) {
          sendJson(peer.socket, {
            type: 'error',
            code: 'HOST_OFFLINE',
            message: 'Paired host device is currently offline',
          });
          return;
        }
        sendJson(host.socket, {
          ...msg,
          from: `guest:${peer.guestSessionId}`,
          fromGuestName: peer.guestName,
          serverTime: now,
        });
        return;
      }

      sendJson(peer.socket, {
        type: 'error',
        code: 'GUEST_ACTION_FORBIDDEN',
        message: `Action '${msg.type}' is not permitted for guest sessions`,
      });
      return;
    }

    // --- Account Peer Handling ---
    const room = this.accountRooms.get(peer.userId);
    if (!room) return;

    switch (msg.type) {
      case 'presence.update': {
        if (msg.deviceName) peer.deviceName = msg.deviceName;
        if (msg.active !== undefined) peer.active = msg.active;
        if (msg.capabilities) peer.capabilities = msg.capabilities;
        this.broadcastPresence(peer.userId);
        break;
      }

      case 'playback.state': {
        const { type: _t, ...stateBody } = msg;
        peer.lastState = stateBody;
        if (msg.playing !== undefined) {
          peer.active = msg.playing;
        }
        const outbound = {
          type: 'playback.state',
          from: peer.deviceId,
          serverTime: now,
          ...stateBody,
        };
        for (const other of room.values()) {
          if (other.deviceId !== peer.deviceId) {
            sendJson(other.socket, outbound);
          }
        }
        this.notifyHostGuests(peer.userId, peer.deviceId, outbound);
        break;
      }

      case 'playback.command':
      case 'playback.transfer':
      case 'remote.input': {
        const target = room.get(msg.to);
        if (!target) {
          const registeredTv =
            msg.type !== 'remote.input' ? this.tvStore?.getForUser(peer.userId, msg.to) : null;
          if (registeredTv) {
            const wakeKey = `${peer.userId}:${msg.to}`;
            this.pendingWakeFrames.set(wakeKey, {
              payload: {
                ...msg,
                from: peer.deviceId,
                serverTime: now,
              },
              fromDeviceId: peer.deviceId,
              expiresAt: now + PENDING_WAKE_TTL_MS,
            });
            if (registeredTv.serverCanWake && registeredTv.pairedForWake) {
              const lastWake = this.lastAutoWakeAt.get(wakeKey) ?? 0;
              if (now - lastWake > AUTO_WAKE_COOLDOWN_MS) {
                this.lastAutoWakeAt.set(wakeKey, now);
                void this.tvStore!.wakeTv(peer.userId, msg.to).catch(() => {});
              }
            }
            sendJson(peer.socket, {
              type: 'playback.ack',
              from: msg.to,
              to: peer.deviceId,
              id: 'id' in msg ? msg.id : undefined,
              ok: true,
              reason: 'waking-tv',
              serverTime: now,
            });
            return;
          }

          sendJson(peer.socket, {
            type: 'playback.ack',
            from: msg.to,
            to: peer.deviceId,
            id: 'id' in msg ? msg.id : undefined,
            ok: false,
            reason: 'device-offline',
            serverTime: now,
          });
          return;
        }
        sendJson(target.socket, {
          ...msg,
          from: peer.deviceId,
          serverTime: now,
        });
        break;
      }

      case 'playback.ack': {
        if (msg.to.startsWith('guest:')) {
          const gsid = msg.to.slice('guest:'.length);
          const guest = this.guestPeers.get(gsid);
          if (guest && guest.hostUserId === peer.userId && guest.hostDeviceId === peer.deviceId) {
            sendJson(guest.socket, {
              ...msg,
              from: peer.deviceId,
              serverTime: now,
            });
          }
          return;
        }
        const target = room.get(msg.to);
        if (target) {
          sendJson(target.socket, {
            ...msg,
            from: peer.deviceId,
            serverTime: now,
          });
        }
        break;
      }
    }
  }

  private serializeDevice(peer: AccountPeer, tv?: RegisteredTvRecord) {
    return {
      deviceId: peer.deviceId,
      deviceName: peer.deviceName,
      platform: peer.platform,
      capabilities: peer.capabilities,
      active: peer.active,
      online: true,
      connectedAt: peer.connectedAt,
      ...(tv
        ? {
            wakeable: true,
            lanIp: tv.lanIp,
            pairedForWake: tv.pairedForWake,
            serverCanWake: tv.serverCanWake,
          }
        : {}),
    };
  }

  private buildPresenceDevices(userId: string) {
    const room = this.accountRooms.get(userId);
    const registered = this.tvStore ? this.tvStore.listForUser(userId) : [];
    const tvById = new Map(registered.map((tv) => [tv.deviceId, tv]));

    const devices: Array<Record<string, unknown>> = [];
    const onlineIds = new Set<string>();

    if (room) {
      for (const peer of room.values()) {
        onlineIds.add(peer.deviceId);
        devices.push(this.serializeDevice(peer, tvById.get(peer.deviceId)));
      }
    }

    for (const tv of registered) {
      if (onlineIds.has(tv.deviceId)) continue;
      devices.push({
        deviceId: tv.deviceId,
        deviceName: tv.deviceName,
        platform: 'android-tv',
        capabilities: ['playback', 'queue', 'volume', 'tv_dpad'],
        active: false,
        online: false,
        wakeable: true,
        lanIp: tv.lanIp,
        pairedForWake: tv.pairedForWake,
        serverCanWake: tv.serverCanWake,
      });
    }

    return devices;
  }

  private sendPresenceList(peer: AccountPeer): void {
    sendJson(peer.socket, {
      type: 'presence.list',
      devices: this.buildPresenceDevices(peer.userId),
      serverTime: Date.now(),
    });
  }

  broadcastPresence(userId: string): void {
    const room = this.accountRooms.get(userId);
    if (!room) return;
    const devices = this.buildPresenceDevices(userId);
    const msg = {
      type: 'presence.list',
      devices,
      serverTime: Date.now(),
    };
    for (const peer of room.values()) {
      sendJson(peer.socket, msg);
    }
  }

  private notifyHostGuests(hostUserId: string, hostDeviceId: string, payload: unknown): void {
    for (const guest of this.guestPeers.values()) {
      if (guest.hostUserId === hostUserId && guest.hostDeviceId === hostDeviceId) {
        sendJson(guest.socket, payload);
      }
    }
  }

  // --- RealtimeNotifier implementation ---

  notifySync(
    userId: string,
    originDeviceId: string | undefined,
    payload: { scopes: string[]; latestSeq: number }
  ): void {
    const room = this.accountRooms.get(userId);
    if (!room) return;
    const msg = {
      type: 'sync.invalidate',
      scopes: payload.scopes,
      latestSeq: payload.latestSeq,
      originDeviceId: originDeviceId ?? null,
      serverTime: Date.now(),
    };
    for (const peer of room.values()) {
      if (peer.deviceId !== originDeviceId) {
        sendJson(peer.socket, msg);
      }
    }
  }

  notifyVault(
    userId: string,
    originDeviceId: string | undefined,
    payload: { slot: string; version: number; deleted?: boolean }
  ): void {
    const room = this.accountRooms.get(userId);
    if (!room) return;
    const msg = {
      type: 'vault.updated',
      slot: payload.slot,
      version: payload.version,
      deleted: Boolean(payload.deleted),
      originDeviceId: originDeviceId ?? null,
      serverTime: Date.now(),
    };
    for (const peer of room.values()) {
      if (peer.deviceId !== originDeviceId) {
        sendJson(peer.socket, msg);
      }
    }
  }

  notifyGuestJoined(
    hostUserId: string,
    hostDeviceId: string,
    guest: { id: string; guestName: string; expiresAt: number }
  ): void {
    const host = this.accountRooms.get(hostUserId)?.get(hostDeviceId);
    if (host) {
      sendJson(host.socket, {
        type: 'guest.joined',
        guest,
        serverTime: Date.now(),
      });
    }
  }

  disconnectGuestSession(guestSessionId: string, reason = 'Revoked'): void {
    const guest = this.guestPeers.get(guestSessionId);
    if (guest) {
      guest.socket.close(4003, reason);
      this.guestPeers.delete(guestSessionId);
    }
  }

  disconnectGuestPin(pinId: string, reason = 'PIN revoked'): void {
    for (const [gsid, guest] of this.guestPeers.entries()) {
      if (guest.pinId === pinId || !this.isGuestActive(gsid)) {
        guest.socket.close(4003, reason);
        this.guestPeers.delete(gsid);
      }
    }
  }
}
