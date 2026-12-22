/**
 * What listeners have said about how songs are read: a song's language, lines in another, and how
 * particular characters are said. The app exports them to a file, the file is uploaded on the admin
 * page, and every phone fetches the merged set. The contract is in `docs/CACHE-SERVER.md`; the
 * matching and the merge are the app's own (`Corrections.kt`), so both sides agree on what is one item.
 *
 * Held apart from the lyrics, so nothing done to a track's lyrics touches them. No lyrics in them
 * either: a line is a digest, and a reading names only the characters it is for.
 */

import { createHash } from 'node:crypto';

import type { LanguageTag, Store } from './db.ts';
import { foldHan } from './hokkien.ts';
import { isLanguage, type Language } from './language.ts';
import { isrcFrom, spotifyIdFrom } from './match.ts';

export const CORRECTIONS_FORMAT = 'melisma-corrections';
export const CORRECTIONS_VERSION = 1;

/** The most the app will read. */
const SERVED_MAX_BYTES = 8 * 1024 * 1024;

/** The most an upload may be or leave held: less than that, so there is room to take choices back. */
export const CORRECTIONS_MAX_BYTES = 8_000_000;

/** The latest a choice in an upload may say it was made. Short of the largest whole number, so one made later has a time to have. */
const LATEST_UPLOADED = 8_640_000_000_000_000;

const MAX_NAME = 500;
const MAX_TEXT = 12;
const MAX_READING = 200;
const LENGTH_TOLERANCE_MS = 3_000;
const LINE = /^[0-9a-f]{16}$/;

/** Letters with whatever marks they carry, and a tone number for Jyutping. As the app checks it. */
const SYLLABLE = /^[\p{L}\p{M}]{1,12}[0-9]?$/u;

/** A Japanese reading: hiragana, and the mark that lengthens a vowel. */
const KANA = /^[\u3041-\u3096\u30fc]{1,30}$/;

/**
 * What a reading can be corrected in. Japanese is not among the languages a song or a line can be
 * marked as (`Language`): a song in Japanese says so by itself.
 */
type SpokenLanguage = Language | 'ja';

/** A value and when it was chosen. Null is the choice to have none, and is kept like any other. */
interface Chosen {
  language: Language | null;
  at: number;
}

export interface SongIdentity {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  spotifyId?: string;
  isrc?: string;
}

interface ReadingFix {
  language: SpokenLanguage;
  text: string;
  from?: string;
  /** A syllable to each character of `text`, or for Japanese the kana for all of it. */
  reading: string | null;
  line?: string;
  position?: number;
  at: number;
}

export interface SongCorrections {
  song: SongIdentity;
  /** Where it stands in the list, which settles which of two is meant when a song fits both. */
  order: number;
  language?: Chosen;
  /** By line digest. */
  lines: Map<string, Chosen>;
  /** By `readingId`. */
  readings: Map<string, ReadingFix>;
}

export interface Corrections {
  songs: SongList;
  everywhere: Map<string, ReadingFix>;
}

// ---- songs -----------------------------------------------------------------

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Any one way of recognising a song is enough. Ids that differ do not make two songs: a single and
 * its album have a Spotify id each, a reissue a new ISRC, and all are sung the same.
 */
export function isSameSong(a: SongIdentity, b: SongIdentity): boolean {
  if (a.isrc && a.isrc === b.isrc) return true;
  if (a.spotifyId && a.spotifyId === b.spotifyId) return true;
  if (!a.title.trim() || !sameName(a.title, b.title) || !sameName(a.artist, b.artist)) return false;
  return a.durationMs <= 0 || b.durationMs <= 0 || Math.abs(a.durationMs - b.durationMs) <= LENGTH_TOLERANCE_MS;
}

/**
 * Whether one entry can stand for both without forgetting an id either is known by. A single and its
 * album stay two entries, each found by its own, and are read as one song.
 */
export function canHold(a: SongIdentity, b: SongIdentity): boolean {
  return (
    isSameSong(a, b) &&
    (!a.spotifyId || !b.spotifyId || a.spotifyId === b.spotifyId) &&
    (!a.isrc || !b.isrc || a.isrc === b.isrc)
  );
}

