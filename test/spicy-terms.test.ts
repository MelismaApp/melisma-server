import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { Store } from '../src/db.ts';
import { parseLrc } from '../src/format/lrc.ts';
import { MERGE_VERSION } from '../src/merge.ts';
import type { MergedDocument } from '../src/model.ts';
import { toDocument, type SpicyBody } from '../src/providers/spicylyrics.ts';
import { createApp, start, type App } from '../src/server.ts';
import { SPICY_KEEP_MS, stripSpicyLyrics, sweepSpicyLyrics } from '../src/spicyTerms.ts';

/**
 * What Spicy Lyrics' terms forbid, held to: its lyrics are not archived (deleted at twenty-eight
 * days whether or not anybody asks), and leave the server only in the app's envelope — not as a
 * file, a document, a raw response or a backup. Every other source keeps the behaviour it had.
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
  mergeVersion?: number;
}

function seed(store: Store, spotifyId: string, options: Seed): string {
  const key = `sp:${spotifyId}`;
  const now = Date.now();
  store.putEntry({
    key, title: 'Song', artist: 'Someone', album: '', durationMs: 20_000, spotifyId, isrc: null,
    merged: merged({ timing: options.timing ?? 'spicylyrics', ...options.provenance }),
    mergeVersion: options.mergeVersion ?? MERGE_VERSION,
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

  assert.deepEqual(sweepSpicyLyrics(store), { raw: 2, documents: 2 });

  assert.equal(store.getEntry(old), null);
  assert.deepEqual(providersHeld(store, old), ['lrclib'], "another source's archive is untouched");
  assert.ok(store.getEntry(fresh));
  assert.deepEqual(providersHeld(store, fresh), ['spicylyrics']);
  assert.ok(store.getEntry(other), 'an old document from another source stays');
  assert.ok(store.getEntry(unused), 'a document with no part from it stays');
  assert.deepEqual(providersHeld(store, unused), ['lrclib']);
  assert.equal(store.getEntry(orphan), null);

  assert.deepEqual(sweepSpicyLyrics(store), { raw: 0, documents: 0 });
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
    assert.equal(store.getEntry(key), null);
    store.close();
  }
});

test('the timer deletes with nothing looked up, and so does starting up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spicy-terms-'));
  const path = join(dir, 'cache.db');
  try {
    const seeded = new Store(path);
    const atBoot = seed(seeded, '1'.repeat(22), { spicyAgeMs: 29 * DAY });
    seeded.close();

    const app = createApp(path);
    assert.equal(app.store.getEntry(atBoot), null, 'gone before the server listens');
    assert.deepEqual(providersHeld(app.store, atBoot), []);

    const server = start(app, { host: '127.0.0.1', port: 0, quiet: true, spicySweepMs: 20 });
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      // Falls due while the server is up. No request is made.
      const later = seed(app.store, '2'.repeat(22), { spicyAgeMs: 29 * DAY });
      const kept = seed(app.store, '3'.repeat(22), { timing: 'lrclib', lrclibAgeMs: 400 * DAY });
      const deadline = Date.now() + 2_000;
      while (app.store.getEntry(later) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(app.store.getEntry(later), null);
      assert.deepEqual(providersHeld(app.store, later), []);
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
    const key = seed(store, '1'.repeat(22), { spicyAgeMs: 29 * DAY, lrclibAgeMs: 29 * DAY });
    store.checkpoint();
    assert.ok(readFileSync(path).includes(WORDS[0]), 'on disk before the sweep');
    sweepSpicyLyrics(store);
    store.checkpoint();
    const bytes = readFileSync(path);
    for (const word of WORDS) assert.equal(bytes.includes(word), false, word);
    assert.ok(bytes.includes(OTHER_WORDS), "the other source's archive is still there");
    assert.deepEqual(providersHeld(store, key), ['lrclib']);
    store.close();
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
    assert.equal(copy.getEntry(spicy), null);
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
  const key = seed(app.store, SPICY, { spicyAgeMs: 28 * DAY + 1_000, lrclibAgeMs: DAY });
  const response = await withKey(adminKey, `/v1/lyrics?${lookup(SPICY)}`);
  assert.equal(response.status, 404);
  assert.equal(hasWords(await response.text()), false);
  assert.equal(app.store.getEntry(key), null);
  assert.deepEqual(providersHeld(app.store, key), ['lrclib']);

  // Whatever the refresh setting, and without it touching any other source.
  app.settings.update({ 'cache.refreshDays': '90' });
  try {
    seed(app.store, OTHER, { timing: 'lrclib', lrclibAgeMs: 60 * DAY });
    assert.equal((await withKey(adminKey, `/v1/lyrics?${lookup(OTHER)}`)).status, 200);
  } finally {
    app.settings.update({ 'cache.refreshDays': null });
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

  assert.equal((await drop('spicylyrics')).status, 200);
  assert.deepEqual(providersHeld(app.store, key), ['lrclib']);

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
