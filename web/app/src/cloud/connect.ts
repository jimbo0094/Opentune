import { create } from 'zustand';
import { toast } from '@/components/toastStore';
import { webPlayer } from '@/connect/connect';
import type { CTrack } from '@/connect/messages';
import { usePlayer } from '@/state/player';
import { cloudApi } from './api';
import { isCloudAuthenticated, useCloud } from './store';
import { useCloudSync } from './sync';
import type { CloudConnectDevice, CloudConnectTrack, CloudPlaybackState } from './types';

export type CloudRemoteKey =
  | 'UP'
  | 'DOWN'
  | 'LEFT'
  | 'RIGHT'
  | 'OK'
  | 'BACK'
  | 'HOME'
  | 'PLAY_PAUSE'
  | 'NEXT'
  | 'PREVIOUS'
  | 'FORWARD'
  | 'REWIND'
  | 'VOLUME_UP'
  | 'VOLUME_DOWN'
  | 'MUTE';

export type CloudCommandAction =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'next'
  | 'previous'
  | 'seek'
  | 'volume'
  | 'mute'
  | 'shuffle'
  | 'repeat'
  | 'playTrack'
  | 'addToQueue'
  | 'jump'
  | 'remove'
  | 'move'
  | 'clearQueue';

export interface GuestSessionState {
  guestSessionId: string;
  guestToken: string;
  hostDeviceId: string;
  hostDeviceName: string;
  serverUrl: string;
  expiresAt: number;
}

export interface CloudConnectState {
  status: 'disconnected' | 'connecting' | 'connected';
  mode: 'none' | 'account' | 'guest';
  myDeviceId: string | null;
  devices: CloudConnectDevice[];
  selectedDeviceId: string | null;
  guestSession: GuestSessionState | null;
  error: string | null;

  selectDevice: (deviceId: string | null) => void;
  sendCommand: (
    toDeviceId: string,
    action: CloudCommandAction,
    extra?: { pos?: number; value?: number | boolean | string; track?: CloudConnectTrack; mode?: 'off' | 'all' | 'one' },
  ) => void;
  transferToDevice: (toDeviceId: string) => void;
  sendRemoteInput: (toDeviceId: string, input: { key?: CloudRemoteKey; text?: string }) => void;
  joinTvWithPin: (pin: string, guestName?: string, serverUrlOverride?: string) => Promise<void>;
  leaveGuestSession: () => void;
}

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let stateBroadcastTimer: ReturnType<typeof setInterval> | undefined;
let intentionalClose = false;
let reconnectAttempt = 0;

