import { useState } from 'react';
import { AudioLines, Loader2, Plus, Power, Tv, X } from 'lucide-react';
import { useNavigate } from 'react-router';
import { cloudApi } from '@/cloud/api';
import { useCloudConnect } from '@/cloud/connect';
import { useCloud } from '@/cloud/store';
import type { CloudConnectDevice } from '@/cloud/types';
import { toast } from '@/components/toastStore';
import { useUi } from '@/state/ui';
import { DeviceIcon, doing } from './parts';
import { transferTo, useConnect, useControlling } from './connect';

// Up Next's rows: 55px, [icon] 40px [name] 1fr [mark] 24px, radius 6px.
const row = 'grid h-[55px] w-full grid-cols-[40px_minmax(0,1fr)_24px] items-center gap-x-3 rounded-row px-2.5 text-left hover:bg-quinary';
const icon = 'grid size-10 place-items-center rounded-[8px] bg-quaternary text-secondary';

/**
 * The side panel's Devices (Spotify-style): choose which device plays audio.
 * The entire main player bar, full-screen player, and song clicks automatically
 * control whichever device is selected here.
 */
export function DevicesPanel() {
  const view = useConnect((s) => s.view);
  const name = useConnect((s) => s.saved.name);
  const cloudUser = useCloud((s) => s.user);
  const cloudDeviceName = useCloud((s) => s.deviceName);
  const cloudDevices = useCloudConnect((s) => s.devices);
  const cloudMyId = useCloudConnect((s) => s.myDeviceId);
  const cloudStatus = useCloudConnect((s) => s.status);
  const wakingDeviceId = useCloudConnect((s) => s.wakingDeviceId);
  const guestSession = useCloudConnect((s) => s.guestSession);
  const controlling = useControlling();
  const navigate = useNavigate();
  const close = useUi((s) => s.closeSidePanel);

  const [pairingTv, setPairingTv] = useState<CloudConnectDevice | null>(null);
  const [pairingCode, setPairingCode] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);

  const settings = () => {
    close();
    navigate('/settings/devices');
  };
  const openRemote = () => {
    close();
    navigate('/remote');
  };
  const line = (text: string | null, active: boolean) =>
    text ? <span className={`block truncate type-caption-1 ${active ? 'text-key' : 'text-secondary'}`}>{text}</span> : null;

  const startPairWake = async (tv: CloudConnectDevice) => {
    if (pairingBusy) return;
    setPairingBusy(true);
    try {
      await cloudApi.startTvWakePairing(tv.deviceId);
      setPairingTv(tv);
      setPairingCode('');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not reach TV for wake pairing');
    } finally {
      setPairingBusy(false);
    }
  };

  const confirmPairWake = async () => {
    if (!pairingTv || pairingCode.length !== 6 || pairingBusy) return;
    setPairingBusy(true);
    try {
      await cloudApi.confirmTvWakePairing(pairingTv.deviceId, pairingCode);
      toast(`${pairingTv.deviceName} paired for Wake-to-Play`);
      setPairingTv(null);
      setPairingCode('');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Wrong pairing code — try again');
    } finally {
      setPairingBusy(false);
    }
  };

  const remoteCloudDevices = cloudDevices.filter((d) => d.deviceId !== cloudMyId && d.online !== false);
  const standbyWakeTvs = cloudDevices.filter(
    (d) => d.deviceId !== cloudMyId && d.online === false && d.wakeable && d.serverCanWake,
  );
  const thisDeviceActive = !controlling && !wakingDeviceId;

  return (
    <>
      <div className="flex items-center gap-1.5 px-5 pt-[23px] pb-3">
        <h3 className="flex-1 type-title-2-emphasized">Devices</h3>
        <button
          type="button"
          onClick={close}
          className="grid size-8 place-items-center rounded-full text-secondary hover:bg-quinary hover:text-primary"
          aria-label="Close devices"
        >
          <X size={18} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pb-4">
        {(cloudUser || guestSession) && (
          <div className="mb-3">
            <p className="px-2.5 pb-1.5 type-caption-1 text-secondary">
              {controlling
                ? `Controlling ${controlling.name}`
                : `NepTune Cloud Connect · ${cloudStatus === 'connected' ? 'Live' : 'Connecting…'}`}
            </p>

            {/* Current device (tap to take playback here & silence remote device) */}
            {cloudUser && !guestSession && (
              <button
                type="button"
                className={row}
                onClick={() => {
                  useCloudConnect.getState().takeOverHere();
                  close();
                }}
              >
                <span className={`${icon} ${thisDeviceActive ? 'text-key' : ''}`}>
                  <DeviceIcon form="web" />
                </span>
                <span className="min-w-0">
                  <span className={`block truncate type-body-emphasized ${thisDeviceActive ? 'text-key' : 'text-primary'}`}>
                    {cloudDeviceName || name}
                  </span>
                  {line(thisDeviceActive ? 'This device · Active' : 'Tap to play on this device', thisDeviceActive)}
                </span>
                {thisDeviceActive && <AudioLines size={18} className="text-key" />}
              </button>
            )}

            {/* Other connected Cloud devices (tap to select / transfer playback) */}
            {remoteCloudDevices.map((d) => {
              const track = d.state?.track;
              const isSelected = controlling?.id === d.deviceId;
              const isPlaying = Boolean(d.state?.playing || d.state?.wants);
              const subtitle = track
                ? `${isPlaying ? 'Playing' : 'Paused'} · ${track.title}`
                : isSelected
                  ? 'Selected · Tap any song to play here'
                  : d.wakeable && d.serverCanWake && !d.pairedForWake
                    ? 'Online · Pair wake below'
                    : 'Ready to play';
              return (
                <div key={d.deviceId}>
                  <button
                    type="button"
                    className={row}
                    onClick={() => {
                      useCloudConnect.getState().selectAndTransferToDevice(d.deviceId);
                      close();
                    }}
                  >
                    <span className={`${icon} ${isSelected ? 'text-key' : ''}`}>
                      {d.platform === 'android-tv' ? (
                        <Tv size={18} />
                      ) : (
                        <DeviceIcon form={d.platform === 'web' ? 'web' : 'phone'} />
                      )}
                    </span>
                    <span className="min-w-0">
                      <span className={`block truncate type-body-emphasized ${isSelected ? 'text-key' : 'text-primary'}`}>
                        {d.deviceName}
                      </span>
                      {line(subtitle, isSelected)}
                    </span>
                    {isSelected && <AudioLines size={18} className="text-key" />}
                  </button>
                  {d.wakeable && d.serverCanWake && !d.pairedForWake && (
                    <div className="px-2.5 pb-1.5">
                      <button
                        type="button"
                        disabled={pairingBusy}
                        onClick={() => void startPairWake(d)}
                        className="rounded-md bg-quaternary px-2.5 py-1 type-caption-1 text-primary hover:bg-quinary disabled:opacity-50"
                      >
                        Pair TV for Wake-to-Play
                      </button>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Standby Android TVs reachable from home cloud-server */}
            {standbyWakeTvs.map((tv) => {
              const isWaking = wakingDeviceId === tv.deviceId;
              return (
                <button
                  key={tv.deviceId}
                  type="button"
                  className={row}
                  onClick={() => {
                    if (!tv.pairedForWake) {
                      void startPairWake(tv);
                      return;
                    }
                    useCloudConnect.getState().selectAndTransferToDevice(tv.deviceId);
                    close();
                  }}
                >
                  <span className={`${icon} ${isWaking ? 'text-key' : ''}`}>
                    <Tv size={18} />
                  </span>
                  <span className="min-w-0">
                    <span className={`block truncate type-body-emphasized ${isWaking ? 'text-key' : 'text-primary'}`}>
                      {tv.deviceName}
                    </span>
                    {line(
                      isWaking
                        ? 'Waking TV & launching OpenTune…'
                        : tv.pairedForWake
                          ? 'Standby · Tap to wake & play'
                          : 'Standby · Tap to pair Wake-to-Play',
                      isWaking,
                    )}
                  </span>
                  {isWaking ? (
                    <Loader2 size={16} className="animate-spin text-key" />
                  ) : (
                    <Power size={16} className="text-secondary" />
                  )}
                </button>
              );
            })}

            {/* Inline 6-hex-char pairing confirmation box */}
            {pairingTv && (
              <div className="mx-2 my-2 rounded-[10px] bg-quaternary p-3">
                <p className="type-caption-1 font-medium text-primary">
                  Pair {pairingTv.deviceName}
                </p>
                <p className="mt-0.5 type-caption-1 text-secondary">
                  Enter the 6-character hex code shown on your TV screen (0–9, A–F).
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    type="text"
                    value={pairingCode}
                    onChange={(e) =>
                      setPairingCode(e.target.value.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 6))
                    }
                    placeholder="A1B2C3"
                    className="min-w-0 flex-1 rounded-md bg-tertiary px-2.5 py-1.5 font-mono text-sm tracking-widest text-primary outline-none"
                  />
                  <button
                    type="button"
                    disabled={pairingCode.length !== 6 || pairingBusy}
                    onClick={() => void confirmPairWake()}
                    className="rounded-md bg-key px-3 py-1.5 type-caption-1 font-medium text-white disabled:opacity-40"
                  >
                    {pairingBusy ? '…' : 'Confirm'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPairingTv(null)}
                    className="rounded-md px-2 py-1.5 type-caption-1 text-secondary hover:text-primary"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {remoteCloudDevices.length === 0 && standbyWakeTvs.length === 0 && (
              <p className="px-2.5 py-1.5 type-caption-1 text-secondary">
                Open NepTune on another phone, computer, or TV signed into the same account to control it from here.
              </p>
            )}
          </div>
        )}

        {/* Legacy P2P Connect fallback when not signed into NepTune Cloud */}
        {!cloudUser && !guestSession && (
          !view ? (
            <p className="px-2.5 py-2 type-callout text-secondary">Play on your phone or TV from here, and the other way round.</p>
          ) : (
            <>
              <button className={row} onClick={() => transferTo(view.myId)}>
                <span className={icon}><DeviceIcon form="web" /></span>
                <span className="min-w-0">
                  <span className={`block truncate type-body-emphasized ${view.activeId === view.myId ? 'text-key' : 'text-primary'}`}>{name}</span>
                  {line('This browser', view.activeId === view.myId)}
                </span>
                {view.activeId === view.myId && <AudioLines size={18} className="text-key" />}
              </button>
              {view.devices.map((d) => (
                <button key={d.id} className={row} onClick={() => transferTo(d.id)}>
                  <span className={icon}><DeviceIcon form={d.form} /></span>
                  <span className="min-w-0">
                    <span className={`block truncate type-body-emphasized ${view.activeId === d.id ? 'text-key' : 'text-primary'}`}>{d.name || 'Another device'}</span>
                    {line(doing(d) ?? 'Ready to play', view.activeId === d.id)}
                  </span>
                  {view.activeId === d.id && <AudioLines size={18} className="text-key" />}
                </button>
              ))}
            </>
          )
        )}

        <button className={`${row} mt-1`} onClick={openRemote}>
          <span className={icon}><Tv size={18} /></span>
          <span className="min-w-0">
            <span className="block truncate type-body text-primary">Connect to TV via PIN</span>
            <span className="block truncate type-caption-1 text-secondary">6-digit Guest PIN remote</span>
          </span>
          <span />
        </button>
        {!cloudUser && (
          <button className={`${row} mt-1`} onClick={settings}>
            <span className={icon}><Plus size={18} /></span>
            <span className="truncate type-body text-primary">{view ? 'Device settings' : 'Add your phone'}</span>
            <span />
          </button>
        )}
      </div>
    </>
  );
}