function filledFrom(song: SongIdentity, other: SongIdentity): SongIdentity {
  return {
    title: song.title.trim() ? song.title : other.title,
    artist: song.artist.trim() ? song.artist : other.artist,
    album: song.album.trim() ? song.album : other.album,
    durationMs: song.durationMs > 0 ? song.durationMs : other.durationMs,
    spotifyId: song.spotifyId ?? other.spotifyId,
    isrc: song.isrc ?? other.isrc,
  };
}

/**
 * Songs, no two of which one entry could hold. Indexed by each way one is recognised, since an upload
 * is matched against everything held.
 */
export class SongList {
  private readonly entries = new Set<SongCorrections>();
  private begun = 0;
  private readonly known = new Map<string, Set<SongCorrections>>();

  [Symbol.iterator](): Iterator<SongCorrections> {
    return this.entries[Symbol.iterator]();
  }

  get size(): number {
    return this.entries.size;
  }

  /** Every entry that is `song`, in the order they are held. What each says is combined, the later standing. */
  matching(song: SongIdentity): SongCorrections[] {
    const found = new Set<SongCorrections>();
    for (const way of waysKnown(song)) {
      for (const entry of this.known.get(way) ?? []) if (isSameSong(entry.song, song)) found.add(entry);
    }
    return [...found].sort((a, b) => a.order - b.order);
  }

  /**
   * The entry to write what is said of `song` in, begun if none can hold it, with what `song` adds to
   * its identity filled in. An entry that can then be folded into it is.
   */
  entryFor(song: SongIdentity): SongCorrections {
    const holding = (of: SongIdentity) => this.matching(of).find((entry) => canHold(entry.song, of));
    let entry = holding(song);
    if (entry) {
      this.unindex(entry);
      entry.song = filledFrom(entry.song, song);
    } else {
      entry = { song, order: this.begun++, lines: new Map(), readings: new Map() };
      this.entries.add(entry);
    }
    for (let same = holding(entry.song); same; same = holding(entry.song)) {
      this.unindex(same);
      this.entries.delete(same);
      entry.song = filledFrom(entry.song, same.song);
      if (same.language && newer(entry.language, same.language)) entry.language = same.language;
      for (const [line, chosen] of same.lines) if (newer(entry.lines.get(line), chosen)) entry.lines.set(line, chosen);
      for (const [id, fix] of same.readings) if (newer(entry.readings.get(id), fix)) entry.readings.set(id, fix);
    }
    this.index(entry);
    return entry;
  }

  private index(entry: SongCorrections): void {
    for (const way of waysKnown(entry.song)) {
      const others = this.known.get(way);
      if (others) others.add(entry);
      else this.known.set(way, new Set([entry]));
    }
  }

  private unindex(entry: SongCorrections): void {
    for (const way of waysKnown(entry.song)) this.known.get(way)?.delete(entry);
  }
}

/** A key for each way a song is recognised; the length, which only has to be near, is left to `isSameSong`. */
function waysKnown(song: SongIdentity): string[] {
  const ways: string[] = [];
  if (song.isrc) ways.push(`isrc ${song.isrc}`);
  if (song.spotifyId) ways.push(`spotify ${song.spotifyId}`);
  if (song.title.trim()) ways.push(`name ${JSON.stringify([song.title.trim().toLowerCase(), song.artist.trim().toLowerCase()])}`);
  return ways;
}

/** On a tie what is held stands, so the same file twice changes nothing. */
function newer(held: { at: number } | undefined, incoming: { at: number }): boolean {
  return !held || incoming.at > held.at;
}

/** What makes two readings the same item, whichever phone each was made on. */
function readingId(fix: ReadingFix): string {
  return JSON.stringify([
    fix.language,
    // Chinese is written in two scripts and is one word in both. Japanese has 後 and 后 as two.
    fix.language === 'ja' ? fix.text : foldHan(fix.text),
    fix.line ?? (fix.text.length === 1 ? (fix.from ?? null) : null),
    fix.position ?? null,
  ]);
}

// ---- reading and writing the file -------------------------------------------

/** Something in a file that was left out, and why. */
export interface Skipped {
  where: string;
  why: string;
}

