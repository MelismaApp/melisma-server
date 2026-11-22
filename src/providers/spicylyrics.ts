/**
 * Spicy Lyrics' API: community word syncs, with Apple's and Spotify's files behind them.
 *
 * Asked by Spotify id, else ISRC, else a search taken only on an exact tier. The secret key is the
 * owner's; their terms expect a server to hold it and serve its own users, and bind that server to
 * attribution (the envelope's credit fields, from `UploadAttribution`), to a key on every route that
 * serves the words (so this source is off while the local network may look up without one), and to
 * not archiving them or handing them out as files: see `spicyTerms.ts` for what is deleted and when,
 * and what is refused.
 */

import { cleanTitleOf, primaryArtistOf, type TrackQuery } from '../match.ts';
import { backOff, json, query } from '../http.ts';
import { document, line, type LyricLine, type LyricsDocument, type Syllable } from '../model.ts';
import type { Config } from '../config.ts';
import type { Provider, ProviderAnswer, ProviderContext } from './types.ts';

const API = 'https://api.spicylyrics.org/v1';
export const SPICY_LYRICS_URL = 'https://spicylyrics.org';
const SPOTIFY_ID = /^[0-9A-Za-z]{22}$/;
const ISRC = /^[A-Z0-9]{12}$/;

/** What the API says about where a file came from, and who made it. Kept as the raw row's note, and deleted with it. */
export interface SpicyAttribution {
  source: 'spicy_lyrics' | 'apple_music' | 'spotify' | null;
  maker?: { name: string; url?: string };
  uploader?: { name: string; url?: string };
}

interface Envelope<T> {
  Status?: number;
  Body?: T;
}

interface Person {
  username?: string;
  url?: string;
}

interface SpicySyllable {
  Text?: string;
  StartTime?: number;
  EndTime?: number;
  /** Runs into the next syllable with no space. The model's `partOfWord` looks the other way. */
  IsPartOfWord?: boolean;
  TransliteratedText?: string;
}

interface SpicyVocal {
  StartTime?: number;
  EndTime?: number;
  TranslatedText?: string;
  Syllables?: SpicySyllable[];
}

interface SpicyContent {
  Type?: string;
  OppositeAligned?: boolean;
  StartTime?: number;
  EndTime?: number;
  Text?: string;
  TranslatedText?: string;
  TransliteratedText?: string;
  Lead?: SpicyVocal;
  Background?: SpicyVocal[];
}

export interface SpicyBody {
  Type?: string;
  Content?: SpicyContent[];
  Lines?: Array<{ Text?: string; TranslatedText?: string }>;
  SongWriters?: string[];
  id?: string;
  ids?: { spotify?: string; isrc?: string };
  source?: string;
  UploadAttribution?: { Uploader?: Person; Maker?: Person };
}

interface SearchResult {
  id?: string;
  ids?: { isrc?: string };
  tier?: string;
}

export const spicylyrics: Provider = {
  id: 'spicylyrics',
  label: 'Spicy Lyrics',
  description:
    'Community word syncs, with Apple Music and Spotify behind them, by Spotify id or ISRC. Needs an ' +
    'application secret key, and a key on every lookup: off while the local network may look up without one.',
  requires: ['spicyLyricsKey'],
  wordLevel: true,
  usesIsrc: true,

  isConfigured(config) {
    // Their terms: never on a route anyone can read without a key.
    return Boolean(config.secrets.spicyLyricsKey) && !config.allowLocalNetwork;
  },

  async fetch(track: TrackQuery, ctx: ProviderContext): Promise<ProviderAnswer | null> {
    // The Spotify id first: an ISRC links to one release and can miss a sync the id finds.
    let id = track.spotifyId && SPOTIFY_ID.test(track.spotifyId) ? track.spotifyId : null;
    if (!id && track.isrc && ISRC.test(track.isrc.toUpperCase())) id = track.isrc.toUpperCase();
    let match = 1;
    if (!id) {
      const found = await search(track, ctx);
      if (!found) return null;
      id = found.id;
      match = found.match;
    }

    const reply = await json<Envelope<SpicyBody>>(`${API}/lyrics/${id}`, { headers: headers(ctx.config) });
    if (!reply.result.ok) return refused(reply.result, ctx);

    const body = reply.value?.Body;
    const doc = body ? toDocument(body) : null;
    if (!doc || doc.lines.length === 0) {
      ctx.log('warn', `spicylyrics: ${id} answered with nothing the reader could use`);
      return null;
    }
    const isrc = body?.ids?.isrc?.toUpperCase();
    if (isrc && ISRC.test(isrc) && !track.isrc) ctx.learn({ isrc });

    return {
      doc,
      match,
      raw: { body: reply.result.body, contentType: 'application/json' },
      note: JSON.stringify(attributionOf(body!)),
    };
  },

  async test(ctx: ProviderContext) {
    // Blinding Lights, by Spotify id: the exact lookup the app makes.
    const reply = await json<Envelope<SpicyBody>>(`${API}/lyrics/0VjIjW4GlUZAMYd2vXMi3b`, {
      headers: headers(ctx.config),
    });
    const { status, ms } = reply.result;
    if (status === 401 || status === 403) return { ok: false, ms, detail: `the key was refused (${status}): ${apiError(reply.result.body)}` };
    if (status === 429) return { ok: false, ms, detail: 'rate limited; try again shortly' };
    if (status === 404) return { ok: true, ms, detail: 'key accepted; the test track has no lyrics there' };
    if (!reply.result.ok) return { ok: false, ms, detail: `HTTP ${status}` };
    const body = reply.value?.Body;
    const doc = body ? toDocument(body) : null;
    if (!doc) return { ok: false, ms, detail: 'answered, but not in a shape the reader knows' };
    return { ok: true, ms, detail: `key works: ${doc.kind} lyrics, ${doc.lines.length} lines, from ${sourceLabel(attributionOf(body!).source)}` };
  },

  reparse: (body) => {
    try {
      const parsed = JSON.parse(body) as Envelope<SpicyBody> | SpicyBody;
      const inner = 'Body' in parsed && parsed.Body ? parsed.Body : (parsed as SpicyBody);
      return toDocument(inner);
    } catch {
      return null;
    }
  },
};

