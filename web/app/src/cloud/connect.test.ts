// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getControlledCloudDevice, startCloudConnectLifecycle, useCloudConnect } from './connect';
import { useCloud } from './store';

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000) {
    this.readyState = MockWebSocket.CLOSED;
    const handler = this.onclose;
    // Simulate real browser behavior where close event fires asynchronously
    setTimeout(() => handler?.({ code }), 10);
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerMessage(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  triggerServerClose(code: number) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

describe('NepTune Cloud Connect WebSocket stability', () => {
  const OriginalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error test mock
    globalThis.WebSocket = MockWebSocket;
    useCloud.setState({
      serverUrl: 'https://nepapi.example.com',
      accessToken: 'token-1',
      refreshToken: 'refresh-1',
      user: {
        id: 'u1',
        username: 'tester',
        displayName: 'Tester',
        role: 'user',
        createdAt: 1_700_000_000_000,
        kdf: { algorithm: 'PBKDF2-SHA256', salt: 'salt', params: { iterations: 10000 } },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = OriginalWebSocket;
    useCloud.setState({ serverUrl: null, accessToken: null, refreshToken: null, user: null });
  });

  it('never ping-pongs when a socket is replaced or token refreshes while open', () => {
    const stop = startCloudConnectLifecycle();
    try {
      expect(MockWebSocket.instances).toHaveLength(1);
      const s1 = MockWebSocket.instances[0]!;
      s1.triggerOpen();
      s1.triggerMessage({ type: 'welcome', deviceId: 'web-phone' });
      s1.triggerMessage({
        type: 'presence.list',
        devices: [
          { deviceId: 'web-phone', deviceName: 'Phone', platform: 'web', online: true, active: false, capabilities: [] },
          { deviceId: 'web-mac', deviceName: 'Mac', platform: 'web', online: true, active: true, capabilities: [] },
        ],
      });
      s1.triggerMessage({
        type: 'playback.state',
        from: 'web-mac',
        playing: true,
        wants: true,
        pos: 42,
        track: { id: 'vid-mac', title: 'Mac Song', artist: 'Artist A', length: 200 },
      });

      expect(useCloudConnect.getState().status).toBe('connected');
      expect(getControlledCloudDevice()?.deviceId).toBe('web-mac');

      // Token refresh while socket is already OPEN must NOT tear down the connection
      useCloud.setState({ accessToken: 'token-2' });
      vi.advanceTimersByTime(5000);
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(getControlledCloudDevice()?.deviceId).toBe('web-mac');

      // Even if a reconnect is triggered (e.g. server URL change), stale socket's async close
      // must NOT clobber the new socket or start a 1.5s reconnect loop!
      useCloud.setState({ serverUrl: 'https://nepapi2.example.com' });
      expect(MockWebSocket.instances).toHaveLength(2);
      const s2 = MockWebSocket.instances[1]!;
      s2.triggerOpen();
      s2.triggerMessage({ type: 'welcome', deviceId: 'web-phone' });

      // Advance past old socket's async close + multiple reconnect windows
      vi.advanceTimersByTime(10_000);
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(useCloudConnect.getState().status).toBe('connected');
    } finally {
      stop();
    }
  });

  it('does not auto-reconnect in a loop when superseded by another tab (4009)', () => {
    const stop = startCloudConnectLifecycle();
    try {
      const s1 = MockWebSocket.instances[0]!;
      s1.triggerOpen();
      s1.triggerMessage({ type: 'welcome', deviceId: 'web-mac' });
      s1.triggerServerClose(4009);

      vi.advanceTimersByTime(20_000);
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(useCloudConnect.getState().status).toBe('disconnected');
    } finally {
      stop();
    }
  });

  it('keeps controlled remote device steady across brief presence blips', () => {
    const stop = startCloudConnectLifecycle();
    try {
      const s1 = MockWebSocket.instances[0]!;
      s1.triggerOpen();
      s1.triggerMessage({ type: 'welcome', deviceId: 'web-phone' });
      s1.triggerMessage({
        type: 'presence.list',
        devices: [
          { deviceId: 'web-phone', deviceName: 'Phone', platform: 'web', online: true, active: false, capabilities: [] },
          { deviceId: 'web-mac', deviceName: 'Mac', platform: 'web', online: true, active: true, capabilities: [] },
        ],
      });
      s1.triggerMessage({
        type: 'playback.state',
        from: 'web-mac',
        playing: true,
        wants: true,
        pos: 10,
        track: { id: 'vid-mac', title: 'Mac Song', artist: 'Artist A', length: 200 },
      });

      // Mac briefly disappears from presence.list for 2s during a reconnect
      s1.triggerMessage({
        type: 'presence.list',
        devices: [
          { deviceId: 'web-phone', deviceName: 'Phone', platform: 'web', online: true, active: false, capabilities: [] },
        ],
      });
      vi.advanceTimersByTime(2000);
      // Must STILL show Mac without flickering back to local paused track!
      expect(getControlledCloudDevice()?.deviceId).toBe('web-mac');

      // Mac comes back within grace period
      s1.triggerMessage({
        type: 'presence.list',
        devices: [
          { deviceId: 'web-phone', deviceName: 'Phone', platform: 'web', online: true, active: false, capabilities: [] },
          { deviceId: 'web-mac', deviceName: 'Mac', platform: 'web', online: true, active: true, capabilities: [] },
        ],
      });
      vi.advanceTimersByTime(10_000);
      expect(getControlledCloudDevice()?.deviceId).toBe('web-mac');
    } finally {
      stop();
    }
  });
});
