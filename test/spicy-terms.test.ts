import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { Store } from '../src/db.ts';
import { parseLrc } from '../src/format/lrc.ts';
import { MERGE_VERSION, mergeApart, type Candidate } from '../src/merge.ts';
import { document, line, type LyricLine, type MergedDocument } from '../src/model.ts';
import { PROVIDERS, type Provider } from '../src/providers/index.ts';
import { toDocument, type SpicyBody } from '../src/providers/spicylyrics.ts';
import { createApp, start, type App } from '../src/server.ts';
import { fromSpicyLyrics, isSpicyLyrics, SPICY_KEEP_MS, stripSpicyLyrics, sweepSpicyLyrics, withdrawRaw } from '../src/spicyTerms.ts';

/**
 * What Spicy Lyrics' terms forbid, held to: its lyrics are not archived (deleted at twenty-eight
 * days whether or not anybody asks), so they are never merged into another source's; and they leave
 * the server only in the app's envelope — not as a file, a document, a raw response or a backup.
 * Every other source keeps the behaviour it had, and its merge is kept for good.
 */

const DAY = 86_400_000;
/** Words that appear nowhere else, so a response can be searched for them. */
const WORDS = ['zanzibar', 'quokka', 'marzipan'];
const OTHER_WORDS = 'ordinary archived line';

const BODY: SpicyBody = {
  Type: 'Line',
  source: 'spicy_lyrics',
  Content: WORDS.map((Text, index) => ({ Type: 'Vocal', Text, StartTime: 1 + index * 3, EndTime: 3 + index * 3 })),
} as SpicyBody;
const SPICY_RAW = JSON.stringify(BODY);
const LRC = `[00:01.00] ${OTHER_WORDS}\n[00:04.00] another ${OTHER_WORDS}`;
/** As LRCLIB answers, which is the shape its archived response is re-read from. */
const LRCLIB_RAW = JSON.stringify({ syncedLyrics: LRC });
const OTHER_LINES = 2;

/** Spicy Lyrics' words when any part is its, another source's when none is. */
function merged(provenance: Partial<MergedDocument['provenance']> & { timing: string }): string {
  const spicy = JSON.stringify(provenance).includes('spicylyrics');
  const doc = spicy ? toDocument(BODY)! : parseLrc(LRC)!;
  assert.equal(doc.lines.length, spicy ? WORDS.length : OTHER_LINES, 'the fixture reads as written');
  const document: MergedDocument = {
    ...doc,
    provenance: { syllables: [], songWriters: [], ...provenance },
    candidates: [],
    algorithmVersion: MERGE_VERSION,
  };
  return JSON.stringify(document);
}

interface Seed {
  /** Which source's words the merged document is built on. */
  timing?: string;
  provenance?: Partial<MergedDocument['provenance']>;
  /** How long ago Spicy Lyrics' response was fetched; none stored when undefined. */
  spicyAgeMs?: number;
  /** Whether another source's response is archived beside it, and how old. */
  lrclibAgeMs?: number;
  /** Whether the merge of the other sources is kept beside a document that is Spicy Lyrics' own. */
  fallback?: boolean;
  /**
   * A document from before it was kept apart: another source's timing, a reading of Spicy Lyrics'
   * on one line, and a provenance that names only the first donor of readings.
   */
  legacy?: boolean;
  mergeVersion?: number;
}

const LEGACY_VERSION = 2;

function legacyMixed(): string {
  const document = JSON.parse(merged({ timing: 'lrclib', romanization: 'netease' })) as MergedDocument;
  document.lines[1]!.romanized = WORDS[0];
  document.algorithmVersion = LEGACY_VERSION;
  document.candidates = ['lrclib', 'netease', 'spicylyrics'].map((provider) => ({
    provider, kind: 'line', lines: 3, match: 1, hasTranslation: false, hasRomanization: provider !== 'lrclib',
  }));
  return JSON.stringify(document);
}

function seed(store: Store, spotifyId: string, options: Seed): string {
  const key = `sp:${spotifyId}`;
  const now = Date.now();
  store.putEntry({
    key, title: 'Song', artist: 'Someone', album: '', durationMs: 20_000, spotifyId, isrc: null,
    merged: options.legacy ? legacyMixed() : merged({ timing: options.timing ?? 'spicylyrics', ...options.provenance }),
    fallback: options.fallback ? merged({ timing: 'lrclib' }) : null,
    mergeVersion: options.mergeVersion ?? (options.legacy ? LEGACY_VERSION : MERGE_VERSION),
  });
  if (options.spicyAgeMs !== undefined) {
    store.putRaw({
      key, provider: 'spicylyrics', body: SPICY_RAW, contentType: 'application/json', ok: true,
      note: JSON.stringify({ source: 'spicy_lyrics' }), fetchedAt: now - options.spicyAgeMs,
    });
  }
  if (options.lrclibAgeMs !== undefined) {
    store.putRaw({
      key, provider: 'lrclib', body: LRCLIB_RAW, contentType: 'application/json', ok: true, note: null,
      fetchedAt: now - options.lrclibAgeMs,
    });
  }
  return key;
}

const providersHeld = (store: Store, key: string) => store.getRaw(key).map((raw) => raw.provider).sort();

/** What is stored of a track's document: its JSON, or null with the entry left to be rebuilt. */
function held(store: Store, key: string): string | null {
  const entry = store.getEntry(key);
  if (entry && !entry.merged) assert.equal(entry.mergeVersion, 0, 'an emptied entry is one to rebuild, not a cached miss');
  return entry?.merged ?? null;
}

// ---- never merged into what is kept ------------------------------------------

const VERSES = ['one two three', 'four five six', 'seven eight nine', 'ten eleven twelve'];