export type ReadResult = { corrections: Corrections; skipped: Skipped[] } | { error: string };

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads a file, which may come from anywhere: every value is checked, and an item that makes no
 * sense is left out by itself rather than failing the rest. `latest` is for what the server wrote
 * itself, where a choice can be later than any upload may say.
 */
export function readCorrections(text: string, latest = LATEST_UPLOADED): ReadResult {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return { error: 'that file is not JSON' };
  }
  if (!isObject(root) || root.format !== CORRECTIONS_FORMAT) {
    return { error: 'that is not a corrections file exported from the app' };
  }
  const version = root.version ?? 0;
  if (typeof version !== 'number' || version > CORRECTIONS_VERSION) {
    return { error: 'that file is from a newer version of the app than this server understands' };
  }

  const skipped: Skipped[] = [];
  const corrections: Corrections = { songs: new SongList(), everywhere: new Map() };

  each(root.songs, 'songs', skipped, (json, where) => {
    const song = readSong(json);
    if (typeof song === 'string') return song;

    let language: Chosen | undefined;
    if (json.language !== undefined) {
      const chosen = isObject(json.language) ? readChosen(json.language, latest) : 'not a choice';
      if (typeof chosen === 'string') skipped.push({ where: `${where}.language`, why: chosen });
      else language = chosen;
    }
    const lines: [string, Chosen][] = [];
    each(json.lines, `${where}.lines`, skipped, (item) => {
      if (typeof item.line !== 'string' || !LINE.test(item.line)) return 'not a line digest';
      const chosen = readChosen(item, latest);
      if (typeof chosen === 'string') return chosen;
      lines.push([item.line, chosen]);
      return null;
    });
    const readings: ReadingFix[] = [];
    each(json.readings, `${where}.readings`, skipped, (item) => {
      const fix = readFix(item, latest);
      if (typeof fix === 'string') return fix;
      readings.push(fix);
      return null;
    });
    if (!language && lines.length === 0 && readings.length === 0) return null;

    const entry = corrections.songs.entryFor(song);
    if (language && newer(entry.language, language)) entry.language = language;
    for (const [line, chosen] of lines) if (newer(entry.lines.get(line), chosen)) entry.lines.set(line, chosen);
    for (const fix of readings) keep(entry.readings, fix);
    return null;
  });

  each(root.everywhere, 'everywhere', skipped, (item) => {
    const fix = readFix(item, latest);
    if (typeof fix === 'string') return fix;
    if (fix.line !== undefined) return 'a place in a line, with no song';
    keep(corrections.everywhere, fix);
    return null;
  });

  return { corrections, skipped };
}

function keep(held: Map<string, ReadingFix>, fix: ReadingFix): void {
  const id = readingId(fix);
  if (newer(held.get(id), fix)) held.set(id, fix);
}

/** `read` returns why an item was left out, or null. */
function each(
  value: unknown,
  where: string,
  skipped: Skipped[],
  read: (item: Json, where: string) => string | null,
): void {
  if (value === undefined || value === null) return;
  if (!Array.isArray(value)) {
    skipped.push({ where, why: 'not a list' });
    return;
  }
  for (const [index, item] of value.entries()) {
    const at = `${where}[${index}]`;
    const why = isObject(item) ? read(item, at) : 'not an object';
    if (why) skipped.push({ where: at, why });
  }
}

/** A trimmed string, undefined when there is none, or null when it is not one this can use. */
function word(value: unknown, longest: number): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > longest) return null;
  return value.trim() || undefined;
}

function readSong(json: Json): SongIdentity | string {
  const title = word(json.title, MAX_NAME);
  const artist = word(json.artist, MAX_NAME);
  const album = word(json.album, MAX_NAME);
  if (title === null || artist === null || album === null) return 'a title, artist or album that is not one';
  const spotifyId = spotifyIdFrom(json.spotifyId);
  const isrc = isrcFrom(json.isrc);
  if (!title && !spotifyId && !isrc) return 'nothing to know the song by';
  const { durationMs } = json;
  return {
    title: title ?? '',
    artist: artist ?? '',
    album: album ?? '',
    durationMs: Number.isSafeInteger(durationMs) && (durationMs as number) > 0 ? (durationMs as number) : 0,
    ...(spotifyId ? { spotifyId } : {}),
    ...(isrc ? { isrc } : {}),
  };
}

