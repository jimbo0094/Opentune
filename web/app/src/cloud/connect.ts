import { useMemo } from 'react';
import { create } from 'zustand';
import { toast } from '@/components/toastStore';
import { webPlayer } from '@/connect/connect';
import type { CTrack, StateMsg } from '@/connect/messages';
import { positionAt, type Device } from '@/connect/session';
import type { Track } from '@/data/music/types';
import { usePlayer, type ConnectControl } from '@/state/player';
import { cloudApi, ensureFreshAccessToken } from './api';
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
  /** Explicit device target. Null = automatic (follows whichever other device is playing if this device is idle). */
  selectedDeviceId: string | null;
  /** Standby TV currently being woken via Android TV Remote v2. */
  wakingDeviceId: string | null;
  guestSession: GuestSessionState | null;
  error: string | null;

  selectDevice: (deviceId: string | null) => void;
  selectAndTransferToDevice: (toDeviceId: string) => void;
  takeOverHere: () => void;
  sendCommand: (
    toDeviceId: string,
    action: CloudCommandAction,
    extra?: {
      pos?: number;
      value?: number | boolean | string;
      track?: CloudConnectTrack;
      tracks?: CloudConnectTrack[];
      index?: number;
      fromIndex?: number;
      toIndex?: number;
      mode?: 'off' | 'all' | 'one';
    },
  ) => void;
  transferToDevice: (toDeviceId: string) => void;
  sendRemoteInput: (toDeviceId: string, input: { key?: CloudRemoteKey; text?: string }) => void;
  joinTvWithPin: (pin: string, guestName?: string, serverUrlOverride?: string) => Promise<void>;
  leaveGuestSession: () => void;
}

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let stateBroadcastTimer: ReturnType<typeof setInterval> | undefined;
let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
let wakeClearTimer: ReturnType<typeof setTimeout> | undefined;
let intentionalClose = false;
let supersededBySiblingTab = false;
let reconnectAttempt = 0;
const offlineGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Guard so incoming remote commands executed locally never loop back into Connect hooks. */
let applyingCloudCommand = false;
/** Timestamp of last explicit local takeover/transfer-in to avoid stale remote state races. */
let localTakeoverAt = 0;
/** Local clock timestamp when each device's playback.state was last received. */
const receivedAtByDevice = new Map<string, number>();

function clearOfflineGrace(deviceId?: string): void {
  if (deviceId) {
    const t = offlineGraceTimers.get(deviceId);
    if (t) clearTimeout(t);
    offlineGraceTimers.delete(deviceId);
    return;
  }
  for (const t of offlineGraceTimers.values()) clearTimeout(t);
  offlineGraceTimers.clear();
}

function runAsCloudCommand<T>(fn: () => T): T {
  applyingCloudCommand = true;
  try {
    return fn();
  } finally {
    applyingCloudCommand = false;
  }
}

export function isApplyingCloudCommand(): boolean {
  return applyingCloudCommand;
}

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