function verses(build: (text: string, startMs: number, endMs: number) => LyricLine): LyricLine[] {
  return VERSES.map((text, index) => build(text, 1_000 + index * 4_000, 4_000 + index * 4_000));
}

const lineTimed = (extra: Partial<LyricLine> = {}) => (text: string, startMs: number, endMs: number) =>
  line({ text, startMs, endMs, ...extra });

const wordTimed = (extra: Partial<LyricLine> = {}) => (text: string, startMs: number, endMs: number) => {
  const words = text.split(' ');
  const step = (endMs - startMs) / words.length;
  return line({
    text, startMs, endMs, ...extra,
    syllables: words.map((word, index) => ({
      text: word, startMs: Math.round(startMs + index * step), endMs: Math.round(startMs + (index + 1) * step), partOfWord: false,
    })),
  });
};

const candidate = (provider: string, lines: LyricLine[], priority: number): Candidate => ({
  provider, doc: document(lines), match: 1, priority,
});

const apart = (candidates: Candidate[]) => mergeApart(candidates, { durationMs: 20_000 }, isSpicyLyrics);

/** Every source named anywhere in a document's provenance. */
function sources(document_: MergedDocument): string[] {
  const { provenance } = document_;
  return [...new Set([
    provenance.timing, ...provenance.syllables, provenance.translation, provenance.romanization,
    provenance.background, ...provenance.songWriters,
  ].filter((id): id is string => Boolean(id)))];
}

test('when it is the best answer it is served, borrowing from the others, and they are merged and kept beside it', () => {
  const result = apart([
    candidate('spicylyrics', verses(wordTimed()), 0),
    // Things it lacks, which a spine borrows: a translation, and a reading.
    candidate('netease', verses(lineTimed({ translated: 'a translation', romanized: 'a reading' })), 4),
    candidate('lrclib', verses(lineTimed()), 9),
  ]);

  assert.equal(result.document!.provenance.timing, 'spicylyrics');
  assert.equal(result.document!.kind, 'syllable');
  assert.deepEqual(
    [result.document!.provenance.translation, result.document!.provenance.romanization],
    ['netease', 'netease'],
  );
  assert.ok(result.document!.lines.every((l) => l.translated === 'a translation' && l.romanized === 'a reading'));

  assert.ok(result.fallback, 'the others are merged all the same');
  assert.equal(sources(result.fallback!).includes('spicylyrics'), false);
  assert.equal(result.fallback!.kind, 'line');
  assert.ok(result.fallback!.lines.every((l) => l.syllables.length === 0), 'and none of its timings are in theirs');
  assert.ok(result.fallback!.lines.every((l) => l.translated === 'a translation'));
  // Still listed as having answered, for whoever asks why a source won.
  assert.deepEqual(result.document!.candidates.map((c) => c.provider).sort(), ['lrclib', 'netease', 'spicylyrics']);
});

test('when it is not the best answer nothing is borrowed from it', () => {
  const result = apart([
    // Line-timed, with a translation nobody else has: the merge would have taken it.
    candidate('spicylyrics', verses(lineTimed({ translated: 'only here' })), 0),
    candidate('apple', verses(wordTimed()), 1),
  ]);

  assert.deepEqual(sources(result.document!), ['apple']);
  assert.ok(result.document!.lines.every((l) => !l.translated));
  assert.equal(result.fallback, null, 'the served document is already the one that can be kept');
  const passedOver = result.document!.candidates.find((c) => c.provider === 'spicylyrics');
  assert.match(passedOver?.note ?? '', /never borrowed from/);
});

test('alone, it is the answer and there is nothing to keep; without it, the merge is the merge', () => {
  const only = apart([candidate('spicylyrics', verses(wordTimed()), 0)]);
  assert.deepEqual(sources(only.document!), ['spicylyrics']);
  assert.equal(only.fallback, null);

  const none = apart([
    candidate('apple', verses(wordTimed()), 1),
    candidate('netease', verses(lineTimed({ translated: 'a translation' })), 4),
  ]);
  assert.deepEqual(sources(none.document!).sort(), ['apple', 'netease']);
  assert.equal(none.fallback, null);
});

test('judged the wrong recording beside the others, it is not the best answer', () => {
  // Three sources agree with each other; its clock drifts further from theirs with every line,
  // and it is the only word-timed one, so on tier alone it would lead.
  const adrift = verses(wordTimed()).map((l, index) => ({
    ...l, startMs: l.startMs + index * 5_000, endMs: l.endMs + index * 5_000,
    syllables: l.syllables.map((s) => ({ ...s, startMs: s.startMs + index * 5_000, endMs: s.endMs + index * 5_000 })),
  }));
  assert.deepEqual(sources(apart([candidate('spicylyrics', adrift, 0)]).document!), ['spicylyrics'], 'alone, it would be served');
  const result = mergeApart(
    [
      candidate('spicylyrics', adrift, 0),
      candidate('apple', verses(lineTimed()), 1),
      candidate('netease', verses(lineTimed()), 4),
      candidate('lrclib', verses(lineTimed()), 9),
    ],
    { durationMs: 60_000 },
    isSpicyLyrics,
  );
  assert.equal(sources(result.document!).includes('spicylyrics'), false);
  assert.equal(result.fallback, null);
});

