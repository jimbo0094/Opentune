import { AudioLines, Pause, Play, Plus, SkipForward, Tv, Volume2 } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useCloudConnect } from '@/cloud/connect';
import { useCloud } from '@/cloud/store';
import { useUi } from '@/state/ui';
import { DeviceIcon, doing } from './parts';
import { transferTo, useConnect } from './connect';

// Up Next's rows: 55px, [icon] 40px [name] 1fr [mark] 24px, radius 6px.
const row = 'grid h-[55px] w-full grid-cols-[40px_minmax(0,1fr)_24px] items-center gap-x-3 rounded-row px-2.5 text-left hover:bg-quinary';
const icon = 'grid size-10 place-items-center rounded-[8px] bg-quaternary text-secondary';

/** The side panel's Devices: where the music plays, and a click moves it there (Connect + NepTune Cloud Connect). */
export function DevicesPanel() {
  const view = useConnect((s) => s.view);
  const name = useConnect((s) => s.saved.name);
  const cloudUser = useCloud((s) => s.user);
  const cloudDevices = useCloudConnect((s) => s.devices);
  const cloudMyId = useCloudConnect((s) => s.myDeviceId);
  const cloudStatus = useCloudConnect((s) => s.status);
  const guestSession = useCloudConnect((s) => s.guestSession);
  const navigate = useNavigate();
  const close = useUi((s) => s.closeSidePanel);
  const settings = () => { close(); navigate('/settings/devices'); };
  const openRemote = () => { close(); navigate('/remote'); };
  const line = (text: string | null, active: boolean) =>
    text ? <span className={`block truncate type-caption-1 ${active ? 'text-key' : 'text-secondary'}`}>{text}</span> : null;

  const remoteCloudDevices = cloudDevices.filter((d) => d.deviceId !== cloudMyId);

  return (
    <>
      <div className="flex items-center gap-1.5 px-5 pt-[23px] pb-3">
        <h3 className="flex-1 type-title-2-emphasized">Devices</h3>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pb-4">
        {(cloudUser || guestSession) && (
          <div className="mb-3">
            <p className="px-2.5 pb-1 type-caption-1 text-secondary">
              NepTune Cloud Connect · {cloudStatus === 'connected' ? 'Live' : 'Connecting…'}
            </p>
            {remoteCloudDevices.map((d) => {
              const track = d.state?.track;
              const playing = Boolean(d.state?.playing);
              const subtitle = track ? `${track.title}${track.artist ? ` · ${track.artist}` : ''}` : d.platform;
              return (
                <div key={d.deviceId} className="mb-1 rounded-[10px] bg-quaternary/50 p-2">
                  <button
                    className="grid w-full grid-cols-[36px_minmax(0,1fr)_20px] items-center gap-x-2.5 text-left"
                    onClick={() => useCloudConnect.getState().transferToDevice(d.deviceId)}
                    title="Transfer playback to this device"
                  >
                    <span className="grid size-9 place-items-center rounded-[8px] bg-quaternary text-secondary">
                      {d.platform === 'android-tv' ? <Tv size={17} /> : <DeviceIcon form={d.platform === 'web' ? 'web' : 'phone'} />}
                    </span>
                    <span className="min-w-0">
                      <span className={`block truncate type-body-emphasized ${playing ? 'text-key' : 'text-primary'}`}>{d.deviceName}</span>
                      {line(subtitle, playing)}
                    </span>
                    {playing && <AudioLines size={16} className="text-key" />}
                  </button>
                  <div className="mt-2 flex items-center gap-2 px-1">
                    <button
                      type="button"
                      className="grid size-7 place-items-center rounded-[6px] bg-quinary text-primary hover:bg-quaternary"
                      onClick={() => useCloudConnect.getState().sendCommand(d.deviceId, playing ? 'pause' : 'play')}
                      aria-label={playing ? 'Pause remote device' : 'Play remote device'}
                    >
                      {playing ? <Pause size={14} /> : <Play size={14} />}
                    </button>
                    <button
                      type="button"
                      className="grid size-7 place-items-center rounded-[6px] bg-quinary text-primary hover:bg-quaternary"
                      onClick={() => useCloudConnect.getState().sendCommand(d.deviceId, 'next')}
                      aria-label="Next track on remote device"
                    >
                      <SkipForward size={14} />
                    </button>
                    <Volume2 size={14} className="ml-1 text-secondary" />
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={d.state?.volume ?? 50}
                      onChange={(e) =>
                        useCloudConnect.getState().sendCommand(d.deviceId, 'volume', { value: Number(e.currentTarget.value) })
                      }
                      className="min-w-0 flex-1 accent-key"
                      aria-label={`Volume for ${d.deviceName}`}
                    />
                  </div>
                </div>
              );
            })}
            {remoteCloudDevices.length === 0 && (
              <p className="px-2.5 py-1.5 type-caption-1 text-secondary">
                No other devices signed in on your cloud account right now.
              </p>
            )}
          </div>
        )}

        {!view ? (
          !cloudUser && <p className="px-2.5 py-2 type-callout text-secondary">Play on your phone or TV from here, and the other way round.</p>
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
        )}
        <button className={`${row} mt-1`} onClick={openRemote}>
          <span className={icon}><Tv size={18} /></span>
          <span className="min-w-0">
            <span className="block truncate type-body text-primary">Connect to TV via PIN</span>
            <span className="block truncate type-caption-1 text-secondary">6-digit Guest PIN remote</span>
          </span>
          <span />
        </button>
        <button className={`${row} mt-1`} onClick={settings}>
          <span className={icon}><Plus size={18} /></span>
          <span className="truncate type-body text-primary">{view ? 'Device settings' : 'Add your phone'}</span>
          <span />
        </button>
      </div>
    </>
  );
}