function wsUrlFor(httpBase: string): string {
  const url = new URL(httpBase);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/connect/ws`;
  return url.toString();
}

function sendFrame(payload: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function toCloudTrack(t: CTrack): CloudConnectTrack {
  const parts = t.length?.split(':').map(Number) ?? [];
  const length = parts.length && parts.every(Number.isFinite) ? parts.reduce((a, b) => a * 60 + b, 0) : undefined;
  return {
    id: t.id,
    title: t.title,
    ...(t.artist ? { artist: t.artist } : {}),
    ...(t.thumb ? { thumb: t.thumb } : {}),
    ...(length !== undefined ? { length } : {}),
    ...(t.album ? { album: t.album } : {}),
  };
}

function toCTrack(t: CloudConnectTrack): CTrack {
  const mins = t.length ? Math.floor(t.length / 60) : null;
  const secs = t.length ? Math.floor(t.length % 60) : null;
  return {
    id: t.id,
    title: t.title,
    ...(t.artist ? { artist: t.artist } : {}),
    ...(t.thumb ? { thumb: t.thumb } : {}),
    ...(mins !== null && secs !== null ? { length: `${mins}:${String(secs).padStart(2, '0')}` } : {}),
    ...(t.album ? { album: t.album } : {}),
  };
}

function publishLocalPlaybackState(): void {
  if (useCloudConnect.getState().mode !== 'account') return;
  const snap = webPlayer.snapshot();
  if (!snap) return;
  sendFrame({
    type: 'playback.state',
    track: snap.track ? toCloudTrack(snap.track) : null,
    private: snap.private,
    playing: snap.playing,
    wants: snap.wants,
    pos: snap.pos / 1000,
    queue: snap.queue.slice(0, 100).map(toCloudTrack),
    volume: Math.round(snap.volume * 100),
    shuffle: snap.shuffle,
    repeat: snap.repeat,
    ...(snap.quality ? { quality: snap.quality } : {}),
  });
}

function handleIncomingCommand(msg: Record<string, unknown>): void {
  const from = typeof msg.from === 'string' ? msg.from : '';
  const id = typeof msg.id === 'string' ? msg.id : '';
  const action = msg.action as CloudCommandAction;
  let ok = true;

  try {
    switch (action) {
      case 'play':
        webPlayer.play();
        break;
      case 'pause':
        webPlayer.pause();
        break;
      case 'toggle':
        usePlayer.getState().togglePlay();
        break;
      case 'next':
        webPlayer.next();
        break;
      case 'previous':
        webPlayer.previous();
        break;
      case 'seek':
        if (typeof msg.pos === 'number') webPlayer.seekTo(msg.pos * 1000);
        break;
      case 'volume':
        if (typeof msg.value === 'number') {
          webPlayer.setVolume(msg.value > 1 ? Math.min(1, msg.value / 100) : Math.max(0, msg.value));
        }
        break;
      case 'mute':
        usePlayer.getState().toggleMute();
        break;
      case 'shuffle':
        webPlayer.setShuffle(typeof msg.value === 'boolean' ? msg.value : !usePlayer.getState().shuffle);
        break;
      case 'repeat':
        if (msg.mode === 'off' || msg.mode === 'all' || msg.mode === 'one') webPlayer.setRepeat(msg.mode);
        break;
      case 'playTrack':
        if (msg.track && typeof msg.track === 'object') webPlayer.playTrack(toCTrack(msg.track as CloudConnectTrack));
        break;
      case 'addToQueue':
        if (msg.track && typeof msg.track === 'object') webPlayer.addToQueue([toCTrack(msg.track as CloudConnectTrack)]);
        else if (Array.isArray(msg.tracks)) webPlayer.addToQueue((msg.tracks as CloudConnectTrack[]).map(toCTrack));
        break;
      case 'clearQueue':
        usePlayer.getState().clearUpNext();
        break;
      default:
        ok = false;
    }
  } catch {
    ok = false;
  }

  if (from && id) {
    sendFrame({ type: 'playback.ack', to: from, id, ok });
  }
  setTimeout(publishLocalPlaybackState, 250);
}

function handleIncomingTransfer(msg: Record<string, unknown>): void {
  const from = typeof msg.from === 'string' ? msg.from : '';
  const id = typeof msg.id === 'string' ? msg.id : '';
  const queue = Array.isArray(msg.queue) ? (msg.queue as CloudConnectTrack[]).map(toCTrack) : [];
  const index = typeof msg.index === 'number' ? msg.index : 0;
  const posMs = typeof msg.pos === 'number' ? msg.pos * 1000 : 0;
  const playing = msg.playing !== false;
  const ok = queue.length > 0 && webPlayer.load(queue, index, posMs, playing);
  if (from && id) sendFrame({ type: 'playback.ack', to: from, id, ok });
  setTimeout(publishLocalPlaybackState, 300);
}

function disconnectSocket(markIntentional = true): void {
  intentionalClose = markIntentional;
  clearTimeout(reconnectTimer);
  clearInterval(stateBroadcastTimer);
  if (ws) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    ws = null;
  }
  useCloudConnect.setState({ status: 'disconnected' });
}

function connectSocket(): void {
  const guest = useCloudConnect.getState().guestSession;
  const cloud = useCloud.getState();

  const serverUrl = guest?.serverUrl ?? cloud.serverUrl;
  const token = guest?.guestToken ?? cloud.accessToken;
  const mode: 'account' | 'guest' | 'none' = guest ? 'guest' : isCloudAuthenticated() && token ? 'account' : 'none';

  if (!serverUrl || !token || mode === 'none') {
    disconnectSocket(true);
    useCloudConnect.setState({ mode: 'none', devices: [], myDeviceId: null });
    return;
  }

  disconnectSocket(true);
  intentionalClose = false;
  useCloudConnect.setState({ status: 'connecting', mode, error: null });

  const socket = new WebSocket(wsUrlFor(serverUrl));
  ws = socket;

  socket.onopen = () => {
    reconnectAttempt = 0;
    sendFrame({
      type: 'auth',
      token,
      capabilities: ['playback', 'queue', 'volume'],
    });
  };

  socket.onmessage = (event) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'welcome': {
        useCloudConnect.setState({
          status: 'connected',
          myDeviceId: typeof msg.deviceId === 'string' ? msg.deviceId : null,
          error: null,
        });
        if (mode === 'account') {
          publishLocalPlaybackState();
          clearInterval(stateBroadcastTimer);
          stateBroadcastTimer = setInterval(() => {
            if (usePlayer.getState().status === 'playing') publishLocalPlaybackState();
          }, 5000);
        }
        break;
      }

      case 'presence.list': {
        const incoming = Array.isArray(msg.devices) ? (msg.devices as CloudConnectDevice[]) : [];
        const prevMap = new Map(useCloudConnect.getState().devices.map((d) => [d.deviceId, d]));
        const merged = incoming.map((d) => ({
          ...d,
          state: prevMap.get(d.deviceId)?.state ?? null,
        }));
        useCloudConnect.setState((s) => ({
          devices: merged,
          selectedDeviceId:
            s.selectedDeviceId && merged.some((d) => d.deviceId === s.selectedDeviceId)
              ? s.selectedDeviceId
              : guest?.hostDeviceId ?? s.selectedDeviceId,
        }));
        break;
      }

      case 'playback.state': {
        const from = typeof msg.from === 'string' ? msg.from : null;
        if (!from) return;
        const nextState: CloudPlaybackState = {
          track: (msg.track as CloudConnectTrack | null | undefined) ?? null,
          private: Boolean(msg.private),
          playing: Boolean(msg.playing),
          wants: Boolean(msg.wants),
          pos: typeof msg.pos === 'number' ? msg.pos : 0,
          queue: Array.isArray(msg.queue) ? (msg.queue as CloudConnectTrack[]) : [],
          volume: typeof msg.volume === 'number' ? msg.volume : undefined,
          muted: Boolean(msg.muted),
          shuffle: Boolean(msg.shuffle),
          repeat: (msg.repeat as 'off' | 'all' | 'one' | undefined) ?? 'off',
          quality: typeof msg.quality === 'string' ? msg.quality : undefined,
          serverTime: typeof msg.serverTime === 'number' ? msg.serverTime : Date.now(),
        };
        useCloudConnect.setState((s) => ({
          devices: s.devices.map((d) =>
            d.deviceId === from ? { ...d, active: Boolean(nextState.playing), state: nextState } : d,
          ),
        }));
        break;
      }

      case 'playback.command':
        handleIncomingCommand(msg);
        break;

      case 'playback.transfer':
        handleIncomingTransfer(msg);
        break;

      case 'sync.invalidate':
        void useCloudSync.getState().pullDelta();
        break;

      case 'vault.updated':
        void useCloud.getState().refreshVault();
        break;

      case 'guest.joined': {
        const g = msg.guest as { guestName?: string } | undefined;
        if (g?.guestName) toast(`${g.guestName} connected via Guest PIN`);
        break;
      }

      case 'error': {
        const message = typeof msg.message === 'string' ? msg.message : 'Connect error';
        useCloudConnect.setState({ error: message });
        break;
      }
    }
  };

  socket.onclose = (ev) => {
    clearInterval(stateBroadcastTimer);
    if (ws === socket) ws = null;
    if (ev.code === 4003 && useCloudConnect.getState().guestSession) {
      useCloudConnect.setState({
        status: 'disconnected',
        mode: 'none',
        guestSession: null,
        devices: [],
        error: 'Guest session was ended by the TV host',
      });
      toast('TV guest session ended');
      return;
    }
    useCloudConnect.setState({ status: 'disconnected' });
    if (!intentionalClose) {
      const delay = Math.min(30_000, 1500 * 2 ** reconnectAttempt);
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        connectSocket();
      }, delay);
    }
  };
}

export const useCloudConnect = create<CloudConnectState>((set, get) => ({
  status: 'disconnected',
  mode: 'none',
  myDeviceId: null,
  devices: [],
  selectedDeviceId: null,
  guestSession: null,
  error: null,

  selectDevice: (deviceId) => set({ selectedDeviceId: deviceId }),

  sendCommand: (toDeviceId, action, extra) => {
    sendFrame({
      type: 'playback.command',
      to: toDeviceId,
      id: `cmd-${crypto.randomUUID().slice(0, 8)}`,
      action,
      ...(extra ?? {}),
    });
  },

  transferToDevice: (toDeviceId) => {
    const snap = webPlayer.snapshot();
    if (!snap || !snap.track) return;
    const queue = [toCloudTrack(snap.track), ...snap.queue.slice(0, 99).map(toCloudTrack)];
    sendFrame({
      type: 'playback.transfer',
      to: toDeviceId,
      id: `xfer-${crypto.randomUUID().slice(0, 8)}`,
      queue,
      index: 0,
      pos: snap.pos / 1000,
      playing: snap.playing || snap.wants,
    });
    webPlayer.pause();
    toast('Handed playback to device');
  },

  sendRemoteInput: (toDeviceId, input) => {
    sendFrame({
      type: 'remote.input',
      to: toDeviceId,
      ...(input.key ? { key: input.key } : {}),
      ...(input.text ? { text: input.text } : {}),
    });
  },

  joinTvWithPin: async (pin, guestName = 'NepTune Web Guest', serverUrlOverride) => {
    const targetServer = serverUrlOverride ?? useCloud.getState().serverUrl;
    if (!targetServer) throw new Error('Set your NepTune Cloud server URL first');
    const joined = await cloudApi.joinGuestPin(targetServer, { pin, guestName });
    set({
      guestSession: {
        ...joined,
        serverUrl: targetServer,
      },
      selectedDeviceId: joined.hostDeviceId,
      error: null,
    });
    connectSocket();
    toast(`Connected to ${joined.hostDeviceName}`);
  },

  leaveGuestSession: () => {
    set({ guestSession: null, selectedDeviceId: null });
    connectSocket();
  },
}));

/**
 * Starts the NepTune Cloud Connect WebSocket lifecycle.
 * Reconnects automatically when cloud login/tokens change and publishes player state changes.
 */
export function startCloudConnectLifecycle(): () => void {
  const unsubCloud = useCloud.subscribe((state, prev) => {
    if (
      state.accessToken !== prev.accessToken ||
      state.serverUrl !== prev.serverUrl ||
      Boolean(state.user) !== Boolean(prev.user)
    ) {
      connectSocket();
    }
  });

  const unsubPlayer = usePlayer.subscribe((state, prev) => {
    if (
      state.nowPlaying?.videoId !== prev.nowPlaying?.videoId ||
      state.status !== prev.status ||
      state.volume !== prev.volume ||
      state.shuffle !== prev.shuffle ||
      state.repeat !== prev.repeat
    ) {
      publishLocalPlaybackState();
    }
  });

  connectSocket();

  return () => {
    unsubCloud();
    unsubPlayer();
    disconnectSocket(true);
  };
}