function isTime(value: unknown, latest: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= latest;
}

function readChosen(json: Json, latest: number): Chosen | string {
  if (json.language !== null && !isLanguage(json.language)) return 'not a language this knows';
  if (!isTime(json.at, latest)) return 'no time it was chosen';
  return { language: json.language, at: json.at };
}

function readFix(json: Json, latest: number): ReadingFix | string {
  const { language } = json;
  if (language !== 'ja' && !isLanguage(language)) return 'not a language this knows';
  const { text, line, position } = json;
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) return 'no characters it is for';
  const from = word(json.from, MAX_READING);
  if (from === null) return 'a reading it was changed from that is not one';
  if (json.reading !== null && !word(json.reading, MAX_READING)) return 'no reading';
  const reading = json.reading as string | null;
  if (reading !== null && language === 'ja') {
    if (!KANA.test(reading)) return 'not a reading in hiragana';
  } else if (reading !== null) {
    const syllables = reading.split(' ');
    if (syllables.length !== text.length) return 'not one syllable to a character';
    if (!syllables.every((syllable) => SYLLABLE.test(syllable))) return 'not a reading';
  }
  if (!isTime(json.at, latest)) return 'no time it was chosen';

  const fix: ReadingFix = { language, text, ...(from ? { from } : {}), reading, at: json.at };
  if (line === undefined || line === null) return position === undefined || position === null ? fix : 'a position in no line';
  if (typeof line !== 'string' || !LINE.test(line)) return 'not a line digest';
  if (!Number.isSafeInteger(position) || (position as number) < 0) return 'no position in the line';
  return { ...fix, line, position: position as number };
}

/** The file, as the app writes it. No `exportedAt`, so the same corrections are the same bytes. */
export function writeCorrections(corrections: Corrections): string {
  return JSON.stringify({
    format: CORRECTIONS_FORMAT,
    version: CORRECTIONS_VERSION,
    songs: [...corrections.songs].map((entry) => ({
      title: entry.song.title,
      artist: entry.song.artist,
      album: entry.song.album || undefined,
      durationMs: entry.song.durationMs || undefined,
      spotifyId: entry.song.spotifyId,
      isrc: entry.song.isrc,
      language: entry.language,
      lines: entry.lines.size > 0 ? [...entry.lines].map(([line, chosen]) => ({ line, ...chosen })) : undefined,
      readings: entry.readings.size > 0 ? [...entry.readings.values()] : undefined,
    })),
    everywhere: [...corrections.everywhere.values()],
  });
}

// ---- merging ----------------------------------------------------------------

export type Outcome = 'new' | 'newer' | 'unchanged' | 'older';

/** One item an upload would add or replace, for the page to show. */
export interface Change {
  outcome: 'new' | 'newer';
  /** Null for a reading for every song. */
  song: { title: string; artist: string } | null;
  what: 'language' | 'line' | 'reading';
  language?: SpokenLanguage;
  text?: string;
  /** Whether a reading is for one place rather than the whole song. */
  place?: boolean;
  before: string | null;
  after: string | null;
}

export interface MergeReport {
  counts: Record<Outcome, number>;
  changes: Change[];
}

export interface UploadReport extends MergeReport {
  /**
   * Whether what is served would change. It can with nothing new or newer: an older language still
   * brings in the tag that stands over it, and a song may be known by more than it was.
   */
  changed: boolean;
}