function headers(config: Config): Record<string, string> {
  return { Authorization: `Bearer ${config.secrets.spicyLyricsKey}` };
}

/** A refusal or an outage, never a miss: nothing here is cached as "no lyrics". */
function refused(result: { status: number; body: string; error?: string; retryAfterMs?: number }, ctx: ProviderContext): null {
  if (result.status === 404) return null;
  if (result.status === 401 || result.status === 403) {
    ctx.unreachable(`the key was refused (${result.status}): ${apiError(result.body)}`);
    return null;
  }
  if (result.status === 503 || result.status === 429) {
    // The transport already backs a 429 off; a 503 with Retry-After is their look-up backend busy.
    if (result.status === 503) backOff(API, result.retryAfterMs ?? 60_000);
    ctx.unreachable(`${result.error ?? `HTTP ${result.status}`}; asking again later`);
    return null;
  }
  ctx.unreachable(`HTTP ${result.status}`);
  return null;
}

function apiError(body: string): string {
  try {
    const parsed = JSON.parse(body) as Envelope<{ error?: string; message?: string }>;
    return parsed.Body?.message ?? parsed.Body?.error ?? 'no detail';
  } catch {
    return 'no detail';
  }
}

/** By name, taken only when the API itself calls the match exact: a `version` is another recording. */
async function search(track: TrackQuery, ctx: ProviderContext): Promise<{ id: string; match: number } | null> {
  const reply = await json<Envelope<{ results?: SearchResult[] }>>(
    `${API}/tracks/search?${query({
      title: cleanTitleOf(track),
      artist: primaryArtistOf(track),
      album: track.album || undefined,
      duration: track.durationMs > 0 ? (track.durationMs / 1000).toFixed(3) : undefined,
    })}`,
    { headers: headers(ctx.config) },
  );
  if (!reply.result.ok) return refused(reply.result, ctx);
  const first = reply.value?.Body?.results?.[0];
  if (!first?.id || first.tier !== 'exact' || !SPOTIFY_ID.test(first.id)) return null;
  return { id: first.id, match: 1 };
}

export function attributionOf(body: SpicyBody): SpicyAttribution {
  const source = body.source === 'spicy_lyrics' || body.source === 'apple_music' || body.source === 'spotify' ? body.source : null;
  const person = (who?: Person) => (who?.username ? { name: who.username, url: who.url } : undefined);
  return {
    source,
    maker: source === 'spicy_lyrics' ? person(body.UploadAttribution?.Maker) : undefined,
    uploader: source === 'spicy_lyrics' ? person(body.UploadAttribution?.Uploader) : undefined,
  };
}

/** How the envelope names the source, as their terms ask. */
export function sourceLabel(source: SpicyAttribution['source']): string {
  switch (source) {
    case 'spicy_lyrics':
      return 'Spicy Lyrics';
    case 'apple_music':
      return 'Apple Music via Spicy Lyrics';
    case 'spotify':
      return 'Spotify via Spicy Lyrics';
    default:
      return 'Spicy Lyrics (source not identified)';
  }
}

/** The people behind a community sync, for the app's credit line. Nothing for Apple's or Spotify's file. */
export function creditsOf(attribution: SpicyAttribution): Array<{ text: string; url?: string }> {
  if (attribution.source !== 'spicy_lyrics') return [];
  const { maker, uploader } = attribution;
  if (maker && uploader && maker.name === uploader.name) {
    return [{ text: `Made and uploaded by ${maker.name}`, url: maker.url ?? uploader.url }];
  }
  const credits: Array<{ text: string; url?: string }> = [];
  if (maker) credits.push({ text: `Made by ${maker.name}`, url: maker.url });
  if (uploader) credits.push({ text: `Uploaded by ${uploader.name}`, url: uploader.url });
  return credits;
}

