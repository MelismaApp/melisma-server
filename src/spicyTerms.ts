/**
 * Spicy Lyrics' terms, where they bind what the server keeps and what it hands out.
 *
 * Its lyrics are not archived, and so are never merged into another source's: its document is
 * served when it is the best answer, borrowing what it lacks from the others, and it is not used
 * otherwise, while the other sources are merged and kept as they always were (`mergeApart`). A
 * response is held for at most twenty-eight
 * days from the moment it was fetched, then deleted with the document made from it; the merge of
 * the other sources is served from then on, and the source is asked again the next time the track
 * is. That happens on a timer and at boot, not when a track is looked up, so a song nobody plays
 * again is deleted all the same. Twenty-eight rather than the thirty the terms give, so the hour
 * between sweeps never crosses it.
 *
 * They are served to the app, in its envelope, and in no other shape: not as a file, not as the
 * structured document, not as the response as it arrived, and not into a backup.
 */

import type { Store } from './db.ts';
import type { Provenance } from './model.ts';

/** The source, and a contribution made in its name: refused now, and swept if one was ever stored. */
const IDS = ['spicylyrics', 'app:spicylyrics'];

export const SPICY_KEEP_MS = 28 * 86_400_000;
export const SPICY_SWEEP_MS = 3_600_000;

export const SPICY_REFUSAL =
  "Spicy Lyrics' terms: lyrics that came through it are served only to the app, never as a file, a document or a raw response";

export function isSpicyLyrics(provider: string): boolean {
  return IDS.includes(provider);
}

/**
 * The first merge version that borrows nothing from it. A document from before could hold its
 * readings or translation on some lines and name another source for them, since only the first
 * donor was recorded; so for those, having been a candidate is enough to count.
 */
const KEPT_APART_SINCE = 3;

/** As much of a merged document as says where it came from. */
export interface Sourced {
  provenance: Provenance;
  candidates?: Array<{ provider: string }>;
  algorithmVersion?: number;
  expiresAt?: number;
}

/** Whether any part of a merged document came through Spicy Lyrics, or may have. */
export function fromSpicyLyrics(document: Sourced): boolean {
  return parts(document).length > 0;
}

function parts(document: Sourced): string[] {
  const { provenance } = document;
  const named = [
    provenance.timing,
    ...(provenance.syllables ?? []),
    provenance.translation,
    provenance.romanization,
    provenance.background,
    ...(provenance.songWriters ?? []),
  ];
  if ((document.algorithmVersion ?? 0) < KEPT_APART_SINCE) {
    named.push(...(document.candidates ?? []).map((candidate) => candidate.provider));
  }
  return [...new Set(named.filter((id): id is string => typeof id === 'string' && isSpicyLyrics(id)))];
}

/**
 * Marks a document with a part from Spicy Lyrics with when it has to be gone: the fetch of the
 * response it was built from, plus the cap. Written on the document rather than looked up later,
 * because the response can be replaced by a newer one while this document is still the one cached,
 * and the newer fetch's deadline is not this document's.
 */
export function stampExpiry<T extends Sourced | null>(
  document: T,
  candidates: Array<{ provider: string; fetchedAt?: number }>,
): T {
  if (!document || !fromSpicyLyrics(document)) return document;
  const fetched = candidates
    .filter((candidate) => isSpicyLyrics(candidate.provider) && candidate.fetchedAt !== undefined)
    .map((candidate) => candidate.fetchedAt!);
  return fetched.length === 0 ? document : { ...document, expiresAt: Math.min(...fetched) + SPICY_KEEP_MS };
}

/**
 * When a document's Spicy Lyrics parts have to be gone. Null for a document with none. What was
 * written on it when it was built; for one from before that was written, the oldest fetch among
 * the responses held, plus the cap, and zero when none is held, since nothing then says the words
 * are in time.
 */
export function spicyExpiry(store: Store, key: string, document: Sourced): number | null {
  const named = parts(document);
  if (named.length === 0) return null;
  if (typeof document.expiresAt === 'number') return document.expiresAt;
  const held = store.getRaw(key);
  let oldest = Infinity;
  for (const id of named) {
    const raw = held.find((row) => row.provider === id);
    if (!raw) return 0;
    oldest = Math.min(oldest, raw.fetchedAt);
  }
  return oldest + SPICY_KEEP_MS;
}

/**
 * Deletes what is past its time: the responses, and the merged documents built on them. For one
 * track with `key`, which is what a read does on its way to the cache; for all of them without.
 *
 * A document that goes leaves the merge of the other sources in its place, where one was kept, and
 * otherwise an entry to be rebuilt from the responses still archived (see `Store.dropMerged`).
 */
export function sweepSpicyLyrics(store: Store, now = Date.now(), key?: string): { raw: number; documents: number } {
  let documents = 0;
  for (const entry of store.entriesMentioning(IDS[0], key)) {
    if (expired(store, entry.key, entry.merged, now)) {
      store.dropMerged(entry.key);
      for (const id of IDS) store.forgetAttempt(entry.key, id);
      documents++;
    }
  }
  return { raw: deleteExpiredRaw(store, now, key), documents };
}

/**
 * Deletes the responses that are past their time, so nothing is rebuilt from one. And checkpoints
 * for whatever has been deleted so far, here and before it: every deletion path ends in this.
 */
export function deleteExpiredRaw(store: Store, now = Date.now(), key?: string): number {
  const deleted = store.deleteRawBefore(IDS, now - SPICY_KEEP_MS, key);
  store.settle();
  return deleted;
}

function expired(store: Store, key: string, merged: string, now: number): boolean {
  let document: Partial<Sourced>;
  try {
    document = JSON.parse(merged) as Partial<Sourced>;
  } catch {
    // It names the source and cannot be read, so it cannot be shown to be in time.
    return true;
  }
  if (!document?.provenance) return true;
  const expiry = spicyExpiry(store, key, document as Sourced);
  return expiry !== null && expiry <= now;
}

/** Everything of Spicy Lyrics' in a copy of the database, whatever its age. For a backup. */
export function stripSpicyLyrics(copy: Store): { raw: number; documents: number } {
  return sweepSpicyLyrics(copy, Number.MAX_SAFE_INTEGER);
}

/**
 * Stops a source's response being merged from. For every other source it stays on disk, marked,
 * as evidence. Spicy Lyrics' is deleted, since a marked copy is still a copy, and the document
 * built on it goes with it rather than waiting for the next sweep.
 *
 * Not an expiry: what is recorded of having asked the source stays, as it does for any other, so
 * an answer withdrawn as the wrong recording is not fetched straight back on the next play.
 */
export function withdrawRaw(store: Store, key: string, provider: string, note: string): void {
  if (!isSpicyLyrics(provider)) return store.supersedeRaw(key, provider, note);
  store.deleteRaw(key, provider);
  for (const entry of store.entriesMentioning(IDS[0], key)) {
    let document: Partial<Sourced> | null = null;
    try {
      document = JSON.parse(entry.merged) as Partial<Sourced>;
    } catch {
      // Unreadable, and it names the source: it goes.
    }
    if (!document?.provenance || fromSpicyLyrics(document as Sourced)) store.dropMerged(entry.key);
  }
  store.settle();
}
