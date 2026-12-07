import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CornerDownLeft,
  Home,
  Pause,
  Play,
  Search,
  SkipBack,
  SkipForward,
  Tv,
  Undo2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { PageHeader } from '@/components/PageHeader';
import { useCloudConnect, type CloudRemoteKey } from '@/cloud/connect';
import { useCloud } from '@/cloud/store';
import { settingsUi } from './settingsStyles';

const btn =
  'inline-flex items-center justify-center gap-1.5 rounded-[12px] bg-quaternary px-3.5 py-2.5 type-callout-emphasized text-primary hover:bg-quinary active:scale-95 transition-transform';
const primaryBtn =
  'inline-flex items-center justify-center gap-1.5 rounded-pill bg-key-bg px-5 py-2.5 type-body-emphasized text-white hover:brightness-110 disabled:opacity-45';
const field = 'w-full rounded-[12px] border border-divider bg-quaternary px-3.5 py-2.5 type-body text-primary placeholder:text-tertiary';

/**
 * TV Guest PIN remote control page (`/remote?pin=XXXXXX`).
 * Lets guests in the living room control an Android TV with a 6-digit PIN — no account needed.
 */
export default function RemoteGuestPage() {
  const [params] = useSearchParams();
  const serverUrl = useCloud((s) => s.serverUrl);
  const autoDiscovered = useCloud((s) => s.autoDiscovered);
  const connectStatus = useCloudConnect((s) => s.status);
  const guestSession = useCloudConnect((s) => s.guestSession);
  const devices = useCloudConnect((s) => s.devices);
  const connectError = useCloudConnect((s) => s.error);

  const [pin, setPin] = useState(params.get('pin') ?? '');
  const [guestName, setGuestName] = useState('Living Room Guest');
  const [customServer, setCustomServer] = useState(serverUrl ?? '');
  const [searchText, setSearchText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (serverUrl) setCustomServer(serverUrl);
  }, [serverUrl]);

  const targetDevice = guestSession
    ? devices.find((d) => d.deviceId === guestSession.hostDeviceId) ?? null
    : null;
  const targetId = guestSession?.hostDeviceId ?? null;

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const targetServer = autoDiscovered && serverUrl ? serverUrl : customServer.trim();
      await useCloudConnect.getState().joinTvWithPin(pin, guestName.trim() || 'Guest', targetServer);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid or expired PIN');
    } finally {
      setBusy(false);
    }
  };

  const sendKey = (key: CloudRemoteKey) => {
    if (!targetId) return;
    useCloudConnect.getState().sendRemoteInput(targetId, { key });
  };

  const sendSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetId || !searchText.trim()) return;
    useCloudConnect.getState().sendRemoteInput(targetId, { text: searchText.trim() });
    setSearchText('');
  };

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="TV Remote" back={{ to: '/settings/devices', label: 'Devices' }} />
      <div className={settingsUi.body}>
        {!guestSession ? (
          <form className={`${settingsUi.group} flex flex-col gap-3.5 p-5`} onSubmit={handleJoin}>
            <div className="flex items-center gap-3">
              <span className="grid size-10 place-items-center rounded-[12px] bg-key-bg text-white">
                <Tv size={20} />
              </span>
              <div>
                <p className="type-body-emphasized text-primary">Connect to Android TV with Guest PIN</p>
                <p className="type-callout text-secondary">
                  Enter the 6-digit PIN shown on your TV to control playback, queue, volume, and navigation.
                </p>
              </div>
            </div>

            {!autoDiscovered && (
              <input
                type="url"
                className={field}
                placeholder="https://nepapi.example.com"
                value={customServer}
                onChange={(e) => setCustomServer(e.currentTarget.value)}
                required
              />
            )}

            <input
              type="text"
              inputMode="numeric"
              className={`${field} text-center font-mono text-2xl tracking-[0.25em]`}
              placeholder="482-917"
              maxLength={7}
              value={pin}
              onChange={(e) => setPin(e.currentTarget.value)}
              required
            />

            <input
              type="text"
              className={field}
              placeholder="Your name"
              value={guestName}
              onChange={(e) => setGuestName(e.currentTarget.value)}
            />

            {(error || connectError) && <p className="type-callout text-[var(--systemRed)]">{error || connectError}</p>}

            <button type="submit" className={primaryBtn} disabled={busy || pin.replace(/\D/g, '').length !== 6}>
              {busy ? 'Connecting…' : 'Connect to TV'}
            </button>
          </form>
        ) : (
          <div className="flex flex-col gap-4">
            <section className={`${settingsUi.group} flex items-center justify-between gap-3 p-4`}>
              <div className="min-w-0">
                <p className="truncate type-body-emphasized text-primary">{guestSession.hostDeviceName}</p>
                <p className="truncate type-callout text-secondary">
                  {connectStatus === 'connected'
                    ? targetDevice?.state?.track
                      ? `${targetDevice.state.track.title}${targetDevice.state.track.artist ? ` · ${targetDevice.state.track.artist}` : ''}`
                      : 'Connected via Guest PIN'
                    : 'Connecting…'}
                </p>
              </div>
              <button type="button" className={btn} onClick={() => useCloudConnect.getState().leaveGuestSession()}>
                Disconnect
              </button>
            </section>

            {/* Playback & Volume Controls */}
            <section className={`${settingsUi.group} flex flex-col gap-4 p-4`}>
              <div className="flex items-center justify-center gap-3">
                <button type="button" className={btn} onClick={() => targetId && useCloudConnect.getState().sendCommand(targetId, 'previous')}>
                  <SkipBack size={20} />
                </button>
                <button
                  type="button"
                  className={primaryBtn}
                  onClick={() => targetId && useCloudConnect.getState().sendCommand(targetId, targetDevice?.state?.playing ? 'pause' : 'play')}
                >
                  {targetDevice?.state?.playing ? <Pause size={20} /> : <Play size={20} />}
                  {targetDevice?.state?.playing ? 'Pause' : 'Play'}
                </button>
                <button type="button" className={btn} onClick={() => targetId && useCloudConnect.getState().sendCommand(targetId, 'next')}>
                  <SkipForward size={20} />
                </button>
              </div>

              <div className="flex items-center gap-3">
                <button type="button" className={btn} onClick={() => sendKey('MUTE')} aria-label="Mute">
                  <VolumeX size={18} />
                </button>
                <Volume2 size={18} className="text-secondary" />
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={targetDevice?.state?.volume ?? 50}
                  onChange={(e) =>
                    targetId &&
                    useCloudConnect.getState().sendCommand(targetId, 'volume', { value: Number(e.currentTarget.value) })
                  }
                  className="flex-1 accent-key"
                  aria-label="TV Volume"
                />
                <span className="w-9 text-right type-caption-1 text-secondary">
                  {targetDevice?.state?.volume ?? 50}%
                </span>
              </div>
            </section>

            {/* Android TV D-Pad & Search */}
            <section className={`${settingsUi.group} flex flex-col items-center gap-3 p-4`}>
              <div className="grid grid-cols-3 gap-2">
                <span />
                <button type="button" className={btn} onClick={() => sendKey('UP')} aria-label="Up">
                  <ArrowUp size={20} />
                </button>
                <span />
                <button type="button" className={btn} onClick={() => sendKey('LEFT')} aria-label="Left">
                  <ArrowLeft size={20} />
                </button>
                <button type="button" className={primaryBtn} onClick={() => sendKey('OK')} aria-label="Select">
                  <CornerDownLeft size={18} />
                </button>
                <button type="button" className={btn} onClick={() => sendKey('RIGHT')} aria-label="Right">
                  <ArrowRight size={20} />
                </button>
                <button type="button" className={btn} onClick={() => sendKey('BACK')} aria-label="Back">
                  <Undo2 size={18} />
                </button>
                <button type="button" className={btn} onClick={() => sendKey('DOWN')} aria-label="Down">
                  <ArrowDown size={20} />
                </button>
                <button type="button" className={btn} onClick={() => sendKey('HOME')} aria-label="Home">
                  <Home size={18} />
                </button>
              </div>

              <form className="mt-2 flex w-full gap-2" onSubmit={sendSearch}>
                <input
                  className={field}
                  placeholder="Send search query to TV…"
                  value={searchText}
                  onChange={(e) => setSearchText(e.currentTarget.value)}
                />
                <button type="submit" className={btn} disabled={!searchText.trim()}>
                  <Search size={18} />
                </button>
              </form>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