export function parseAttribution(note: string | null | undefined): SpicyAttribution | null {
  if (!note) return null;
  try {
    const parsed = JSON.parse(note) as SpicyAttribution;
    return parsed && typeof parsed === 'object' && 'source' in parsed ? parsed : null;
  } catch {
    return null;
  }
}

// ---- their shape, into the model ------------------------------------------

/** Scripts the app romanizes itself; a reading written in for one would stop it doing the whole line. */
const ROMANIZABLE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Greek}]/u;

const ms = (seconds: number | undefined) => Math.max(0, Math.round((seconds ?? 0) * 1000));

export function toDocument(body: SpicyBody): LyricsDocument | null {
  const type = (body.Type ?? '').toLowerCase();
  const songWriters = (body.SongWriters ?? []).map((name) => name.trim()).filter(Boolean);
  if (body.Content && type !== 'static') {
    return document(type === 'syllable' ? syllableLines(body.Content) : plainLines(body.Content), { songWriters });
  }
  if (body.Lines) {
    const lines = body.Lines.flatMap((entry) => {
      const text = entry.Text?.trim();
      return text ? [line({ text, translated: entry.TranslatedText?.trim() || undefined })] : [];
    });
    return document(lines, { songWriters, kind: 'static' });
  }
  return null;
}

function syllableLines(content: SpicyContent[]): LyricLine[] {
  const lines: LyricLine[] = [];
  let count = 0;
  for (const item of content) {
    if ((item.Type ?? '').toLowerCase() === 'interlude') continue;
    const lead = syllables(item.Lead?.Syllables ?? []);
    const groups = (item.Background ?? []).map((group) => ({ group, syllables: syllables(group.Syllables ?? []) })).filter((g) => g.syllables.length > 0);
    if (lead.length === 0 && groups.length === 0) continue;
    count++;
    const agent = item.OppositeAligned ? 'v2' : 'v1';
    const all = [...lead, ...groups.flatMap((g) => g.syllables)];
    const startMs = item.Lead?.StartTime !== undefined ? ms(item.Lead.StartTime) : item.StartTime !== undefined ? ms(item.StartTime) : Math.min(...all.map((s) => s.startMs));
    const endMs = item.Lead?.EndTime !== undefined ? ms(item.Lead.EndTime) : item.EndTime !== undefined ? ms(item.EndTime) : Math.max(...all.map((s) => s.endMs));
    if (lead.length > 0) {
      lines.push(line({
        text: textOf(lead), syllables: lead, startMs, endMs, agent, oppositeAligned: Boolean(item.OppositeAligned),
        translated: (item.Lead?.TranslatedText ?? item.TranslatedText)?.trim() || undefined, key: `L${count}`,
      }));
    }
    for (const { group, syllables: backing } of groups) {
      lines.push(line({
        role: 'background', text: textOf(backing), syllables: backing,
        startMs: group.StartTime !== undefined ? ms(group.StartTime) : Math.min(...backing.map((s) => s.startMs)),
        endMs: group.EndTime !== undefined ? ms(group.EndTime) : Math.max(...backing.map((s) => s.endMs)),
        agent, oppositeAligned: Boolean(item.OppositeAligned), translated: group.TranslatedText?.trim() || undefined,
      }));
    }
  }
  return lines;
}

function plainLines(content: SpicyContent[]): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const item of content) {
    if ((item.Type ?? '').toLowerCase() === 'interlude') continue;
    const text = item.Text?.trim();
    if (!text || item.StartTime === undefined) continue;
    lines.push(line({
      text, startMs: ms(item.StartTime), endMs: ms(item.EndTime ?? item.StartTime),
      agent: item.OppositeAligned ? 'v2' : 'v1', oppositeAligned: Boolean(item.OppositeAligned),
      translated: item.TranslatedText?.trim() || undefined, romanized: item.TransliteratedText?.trim() || undefined,
      key: `L${lines.length + 1}`,
    }));
  }
  return lines;
}

/**
 * Their syllables as the model's. `IsPartOfWord` says a syllable runs into the next; `partOfWord` says
 * one continues the previous, so each takes the flag from the one before. Readings are kept only when
 * the line can be read whole: a syllable without one in a script the app romanizes itself leaves the
 * line to the app, and a gap elsewhere reads as its own text.
 */
function syllables(raw: SpicySyllable[]): Syllable[] {
  const usable = raw.filter((s) => s.Text !== undefined && s.StartTime !== undefined);
  const readings = usable.map((s) => s.TransliteratedText?.trim() || undefined);
  const anyReading = readings.some(Boolean);
  const unreadable = usable.some((s, i) => !readings[i] && ROMANIZABLE.test(s.Text ?? ''));
  return usable.map((s, i) => ({
    text: s.Text ?? '',
    startMs: ms(s.StartTime),
    endMs: ms(s.EndTime ?? s.StartTime),
    partOfWord: i > 0 && usable[i - 1]!.IsPartOfWord === true,
    romanized: anyReading && !unreadable ? (readings[i] ?? s.Text?.trim()) : undefined,
  }));
}

function textOf(parts: Syllable[]): string {
  return parts.map((s, i) => (i > 0 && !s.partOfWord ? ' ' : '') + s.text).join('').trim();
}
