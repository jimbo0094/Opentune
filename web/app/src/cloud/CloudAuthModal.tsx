import { Cloud, KeyRound, Lock, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from '@/components/toastStore';
import { useCloud } from './store';

const inputClass =
  'w-full rounded-[12px] border border-divider bg-quaternary px-3.5 py-2.5 type-body text-primary placeholder:text-tertiary focus:outline-none focus:ring-2 focus:ring-key';
const primaryBtn =
  'w-full rounded-pill bg-key-bg px-5 py-2.5 type-body-emphasized text-white hover:brightness-110 disabled:opacity-45';
const tabBtn =
  'flex-1 rounded-[10px] py-1.5 type-callout-emphasized transition-colors';

/**
 * Clean NepTune Cloud authentication & Zero-Knowledge Vault unlock modal.
 * When `nepapi.<root-domain>` answered /health automatically, the server URL
 * field is completely hidden for a clean login/register experience.
 */
export function CloudAuthModal() {
  const open = useCloud((s) => s.authModalOpen);
  const close = useCloud((s) => s.closeAuthModal);
  const discoveryState = useCloud((s) => s.discoveryState);
  const serverUrl = useCloud((s) => s.serverUrl);
  const autoDiscovered = useCloud((s) => s.autoDiscovered);
  const serverHealthy = useCloud((s) => s.serverHealthy);
  const authStatus = useCloud((s) => s.authStatus);
  const user = useCloud((s) => s.user);
  const vaultUnlocked = useCloud((s) => s.vaultUnlocked);

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [urlInput, setUrlInput] = useState(serverUrl ?? '');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (serverUrl) setUrlInput(serverUrl);
  }, [serverUrl]);

  useEffect(() => {
    if (authStatus && !authStatus.hasUsers) {
      setMode('register');
    }
  }, [authStatus]);

  if (!open) return null;

  const needsVaultUnlockOnly = Boolean(user && !vaultUnlocked);
  const showServerField = !autoDiscovered;

  const handleConnectServer = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await useCloud.getState().setManualServerUrl(urlInput);
      if (!res.ok) setError(res.error ?? 'Server did not answer /health');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await useCloud.getState().unlockVault(password);
      setPassword('');
      close();
      toast('Zero-Knowledge Vault unlocked');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlock vault');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (!useCloud.getState().serverUrl || !useCloud.getState().serverHealthy) {
        const probe = await useCloud.getState().setManualServerUrl(urlInput);
        if (!probe.ok) {
          setError(probe.error ?? 'Could not connect to NepTune Cloud server');
          return;
        }
      }
      if (mode === 'register') {
        await useCloud.getState().register({
          username: username.trim(),
          displayName: displayName.trim() || undefined,
          password,
          inviteCode: inviteCode.trim() || undefined,
        });
        toast('Welcome to NepTune Cloud');
      } else {
        await useCloud.getState().login({
          username: username.trim(),
          password,
        });
        toast('Signed in to NepTune Cloud');
      }
      setPassword('');
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid animate-fade place-items-center overflow-y-auto bg-scrim p-4 [backdrop-filter:blur(8px)]"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className="flex w-[min(430px,100%)] animate-zoom flex-col rounded-[20px] bg-page px-6 pt-5 pb-6 shadow-glass"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cloud-auth-title"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-[10px] bg-key-bg text-white">
              {needsVaultUnlockOnly ? <Lock size={18} /> : <Cloud size={18} />}
            </span>
            <div>
              <h2 id="cloud-auth-title" className="type-title-3-emphasized text-primary">
                {needsVaultUnlockOnly ? 'Unlock Vault' : 'NepTune Cloud'}
              </h2>
              <p className="type-caption-1 text-secondary">
                {needsVaultUnlockOnly
                  ? `Signed in as ${user?.displayName}`
                  : discoveryState === 'checking'
                    ? 'Connecting to server…'
                    : 'Zero-Knowledge vault, sync & proxy'}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="grid size-8 place-items-center rounded-full text-secondary hover:bg-quinary hover:text-primary"
            onClick={close}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {needsVaultUnlockOnly ? (
          <form className="mt-5 flex flex-col gap-3.5" onSubmit={handleUnlock}>
            <p className="type-callout text-secondary">
              Enter your password to decrypt your YouTube Music, Spotify, and audio add-on credentials locally in this browser tab.
            </p>
            <input
              type="password"
              className={inputClass}
              placeholder="Master password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.currentTarget.value)}
              autoFocus
              required
            />
            {error && <p className="type-callout text-[var(--systemRed)]">{error}</p>}
            <button type="submit" className={primaryBtn} disabled={busy || !password}>
              {busy ? 'Decrypting…' : 'Unlock Vault'}
            </button>
          </form>
        ) : (
          <form className="mt-5 flex flex-col gap-3.5" onSubmit={handleSubmit}>
            {showServerField && (
              <div className="flex flex-col gap-1.5">
                <label className="type-caption-1 text-secondary" htmlFor="cloud-server-url">
                  Server URL
                </label>
                <div className="flex gap-2">
                  <input
                    id="cloud-server-url"
                    type="url"
                    className={inputClass}
                    placeholder="https://nepapi.example.com"
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.currentTarget.value)}
                    required
                  />
                  <button
                    type="button"
                    className="flex-none rounded-[12px] bg-quaternary px-3.5 type-callout-emphasized text-primary hover:bg-quinary disabled:opacity-45"
                    onClick={() => void handleConnectServer()}
                    disabled={busy || !urlInput.trim()}
                  >
                    Check
                  </button>
                </div>
                {serverHealthy && serverUrl && (
                  <p className="type-caption-1 text-green">Connected to {serverUrl}</p>
                )}
              </div>
            )}

            <div className="flex gap-1 rounded-[12px] bg-quaternary p-1">
              <button
                type="button"
                className={`${tabBtn} ${mode === 'login' ? 'bg-page text-primary shadow-sm' : 'text-secondary'}`}
                onClick={() => {
                  setMode('login');
                  setError('');
                }}
              >
                Sign In
              </button>
              <button
                type="button"
                className={`${tabBtn} ${mode === 'register' ? 'bg-page text-primary shadow-sm' : 'text-secondary'}`}
                onClick={() => {
                  setMode('register');
                  setError('');
                }}
              >
                Create Account
              </button>
            </div>

            {mode === 'register' && authStatus && !authStatus.hasUsers && (
              <div className="flex items-center gap-2 rounded-[12px] bg-quinary px-3 py-2 type-caption-1 text-primary">
                <KeyRound size={15} className="flex-none text-key" />
                <span>First account on this server automatically becomes Admin (no invite needed).</span>
              </div>
            )}

            <input
              type="text"
              className={inputClass}
              placeholder="Username"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.currentTarget.value)}
              required
            />

            {mode === 'register' && (
              <input
                type="text"
                className={inputClass}
                placeholder="Display name (optional)"
                value={displayName}
                onChange={(e) => setDisplayName(e.currentTarget.value)}
              />
            )}

            <input
              type="password"
              className={inputClass}
              placeholder={mode === 'register' ? 'Master password (min 8 chars)' : 'Password'}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.currentTarget.value)}
              minLength={mode === 'register' ? 8 : 1}
              required
            />

            {mode === 'register' && authStatus?.requiresInvite && (
              <input
                type="text"
                className={inputClass}
                placeholder="Family invite code (NEPTUNE-XXXX-XXXX)"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.currentTarget.value.toUpperCase())}
                required
              />
            )}

            {error && <p className="type-callout text-[var(--systemRed)]">{error}</p>}

            <button
              type="submit"
              className={primaryBtn}
              disabled={busy || !username.trim() || !password || (showServerField && !urlInput.trim())}
            >
              {busy
                ? mode === 'register'
                  ? 'Creating account…'
                  : 'Signing in…'
                : mode === 'register'
                  ? 'Create Account'
                  : 'Sign In'}
            </button>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
