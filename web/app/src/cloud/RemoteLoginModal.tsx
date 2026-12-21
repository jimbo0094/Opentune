import {
  ArrowLeft,
  CheckCircle2,
  CornerDownLeft,
  Delete,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  RefreshCw,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { SiSpotify, SiYoutubemusic } from 'react-icons/si';
import { toast } from '@/components/toastStore';
import { fetchAddonAuthMe } from '@/addons/client';
import { cloudApi, ensureFreshAccessToken } from './api';
import { useCloud } from './store';
import type { RemoteLoginProvider, RemoteLoginServerMessage } from './types';

function toWsBase(httpBase: string): string {
  const url = new URL(httpBase);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString().replace(/\/+$/, '');
}

const PROVIDER_META: Record<
  RemoteLoginProvider,
  { label: string; color: string; hint: string }
> = {
  youtube: {
    label: 'YouTube Music',
    color: '#ff0033',
    hint: 'Sign in with Google. As soon as YouTube Music loads, your session is encrypted locally into your Vault and the remote browser is wiped.',
  },
  spotify: {
    label: 'Spotify',
    color: '#1ed760',
    hint: 'Sign in with Spotify. As soon as open.spotify.com loads, your sp_dc session is encrypted locally into your Vault and the remote browser is wiped.',
  },
  addon: {
    label: 'Add-on',
    color: '#ff5500',
    hint: 'Sign in to your add-on account. As soon as sign-in completes, your session token is encrypted locally into your Vault and the remote browser is wiped.',
  },
};

export function RemoteLoginModal() {
  const provider = useCloud((s) => s.remoteLoginProvider);
  const addonTarget = useCloud((s) => s.remoteLoginAddon);
  const close = useCloud((s) => s.closeRemoteLogin);
  const serverUrl = useCloud((s) => s.serverUrl);
  const vaultUnlocked = useCloud((s) => s.vaultUnlocked);

  const [phase, setPhase] = useState<'launching' | 'ready' | 'capturing' | 'saving' | 'done' | 'error'>('launching');
  const [statusText, setStatusText] = useState('Starting secure sign-in browser…');
  const [errorMsg, setErrorMsg] = useState('');
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [viewport, setViewport] = useState({ width: 440, height: 720 });
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [remainingSec, setRemainingSec] = useState<number>(180);
  const [tapDot, setTapDot] = useState<{ xPct: number; yPct: number; id: number } | null>(null);

  // Mobile-friendly text input bar
  const [inputText, setInputText] = useState('');
  const [maskInput, setMaskInput] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const completedRef = useRef(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    lastY: number;
    moved: boolean;
    mode: 'pending' | 'scroll' | 'drag';
    lastMoveAt: number;
  } | null>(null);

  const sendCommand = useCallback((cmd: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(cmd));
    }
  }, []);

  const cleanupSession = useCallback((cancelOnServer: boolean) => {
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    const ws = wsRef.current;
    wsRef.current = null;

    if (ws) {
      if (cancelOnServer && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'cancel' }));
        } catch {
          /* ignore */
        }
      }
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    if (cancelOnServer && sid && !completedRef.current) {
      void cloudApi.cancelRemoteLoginSession(sid).catch(() => undefined);
    }
  }, []);

  const handleClose = useCallback(() => {
    cleanupSession(true);
    close();
  }, [cleanupSession, close]);

  // Countdown timer
  useEffect(() => {
    if (!expiresAt) return;
    const tick = () => {
      const secs = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setRemainingSec(secs);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [expiresAt]);

  // Main session lifecycle
  useEffect(() => {
    if (!provider || !serverUrl || !vaultUnlocked) return;

    let cancelled = false;
    completedRef.current = false;
    setPhase('launching');
    setStatusText('Starting ephemeral sign-in browser…');
    setErrorMsg('');
    setFrameSrc(null);
    setExpiresAt(null);
    setInputText('');

    const start = async () => {
      try {
        if (provider === 'addon' && !addonTarget) {
          throw new Error('Missing add-on login configuration');
        }
        const session = await cloudApi.startRemoteLoginSession({
          provider,
          width: 440,
          height: 720,
          ...(provider === 'addon' && addonTarget ? { addonAuth: addonTarget.auth } : {}),
        });
        if (cancelled) {
          void cloudApi.cancelRemoteLoginSession(session.sessionId).catch(() => undefined);
          return;
        }

        const token = await ensureFreshAccessToken();
        if (!token) throw new Error('Please sign in to NepTune Cloud first');

        sessionIdRef.current = session.sessionId;
        setViewport(session.viewport);
        setExpiresAt(session.expiresAt);
        setStatusText('Connecting to sign-in view…');

        const wsUrl = `${toWsBase(serverUrl)}/v1/remote-login/ws/${encodeURIComponent(session.sessionId)}`;
        let serverClosed = false;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let reconnectAttempts = 0;

        const connectSocket = async () => {
          if (cancelled || completedRef.current || serverClosed) return;
          if (session.expiresAt && Date.now() >= session.expiresAt) {
            setPhase('error');
            setErrorMsg('Sign-in session expired');
            return;
          }
          const freshToken = (await ensureFreshAccessToken().catch(() => null)) || token;
          if (cancelled || completedRef.current || serverClosed) return;

          const ws = new WebSocket(wsUrl);
          wsRef.current = ws;

          ws.onopen = () => {
            reconnectAttempts = 0;
            ws.send(JSON.stringify({ type: 'auth', token: freshToken }));
          };

          ws.onmessage = (event) => {
            if (cancelled) return;
            let msg: RemoteLoginServerMessage;
            try {
              msg = JSON.parse(String(event.data)) as RemoteLoginServerMessage;
            } catch {
              return;
            }

            if (msg.type === 'frame') {
              setFrameSrc(`data:image/jpeg;base64,${msg.data}`);
              if (msg.width && msg.height) {
                setViewport({ width: msg.width, height: msg.height });
              }
              setPhase((prev) => (prev === 'launching' ? 'ready' : prev));
              return;
            }

            if (msg.type === 'status') {
              if (msg.viewport) setViewport(msg.viewport);
              if (msg.expiresAt) setExpiresAt(msg.expiresAt);
              if (msg.status === 'launching') {
                setPhase('launching');
                setStatusText(msg.message ?? 'Launching sign-in browser…');
              } else if (msg.status === 'ready') {
                setPhase('ready');
                setStatusText(msg.message ?? 'Sign in below');
              } else if (msg.status === 'capturing') {
                setPhase('capturing');
                setStatusText(msg.message ?? 'Capturing session…');
              } else if (msg.status === 'closed' && !completedRef.current) {
                serverClosed = true;
                setPhase('error');
                setErrorMsg(msg.message || 'Sign-in session ended before completion');
              }
              return;
            }

            if (msg.type === 'error') {
              if (!completedRef.current) {
                serverClosed = true;
                setPhase('error');
                setErrorMsg(msg.message || 'Remote browser error');
              }
              return;
            }

            if (msg.type === 'complete') {
              completedRef.current = true;
              setPhase('saving');
              setStatusText('Encrypting with AES-256-GCM & saving to Vault…');
              void (async () => {
                try {
                  const cloud = useCloud.getState();
                  if (msg.provider === 'youtube' && msg.credentials.cookie) {
                    const existing = cloud.vault.ytm_accounts?.accounts?.[0];
                    const id = existing?.id ?? `ytm-${crypto.randomUUID().slice(0, 8)}`;
                    await cloud.saveVaultSlot('ytm_accounts', {
                      connected: true,
                      activeId: id,
                      accounts: [
                        {
                          ...existing,
                          id,
                          cookie: msg.credentials.cookie,
                          name: msg.credentials.accountName || existing?.name || 'YouTube Music',
                        },
                      ],
                    });
                    toast('YouTube Music connected & encrypted in your Vault');
                  } else if (msg.provider === 'spotify' && msg.credentials.sp_dc) {
                    await cloud.saveVaultSlot('spotify', {
                      sp_dc: msg.credentials.sp_dc,
                      deviceId: cloud.vault.spotify?.deviceId ?? crypto.randomUUID().replaceAll('-', ''),
                      connected: true,
                    });
                    toast('Spotify connected & encrypted in your Vault');
                  } else if (msg.provider === 'addon' && addonTarget && (msg.credentials.token || msg.credentials.cookie)) {
                    const capturedToken = (msg.credentials.token || msg.credentials.cookie || '').trim();
                    const me = await fetchAddonAuthMe(addonTarget.url, capturedToken).catch(() => null);
                    const existingAccounts = cloud.vault.addon_auth?.accounts ?? {};
                    await cloud.saveVaultSlot('addon_auth', {
                      accounts: {
                        ...existingAccounts,
                        [addonTarget.addonId]: {
                          token: capturedToken,
                          accountName: me?.accountName ?? null,
                          avatarUrl: me?.avatarUrl ?? null,
                          updatedAt: Date.now(),
                        },
                      },
                    });
                    toast(
                      `${addonTarget.name} connected${me?.accountName ? ` as ${me.accountName}` : ''} & encrypted in your Vault`,
                    );
                  } else {
                    throw new Error('Did not receive expected session cookies');
                  }
                  setPhase('done');
                  setStatusText('Encrypted & synced to all your devices!');
                  setTimeout(() => {
                    cleanupSession(false);
                    close();
                  }, 900);
                } catch (err) {
                  setPhase('error');
                  setErrorMsg(err instanceof Error ? err.message : 'Failed to save encrypted session');
                }
              })();
            }
          };

          ws.onerror = () => {
            // Let onclose handle automatic reconnection
          };

          ws.onclose = (ev) => {
            if (wsRef.current === ws) wsRef.current = null;
            if (cancelled || completedRef.current || serverClosed) return;
            // Reconnect automatically when returning from another app (2FA / password manager)
            if (document.visibilityState === 'hidden') {
              setStatusText('Paused while in background — will reconnect when you return…');
              return;
            }
            if (reconnectAttempts < 6 && (!session.expiresAt || Date.now() < session.expiresAt)) {
              reconnectAttempts += 1;
              setStatusText('Reconnecting to sign-in browser…');
              reconnectTimer = setTimeout(() => {
                void connectSocket();
              }, 700 * reconnectAttempts);
            } else {
              setPhase((prev) => (prev === 'error' ? prev : 'error'));
              setErrorMsg((prev) => prev || ev.reason || 'Sign-in session closed');
            }
          };
        };

        const onReturnToTab = () => {
          if (cancelled || completedRef.current || serverClosed) return;
          if (document.visibilityState === 'visible' && (!wsRef.current || wsRef.current.readyState === WebSocket.CLOSED)) {
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectAttempts = 0;
            setStatusText('Reconnecting to sign-in browser…');
            void connectSocket();
          }
        };
        document.addEventListener('visibilitychange', onReturnToTab);
        window.addEventListener('focus', onReturnToTab);
        const origCleanup = () => {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          document.removeEventListener('visibilitychange', onReturnToTab);
          window.removeEventListener('focus', onReturnToTab);
        };
        cleanupListenersRef = origCleanup;

        void connectSocket();
      } catch (err) {
        if (!cancelled) {
          setPhase('error');
          setErrorMsg(err instanceof Error ? err.message : 'Could not start sign-in browser');
        }
      }
    };

    let cleanupListenersRef: (() => void) | null = null;
    void start();

    return () => {
      cancelled = true;
      cleanupListenersRef?.();
      cleanupSession(true);
    };
  }, [provider, addonTarget, serverUrl, vaultUnlocked, cleanupSession, close]);

  if (!provider) return null;

  const baseMeta = PROVIDER_META[provider];
  const meta =
    provider === 'addon' && addonTarget
      ? {
          ...baseMeta,
          label: addonTarget.auth.label || addonTarget.name,
          hint: `Sign in to ${addonTarget.name}. As soon as sign-in finishes, your session is encrypted locally into your Vault and the remote browser is wiped.`,
        }
      : baseMeta;

  const mapPoint = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      x: Math.round(rx * viewport.width),
      y: Math.round(ry * viewport.height),
      xPct: rx * 100,
      yPct: ry * 100,
    };
  };

  const triggerClick = (clientX: number, clientY: number) => {
    const pt = mapPoint(clientX, clientY);
    if (!pt) return;
    sendCommand({ type: 'click', x: pt.x, y: pt.y });
    const id = Date.now();
    setTapDot({ xPct: pt.xPct, yPct: pt.yPct, id });
    setTimeout(() => {
      setTapDot((cur) => (cur?.id === id ? null : cur));
    }, 350);
  };

  const handleSendText = (e: React.FormEvent) => {
    e.preventDefault();
    if (inputText.length > 0) {
      sendCommand({ type: 'type', text: inputText });
      setInputText('');
    } else {
      sendCommand({ type: 'key', key: 'Enter' });
    }
  };

  const formatRemaining = `${Math.floor(remainingSec / 60)}:${String(remainingSec % 60).padStart(2, '0')}`;

  return createPortal(
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-black/70 p-2 backdrop-blur-md sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Sign in with ${meta.label}`}
    >
      <div className="flex max-h-[96dvh] w-full max-w-[480px] flex-col overflow-hidden rounded-[22px] border border-divider bg-surface shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-divider px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="grid size-8 flex-none place-items-center rounded-[10px] text-white"
              style={{ backgroundColor: meta.color }}
            >
              {provider === 'youtube' ? <SiYoutubemusic size={17} /> : provider === 'spotify' ? <SiSpotify size={17} /> : <Lock size={17} />}
            </span>
            <div className="min-w-0">
              <p className="truncate type-callout-emphasized text-primary">Sign in to {meta.label}</p>
              <p className="truncate type-caption-1 text-secondary">
                {phase === 'ready' && expiresAt ? `Expires in ${formatRemaining}` : statusText}
              </p>
            </div>
          </div>
          <div className="flex flex-none items-center gap-1">
            <button
              type="button"
              onClick={() => sendCommand({ type: 'back' })}
              className="grid size-8 place-items-center rounded-full text-secondary hover:bg-quaternary hover:text-primary"
              aria-label="Back"
              title="Back"
              disabled={phase !== 'ready'}
            >
              <ArrowLeft size={16} />
            </button>
            <button
              type="button"
              onClick={() => sendCommand({ type: 'reload' })}
              className="grid size-8 place-items-center rounded-full text-secondary hover:bg-quaternary hover:text-primary"
              aria-label="Reload"
              title="Reload"
              disabled={phase !== 'ready'}
            >
              <RefreshCw size={15} />
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="grid size-8 place-items-center rounded-full text-secondary hover:bg-quaternary hover:text-primary"
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Body */}
        {!vaultUnlocked ? (
          <div className="flex flex-col items-center gap-3 p-6 text-center">
            <Lock size={28} className="text-secondary" />
            <p className="type-body-emphasized text-primary">Unlock your Vault first</p>
            <p className="type-callout text-secondary">
              Your Zero-Knowledge Vault must be unlocked so your browser can encrypt your {meta.label} session locally.
            </p>
            <button
              type="button"
              className="rounded-pill bg-key-bg px-5 py-2 type-callout-emphasized text-white"
              onClick={() => {
                close();
                useCloud.getState().openAuthModal();
              }}
            >
              Unlock Vault
            </button>
          </div>
        ) : (
          <>
            {/* Interactive Viewport */}
            <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/90 p-2">
              {frameSrc ? (
                <div
                  className="relative max-h-full overflow-hidden rounded-[12px] bg-white shadow-lg select-none"
                  style={{
                    aspectRatio: `${viewport.width} / ${viewport.height}`,
                    height: 'min(58dvh, 560px)',
                    maxWidth: '100%',
                    touchAction: 'none',
                  }}
                  tabIndex={0}
                  onWheel={(e) => {
                    const pt = mapPoint(e.clientX, e.clientY);
                    if (!pt) return;
                    sendCommand({
                      type: 'wheel',
                      x: pt.x,
                      y: pt.y,
                      deltaX: Math.round(e.deltaX),
                      deltaY: Math.round(e.deltaY),
                    });
                  }}
                  onKeyDown={(e) => {
                    if (phase !== 'ready') return;
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
                      e.preventDefault();
                      sendCommand({ type: 'key', key: 'SelectAll' });
                      return;
                    }
                    if (e.metaKey || e.ctrlKey || e.altKey) return;
                    if (
                      [
                        'Enter',
                        'Backspace',
                        'Tab',
                        'Escape',
                        'Delete',
                        'Home',
                        'End',
                        'ArrowUp',
                        'ArrowDown',
                        'ArrowLeft',
                        'ArrowRight',
                      ].includes(e.key)
                    ) {
                      e.preventDefault();
                      sendCommand({ type: 'key', key: e.key });
                    } else if (e.key.length === 1) {
                      e.preventDefault();
                      sendCommand({ type: 'type', text: e.key });
                    }
                  }}
                >
                  <img
                    ref={imgRef}
                    src={frameSrc}
                    alt={`${meta.label} sign-in`}
                    draggable={false}
                    className="block size-full cursor-pointer object-contain select-none"
                    onClick={(e) => {
                      // Avoid double-firing on touch devices
                      if (e.detail === 0) return;
                      triggerClick(e.clientX, e.clientY);
                    }}
                    onTouchStart={(e) => {
                      const t = e.touches[0];
                      if (!t) return;
                      touchStateRef.current = {
                        startX: t.clientX,
                        startY: t.clientY,
                        lastY: t.clientY,
                        moved: false,
                        mode: 'pending',
                        lastMoveAt: 0,
                      };
                    }}
                    onTouchMove={(e) => {
                      const t = e.touches[0];
                      const st = touchStateRef.current;
                      if (!t || !st) return;
                      const dx = t.clientX - st.startX;
                      const dyTotal = t.clientY - st.startY;
                      if (st.mode === 'pending' && Math.hypot(dx, dyTotal) > 8) {
                        st.moved = true;
                        if (Math.abs(dx) > Math.abs(dyTotal)) {
                          st.mode = 'drag';
                          const startPt = mapPoint(st.startX, st.startY);
                          if (startPt) sendCommand({ type: 'mousedown', x: startPt.x, y: startPt.y });
                        } else {
                          st.mode = 'scroll';
                        }
                      }
                      if (st.mode === 'drag') {
                        const now = Date.now();
                        if (now - st.lastMoveAt >= 50) {
                          st.lastMoveAt = now;
                          const pt = mapPoint(t.clientX, t.clientY);
                          if (pt) sendCommand({ type: 'mousemove', x: pt.x, y: pt.y });
                        }
                      } else if (st.mode === 'scroll') {
                        const deltaY = Math.round((st.lastY - t.clientY) * 2.2);
                        st.lastY = t.clientY;
                        const pt = mapPoint(t.clientX, t.clientY);
                        if (pt && deltaY !== 0) {
                          sendCommand({ type: 'wheel', x: pt.x, y: pt.y, deltaX: 0, deltaY });
                        }
                      }
                    }}
                    onTouchCancel={(e) => {
                      const st = touchStateRef.current;
                      touchStateRef.current = null;
                      if (st?.mode === 'drag') {
                        const t = e.changedTouches[0];
                        const pt = t ? mapPoint(t.clientX, t.clientY) : mapPoint(st.startX, st.startY);
                        if (pt) sendCommand({ type: 'mouseup', x: pt.x, y: pt.y });
                      }
                    }}
                    onTouchEnd={(e) => {
                      const st = touchStateRef.current;
                      touchStateRef.current = null;
                      if (!st) return;
                      const t = e.changedTouches[0];
                      if (st.mode === 'drag') {
                        if (t) {
                          e.preventDefault();
                          const pt = mapPoint(t.clientX, t.clientY);
                          if (pt) sendCommand({ type: 'mouseup', x: pt.x, y: pt.y });
                        }
                        return;
                      }
                      if (st.moved) return;
                      if (t) {
                        e.preventDefault();
                        triggerClick(t.clientX, t.clientY);
                      }
                    }}
                  />
                  {tapDot && (
                    <span
                      className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 size-6 rounded-full border-2 border-key bg-key-bg/30 animate-ping"
                      style={{ left: `${tapDot.xPct}%`, top: `${tapDot.yPct}%` }}
                    />
                  )}
                </div>
              ) : (
                <div className="flex h-[52dvh] max-h-[480px] w-full flex-col items-center justify-center gap-3 px-6 text-center text-white/80">
                  {phase === 'error' ? (
                    <>
                      <p className="type-body-emphasized text-[var(--systemRed)]">{errorMsg}</p>
                      <button
                        type="button"
                        className="rounded-pill bg-key-bg px-4 py-2 type-callout-emphasized text-white"
                        onClick={handleClose}
                      >
                        Close
                      </button>
                    </>
                  ) : (
                    <>
                      <Loader2 size={28} className="animate-spin text-key" />
                      <p className="type-callout">{statusText}</p>
                    </>
                  )}
                </div>
              )}

              {/* Capturing / Saving / Done overlay */}
              {(phase === 'capturing' || phase === 'saving' || phase === 'done') && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 px-6 text-center text-white backdrop-blur-xs">
                  {phase === 'done' ? (
                    <CheckCircle2 size={38} className="text-[#2fa84f]" />
                  ) : (
                    <Loader2 size={30} className="animate-spin text-key" />
                  )}
                  <p className="type-body-emphasized">{statusText}</p>
                </div>
              )}

              {phase === 'error' && frameSrc && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center text-white">
                  <p className="type-body-emphasized text-[var(--systemRed)]">{errorMsg}</p>
                  <button
                    type="button"
                    className="rounded-pill bg-key-bg px-4 py-2 type-callout-emphasized text-white"
                    onClick={handleClose}
                  >
                    Close
                  </button>
                </div>
              )}
            </div>

            {/* Mobile-friendly keyboard bar (works great with iPhone Safari + iCloud Passwords paste) */}
            <div className="flex flex-col gap-2 border-t border-divider bg-surface p-3">
              <form className="flex items-center gap-1.5" onSubmit={handleSendText}>
                <div className="relative flex-1">
                  <input
                    type={maskInput ? 'password' : 'text'}
                    className="w-full rounded-[12px] border border-divider bg-quaternary py-2 pr-9 pl-3 type-body text-primary placeholder:text-tertiary focus:outline-none focus:ring-2 focus:ring-key"
                    placeholder="Tap a field above, then type or paste here…"
                    value={inputText}
                    onChange={(e) => setInputText(e.currentTarget.value)}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={phase !== 'ready'}
                  />
                  <button
                    type="button"
                    onClick={() => setMaskInput((v) => !v)}
                    className="absolute top-1/2 right-2 -translate-y-1/2 p-1 text-tertiary hover:text-primary"
                    aria-label={maskInput ? 'Show text' : 'Mask password'}
                    title={maskInput ? 'Show text' : 'Mask password'}
                  >
                    {maskInput ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                <button
                  type="submit"
                  disabled={phase !== 'ready'}
                  className="inline-flex items-center gap-1 rounded-[12px] bg-key-bg px-3.5 py-2 type-callout-emphasized text-white hover:brightness-110 disabled:opacity-45"
                >
                  <Send size={14} /> Send
                </button>
              </form>

              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={phase !== 'ready'}
                    onClick={() => sendCommand({ type: 'key', key: 'Enter' })}
                    className="inline-flex items-center gap-1 rounded-[8px] bg-quaternary px-2.5 py-1 type-caption-1 text-primary hover:bg-quinary disabled:opacity-45"
                  >
                    <CornerDownLeft size={12} /> Enter
                  </button>
                  <button
                    type="button"
                    disabled={phase !== 'ready'}
                    onClick={() => sendCommand({ type: 'key', key: 'Backspace' })}
                    className="inline-flex items-center gap-1 rounded-[8px] bg-quaternary px-2.5 py-1 type-caption-1 text-primary hover:bg-quinary disabled:opacity-45"
                  >
                    <Delete size={12} /> Backspace
                  </button>
                  <button
                    type="button"
                    disabled={phase !== 'ready'}
                    onClick={() => sendCommand({ type: 'key', key: 'Tab' })}
                    className="rounded-[8px] bg-quaternary px-2.5 py-1 type-caption-1 text-primary hover:bg-quinary disabled:opacity-45"
                  >
                    Tab
                  </button>
                  <button
                    type="button"
                    disabled={phase !== 'ready'}
                    onClick={() => sendCommand({ type: 'key', key: 'SelectAll' })}
                    className="rounded-[8px] bg-quaternary px-2.5 py-1 type-caption-1 text-primary hover:bg-quinary disabled:opacity-45"
                  >
                    Select All
                  </button>
                </div>
                <span className="inline-flex items-center gap-1 type-caption-2 text-tertiary">
                  <ShieldCheck size={12} /> Ephemeral · Wiped on finish
                </span>
              </div>
              <p className="type-caption-2 text-tertiary">{meta.hint}</p>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