/** Adds `incoming` to `held`, item by item, the newer of each standing. */
export function mergeCorrections(held: Corrections, incoming: Corrections): MergeReport {
  const report: MergeReport = { counts: { new: 0, newer: 0, unchanged: 0, older: 0 }, changes: [] };

  const settle = <T extends { at: number }>(
    before: T | undefined,
    after: T,
    describe: (item: T) => string | null,
    change: Omit<Change, 'outcome' | 'before' | 'after'>,
    write: () => void,
  ): void => {
    const outcome: Outcome = !before ? 'new' : after.at > before.at ? 'newer' : after.at === before.at ? 'unchanged' : 'older';
    report.counts[outcome]++;
    if (outcome !== 'new' && outcome !== 'newer') return;
    write();
    report.changes.push({ outcome, ...change, before: before ? describe(before) : null, after: describe(after) });
  };
  const readings = (into: Map<string, ReadingFix>, from: Map<string, ReadingFix>, song: Change['song']): void => {
    for (const [id, fix] of from) {
      settle(
        into.get(id),
        fix,
        (item) => item.reading,
        { song, what: 'reading', language: fix.language, text: fix.text, place: fix.line !== undefined },
        () => into.set(id, fix),
      );
    }
  };

  for (const from of incoming.songs) {
    const entry = held.songs.entryFor(from.song);
    const song = { title: entry.song.title, artist: entry.song.artist };
    if (from.language) {
      settle(entry.language, from.language, (item) => item.language, { song, what: 'language' }, () => {
        entry.language = from.language;
      });
    }
    for (const [line, chosen] of from.lines) {
      settle(entry.lines.get(line), chosen, (item) => item.language, { song, what: 'line' }, () => {
        entry.lines.set(line, chosen);
      });
    }
    readings(entry.readings, from.readings, song);
  }
  readings(held.everywhere, incoming.everywhere, null);
  return report;
}

// ---- what the server holds ---------------------------------------------------

const parsed = new WeakMap<Store, { etag: string; corrections: Corrections }>();

function empty(): Corrections {
  return { songs: new SongList(), everywhere: new Map() };
}

/** A copy to change. */
function toChange(store: Store): Corrections {
  const stored = store.corrections();
  const read = stored ? readCorrections(stored.document, Number.MAX_SAFE_INTEGER) : null;
  return read && 'corrections' in read ? read.corrections : empty();
}

/** What is held, for reading only: parsed once for each version of it. */
export function heldCorrections(store: Store): Corrections {
  const etag = store.correctionsEtag() ?? '';
  const known = parsed.get(store);
  if (known?.etag === etag) return known.corrections;
  const corrections = toChange(store);
  parsed.set(store, { etag, corrections });
  return corrections;
}

/** Thrown before anything is stored, when there would be more than the app will read. */
export class CorrectionsFull extends Error {
  constructor() {
    super('with that there would be more corrections than the app will read');
  }
}

function save(store: Store, corrections: Corrections): void {
  const document = writeCorrections(corrections);
  if (Buffer.byteLength(document) > SERVED_MAX_BYTES) throw new CorrectionsFull();
  store.saveCorrections(document, createHash('sha256').update(document).digest('hex').slice(0, 32));
  // The tag for the same song follows, so what a lookup says and what is served here agree.
  for (const tag of store.languageTags()) {
    const song = ofTag(tag);
    const said = song && languageSaid(corrections, song);
    if (said && said.at > tag.taggedAt) store.tagLanguage(tag.key, said.language, {}, said.at);
  }
}

function ofTag(tag: LanguageTag): SongIdentity | null {
  return usable({ ...tag, spotifyId: tag.spotifyId ?? undefined, isrc: tag.isrc ?? undefined });
}

/**
 * A song as a lookup or a tag names it, held to what a file may say of one: a field that is too long
 * is left out, or the song could be written here and not read back. Without its artist the title goes
 * too, leaving the ids: a name with no artist is some other song's. Null when nothing is left.
 */
function usable(song: SongIdentity): SongIdentity | null {
  const artist = word(song.artist, MAX_NAME);
  const read = readSong({
    ...song,
    title: artist === null ? '' : (word(song.title, MAX_NAME) ?? ''),
    artist: artist ?? '',
    album: word(song.album, MAX_NAME) ?? '',
  } as Json);
  return typeof read === 'string' ? null : read;
}

function languageSaid(corrections: Corrections, song: SongIdentity): Chosen | null {
  let said: Chosen | null = null;
  for (const entry of corrections.songs.matching(song)) {
    if (entry.language && (!said || entry.language.at > said.at)) said = entry.language;
  }
  return said;
}

/** The language corrections give a song, null inside for "taken back", or null when they say nothing. */
export function correctedLanguage(store: Store, song: SongIdentity): Chosen | null {
  const known = usable(song);
  return known && languageSaid(heldCorrections(store), known);
}

/**
 * Merges an upload into what is held, or with `apply` false only says what that would do.
 *
 * A language tagged on the server counts as held, with the time it was tagged: it is the same
 * choice made another way.
 */
