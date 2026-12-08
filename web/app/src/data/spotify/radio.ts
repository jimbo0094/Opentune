import { fallbackTitle, mainArtist } from '@opentune/shared/addons';
import type { SpotifyTrack } from '@opentune/shared/bridge';
import { fetchSpotifySongRadioByTrackId } from '@/cloud/cloudBridge';
import { best } from '@/data/match/trackMatcher';
import type { Track } from '@/data/music/types';
import { getBridge } from '@/extension/bridge';
import type { Candidate } from '@/playback/queue/builder';
import { matchToYouTube } from './api';

const RADIO_CACHE_TTL_MS = 30 * 60_000;
const MATCH_CONCURRENCY = 4;

const radioCache = new Map<string, { tracks: SpotifyTrack[]; at: number }>();

async function findSpotifySeed(seed: Track): Promise<SpotifyTrack | null> {
  const bridge = getBridge();
  if (!bridge) return null;

  const fullArtist = seed.artists.map((a) => a.name).join(', ').trim();
  const primaryArtist = mainArtist(fullArtist);
  const queries: Array<{ title: string; artist: string }> = [{ title: seed.title, artist: primaryArtist || fullArtist }];
  const stripped = fallbackTitle(seed.title);
  if (stripped && stripped.toLowerCase() !== seed.title.trim().toLowerCase()) {
    queries.push({ title: stripped, artist: primaryArtist || fullArtist });
  }

  for (const q of queries) {
    const queryText = [q.title, q.artist].filter(Boolean).join(' ').trim();
    if (!queryText) continue;
    const hits = await bridge
      .call('spotify.searchTracks', { query: queryText }, { timeoutMs: 15_000 })
      .catch(() => [] as SpotifyTrack[]);
    if (!hits.length) continue;

    const pick = best(
      hits.map((h) => ({
        title: h.title,
        artist: h.artist,
        durationSec: h.durationMs > 0 ? Math.round(h.durationMs / 1000) : null,
        album: h.album,
        raw: h,
      })),
      {
        title: q.title,
        artist: q.artist,
        durationSec: seed.durationSec && seed.durationSec > 0 ? Math.round(seed.durationSec) : null,
        album: seed.album?.name ?? null,
      },
    );
    if (pick) return pick.raw;
  }

  return null;
}

/**
 * Fetches Spotify's personalized Song Radio for [seed] and resolves its picks onto YouTube Music
 * in Spotify's exact order. Returns an empty list if Spotify isn't connected or [seed] isn't
 * found on Spotify (e.g. a regular YouTube video), allowing AutoPlay to fall back to YouTube.
 */
export async function fetchSpotifyRadioCandidates(seed: Track, limit: number): Promise<Candidate[]> {
  const artist = seed.artists.map((a) => a.name).join(', ').trim();
  const cacheKey = `${seed.videoId}|${seed.title.toLowerCase()}|${artist.toLowerCase()}`;

  let spotifyPicks: SpotifyTrack[] | null = null;
  const cached = radioCache.get(cacheKey);
  if (cached && Date.now() - cached.at < RADIO_CACHE_TTL_MS) {
    spotifyPicks = cached.tracks;
  } else {
    const matchedSeed = await findSpotifySeed(seed);
    if (!matchedSeed) return [];
    const tracks = await fetchSpotifySongRadioByTrackId(matchedSeed.id);
    if (!tracks.length) return [];
    spotifyPicks = tracks;
    if (radioCache.size > 40) radioCache.clear();
    radioCache.set(cacheKey, { tracks, at: Date.now() });
  }

  const batch = spotifyPicks.slice(0, Math.min(20, Math.max(limit + 6, 12)));
  const resolved: Array<Track | null> = new Array(batch.length).fill(null);
  let cursor = 0;

  const workers = Array.from({ length: Math.min(MATCH_CONCURRENCY, batch.length) }, async () => {
    while (cursor < batch.length) {
      const idx = cursor++;
      const item = batch[idx]!;
      resolved[idx] = await matchToYouTube(item).catch(() => null);
    }
  });
  await Promise.all(workers);

  const seen = new Set<string>([seed.videoId]);
  const candidates: Candidate[] = [];
  for (const track of resolved) {
    if (!track || seen.has(track.videoId)) continue;
    seen.add(track.videoId);
    candidates.push({ track, isVideo: false });
  }
  return candidates;
}