function formatDuration(sec: number | null | undefined): string | undefined {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return undefined;
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}:${String(rem).padStart(2, '0')}`;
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

function trackToCloudTrack(t: Track): CloudConnectTrack {
  const artist = t.artists.map((a) => a.name).join(', ');
  return {
    id: t.videoId,
    title: t.title,
    ...(artist ? { artist } : {}),
    ...(t.thumbnail ? { thumb: t.thumbnail } : {}),
    ...(t.durationSec ? { length: Math.round(t.durationSec) } : {}),
    ...(t.album?.name ? { album: t.album.name } : {}),
  };
}

function toCTrack(t: CloudConnectTrack): CTrack {
  const length = formatDuration(t.length);
  return {
    id: t.id,
    title: t.title,
    ...(t.artist ? { artist: t.artist } : {}),
    ...(t.thumb ? { thumb: t.thumb } : {}),
    ...(length ? { length } : {}),
    ...(t.album ? { album: t.album } : {}),
  };
}

function platformToForm(platform: CloudConnectDevice['platform']): string {
  if (platform === 'android-tv') return 'tv';
  if (platform === 'android' || platform === 'ios') return 'phone';
  return 'web';
}

/** Adapts a NepTune Cloud Connect device into OpenTune's unified Device shape for PlayerBar, MobileDock, FullScreenPlayer, and Scrubber. */
export function toConnectDevice(d: CloudConnectDevice): Device {
  const s = d.state;
  const receivedAt = receivedAtByDevice.get(d.deviceId) ?? s?.serverTime ?? Date.now();
  const state: StateMsg | null = s
    ? {
        type: 'state',
        from: d.deviceId,
        seq: 0,
        at: receivedAt,
        track: s.track ? toCTrack(s.track) : null,
        private: Boolean(s.private),
        playing: Boolean(s.playing),
        wants: Boolean(s.wants ?? s.playing),
        pos: Math.max(0, Math.round((s.pos ?? 0) * 1000)),
        queue: (s.queue ?? []).map(toCTrack),
        volume: typeof s.volume === 'number' ? Math.max(0, Math.min(1, s.volume > 1 ? s.volume / 100 : s.volume)) : 1,
        shuffle: Boolean(s.shuffle),
        repeat: s.repeat ?? 'off',
        quality: s.quality ?? null,
        since: s.since ?? 0,
      }
    : null;
  return {
    id: d.deviceId,
    name: d.deviceName,
    form: platformToForm(d.platform),
    lastSeen: receivedAt,
    state,
    receivedAt,
    since: s?.since ?? 0,
  };
}

function selectActiveRemoteCloudDevice(
  cloudState: CloudConnectState,
  localStatus: string,
): CloudConnectDevice | null {
  if (cloudState.status === 'disconnected' || cloudState.mode === 'none') return null;

  if (cloudState.mode === 'guest') {
    const hostId = cloudState.guestSession?.hostDeviceId ?? cloudState.selectedDeviceId;
    if (!hostId) return null;
    return cloudState.devices.find((d) => d.deviceId === hostId) ?? null;
  }

  const others = cloudState.devices.filter((d) => d.deviceId !== cloudState.myDeviceId && d.online !== false);
  if (others.length === 0) return null;

  // Explicit selection: if user chose "This device", never control a remote device.
  if (cloudState.selectedDeviceId && cloudState.selectedDeviceId === cloudState.myDeviceId) {
    return null;
  }

  // Explicit selection of another online device: entire player controls that device even when paused!
  if (cloudState.selectedDeviceId) {
    const picked = others.find((d) => d.deviceId === cloudState.selectedDeviceId);
    if (picked) return picked;
  }

  // Automatic mode (Spotify-style): if this browser is not actively playing locally,
  // automatically mirror & control whichever other device is currently playing!
  const localActive = localStatus === 'playing' || localStatus === 'loading' || localStatus === 'buffering';
  if (!localActive) {
    const playingOther = others.find((d) => Boolean(d.state?.playing || d.state?.wants));
    if (playingOther) return playingOther;
  }

  return null;
}

/** Non-reactive getter for the active remote Cloud device being controlled by this browser. */
export function getControlledCloudDevice(): CloudConnectDevice | null {
  return selectActiveRemoteCloudDevice(useCloudConnect.getState(), usePlayer.getState().status);
}

/** Non-reactive getter returning the active remote Cloud device adapted to OpenTune's Device interface. */
export function getControlledCloudConnectDevice(): Device | null {
  const target = getControlledCloudDevice();
  return target ? toConnectDevice(target) : null;
}

/** Reactive hook returning the active remote Cloud device adapted to OpenTune's Device interface. */
export function useControlledCloudConnectDevice(): Device | null {
  const status = useCloudConnect((s) => s.status);
  const mode = useCloudConnect((s) => s.mode);
  const myDeviceId = useCloudConnect((s) => s.myDeviceId);
  const devices = useCloudConnect((s) => s.devices);
  const selectedDeviceId = useCloudConnect((s) => s.selectedDeviceId);
  const guestSession = useCloudConnect((s) => s.guestSession);
  const localStatus = usePlayer((s) => s.status);

  return useMemo(() => {
    const target = selectActiveRemoteCloudDevice(
      {
        ...useCloudConnect.getState(),
        status,
        mode,
        myDeviceId,
        devices,
        selectedDeviceId,
        guestSession,
      },
      localStatus,
    );
    return target ? toConnectDevice(target) : null;
  }, [status, mode, myDeviceId, devices, selectedDeviceId, guestSession, localStatus]);
}

function publishLocalPlaybackState(): void {
  if (useCloudConnect.getState().mode !== 'account') return;
  const snap = webPlayer.snapshot();
  if (!snap) return;
  const muted = usePlayer.getState().muted;
  sendFrame({
    type: 'playback.state',
    track: snap.track ? toCloudTrack(snap.track) : null,
    private: snap.private,
    playing: snap.playing,
    wants: snap.wants,
    pos: snap.pos / 1000,
    queue: snap.queue.slice(0, 100).map(toCloudTrack),
    volume: Math.round(snap.volume * 100),
    muted,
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

  runAsCloudCommand(() => {
    try {
      switch (action) {
        case 'play':
          localTakeoverAt = Date.now();
          useCloudConnect.setState((s) => ({ selectedDeviceId: s.myDeviceId }));
          webPlayer.play();
          break;
        case 'pause':
          localTakeoverAt = 0;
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
          if (msg.track && typeof msg.track === 'object') {
            localTakeoverAt = Date.now();
            useCloudConnect.setState((s) => ({ selectedDeviceId: s.myDeviceId }));
            webPlayer.playTrack(toCTrack(msg.track as CloudConnectTrack));
          }
          break;
        case 'addToQueue':
          if (msg.track && typeof msg.track === 'object') webPlayer.addToQueue([toCTrack(msg.track as CloudConnectTrack)]);
          else if (Array.isArray(msg.tracks)) webPlayer.addToQueue((msg.tracks as CloudConnectTrack[]).map(toCTrack));
          break;
        case 'jump':
          if (typeof msg.index === 'number' && msg.track && typeof msg.track === 'object') {
            ok = webPlayer.playQueued(msg.index, (msg.track as CloudConnectTrack).id);
          }
          break;
        case 'remove':
          if (typeof msg.index === 'number' && msg.track && typeof msg.track === 'object') {
            ok = webPlayer.removeQueued(msg.index, (msg.track as CloudConnectTrack).id);
          }
          break;
        case 'move':
          if (typeof msg.fromIndex === 'number' && typeof msg.toIndex === 'number' && msg.track && typeof msg.track === 'object') {
            ok = webPlayer.moveQueued?.(msg.fromIndex, msg.toIndex, (msg.track as CloudConnectTrack).id) ?? false;
          }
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
  });

  if (from && id) {
    sendFrame({ type: 'playback.ack', to: from, id, ok });
  }
  setTimeout(publishLocalPlaybackState, 200);
}

function handleIncomingTransfer(msg: Record<string, unknown>): void {
  const from = typeof msg.from === 'string' ? msg.from : '';
  const id = typeof msg.id === 'string' ? msg.id : '';
  const queue = Array.isArray(msg.queue) ? (msg.queue as CloudConnectTrack[]).map(toCTrack) : [];
  const index = typeof msg.index === 'number' ? msg.index : 0;
  const posMs = typeof msg.pos === 'number' ? msg.pos * 1000 : 0;
  const playing = msg.playing !== false;
  localTakeoverAt = Date.now();
  useCloudConnect.setState((s) => ({ selectedDeviceId: s.myDeviceId }));
  const ok = runAsCloudCommand(() => queue.length > 0 && webPlayer.load(queue, index, posMs, playing));
  if (from && id) sendFrame({ type: 'playback.ack', to: from, id, ok });
  setTimeout(publishLocalPlaybackState, 250);
}

function disconnectSocket(markIntentional = true, updateStatus = true): void {
  intentionalClose = markIntentional;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  clearInterval(stateBroadcastTimer);
  stateBroadcastTimer = undefined;
  clearInterval(keepaliveTimer);
  keepaliveTimer = undefined;
  if (ws) {
    const old = ws;
    ws = null;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      old.close();
    } catch {
      /* ignore */
    }
  }
  if (updateStatus) {
    useCloudConnect.setState({ status: 'disconnected' });
  }
}

function connectSocket(): void {
  const guest = useCloudConnect.getState().guestSession;
  const cloud = useCloud.getState();

  const serverUrl = guest?.serverUrl ?? cloud.serverUrl;
  const token = guest?.guestToken ?? cloud.accessToken;
  const mode: 'account' | 'guest' | 'none' = guest ? 'guest' : isCloudAuthenticated() && token ? 'account' : 'none';

  if (!serverUrl || !token || mode === 'none') {
    clearOfflineGrace();
    supersededBySiblingTab = false;
    disconnectSocket(true, true);
    useCloudConnect.setState({ mode: 'none', devices: [], myDeviceId: null, selectedDeviceId: null });
    return;
  }

  supersededBySiblingTab = false;
  disconnectSocket(true, false);
  intentionalClose = false;
  useCloudConnect.setState({ status: 'connecting', mode, error: null });

  const socket = new WebSocket(wsUrlFor(serverUrl));
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    sendFrame({
      type: 'auth',
      token,
      capabilities: ['playback', 'queue', 'volume'],
    });
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'welcome': {
        reconnectAttempt = 0;
        useCloudConnect.setState({
          status: 'connected',
          myDeviceId: typeof msg.deviceId === 'string' ? msg.deviceId : null,
          error: null,
        });
        clearInterval(keepaliveTimer);
        keepaliveTimer = setInterval(() => {
          sendFrame({ type: 'ping', c: Date.now() });
        }, 25_000);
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
        const current = useCloudConnect.getState();
        const prevMap = new Map(current.devices.map((d) => [d.deviceId, d]));
        const merged = incoming.map((d) => {
          clearOfflineGrace(d.deviceId);
          return {
            ...d,
            state: d.online === false ? null : (d.state ?? prevMap.get(d.deviceId)?.state ?? null),
          };
        });

        const nextWaking =
          current.wakingDeviceId && !merged.some((d) => d.deviceId === current.wakingDeviceId && d.online !== false)
            ? current.wakingDeviceId
            : null;
        if (!nextWaking && wakeClearTimer) {
          clearTimeout(wakeClearTimer);
          wakeClearTimer = undefined;
        }

        // Grace period for a currently controlled remote device that briefly drops while reconnecting
        const selected = current.selectedDeviceId;
        if (
          selected &&
          selected !== current.myDeviceId &&
          !merged.some((d) => d.deviceId === selected)
        ) {
          const prevSelected = prevMap.get(selected);
          if (prevSelected) {
            merged.push({ ...prevSelected, state: prevSelected.state ?? null });
            if (!offlineGraceTimers.has(selected)) {
              offlineGraceTimers.set(
                selected,
                setTimeout(() => {
                  offlineGraceTimers.delete(selected);
                  useCloudConnect.setState((s) => ({
                    devices: s.devices.filter((d) => d.deviceId !== selected),
                    selectedDeviceId: s.selectedDeviceId === selected ? (guest?.hostDeviceId ?? null) : s.selectedDeviceId,
                  }));
                }, 6000),
              );
            }
          }
        }

        useCloudConnect.setState((s) => ({
          devices: merged,
          wakingDeviceId: nextWaking,
          selectedDeviceId:
            s.selectedDeviceId &&
            (s.selectedDeviceId === s.myDeviceId ||
              s.selectedDeviceId === nextWaking ||
              merged.some((d) => d.deviceId === s.selectedDeviceId && d.online !== false))
              ? s.selectedDeviceId
              : guest?.hostDeviceId ?? null,
        }));
        break;
      }

      case 'playback.state': {
        const from = typeof msg.from === 'string' ? msg.from : null;
        if (!from) return;
        clearOfflineGrace(from);
        const now = Date.now();
        receivedAtByDevice.set(from, now);
        const nextState: CloudPlaybackState = {
          track: (msg.track as CloudConnectTrack | null | undefined) ?? null,
          private: Boolean(msg.private),
          playing: Boolean(msg.playing),
          wants: Boolean(msg.wants ?? msg.playing),
          pos: typeof msg.pos === 'number' ? msg.pos : 0,
          queue: Array.isArray(msg.queue) ? (msg.queue as CloudConnectTrack[]) : [],
          volume: typeof msg.volume === 'number' ? msg.volume : undefined,
          muted: Boolean(msg.muted),
          shuffle: Boolean(msg.shuffle),
          repeat: (msg.repeat as 'off' | 'all' | 'one' | undefined) ?? 'off',
          quality: typeof msg.quality === 'string' ? msg.quality : undefined,
          serverTime: typeof msg.serverTime === 'number' ? msg.serverTime : now,
        };
        const myId = useCloudConnect.getState().myDeviceId;
        const otherStartedPlaying = from !== myId && Boolean(nextState.playing || nextState.wants);
        const outsideTakeoverGrace = now - localTakeoverAt > 2500;

        // Spotify-style exclusivity: when another device starts playing, silence this browser
        // and switch the player UI to mirror that device silently!
        if (otherStartedPlaying && outsideTakeoverGrace) {
          const localStatus = usePlayer.getState().status;
          if (localStatus === 'playing' || localStatus === 'buffering' || localStatus === 'loading') {
            runAsCloudCommand(() => webPlayer.pause());
          }
        }

        useCloudConnect.setState((s) => ({
          devices: s.devices.map((d) =>
            d.deviceId === from ? { ...d, online: true, active: Boolean(nextState.playing), state: nextState } : d,
          ),
          selectedDeviceId:
            otherStartedPlaying && outsideTakeoverGrace && (s.selectedDeviceId === null || s.selectedDeviceId === s.myDeviceId)
              ? from
              : s.selectedDeviceId,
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
    if (ws !== socket) return;
    ws = null;
    clearInterval(stateBroadcastTimer);
    stateBroadcastTimer = undefined;
    clearInterval(keepaliveTimer);
    keepaliveTimer = undefined;

    if (ev.code === 4003 && useCloudConnect.getState().guestSession) {
      clearOfflineGrace();
      useCloudConnect.setState({
        status: 'disconnected',
        mode: 'none',
        guestSession: null,
        devices: [],
        selectedDeviceId: null,
        error: 'Guest session was ended by the TV host',
      });
      toast('TV guest session ended');
      return;
    }

    // Another tab in the same browser superseded this connection: do not fight it in a loop.
    // Reconnect only when the user focuses this tab again.
    if (ev.code === 4009) {
      supersededBySiblingTab = true;
      useCloudConnect.setState({ status: 'disconnected' });
      return;
    }

    if (intentionalClose) {
      useCloudConnect.setState({ status: 'disconnected' });
      return;
    }

    // On 4001 (expired JWT), refresh the access token first instead of hammering /ws with a stale token
    if (ev.code === 4001 && mode === 'account') {
      const delay = Math.min(30_000, 1500 * 2 ** reconnectAttempt);
      reconnectAttempt += 1;
      useCloudConnect.setState({ status: reconnectAttempt < 2 ? 'connecting' : 'disconnected' });
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void ensureFreshAccessToken(true).then((fresh) => {
          if (fresh && !intentionalClose) connectSocket();
        });
      }, delay);
      return;
    }

    // Keep remote UI steady across brief transient blips (first 2 reconnect tries),
    // falling back to disconnected if the server stays unreachable.
    useCloudConnect.setState({ status: reconnectAttempt < 2 ? 'connecting' : 'disconnected' });
    const delay = Math.min(30_000, 1500 * 2 ** reconnectAttempt);
    reconnectAttempt += 1;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connectSocket();
    }, delay);
  };
}

export const useCloudConnect = create<CloudConnectState>((set, get) => ({
  status: 'disconnected',
  mode: 'none',
  myDeviceId: null,
  devices: [],
  selectedDeviceId: null,
  wakingDeviceId: null,
  guestSession: null,
  error: null,

  selectDevice: (deviceId) => set({ selectedDeviceId: deviceId }),

  selectAndTransferToDevice: (toDeviceId) => {
    const { myDeviceId, devices } = get();
    if (toDeviceId === myDeviceId) {
      get().takeOverHere();
      return;
    }

    const target = devices.find((d) => d.deviceId === toDeviceId);
    const isStandbyWake = Boolean(target && target.online === false && target.wakeable);
    const snap = webPlayer.snapshot();
    const localHasTrack = Boolean(snap?.track);
    const localPlaying = Boolean(snap?.playing || snap?.wants);

    if (isStandbyWake) {
      if (wakeClearTimer) clearTimeout(wakeClearTimer);
      set({ wakingDeviceId: toDeviceId, selectedDeviceId: toDeviceId });
      wakeClearTimer = setTimeout(() => {
        wakeClearTimer = undefined;
        useCloudConnect.setState((s) => ({
          wakingDeviceId: s.wakingDeviceId === toDeviceId ? null : s.wakingDeviceId,
        }));
      }, 25_000);
      void cloudApi.wakeTv(toDeviceId).catch((err) => {
        useCloudConnect.setState((s) => ({
          wakingDeviceId: s.wakingDeviceId === toDeviceId ? null : s.wakingDeviceId,
        }));
        toast(err instanceof Error ? err.message : 'Could not wake TV');
      });
    }

    // If this device is actively playing (or has a track while the target is empty), hand playback over!
    if (localHasTrack && (localPlaying || !target?.state?.track)) {
      const queue = [toCloudTrack(snap!.track!), ...snap!.queue.slice(0, 99).map(toCloudTrack)];
      sendFrame({
        type: 'playback.transfer',
        to: toDeviceId,
        id: `xfer-${crypto.randomUUID().slice(0, 8)}`,
        queue,
        index: 0,
        pos: snap!.pos / 1000,
        playing: localPlaying || isStandbyWake,
      });
      runAsCloudCommand(() => webPlayer.pause());
      set({ selectedDeviceId: toDeviceId });
      toast(isStandbyWake ? `Waking ${target?.deviceName ?? 'TV'}…` : `Playing on ${target?.deviceName ?? 'device'}`);
      return;
    }

    // Otherwise simply switch the player UI to control the chosen device (and silence local audio if any)
    if (localPlaying) {
      runAsCloudCommand(() => webPlayer.pause());
    }
    if (isStandbyWake) {
      get().sendCommand(toDeviceId, 'play');
    }
    set({ selectedDeviceId: toDeviceId });
    toast(isStandbyWake ? `Waking ${target?.deviceName ?? 'TV'}…` : `Controlling ${target?.deviceName ?? 'device'}`);
  },

  takeOverHere: () => {
    const { myDeviceId } = get();
    const remote = getControlledCloudDevice();
    localTakeoverAt = Date.now();
    set({ selectedDeviceId: myDeviceId });

    if (!remote) return;

    const remoteTrack = remote.state?.track;
    if (remoteTrack) {
      const adapted = toConnectDevice(remote);
      const livePosMs = positionAt(adapted, Date.now());
      const queue = [toCTrack(remoteTrack), ...(remote.state?.queue ?? []).map(toCTrack)];
      const shouldPlay = Boolean(remote.state?.playing || remote.state?.wants);
      runAsCloudCommand(() => webPlayer.load(queue, 0, livePosMs, shouldPlay));
      get().sendCommand(remote.deviceId, 'pause');
      setTimeout(publishLocalPlaybackState, 250);
      toast('Playback moved to this device');
    } else {
      toast('Controlling this device');
    }
  },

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
    get().selectAndTransferToDevice(toDeviceId);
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

// ---- Unified Player Control Delegation (called from connect/connect.ts hooks) ----

export function interceptCloudControl(control: ConnectControl): boolean {
  if (applyingCloudCommand) return false;
  const target = getControlledCloudDevice();
  if (!target) return false;
  const send = useCloudConnect.getState().sendCommand;

  switch (control.kind) {
    case 'toggle': {
      const playing = Boolean(target.state?.wants ?? target.state?.playing);
      send(target.deviceId, playing ? 'pause' : 'play');
      return true;
    }
    case 'next':
      send(target.deviceId, 'next');
      return true;
    case 'previous':
      send(target.deviceId, 'previous');
      return true;
    case 'seek':
      send(target.deviceId, 'seek', { pos: Math.max(0, control.ms / 1000) });
      return true;
    case 'shuffle':
      send(target.deviceId, 'shuffle', { value: !target.state?.shuffle });
      return true;
    case 'repeat': {
      const cur = target.state?.repeat ?? 'off';
      const next: 'off' | 'all' | 'one' = cur === 'off' ? 'all' : cur === 'all' ? 'one' : 'off';
      send(target.deviceId, 'repeat', { mode: next });
      return true;
    }
  }
}

export function playTracksOnCloudTarget(tracks: Track[], startIndex: number): boolean {
  if (applyingCloudCommand) return false;
  const target = getControlledCloudDevice();
  if (!target || tracks.length === 0) return false;
  const safeStart = Math.max(0, Math.min(startIndex, tracks.length - 1));
  const slice = tracks.slice(safeStart, safeStart + 100).map(trackToCloudTrack);
  sendFrame({
    type: 'playback.transfer',
    to: target.deviceId,
    id: `play-${crypto.randomUUID().slice(0, 8)}`,
    queue: slice,
    index: 0,
    pos: 0,
    playing: true,
  });
  return true;
}

export function playTrackOnCloudTarget(track: Track): boolean {
  if (applyingCloudCommand) return false;
  const target = getControlledCloudDevice();
  if (!target) return false;
  useCloudConnect.getState().sendCommand(target.deviceId, 'playTrack', {
    track: trackToCloudTrack(track),
  });
  return true;
}

export function addToQueueOnCloudTarget(tracks: Track[]): boolean {
  if (applyingCloudCommand) return false;
  const target = getControlledCloudDevice();
  if (!target || tracks.length === 0) return false;
  useCloudConnect.getState().sendCommand(target.deviceId, 'addToQueue', {
    tracks: tracks.slice(0, 50).map(trackToCloudTrack),
  });
  toast(`Added to queue on ${target.deviceName}`);
  return true;
}

export function setVolumeOnCloudTarget(volume01: number): boolean {
  if (applyingCloudCommand) return false;
  const target = getControlledCloudDevice();
  if (!target) return false;
  const pct = Math.round(Math.max(0, Math.min(1, volume01)) * 100);
  useCloudConnect.getState().sendCommand(target.deviceId, 'volume', { value: pct });
  // Optimistic local UI update so volume slider feels instant
  useCloudConnect.setState((s) => ({
    devices: s.devices.map((d) =>
      d.deviceId === target.deviceId && d.state
        ? { ...d, state: { ...d.state, volume: pct, muted: false } }
        : d,
    ),
  }));
  return true;
}

export function toggleMuteOnCloudTarget(): boolean {
  if (applyingCloudCommand) return false;
  const target = getControlledCloudDevice();
  if (!target) return false;
  useCloudConnect.getState().sendCommand(target.deviceId, 'mute');
  useCloudConnect.setState((s) => ({
    devices: s.devices.map((d) =>
      d.deviceId === target.deviceId && d.state
        ? { ...d, state: { ...d.state, muted: !d.state.muted } }
        : d,
    ),
  }));
  return true;
}

export function seekCloudTarget(ms: number): boolean {
  const target = getControlledCloudDevice();
  if (!target) return false;
  useCloudConnect.getState().sendCommand(target.deviceId, 'seek', { pos: Math.max(0, ms / 1000) });
  return true;
}

export function playQueuedOnCloudTarget(at: number, track: CTrack): boolean {
  const target = getControlledCloudDevice();
  if (!target) return false;
  useCloudConnect.getState().sendCommand(target.deviceId, 'jump', { index: at, track: toCloudTrack(track) });
  return true;
}

export function removeQueuedOnCloudTarget(at: number, track: CTrack): boolean {
  const target = getControlledCloudDevice();
  if (!target) return false;
  useCloudConnect.getState().sendCommand(target.deviceId, 'remove', { index: at, track: toCloudTrack(track) });
  return true;
}

export function moveQueuedOnCloudTarget(from: number, to: number, track: CTrack): boolean {
  const target = getControlledCloudDevice();
  if (!target) return false;
  useCloudConnect.getState().sendCommand(target.deviceId, 'move', {
    fromIndex: from,
    toIndex: to,
    track: toCloudTrack(track),
  });
  return true;
}

/**
 * Starts the NepTune Cloud Connect WebSocket lifecycle.
 * Reconnects automatically when cloud login/tokens change and publishes player state changes.
 */
export function startCloudConnectLifecycle(): () => void {
  const unsubCloud = useCloud.subscribe((state, prev) => {
    const serverChanged = state.serverUrl !== prev.serverUrl;
    const userChanged = state.user?.id !== prev.user?.id;
    const tokenChanged = state.accessToken !== prev.accessToken;
    const socketOpen = ws !== null && ws.readyState === WebSocket.OPEN;

    // Only reconnect when server/user changed, or when token changed while socket isn't already open.
    if (serverChanged || userChanged || (tokenChanged && !socketOpen)) {
      connectSocket();
    }
  });

  const unsubPlayer = usePlayer.subscribe((state, prev) => {
    const wasActive = prev.status === 'playing' || prev.status === 'loading' || prev.status === 'buffering';
    const isActive = state.status === 'playing' || state.status === 'loading' || state.status === 'buffering';
    if (!wasActive && isActive && !applyingCloudCommand) {
      localTakeoverAt = Date.now();
      const myId = useCloudConnect.getState().myDeviceId;
      if (myId && useCloudConnect.getState().selectedDeviceId !== myId) {
        useCloudConnect.setState({ selectedDeviceId: myId });
      }
    }

    if (
      state.nowPlaying?.videoId !== prev.nowPlaying?.videoId ||
      state.status !== prev.status ||
      state.volume !== prev.volume ||
      state.muted !== prev.muted ||
      state.shuffle !== prev.shuffle ||
      state.repeat !== prev.repeat ||
      state.queue !== prev.queue
    ) {
      publishLocalPlaybackState();
    }
  });

  const onTabActive = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    const socketLive = ws !== null && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING);
    if (!socketLive && (supersededBySiblingTab || !reconnectTimer)) {
      connectSocket();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onTabActive);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onTabActive);
  }

  connectSocket();

  return () => {
    unsubCloud();
    unsubPlayer();
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onTabActive);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onTabActive);
    }
    clearOfflineGrace();
    disconnectSocket(true, true);
  };
}