export function uploadCorrections(
  store: Store,
  incoming: Corrections,
  apply: boolean,
): UploadReport | { error: string } {
  const held = toChange(store);
  // What phones are given, rather than `held` written out again, which reading may have merged.
  const before = store.corrections()?.document ?? writeCorrections(empty());
  for (const tag of store.languageTags()) {
    const song = ofTag(tag);
    if (!song || !incoming.songs.matching(song).some((entry) => entry.language)) continue;
    const tagged = { language: tag.language, at: tag.taggedAt };
    if (newer(languageSaid(held, song) ?? undefined, tagged)) held.songs.entryFor(song).language = tagged;
  }

  const report = mergeCorrections(held, incoming);
  const after = writeCorrections(held);
  if (Buffer.byteLength(after) > CORRECTIONS_MAX_BYTES) return { error: new CorrectionsFull().message };
  const changed = after !== before;
  if (apply && changed) save(store, held);
  return { ...report, changed };
}

/** Later than what it replaces, even when that came from a phone whose clock runs ahead. */
function after(held: { at: number } | undefined, now: number): number {
  return Math.max(now, (held?.at ?? -1) + 1);
}

/**
 * A language tagged through `PUT /v1/language`, or cleared with null. Recorded here too when a
 * correction speaks for the same song, or when a tag was cleared, which leaves no trace of its own
 * and would otherwise be undone by an older file. Returns the time to tag it with.
 */
export function noteTaggedLanguage(
  store: Store,
  song: SongIdentity,
  language: Language | null,
  wasTagged: boolean,
  now = Date.now(),
): number {
  const known = usable(song);
  const said = correctedLanguage(store, song);
  if (!known || (!said && !(language === null && wasTagged))) return now;
  const at = after(said ?? undefined, now);
  const corrections = toChange(store);
  corrections.songs.entryFor(known).language = { language, at };
  save(store, corrections);
  return at;
}

// ---- for the admin page -------------------------------------------------------

function songRef(song: SongIdentity): string {
  return createHash('sha256').update(JSON.stringify(song)).digest('hex').slice(0, 16);
}

export function listCorrections(store: Store): unknown {
  const held = heldCorrections(store);
  const readings = (from: Map<string, ReadingFix>) => [...from].map(([item, fix]) => ({ item, ...fix }));
  return {
    songs: [...held.songs].map((entry) => ({
      ref: songRef(entry.song),
      ...entry.song,
      language: entry.language,
      lines: [...entry.lines].map(([line, chosen]) => ({ line, ...chosen })),
      readings: readings(entry.readings),
    })),
    everywhere: readings(held.everywhere),
  };
}

export interface TakeBack {
  /** Null for the readings for every song. */
  song: string | null;
  what: 'language' | 'line' | 'reading' | 'all';
  /** Which line or reading. */
  item?: string;
}

/**
 * Deletes, by storing that it was taken back: an item merely gone would return with the next file
 * or phone that still has it. From every entry for the song, which phones read as one. Returns how
 * many items that changed.
 */
export function takeBack(store: Store, asked: TakeBack, now = Date.now()): number {
  const corrections = toChange(store);
  const named = [...corrections.songs].find((known) => songRef(known.song) === asked.song);
  if (asked.song !== null && !named) return 0;
  const every = asked.what === 'all';
  let taken = 0;
  const readings = (from: Map<string, ReadingFix>) => {
    for (const [id, fix] of from) {
      if (fix.reading === null || !(every || (asked.what === 'reading' && asked.item === id))) continue;
      from.set(id, { ...fix, reading: null, at: after(fix, now) });
      taken++;
    }
  };

  if (!named) readings(corrections.everywhere);
  for (const entry of named ? corrections.songs.matching(named.song) : []) {
    if (entry.language?.language && (every || asked.what === 'language')) {
      entry.language = { language: null, at: after(entry.language, now) };
      taken++;
    }
    for (const [line, chosen] of entry.lines) {
      if (chosen.language === null || !(every || (asked.what === 'line' && asked.item === line))) continue;
      entry.lines.set(line, { language: null, at: after(chosen, now) });
      taken++;
    }
    readings(entry.readings);
  }
  if (taken > 0) save(store, corrections);
  return taken;
}