test('what it says about a wrong song still counts in the merge that is kept', () => {
  const song = ['No lying when it feels right', 'Stop trying, baby, listen', 'No hiding what it feels like',
    "Don't play me like a rhythm", "And I'm crying out for anything"];
  const sung = (texts: string[], from: number) => texts.map((text, index) =>
    line({ text, startMs: from + index * 3_000, endMs: from + index * 3_000 + 2_500 }));
  // Another song entirely, from the source the reader trusts most.
  const wrong = sung(['乾いた鈴の音が響く', '古びた記憶へと誘う', '遠い日の約束を', '今も探している', '夜明けの空に'], 89_500);
  const build = (spicyPriority: number) => mergeApart(
    [
      candidate('apple', wrong, 0),
      candidate('lrclib', sung(song, 12_800), 5),
      candidate('spicylyrics', sung(song, 12_840), spicyPriority),
    ],
    { durationMs: 144_000 },
    isSpicyLyrics,
  );

  // Two sources agree and Apple is alone: without Spicy Lyrics there would be two that disagree,
  // which accuses nobody, and Apple would lead on the reader's ordering.
  const passedOver = build(9);
  assert.deepEqual(sources(passedOver.document!), ['lrclib']);
  assert.ok(passedOver.document!.lines.every((l) => song.includes(l.text)));

  const leading = build(1);
  assert.equal(leading.document!.provenance.timing, 'spicylyrics');
  assert.deepEqual(sources(leading.fallback!), ['lrclib'], 'and what is kept beside it is not the wrong song either');
});

// ---- not archived -----------------------------------------------------------

test('the sweep deletes what is past twenty-eight days and nothing else', () => {
  const store = new Store(':memory:');
  const old = seed(store, '1'.repeat(22), { spicyAgeMs: 29 * DAY, lrclibAgeMs: 400 * DAY });
  const fresh = seed(store, '2'.repeat(22), { spicyAgeMs: 27 * DAY });
  const other = seed(store, '3'.repeat(22), { timing: 'lrclib', lrclibAgeMs: 400 * DAY });
  // Spicy Lyrics answered, and the merge kept another source's words: the document has none of its.
  const unused = seed(store, '4'.repeat(22), { timing: 'lrclib', spicyAgeMs: 29 * DAY, lrclibAgeMs: 29 * DAY });
  // A part, with the response gone: nothing says the words are in time.
  const orphan = seed(store, '5'.repeat(22), { timing: 'lrclib', provenance: { translation: 'spicylyrics' } });

  // Its own document, with the merge of the others kept beside it.
  const backed = seed(store, '6'.repeat(22), { spicyAgeMs: 29 * DAY, lrclibAgeMs: 29 * DAY, fallback: true });
  store.recordAttempt(backed, 'spicylyrics', 'lyrics');
  store.recordAttempt(backed, 'lrclib', 'lyrics');
  for (const key of [unused, orphan]) store.recordAttempt(key, 'spicylyrics', 'lyrics');

  assert.deepEqual(sweepSpicyLyrics(store), { raw: 3, documents: 3 });

  const after = store.getEntry(backed)!;
  assert.ok(after.merged?.includes(OTHER_WORDS), 'the merge of the others is what is cached now');
  assert.equal(WORDS.some((word) => after.merged!.includes(word)), false);
  assert.equal(after.fallback, null);
  assert.deepEqual(providersHeld(store, backed), ['lrclib']);
  assert.deepEqual([...store.attemptsFor(backed).keys()], ['lrclib'], 'so it is asked again on the next play');

  assert.equal(held(store, old), null);
  assert.deepEqual(providersHeld(store, old), ['lrclib'], "another source's archive is untouched");
  assert.ok(store.getEntry(fresh));
  assert.deepEqual(providersHeld(store, fresh), ['spicylyrics']);
  assert.ok(store.getEntry(other), 'an old document from another source stays');
  assert.ok(store.getEntry(unused), 'a document with no part from it stays');
  assert.deepEqual(providersHeld(store, unused), ['lrclib']);
  assert.equal(store.attemptsFor(unused).has('spicylyrics'), false, 'a deleted response is asked for again');
  assert.equal(held(store, orphan), null);
  assert.equal(store.attemptsFor(orphan).has('spicylyrics'), false);

  assert.deepEqual(sweepSpicyLyrics(store), { raw: 0, documents: 0 });
  store.close();
});

test('a document from before it was kept apart counts if Spicy Lyrics was a candidate at all', () => {
  const store = new Store(':memory:');
  // Its reading is on a line, and the provenance names another source for readings.
  const mixed = seed(store, '1'.repeat(22), { legacy: true, spicyAgeMs: DAY, lrclibAgeMs: DAY });
  const stored = JSON.parse(store.getEntry(mixed)!.merged!) as MergedDocument;
  assert.equal(JSON.stringify(stored.provenance).includes('spicylyrics'), false);
  assert.equal(fromSpicyLyrics(stored), true);
  // Made since, the same candidate list means it was heard and nothing was borrowed.
  assert.equal(fromSpicyLyrics({ ...stored, algorithmVersion: MERGE_VERSION }), false);

  assert.deepEqual(sweepSpicyLyrics(store), { raw: 0, documents: 0 }, 'in time, so it stays for now');
  assert.deepEqual(stripSpicyLyrics(store), { raw: 1, documents: 1 });
  assert.equal(held(store, mixed), null, 'a backup takes the document, not only the response');
  assert.deepEqual(providersHeld(store, mixed), ['lrclib']);
  store.close();
});

test('the cap is counted from the fetch, to the millisecond', () => {
  const store = new Store(':memory:');
  const key = seed(store, '1'.repeat(22), { spicyAgeMs: 0 });
  const fetchedAt = store.getRaw(key)[0].fetchedAt;
  assert.deepEqual(sweepSpicyLyrics(store, fetchedAt + SPICY_KEEP_MS - 1), { raw: 0, documents: 0 });
  assert.deepEqual(sweepSpicyLyrics(store, fetchedAt + SPICY_KEEP_MS), { raw: 1, documents: 1 });
  store.close();
});

