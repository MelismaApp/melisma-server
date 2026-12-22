/**
 * Deciding whether a search result is the track that was asked for.
 *
 * Wrong lyrics are worse than no lyrics — they are actively misleading, and on a karaoke
 * screen they are unusable in a way an empty screen is not. So the threshold is set where a
 * near-miss is discarded, and every source that finds tracks by name rather than by id has
 * to clear it.
 */

import {
  cleanTrackTitle,
  comparableScripts,
  foldTight,
  similarity,
  splitArtists,
} from './text.ts';
import { toSimplified } from './han.ts';
import type { PlayerId } from './playerId.ts';

export interface TrackQuery {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  /** Bare 22-character id, when the app knew it. Beats every kind of name matching. */
  spotifyId?: string;
  isrc?: string;
  /**
   * The UPC of the album being played, when known. An ISRC names a recording, which is usually on
   * several releases; this says which. Not part of `cacheKey`.
   */
  upc?: string;
  /** The player's own id for the track, when the player is not Spotify. Resolved to an ISRC; not part of `cacheKey`. */
  playerId?: PlayerId;
}

/**
 * The ids a caller names a track by, checked where they arrive.
 *
 * A Spotify id is spliced into URL paths that are requested with the server's own Spotify token, so
 * one like `../../something` would have it fetch an arbitrary path and file the reply as this
 * track's extras. Anything not shaped like the id is dropped, and the lookup falls back to the name.
 * An ISRC is printed with hyphens now and then, so those are removed before it is checked.
 */
export function spotifyIdFrom(value: unknown): string | undefined {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[0-9A-Za-z]{22}$/.test(id) ? id : undefined;
}

export function isrcFrom(value: unknown): string | undefined {
  const isrc = typeof value === 'string' ? value.trim().replace(/-/g, '').toUpperCase() : '';
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc) ? isrc : undefined;
}

/** UPCs arrive zero-padded to 12, 13 or 14 digits depending on who reports them. */
export function sameUpc(a: string | null | undefined, b: string | null | undefined): boolean {
  const bare = (value: string) => value.trim().replace(/^0+/, '');
  return Boolean(a && b && bare(a) && bare(a) === bare(b));
}

/** Apple names a release with its format appended; the other stores do not. */
const RELEASE_FORMAT = /\s+-\s+(single|ep)$/i;

/**
 * Two album names for the same release, for when the UPCs differ: a label can issue each store its
 * own barcode for one album. Exact after folding case, punctuation, script and Apple's format suffix,
 * because a near match between two releases of one song is exactly the case this has to separate.
 */
export function sameAlbum(a: string | null | undefined, b: string | null | undefined): boolean {
  const bare = (value: string) => foldTight(toSimplified(value.trim().replace(RELEASE_FORMAT, '')));
  return Boolean(a && b && bare(a) && bare(a) === bare(b));
}

export const MATCH_THRESHOLD = 0.62;

/** Below this, two comparable artist names are describing different people. */
const ARTIST_CONTRADICTION = 0.35;

export function cleanTitleOf(query: TrackQuery): string {
  return cleanTrackTitle(query.title);
}

export function primaryArtistOf(query: TrackQuery): string {
  return splitArtists(query.artist)[0] ?? query.artist;
}

/**
 * How well a candidate matches, 0..1.
 *
 * Title carries half the weight, artist a third, duration a fifth. A missing or
 * incomparable value scores 0.5 — "unknown", not "wrong" — so the fields that *are* known
 * decide the outcome instead of an absence dragging everything under the threshold.
 */
export function score(
  query: TrackQuery,
  candidateTitle: string,
  candidateArtist: string,
  candidateDurationMs: number,
): number {
  const titleScore = Math.max(
    similarity(query.title, candidateTitle),
    similarity(cleanTitleOf(query), cleanTrackTitle(candidateTitle)),
  );

  let artistScore: number;
  let artistContradicts = false;
  if (!query.artist.trim() || !candidateArtist.trim()) {
    artistScore = 0.5;
  } else if (!comparableScripts(query.artist, candidateArtist)) {
    artistScore = 0.5;
  } else {
    const primary = primaryArtistOf(query);
    artistScore = Math.max(
      similarity(query.artist, candidateArtist),
      similarity(primary, candidateArtist),
      containsFold(candidateArtist, primary) ? 1 : 0,
      // Every credited artist gets a look: catalogues disagree about who is "the" artist
      // on a collaboration.
      ...splitArtists(query.artist).map((one) => similarity(one, candidateArtist)),
    );
    artistContradicts = artistScore < ARTIST_CONTRADICTION;
  }

  // Two comparable names that share almost nothing are not a weak signal, they are a
  // different artist. Weighted at 30% a flat contradiction still scored 0.7 on an exact title
  // and a matching duration — over the threshold — so a title-only search could return an
  // unrelated song that happens to share a common name and a runtime. `Alone` and `Stay` have
  // dozens of those.
  //
  // Note what this does *not* catch: an absent artist, or one in another script. Both come out
  // as 0.5 above, because they are an absence of evidence rather than evidence against.
  if (artistContradicts) return 0;

  let durationScore: number;
  if (query.durationMs <= 0 || candidateDurationMs <= 0) {
    durationScore = 0.5;
  } else {
    const delta = Math.abs(query.durationMs - candidateDurationMs);
    durationScore = delta <= 2_000 ? 1 : delta <= 5_000 ? 0.75 : delta <= 10_000 ? 0.35 : 0;
  }

  return titleScore * 0.5 + artistScore * 0.3 + durationScore * 0.2;
}

/** Best score across every title/artist pair a candidate lists under. */
export function bestScore(
  query: TrackQuery,
  titles: string[],
  artists: string[],
  durationMs: number,
): number {
  const titleList = titles.length > 0 ? titles : [''];
  const artistList = artists.length > 0 ? artists : [''];
  let best = 0;
  for (const title of titleList) {
    for (const artist of artistList) {
      best = Math.max(best, score(query, title, artist, durationMs));
    }
  }
  return best;
}

function containsFold(haystack: string, needle: string): boolean {
  if (!needle.trim()) return false;
  return foldTight(haystack).includes(foldTight(needle));
}

/**
 * The cache key for a track.
 *
 * The Spotify id when there is one, because it identifies the recording rather than
 * describing it. Otherwise title, artist and a two-second duration bucket — the bucket so
 * that two players reporting 255.0s and 255.9s do not split one song into two entries.
 */
export function cacheKey(query: TrackQuery): string {
  if (query.spotifyId) return `sp:${query.spotifyId}`;
  if (query.isrc) return `isrc:${query.isrc.toUpperCase()}`;
  const title = foldTight(query.title);
  const artist = foldTight(primaryArtistOf(query));
  return `q:${title}|${artist}|${Math.floor(query.durationMs / 2000)}`;
}
