import { describe, expect, it } from 'vitest';
import { buildSapisidAuthorization, decryptVaultSlot, deriveVaultKey, encryptVaultSlot } from './crypto';
import { deriveAutoDiscoveryUrl, normalizeServerUrl } from './discovery';
import { useLyricsSettings } from '../lyrics/settings';

describe('NepTune Cloud Auto-Discovery', () => {
  it('derives https://nepapi.<root-domain> for self-hosted domains', () => {
    expect(deriveAutoDiscoveryUrl('music.example.com')).toBe('https://nepapi.example.com');
    expect(deriveAutoDiscoveryUrl('neptune.mydomain.org')).toBe('https://nepapi.mydomain.org');
    expect(deriveAutoDiscoveryUrl('example.com')).toBe('https://nepapi.example.com');
    expect(deriveAutoDiscoveryUrl('music.sub.example.co.uk')).toBe('https://nepapi.example.co.uk');
  });

  it('skips auto-discovery on localhost, github.io, and IP literals', () => {
    expect(deriveAutoDiscoveryUrl('localhost')).toBeNull();
    expect(deriveAutoDiscoveryUrl('127.0.0.1')).toBeNull();
    expect(deriveAutoDiscoveryUrl('justshivv.github.io')).toBeNull();
    expect(deriveAutoDiscoveryUrl('foo.local')).toBeNull();
    expect(deriveAutoDiscoveryUrl('[::1]')).toBeNull();
  });

  it('normalizes user-entered server URLs', () => {
    expect(normalizeServerUrl('nepapi.example.com/')).toBe('https://nepapi.example.com');
    expect(normalizeServerUrl('https://nepapi.example.com///')).toBe('https://nepapi.example.com');
    expect(normalizeServerUrl('http://localhost:8790/')).toBe('http://localhost:8790');
    expect(normalizeServerUrl('')).toBeNull();
  });
});

describe('NepTune Cloud Zero-Knowledge Web Crypto', () => {
  it('derives PBKDF2 key and roundtrips AES-256-GCM vault slots with AAD', async () => {
    const key = await deriveVaultKey('MasterPass123!', {
      algorithm: 'PBKDF2-SHA256',
      salt: 'random-salt-1234567890',
      params: { iterations: 10_000 },
    });
    expect(key.byteLength).toBe(32);

    const secretPayload = { sp_dc: 'AQB-test-spotify-cookie', deviceId: 'dev123' };
    const sealed = await encryptVaultSlot(key, secretPayload, 'spotify');
    expect(sealed.aad).toBe('neptune-vault:v1:spotify');
    expect(sealed.ciphertext).not.toContain('AQB-test');

    const opened = await decryptVaultSlot<typeof secretPayload>(key, sealed);
    expect(opened).toEqual(secretPayload);

    // Wrong key must fail AES-GCM authentication
    const wrongKey = await deriveVaultKey('WrongPass999!', {
      algorithm: 'PBKDF2-SHA256',
      salt: 'random-salt-1234567890',
      params: { iterations: 10_000 },
    });
    await expect(decryptVaultSlot(wrongKey, sealed)).rejects.toThrow();
  });

  it('builds SAPISIDHASH / SAPISID1PHASH / SAPISID3PHASH headers from YTM cookies', async () => {
    const header = await buildSapisidAuthorization(
      'SAPISID=aaa; __Secure-1PAPISID=bbb; __Secure-3PAPISID=ccc',
      'https://music.youtube.com',
    );
    expect(header).toMatch(/^SAPISIDHASH \d+_[0-9a-f]{40} SAPISID1PHASH \d+_[0-9a-f]{40} SAPISID3PHASH \d+_[0-9a-f]{40}$/);
  });

  it('applies remote lyrics settings with canonical 17-source parity', () => {
    const rest = useLyricsSettings
      .getState()
      .order.filter((id) => id !== 'simpmusic' && id !== 'netease' && id !== 'better-lyrics');
    useLyricsSettings.getState().applyRemote({
      order: ['simpmusic', 'netease', 'better-lyrics', 'unknown-future-provider', ...rest],
      disabled: ['genius', 'netease'],
      preferWordSynced: false,
      paxsenixKey: 'px-cloud-secret',
    });

    const state = useLyricsSettings.getState();
    expect(state.order[0]).toBe('simpmusic');
    expect(state.order[1]).toBe('netease');
    expect(state.order[2]).toBe('better-lyrics');
    expect(state.order).toHaveLength(17);
    expect(state.disabled).toEqual(['genius', 'netease']);
    expect(state.preferSyllables).toBe(false);
    expect(state.paxsenixKey).toBe('px-cloud-secret');
  });

  it('computes effective web crossfade from global automix minus local per-device disable', async () => {
    const { effectiveCrossfadeSec } = await import('../state/player');
    expect(effectiveCrossfadeSec({ automix: true, automixDisabledLocally: false, automixSeconds: 0, crossfadeSec: 0 })).toBe(6);
    expect(effectiveCrossfadeSec({ automix: true, automixDisabledLocally: false, automixSeconds: 8, crossfadeSec: 0 })).toBe(8);
    expect(effectiveCrossfadeSec({ automix: true, automixDisabledLocally: true, automixSeconds: 8, crossfadeSec: 0 })).toBe(0);
    expect(effectiveCrossfadeSec({ automix: true, automixDisabledLocally: true, automixSeconds: 8, crossfadeSec: 3 })).toBe(3);
  });
});