test('any part counts: syllables, a translation, a reading, backing vocals, songwriters', () => {
  for (const provenance of [
    { syllables: ['spicylyrics'] },
    { translation: 'spicylyrics' },
    { romanization: 'spicylyrics' },
    { background: 'spicylyrics' },
    { songWriters: ['spicylyrics'] },
    { translation: 'app:spicylyrics' },
  ]) {
    const store = new Store(':memory:');
    const key = seed(store, '1'.repeat(22), { timing: 'lrclib', provenance, lrclibAgeMs: 0 });
    assert.equal(sweepSpicyLyrics(store).documents, 1, JSON.stringify(provenance));
    assert.equal(held(store, key), null);
    store.close();
  }
});

test('the timer deletes with nothing looked up, and so does starting up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spicy-terms-'));
  const path = join(dir, 'cache.db');
  try {
    const seeded = new Store(path);
    const atBoot = seed(seeded, '1'.repeat(22), { spicyAgeMs: 29 * DAY });
    // From before the upgrade: nothing kept beside it, and another source's response archived.
    const upgraded = seed(seeded, '4'.repeat(22), { legacy: true, spicyAgeMs: 29 * DAY, lrclibAgeMs: 29 * DAY });
    seeded.close();

    const app = createApp(path);
    assert.equal(held(app.store, atBoot), null, 'gone before the server listens');
    assert.deepEqual(providersHeld(app.store, atBoot), []);
    assert.equal(held(app.store, upgraded), null);
    assert.equal(app.store.getEntry(upgraded)?.title, 'Song', 'the track is still known');

    const server = start(app, { host: '127.0.0.1', port: 0, quiet: true, spicySweepMs: 20 });
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const until = async (done: () => boolean) => {
        const deadline = Date.now() + 2_000;
        while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(done());
      };
      const rebuilt = (key: string) => {
        const merged = app.store.getEntry(key)?.merged ?? '';
        return merged.includes(OTHER_WORDS) && !hasWords(merged);
      };
      // Rebuilt at boot from the response that is still archived, with no request made.
      await until(() => rebuilt(upgraded));

      // Falls due while the server is up. Still no request.
      const later = seed(app.store, '2'.repeat(22), { spicyAgeMs: 29 * DAY });
      const backed = seed(app.store, '5'.repeat(22), { spicyAgeMs: 29 * DAY, lrclibAgeMs: DAY });
      const kept = seed(app.store, '3'.repeat(22), { timing: 'lrclib', lrclibAgeMs: 400 * DAY });
      await until(() => !app.store.getEntry(later)?.merged);
      assert.equal(held(app.store, later), null);
      assert.deepEqual(providersHeld(app.store, later), []);
      await until(() => rebuilt(backed));
      assert.ok(app.store.getEntry(kept));
    } finally {
      server.close();
      app.store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a deleted response is not left readable in the database file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spicy-terms-'));
  const path = join(dir, 'cache.db');
  try {
    const store = new Store(path);
    /** The file and its write-ahead log, which holds the old page until a checkpoint. */
    const onDisk = () => Buffer.concat([readFileSync(path), existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`) : Buffer.alloc(0)]);
    const gone = (how: string) => {
      const bytes = onDisk();
      for (const word of WORDS) assert.equal(bytes.includes(word), false, `${word} after ${how}`);
      assert.ok(bytes.includes(OTHER_WORDS), "the other source's archive is still there");
    };

    // As a read does it, for one track, with no timer to follow.
    const key = seed(store, '1'.repeat(22), { spicyAgeMs: 29 * DAY, lrclibAgeMs: 29 * DAY });
    store.checkpoint();
    assert.ok(readFileSync(path).includes(WORDS[0]), 'on disk before the sweep');
    sweepSpicyLyrics(store, Date.now(), key);
    gone('a read');
    assert.deepEqual(providersHeld(store, key), ['lrclib']);

    // And as a withdrawal does it.
    const withdrawn = seed(store, '2'.repeat(22), { spicyAgeMs: DAY, lrclibAgeMs: DAY });
    store.checkpoint();
    assert.ok(readFileSync(path).includes(WORDS[0]));
    withdrawRaw(store, withdrawn, 'spicylyrics', 'dropped');
    gone('a withdrawal');
    assert.equal(held(store, withdrawn), null, 'and the document built on it went with it');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a checkpoint a reader held up is retried, and a restart does not forget it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spicy-terms-'));
  const path = join(dir, 'cache.db');
  const onDisk = () => Buffer.concat([readFileSync(path), existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`) : Buffer.alloc(0)]);
  const reader = (): DatabaseSync => {
    const db = new DatabaseSync(path);
    db.exec('BEGIN');
    db.prepare('SELECT COUNT(*) FROM raw').get();
    return db;
  };
  try {
    const store = new Store(path);
    seed(store, '1'.repeat(22), { spicyAgeMs: 29 * DAY });
    store.checkpoint();

    // Somebody is reading, as a backup does, when the deletion happens.
    let reading = reader();
    assert.deepEqual(sweepSpicyLyrics(store), { raw: 1, documents: 1 });
    assert.ok(onDisk().includes(WORDS[0]), 'the old page cannot be folded in under a reader');
    reading.exec('ROLLBACK');
    reading.close();
    // The timer's next tick settles what is owed.
    store.settle();
    assert.equal(onDisk().includes(WORDS[0]), false);

    // The same, and then the process is gone before any retry: the connection is never closed.
    seed(store, '2'.repeat(22), { spicyAgeMs: 29 * DAY });
    store.checkpoint();
    reading = reader();
    sweepSpicyLyrics(store);
    assert.ok(onDisk().includes(WORDS[0]));
    reading.exec('ROLLBACK');
    reading.close();

    const restarted = createApp(path);
    assert.equal(onDisk().includes(WORDS[0]), false, 'starting up checkpoints, with nothing left to delete');
    restarted.store.close();

    // And again, with the reader still there when it starts: the checkpoint stays owed.
    seed(store, '3'.repeat(22), { spicyAgeMs: 29 * DAY });
    store.checkpoint();
    reading = reader();
    sweepSpicyLyrics(store);
    const blocked = createApp(path);
    assert.ok(onDisk().includes(WORDS[0]));
    reading.exec('ROLLBACK');
    reading.close();
    blocked.store.settle();
    assert.equal(onDisk().includes(WORDS[0]), false);
    blocked.store.close();
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a response a refresh replaced is scrubbed on the timer, with nothing deleted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spicy-terms-'));
  const path = join(dir, 'cache.db');
  const onDisk = () => Buffer.concat([readFileSync(path), existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`) : Buffer.alloc(0)]);
  try {
    const app = createApp(path);
    const key = seed(app.store, '1'.repeat(22), { spicyAgeMs: DAY });
    app.store.checkpoint();

    // A refresh: a newer answer for the same track, in place of the response and the document.
    const newer = 'a newer answer with other words';
    app.store.putRaw({ key, provider: 'spicylyrics', body: JSON.stringify({ Type: 'Static', Lines: [{ Text: newer }] }), contentType: 'application/json', ok: true, note: null });
    app.store.putEntry({ ...app.store.getEntry(key)!, merged: merged({ timing: 'spicylyrics' }).replaceAll(WORDS[0], 'replaced').replaceAll(WORDS[1], 'replaced').replaceAll(WORDS[2], 'replaced') });
    assert.ok(onDisk().includes(WORDS[0]), 'the older copy is still on disk, and nothing was deleted');

    const server = start(app, { host: '127.0.0.1', port: 0, quiet: true, spicySweepMs: 20 });
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const deadline = Date.now() + 2_000;
      while (onDisk().includes(WORDS[0]) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      for (const word of WORDS) assert.equal(onDisk().includes(word), false, word);
      assert.ok(onDisk().includes(newer), 'the newer answer is untouched');
    } finally {
      server.close();
      app.store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a backup holds none of it, whatever its age', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spicy-terms-'));
  const path = join(dir, 'cache.db');
  const out = join(dir, 'backup.db');
  try {
    const live = new Store(path);
    const spicy = seed(live, '1'.repeat(22), { spicyAgeMs: 0, lrclibAgeMs: 0 });
    const other = seed(live, '2'.repeat(22), { timing: 'lrclib', lrclibAgeMs: 0 });
    live.close();

    const script = fileURLToPath(new URL('../scripts/backup.ts', import.meta.url));
    execSync(`node "${script}" | node "${script}" --receive > "${out}"`, {
      env: { ...process.env, BL_DATA: path, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'ignore', 'inherit'],
    });

    const bytes = readFileSync(out);
    for (const word of WORDS) assert.equal(bytes.includes(word), false, word);
    const copy = new Store(out);
    assert.equal(held(copy, spicy), null);
    assert.deepEqual(providersHeld(copy, spicy), ['lrclib']);
    assert.ok(copy.getEntry(other));
    copy.close();

    // The live database is the server's to sweep on its own clock; the backup does not touch it.
    const still = new Store(path);
    assert.ok(still.getEntry(spicy));
    assert.deepEqual(stripSpicyLyrics(still), { raw: 1, documents: 1 });
    still.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- what the server hands out -------------------------------------------------

let app: App;
let server: ReturnType<typeof start>;
let base: string;
let adminKey: string;
let userKey: string;

before(async () => {
  app = createApp(':memory:');
  adminKey = app.settings.read().apiKey;
  for (const id of ['spicylyrics', 'apple', 'lrcred', 'amll', 'netease', 'spotify', 'lrclib']) {
    app.settings.update({ [`provider.${id}.enabled`]: '0' });
  }
  app.settings.update({ 'server.allowLocalNetwork': '0' });
  server = start(app, { host: '127.0.0.1', port: 0, quiet: true });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const made = await withKey(adminKey, '/admin/api/users', { method: 'POST', body: JSON.stringify({ name: 'Family' }) });
  userKey = ((await made.json()) as { key: string }).key;
});

after(() => {
  server.close();
  app.store.close();
});

const withKey = (key: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...init.headers } });

const lookup = (spotifyId: string) => `title=Song&artist=Someone&durationMs=20000&spotifyId=${spotifyId}&cacheOnly=1`;

const SPICY = 'a'.repeat(22);
const OTHER = 'b'.repeat(22);

function seedBoth() {
  seed(app.store, SPICY, { spicyAgeMs: 21 * DAY });
  seed(app.store, OTHER, { timing: 'lrclib', lrclibAgeMs: 21 * DAY });
}

function hasWords(text: string): boolean {
  return WORDS.some((word) => text.includes(word));
}

test('the envelope says when the app must delete its copy: the fetch plus twenty-eight days', async () => {
  seedBoth();
  const fetchedAt = app.store.getRaw(`sp:${SPICY}`)[0].fetchedAt;
  const response = await withKey(adminKey, `/v1/lyrics?${lookup(SPICY)}`);
  assert.equal(response.status, 200);
  const { data } = (await response.json()) as { data: Record<string, unknown> };
  assert.ok(hasWords(String(data.lyrics)), 'the app is served the words');
  assert.equal(data.expiresAt, fetchedAt + SPICY_KEEP_MS);
  assert.ok((data.expiresAt as number) < Date.now() + 8 * DAY, 'held three weeks, so a week is left');

  const other = (await (await withKey(adminKey, `/v1/lyrics?${lookup(OTHER)}`)).json()) as { data: Record<string, unknown> };
  assert.equal('expiresAt' in other.data, false);
});

test('no file and no document of Spicy Lyrics lyrics, for any key; other sources as before', async () => {
  seedBoth();
  for (const key of [adminKey, userKey]) {
    for (const format of ['ttml', 'json']) {
      const refused = await withKey(key, `/v1/lyrics?${lookup(SPICY)}&format=${format}`);
      assert.equal(refused.status, 403, format);
      const text = await refused.text();
      assert.match(text, /Spicy Lyrics' terms/);
      assert.equal(hasWords(text), false);
    }
  }

  const ttml = await withKey(adminKey, `/v1/lyrics?${lookup(OTHER)}&format=ttml`);
  assert.equal(ttml.status, 200);
  assert.match(ttml.headers.get('content-type') ?? '', /ttml/);
  const json = await withKey(adminKey, `/v1/lyrics?${lookup(OTHER)}&format=json`);
  assert.equal(json.status, 200);
  assert.equal(((await json.json()) as { document: MergedDocument }).document.lines.length, OTHER_LINES);
});

test('with the local network let in, a request without a key is not served its lyrics', async () => {
  const backed = 'm'.repeat(22);
  const alone = 'n'.repeat(22);
  seed(app.store, backed, { spicyAgeMs: DAY, lrclibAgeMs: DAY, fallback: true });
  seed(app.store, alone, { spicyAgeMs: DAY });
  seed(app.store, OTHER, { timing: 'lrclib', lrclibAgeMs: DAY });
  const keyless = (spotifyId: string) => fetch(`${base}/v1/lyrics?${lookup(spotifyId)}`);

  assert.equal((await keyless(backed)).status, 401, 'off, a key is needed for anything');
  app.settings.update({ 'server.allowLocalNetwork': '1' });
  try {
    // The merge of the other sources, where one is kept beside it.
    const kept = await keyless(backed);
    assert.equal(kept.status, 200);
    const { data } = (await kept.json()) as { data: Record<string, unknown> };
    assert.equal(data.source, 'lrclib');
    assert.ok(String(data.lyrics).includes(OTHER_WORDS));
    assert.equal(hasWords(JSON.stringify(data)), false);
    assert.equal('expiresAt' in data || 'creditRequired' in data, false);

    // Nothing, where none is.
    const none = await keyless(alone);
    assert.equal(none.status, 404);
    assert.equal(hasWords(await none.text()), false);

    // Another source's lyrics need no key, as the setting says; and a key still gets Spicy Lyrics'.
    assert.equal((await keyless(OTHER)).status, 200);
    for (const key of [adminKey, userKey]) {
      const keyed = (await (await withKey(key, `/v1/lyrics?${lookup(alone)}`)).json()) as { data: Record<string, unknown> };
      assert.equal(keyed.data.source, 'spicylyrics');
      assert.ok(hasWords(String(keyed.data.lyrics)));
    }
  } finally {
    app.settings.update({ 'server.allowLocalNetwork': '0' });
  }
});

test('the raw response is never returned, to the admin or a user; another source’s still is', async () => {
  seed(app.store, SPICY, { spicyAgeMs: DAY, lrclibAgeMs: DAY });
  // The user has asked for the track, which is what lets them see an entry at all.
  assert.equal((await withKey(userKey, `/v1/lyrics?${lookup(SPICY)}`)).status, 200);

  for (const key of [adminKey, userKey]) {
    for (const provider of ['spicylyrics', 'app:spicylyrics']) {
      const refused = await withKey(key, `/admin/api/raw?key=sp:${SPICY}&provider=${encodeURIComponent(provider)}`);
      assert.equal(refused.status, 403, provider);
      assert.equal(hasWords(await refused.text()), false);
    }
    const allowed = await withKey(key, `/admin/api/raw?key=sp:${SPICY}&provider=lrclib`);
    assert.equal(allowed.status, 200);
    assert.equal(await allowed.text(), LRCLIB_RAW);
  }
});

test('the admin routes that return a merged document return it without the words', async () => {
  seed(app.store, SPICY, { spicyAgeMs: DAY, lrclibAgeMs: DAY });
  seed(app.store, OTHER, { timing: 'lrclib', lrclibAgeMs: DAY });
  const fetchedAt = app.store.getRaw(`sp:${SPICY}`).find((raw) => raw.provider === 'spicylyrics')!.fetchedAt;

  const entry = await withKey(adminKey, `/admin/api/entry?key=sp:${SPICY}`);
  const entryText = await entry.text();
  assert.equal(hasWords(entryText), false);
  const shown = JSON.parse(entryText) as { merged: Record<string, unknown>; raw: Record<string, unknown>[] };
  assert.deepEqual(shown.merged.lines, []);
  assert.equal(shown.merged.lineCount, WORDS.length);
  assert.match(String(shown.merged.withheld), /Spicy Lyrics' terms/);
  assert.equal((shown.merged.provenance as { timing: string }).timing, 'spicylyrics');
  const row = shown.raw.find((raw) => raw.provider === 'spicylyrics')!;
  assert.deepEqual([row.withheld, row.deletedAt], [true, fetchedAt + SPICY_KEEP_MS]);
  assert.equal('withheld' in shown.raw.find((raw) => raw.provider === 'lrclib')!, false);

  const listed = await (await withKey(adminKey, '/admin/api/entries')).text();
  assert.equal(hasWords(listed), false);
  assert.ok(listed.includes(`sp:${SPICY}`), 'still listed, without its words');
  assert.ok(listed.includes(OTHER_WORDS), "another source's document is listed whole");

  const tested = await withKey(adminKey, '/admin/api/lookup', {
    method: 'POST',
    body: JSON.stringify({ title: 'Song', artist: 'Someone', durationMs: 20_000, spotifyId: SPICY }),
  });
  const testedText = await tested.text();
  assert.equal(hasWords(testedText), false);
  assert.equal((JSON.parse(testedText) as { document: { lineCount: number } }).document.lineCount, WORDS.length);

  // Rebuilt from the response it holds: the answer is the same shape, still without the words.
  const alone = seed(app.store, 'd'.repeat(22), { spicyAgeMs: DAY });
  const rebuilt = await withKey(adminKey, '/admin/api/remerge', { method: 'POST', body: JSON.stringify({ key: alone }) });
  const rebuiltText = await rebuilt.text();
  assert.equal(hasWords(rebuiltText), false);
  const { document } = JSON.parse(rebuiltText) as { document: { provenance: { timing: string }; withheld: string } };
  assert.equal(document.provenance.timing, 'spicylyrics');
  assert.ok(document.withheld);

  // Another source's document is returned whole, as it always was.
  const other = (await (await withKey(adminKey, `/admin/api/entry?key=sp:${OTHER}`)).json()) as { merged: MergedDocument };
  assert.equal(other.merged.lines.length, OTHER_LINES);
  assert.equal('withheld' in other.merged, false);
});

test('a read between sweeps deletes what has fallen due instead of serving it', async () => {
  // Its own track: nothing else has ever been archived for it.
  const key = seed(app.store, 'l'.repeat(22), { spicyAgeMs: 28 * DAY + 1_000 });
  const response = await withKey(adminKey, `/v1/lyrics?${lookup('l'.repeat(22))}`);
  assert.equal(response.status, 404);
  assert.equal(hasWords(await response.text()), false);
  assert.equal(held(app.store, key), null);
  assert.deepEqual(providersHeld(app.store, key), []);

  // With another source's response archived and nothing kept beside it, it is rebuilt from that.
  const archived = seed(app.store, 'g'.repeat(22), { spicyAgeMs: 28 * DAY + 1_000, lrclibAgeMs: DAY });
  const rebuilt = await withKey(adminKey, `/v1/lyrics?${lookup('g'.repeat(22))}`);
  assert.equal(rebuilt.status, 200);
  assert.equal(rebuilt.headers.get('x-cache'), 'remerge');
  const rebuiltText = await rebuilt.text();
  assert.ok(rebuiltText.includes(OTHER_WORDS));
  assert.equal(hasWords(rebuiltText), false);
  assert.deepEqual(providersHeld(app.store, archived), ['lrclib']);

  // With the merge of the others kept beside it, that is served instead.
  const backed = seed(app.store, 'f'.repeat(22), { spicyAgeMs: 28 * DAY + 1_000, lrclibAgeMs: DAY, fallback: true });
  const fallen = await withKey(adminKey, `/v1/lyrics?${lookup('f'.repeat(22))}`);
  assert.equal(fallen.status, 200);
  const text = await fallen.text();
  assert.ok(text.includes(OTHER_WORDS));
  assert.equal(hasWords(text), false);
  assert.deepEqual(providersHeld(app.store, backed), ['lrclib']);

  // Whatever the refresh setting, and without it touching any other source.
  app.settings.update({ 'cache.refreshDays': '90' });
  try {
    seed(app.store, OTHER, { timing: 'lrclib', lrclibAgeMs: 60 * DAY });
    assert.equal((await withKey(adminKey, `/v1/lyrics?${lookup(OTHER)}`)).status, 200);
  } finally {
    app.settings.update({ 'cache.refreshDays': null });
  }
});

test('a rebuild keeps it apart: its document served, the others merged beside it and kept after', async () => {
  const key = seed(app.store, 'e'.repeat(22), {
    timing: 'lrclib', spicyAgeMs: DAY, lrclibAgeMs: DAY, mergeVersion: MERGE_VERSION - 1,
  });
  const first = await withKey(adminKey, `/v1/lyrics?${lookup('e'.repeat(22))}`);
  assert.equal(first.headers.get('x-cache'), 'remerge');
  const served = ((await first.json()) as { data: Record<string, unknown> }).data;
  assert.equal(served.source, 'spicylyrics');
  assert.ok(hasWords(String(served.lyrics)));

  const stored = app.store.getEntry(key)!;
  assert.ok(stored.fallback?.includes(OTHER_WORDS));
  assert.equal(hasWords(stored.fallback!), false, 'and nothing of it in what is kept');

  // The document carries the deadline of the response it was built from.
  const response = app.store.getRaw(key).find((raw) => raw.provider === 'spicylyrics')!;
  const deadline = response.fetchedAt + SPICY_KEEP_MS;
  assert.equal((JSON.parse(stored.merged!) as MergedDocument).expiresAt, deadline);
  assert.equal(served.expiresAt, deadline);

  // A refresh replaces the response while this document is still the one cached. Its deadline
  // is its own: the newer fetch does not give the older lyrics another month.
  app.store.putRaw({ ...response, fetchedAt: Date.now() });
  const again = ((await (await withKey(adminKey, `/v1/lyrics?${lookup('e'.repeat(22))}`)).json()) as { data: Record<string, unknown> }).data;
  assert.equal(again.expiresAt, deadline);

  // At that deadline, with nobody having asked in between. The newer response is in time and stays.
  assert.deepEqual(sweepSpicyLyrics(app.store, deadline - 1, key), { raw: 0, documents: 0 });
  assert.deepEqual(sweepSpicyLyrics(app.store, deadline, key), { raw: 0, documents: 1 });

  const later = await withKey(adminKey, `/v1/lyrics?${lookup('e'.repeat(22))}`);
  assert.equal(later.status, 200, 'the track still has lyrics');
  const kept = ((await later.json()) as { data: Record<string, unknown> }).data;
  assert.equal(kept.source, 'lrclib');
  assert.ok(String(kept.lyrics).includes(OTHER_WORDS));
  assert.equal(hasWords(String(kept.lyrics)), false);
  assert.equal('expiresAt' in kept, false);
  assert.equal('creditRequired' in kept, false);
});

test('a forced lookup that reaches nobody does not fall back on what has fallen due', async () => {
  const down: Provider = {
    id: 'lrclib', label: 'down', description: 'test', requires: [], wordLevel: false,
    isConfigured: () => true,
    fetch: async (_track, ctx) => {
      ctx.unreachable('down for the test');
      return null;
    },
    test: async () => ({ ok: false, detail: 'down' }),
    reparse: () => parseLrc(LRC),
  };
  const original = [...PROVIDERS];
  PROVIDERS.length = 0;
  PROVIDERS.push(down);
  app.settings.update({ 'provider.lrclib.enabled': '1' });
  try {
    const track = (spotifyId: string) => ({ title: 'Song', artist: 'Someone', album: '', durationMs: 20_000, spotifyId });
    const forced = (spotifyId: string) => app.resolver.resolve(track(spotifyId), { force: true, countHit: false });

    // In time: an outage serves what was there, as it always has.
    seed(app.store, 'i'.repeat(22), { spicyAgeMs: DAY });
    assert.equal((await forced('i'.repeat(22))).document?.provenance.timing, 'spicylyrics');

    // Fallen due since the last sweep, with the merge of the others kept beside it.
    seed(app.store, 'j'.repeat(22), { spicyAgeMs: 29 * DAY, fallback: true });
    const backed = await forced('j'.repeat(22));
    assert.equal(backed.document?.provenance.timing, 'lrclib');
    assert.equal(hasWords(JSON.stringify(backed.document)), false);

    // And with nothing else at all.
    const alone = seed(app.store, 'k'.repeat(22), { spicyAgeMs: 29 * DAY });
    assert.equal((await forced('k'.repeat(22))).document, null);
    assert.equal(held(app.store, alone), null);

    // In time, but from before it was kept apart, and the boot rebuild has not reached it: the
    // cache would rebuild it before serving it, and so does this.
    seed(app.store, 'o'.repeat(22), { legacy: true, spicyAgeMs: DAY, lrclibAgeMs: DAY });
    const rebuilt = await forced('o'.repeat(22));
    assert.equal(rebuilt.document?.algorithmVersion, MERGE_VERSION);
    assert.equal(rebuilt.document?.lines.some((l) => l.romanized === WORDS[0]), false, 'not the old mix');
  } finally {
    PROVIDERS.length = 0;
    PROVIDERS.push(...original);
    app.settings.update({ 'provider.lrclib.enabled': '0' });
  }
});

test('a rebuild never uses a response that is past its time', async () => {
  const key = seed(app.store, SPICY, {
    timing: 'lrclib', spicyAgeMs: 29 * DAY, lrclibAgeMs: DAY, mergeVersion: MERGE_VERSION - 1,
  });
  const response = await withKey(adminKey, `/v1/lyrics?${lookup(SPICY)}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cache'), 'remerge');
  const { data } = (await response.json()) as { data: Record<string, unknown> };
  assert.equal(data.source, 'lrclib');
  assert.equal(hasWords(String(data.lyrics)), false);
  assert.deepEqual(providersHeld(app.store, key), ['lrclib']);
});

test('a withdrawn response is deleted, where another source’s is kept and marked', async () => {
  const key = seed(app.store, SPICY, { spicyAgeMs: DAY, lrclibAgeMs: DAY });
  const drop = (provider: string) =>
    withKey(adminKey, '/admin/api/drop-source', { method: 'POST', body: JSON.stringify({ key, provider }) });

  app.store.recordAttempt(key, 'spicylyrics', 'lyrics');
  assert.equal((await drop('spicylyrics')).status, 200);
  assert.deepEqual(providersHeld(app.store, key), ['lrclib']);
  // Still on record as asked, so the next play does not fetch straight back what was dropped.
  assert.equal(app.store.attemptsFor(key).get('spicylyrics')?.outcome, 'lyrics');
  const after = held(app.store, key)!;
  assert.ok(after.includes(OTHER_WORDS) && !hasWords(after), 'rebuilt at once from the source that is left');

  // The only source there was: the document goes with it, there and then.
  const only = seed(app.store, 'h'.repeat(22), { spicyAgeMs: DAY });
  const dropped = await withKey(adminKey, '/admin/api/drop-source', {
    method: 'POST', body: JSON.stringify({ key: only, provider: 'spicylyrics' }),
  });
  assert.deepEqual(await dropped.json(), { dropped: 'spicylyrics', timing: null, lines: 0 });
  assert.equal(held(app.store, only), null);

  assert.equal((await drop('lrclib')).status, 200);
  const kept = app.store.getRaw(key).find((raw) => raw.provider === 'lrclib')!;
  assert.deepEqual([kept.ok, kept.body], [false, LRCLIB_RAW]);
});

test('lyrics offered as Spicy Lyrics’ are not taken as a contribution', async () => {
  const contribute = (provider: string) =>
    withKey(adminKey, '/v1/contribute', {
      method: 'POST',
      body: JSON.stringify({
        track: { title: 'Contributed', artist: 'Someone', durationMs: 20_000, spotifyId: 'c'.repeat(22) },
        provider, format: 'lrc', body: LRC,
      }),
    });
  assert.equal((await contribute('spicylyrics')).status, 403);
  assert.deepEqual(providersHeld(app.store, `sp:${'c'.repeat(22)}`), []);
  assert.equal((await contribute('lrclib')).status, 200);
  assert.deepEqual(providersHeld(app.store, `sp:${'c'.repeat(22)}`), ['app:lrclib']);
});
