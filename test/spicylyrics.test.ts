import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import { Settings } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { parseTtml, writeTtml } from '../src/format/ttml.ts';
import { MERGE_VERSION } from '../src/merge.ts';
import type { MergedDocument } from '../src/model.ts';
import { creditsOf, spicylyrics, toDocument, type SpicyBody } from '../src/providers/spicylyrics.ts';
import type { LearnedExtras } from '../src/providers/types.ts';
import { createApp, start, type App } from '../src/server.ts';

/**
 * Spicy Lyrics: their JSON into the model, their ids into exact lookups, and their terms into the
 * server's behaviour — a key on every lookup, credit in the envelope, a thirty-day refresh.
 */

const SYLLABLE: SpicyBody = {
  Type: 'Syllable',
  SongWriters: ['Kenshi Yonezu'],
  id: '0VjIjW4GlUZAMYd2vXMi3b',
  ids: { spotify: '0VjIjW4GlUZAMYd2vXMi3b', isrc: 'JPU901800227' },
  source: 'spicy_lyrics',
  UploadAttribution: {
    Maker: { username: 'syncer', url: 'https://spicylyrics.org/u/syncer' },
    Uploader: { username: 'uploader', url: 'https://spicylyrics.org/u/uploader' },
  },
  Content: [
    { Type: 'Interlude', StartTime: 0, EndTime: 7 },
    {
      Type: 'Vocal',
      OppositeAligned: false,
      Lead: {
        StartTime: 7.357, EndTime: 9.1, TranslatedText: 'Where did you go',
        // "Hel" runs into "lo"; the readings cover every syllable, so the line keeps them.
        Syllables: [
          { Text: 'Hel', StartTime: 7.357, EndTime: 7.6, IsPartOfWord: true, TransliteratedText: 'he' },
          { Text: 'lo', StartTime: 7.6, EndTime: 7.9, IsPartOfWord: false, TransliteratedText: 'lo' },
          { Text: 'world', StartTime: 8.0, EndTime: 9.1, IsPartOfWord: false, TransliteratedText: 'wurld' },
        ],
      },
      Background: [{ StartTime: 8.5, EndTime: 9.1, TranslatedText: '(echo)', Syllables: [{ Text: '(hey)', StartTime: 8.5, EndTime: 9.1, IsPartOfWord: false }] }],
    },
    {
      Type: 'Vocal',
      OppositeAligned: true,
      // A kanji without a reading: the app romanizes the line itself, so none are kept from here.
      Lead: { StartTime: 10, EndTime: 12, Syllables: [
        { Text: '君', StartTime: 10, EndTime: 10.5, IsPartOfWord: false },
        { Text: 'baby', StartTime: 10.5, EndTime: 12, IsPartOfWord: false, TransliteratedText: 'baby' },
      ] },
    },
    {
      Type: 'Vocal',
      // A Latin syllable without a reading reads as its own text, so the line's reading stays whole.
      Lead: { StartTime: 13, EndTime: 15, Syllables: [
        { Text: 'ciao', StartTime: 13, EndTime: 14, IsPartOfWord: false, TransliteratedText: 'chow' },
        { Text: 'baby', StartTime: 14, EndTime: 15, IsPartOfWord: false },
      ] },
    },
  ],
};

test('a word-synced answer becomes the model: words, spacing, voices, backing, readings, translations', () => {
  const doc = toDocument(SYLLABLE)!;
  assert.equal(doc.kind, 'syllable');
  assert.deepEqual(doc.songWriters, ['Kenshi Yonezu']);
  const leads = doc.lines.filter((l) => l.role === 'lead');
  assert.equal(leads.length, 3, 'the interlude is not a line');

  const [first, second, third] = leads;
  assert.equal(first!.text, 'Hello world');
  assert.deepEqual(first!.syllables.map((s) => s.partOfWord), [false, true, false], 'IsPartOfWord looks forward; partOfWord looks back');
  assert.deepEqual(first!.syllables.map((s) => s.romanized), ['he', 'lo', 'wurld']);
  assert.equal(first!.startMs, 7357);
  assert.equal(first!.translated, 'Where did you go');
  assert.equal(first!.agent, 'v1');
  assert.equal(first!.key, 'L1');

  const backing = doc.lines.find((l) => l.role === 'background')!;
  assert.equal(backing.text, '(hey)');
  assert.equal(backing.translated, '(echo)');
  assert.equal(backing.startMs, 8500);

  assert.equal(second!.agent, 'v2');
  assert.equal(second!.oppositeAligned, true);
  assert.deepEqual(second!.syllables.map((s) => s.romanized), [undefined, undefined], 'left to the app');

  assert.deepEqual(third!.syllables.map((s) => s.romanized), ['chow', 'baby']);
});

test('line-synced and unsynced answers become the model too', () => {
  const lined = toDocument({
    Type: 'Line',
    Content: [
      { Text: 'First', StartTime: 1, EndTime: 2, TranslatedText: 'Erste', TransliteratedText: 'first' },
      { Type: 'Interlude', StartTime: 2, EndTime: 5 },
      { Text: 'Second', StartTime: 5, EndTime: 6, OppositeAligned: true },
    ],
  })!;
  assert.equal(lined.kind, 'line');
  assert.deepEqual(lined.lines.map((l) => [l.text, l.startMs, l.agent, l.translated ?? null, l.romanized ?? null]), [
    ['First', 1000, 'v1', 'Erste', 'first'],
    ['Second', 5000, 'v2', null, null],
  ]);

  const unsynced = toDocument({ Type: 'Static', Lines: [{ Text: 'Only words', TranslatedText: 'Nur Worte' }, { Text: '' }] })!;
  assert.equal(unsynced.kind, 'static');
  assert.deepEqual(unsynced.lines.map((l) => [l.text, l.translated]), [['Only words', 'Nur Worte']]);
});

test('written as TTML and read back, which is what the app does, nothing is lost', () => {
  const doc = toDocument(SYLLABLE)!;
  const ttml = writeTtml(doc);
  assert.match(ttml, /itunes:timing="Word"/);
  assert.match(ttml, /xml:id="v1"/);
  assert.match(ttml, /xml:id="v2"/);
  assert.match(ttml, /<span ttm:role="x-bg">/);
  const back = parseTtml(ttml)!;
  const leads = back.lines.filter((l) => l.role === 'lead');
  assert.equal(leads[0]!.text, 'Hello world');
  assert.deepEqual(leads[0]!.syllables.map((s) => s.romanized), ['he', 'lo', 'wurld']);
  assert.equal(leads[0]!.translated, 'Where did you go');
  assert.equal(leads[1]!.agent, 'v2');
  assert.equal(back.lines.find((l) => l.role === 'background')?.text, '(hey)');
});

test('the credit line names the people, once when they are the same person, never for Apple or Spotify', () => {
  assert.deepEqual(creditsOf({ source: 'spicy_lyrics', maker: { name: 'a', url: 'https://x/a' }, uploader: { name: 'b', url: 'https://x/b' } }), [
    { text: 'Made by a', url: 'https://x/a' },
    { text: 'Uploaded by b', url: 'https://x/b' },
  ]);
  assert.deepEqual(creditsOf({ source: 'spicy_lyrics', maker: { name: 'a', url: 'https://x/a' }, uploader: { name: 'a', url: 'https://x/a' } }), [
    { text: 'Made and uploaded by a', url: 'https://x/a' },
  ]);
  assert.deepEqual(creditsOf({ source: 'spicy_lyrics', uploader: { name: 'b' } }), [{ text: 'Uploaded by b', url: undefined }]);
  assert.deepEqual(creditsOf({ source: 'apple_music', maker: { name: 'a' } }), []);
});

// ---- asking the API --------------------------------------------------------

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stub(answer: (url: URL) => Response | undefined) {
  const asked: { url: URL; headers: Headers }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1') return realFetch(input, init);
    asked.push({ url, headers: new Headers(init?.headers) });
    const reply = answer(url);
    if (!reply) throw new Error(`unexpected request to ${url}`);
    return reply;
  }) as typeof fetch;
  return asked;
}

const envelope = (body: unknown, status = 200) => Response.json({ Status: status, Type: 'object', Body: body }, { status });

function context(secret = 'sl_sk_test') {
  const store = new Store(':memory:');
  const settings = new Settings(store);
  settings.update({ 'secret.spicyLyricsKey': secret, 'server.allowLocalNetwork': '0' });
  const reasons: string[] = [];
  const learned: LearnedExtras[] = [];
  return {
    ctx: { config: settings.read(), log: () => {}, unreachable: (d: string) => reasons.push(d), learn: (x: LearnedExtras) => learned.push(x) },
    settings, reasons, learned, close: () => store.close(),
  };
}

const LEMON = { title: 'Lemon', artist: 'Kenshi Yonezu', album: '', durationMs: 255_000 };

test('the Spotify id is the lookup, with the key as a bearer; the ISRC only without one', async () => {
  const asked = stub((url) => (url.pathname.startsWith('/v1/lyrics/') ? envelope(SYLLABLE) : undefined));
  const { ctx, learned, close } = context();
  try {
    const answer = await spicylyrics.fetch({ ...LEMON, spotifyId: '0VjIjW4GlUZAMYd2vXMi3b', isrc: 'JPU901800227' }, ctx);
    assert.equal(answer?.doc.kind, 'syllable');
    assert.equal(answer?.match, 1);
    assert.equal(answer?.raw.contentType, 'application/json');
    assert.equal(asked[0]!.url.pathname, '/v1/lyrics/0VjIjW4GlUZAMYd2vXMi3b');
    assert.equal(asked[0]!.headers.get('authorization'), 'Bearer sl_sk_test');
    assert.deepEqual(JSON.parse(answer!.note!), {
      source: 'spicy_lyrics',
      maker: { name: 'syncer', url: 'https://spicylyrics.org/u/syncer' },
      uploader: { name: 'uploader', url: 'https://spicylyrics.org/u/uploader' },
    });
    assert.deepEqual(learned, [], 'an ISRC the caller had is nothing new');

    await spicylyrics.fetch({ ...LEMON, isrc: 'jpu901800227' }, ctx);
    assert.equal(asked[1]!.url.pathname, '/v1/lyrics/JPU901800227');
  } finally {
    close();
  }
});

test('with neither id the search decides, and only an exact tier is taken; the ISRC found is learned', async () => {
  let tier = 'exact';
  const asked = stub((url) => {
    if (url.pathname === '/v1/tracks/search') {
      return envelope({ results: [{ id: '0VjIjW4GlUZAMYd2vXMi3b', ids: { isrc: 'JPU901800227' }, tier, title: 'Lemon' }] });
    }
    if (url.pathname === '/v1/lyrics/0VjIjW4GlUZAMYd2vXMi3b') return envelope(SYLLABLE);
    return undefined;
  });
  const { ctx, learned, close } = context();
  try {
    const answer = await spicylyrics.fetch(LEMON, ctx);
    assert.equal(answer?.doc.kind, 'syllable');
    assert.equal(asked[0]!.url.searchParams.get('title'), 'Lemon');
    assert.equal(asked[0]!.url.searchParams.get('artist'), 'Kenshi Yonezu');
    assert.equal(asked[0]!.url.searchParams.get('duration'), '255.000');
    assert.deepEqual(asked.map((call) => call.url.pathname), ['/v1/tracks/search', '/v1/lyrics/0VjIjW4GlUZAMYd2vXMi3b']);
    assert.deepEqual(learned, [{ isrc: 'JPU901800227' }]);

    // A version is another recording with other timings: not taken, and no file asked for.
    tier = 'version';
    asked.length = 0;
    assert.equal(await spicylyrics.fetch(LEMON, ctx), null);
    assert.deepEqual(asked.map((call) => call.url.pathname), ['/v1/tracks/search']);
  } finally {
    close();
  }
});

test('404 is a settled miss; a refused key and a busy backend are not, and 503 honours Retry-After', async () => {
  let reply: () => Response = () => new Response('', { status: 404 });
  stub(() => reply());
  const { ctx, reasons, close } = context();
  const track = { ...LEMON, spotifyId: '0VjIjW4GlUZAMYd2vXMi3b' };
  try {
    assert.equal(await spicylyrics.fetch(track, ctx), null);
    assert.deepEqual(reasons, [], 'no lyrics is an answer');

    reply = () => Response.json({ Status: 401, Body: { error: 'invalid_key', message: 'Unknown application key' } }, { status: 401 });
    assert.equal(await spicylyrics.fetch(track, ctx), null);
    assert.match(reasons.at(-1) ?? '', /refused \(401\): Unknown application key/);

    // Last: the transport then backs the host off for as long as they asked.
    reply = () => new Response('', { status: 503, headers: { 'Retry-After': '120' } });
    assert.equal(await spicylyrics.fetch(track, ctx), null);
    assert.match(reasons.at(-1) ?? '', /HTTP 503; asking again later/);
    assert.equal(await spicylyrics.fetch(track, ctx), null);
    assert.match(reasons.at(-1) ?? '', /backing off/);
  } finally {
    close();
  }
});

test('the source is off without a key, and off while the local network may look up without one', () => {
  const store = new Store(':memory:');
  const settings = new Settings(store);
  try {
    assert.equal(spicylyrics.isConfigured(settings.read()), false);
    settings.update({ 'secret.spicyLyricsKey': 'sl_sk_test', 'server.allowLocalNetwork': '1' });
    assert.equal(spicylyrics.isConfigured(settings.read()), false);
    settings.update({ 'server.allowLocalNetwork': '0' });
    assert.equal(spicylyrics.isConfigured(settings.read()), true);
  } finally {
    store.close();
  }
});

// ---- what the server serves ----------------------------------------------------

let app: App;
let server: ReturnType<typeof start>;
let base: string;
let adminKey: string;

before(async () => {
  app = createApp(':memory:');
  adminKey = app.settings.read().apiKey;
  for (const id of ['spicylyrics', 'apple', 'lrcred', 'amll', 'netease', 'musixmatch', 'spotify', 'lrclib']) {
    app.settings.update({ [`provider.${id}.enabled`]: '0' });
  }
  app.settings.update({ 'server.allowLocalNetwork': '0' });
  server = start(app, { host: '127.0.0.1', port: 0, quiet: true });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  app.store.close();
});

const authed = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json', ...init.headers } });

function cached(spotifyId: string, timing: string, note: string | null, updatedAt = Date.now()) {
  const key = `sp:${spotifyId}`;
  const doc = toDocument(SYLLABLE)!;
  const merged: MergedDocument = {
    ...doc,
    provenance: { timing, syllables: [], songWriters: doc.songWriters },
    candidates: [],
    algorithmVersion: MERGE_VERSION,
  };
  app.store.putEntry({
    key, title: 'Lemon', artist: 'Kenshi Yonezu', album: '', durationMs: 255_000, spotifyId, isrc: null,
    merged: JSON.stringify(merged), mergeVersion: MERGE_VERSION, updatedAt,
  });
  if (note !== null) app.store.putRaw({ key, provider: 'spicylyrics', body: '{}', contentType: 'application/json', ok: true, note });
  return `title=Lemon&artist=Kenshi%20Yonezu&durationMs=255000&spotifyId=${spotifyId}&cacheOnly=1`;
}

test('the envelope credits Spicy Lyrics by where its file came from, with the people and a link', async () => {
  const community = JSON.stringify({ source: 'spicy_lyrics', maker: { name: 'syncer', url: 'https://spicylyrics.org/u/syncer' }, uploader: { name: 'uploader', url: 'https://spicylyrics.org/u/uploader' } });
  let body = (await (await authed(`/v1/lyrics?${cached('1111111111111111111111', 'spicylyrics', community)}`)).json()) as { data: Record<string, unknown> };
  assert.equal(body.data.providerName, 'Spicy Lyrics');
  assert.deepEqual(body.data.credits, [
    { text: 'Made by syncer', url: 'https://spicylyrics.org/u/syncer' },
    { text: 'Uploaded by uploader', url: 'https://spicylyrics.org/u/uploader' },
  ]);
  assert.equal(body.data.creditRequired, true);
  assert.equal(body.data.sourceUrl, 'https://spicylyrics.org');

  body = (await (await authed(`/v1/lyrics?${cached('2222222222222222222222', 'spicylyrics', JSON.stringify({ source: 'apple_music' }))}`)).json()) as { data: Record<string, unknown> };
  assert.equal(body.data.providerName, 'Apple Music via Spicy Lyrics');
  assert.deepEqual(body.data.credits, []);
  assert.equal(body.data.creditRequired, true);

  body = (await (await authed(`/v1/lyrics?${cached('3333333333333333333333', 'spicylyrics', JSON.stringify({ source: null }))}`)).json()) as { data: Record<string, unknown> };
  assert.equal(body.data.providerName, 'Spicy Lyrics (source not identified)');

  // Words from elsewhere carry none of this.
  body = (await (await authed(`/v1/lyrics?${cached('4444444444444444444444', 'lrclib', null)}`)).json()) as { data: Record<string, unknown> };
  assert.equal(body.data.providerName, 'LRCLIB');
  assert.equal(body.data.creditRequired, undefined);
  assert.equal(body.data.sourceUrl, undefined);
});

test("what came through Spicy Lyrics is refetched within thirty days, whatever the refresh setting", async () => {
  app.settings.update({ 'cache.refreshDays': '90' });
  try {
    const old = Date.now() - 31 * 86_400_000;
    const spicy = await authed(`/v1/lyrics?${cached('5555555555555555555555', 'spicylyrics', JSON.stringify({ source: 'spicy_lyrics' }), old)}`);
    assert.equal(spicy.status, 404, 'stale: a fresh lookup is due');
    const other = await authed(`/v1/lyrics?${cached('6666666666666666666666', 'lrclib', null, old)}`);
    assert.equal(other.status, 200, 'the setting still applies to everything else');
  } finally {
    app.settings.update({ 'cache.refreshDays': null });
  }
});

test('the key is never shown again', async () => {
  app.settings.update({ 'secret.spicyLyricsKey': 'sl_sk_test' });
  const refused = await authed('/admin/api/reveal', { method: 'POST', body: JSON.stringify({ name: 'spicyLyricsKey' }) });
  assert.equal(refused.status, 403);
  assert.ok(!(await refused.text()).includes('sl_sk_test'));
  const other = await authed('/admin/api/reveal', { method: 'POST', body: JSON.stringify({ name: 'musixmatchUserToken' }) });
  assert.equal(other.status, 200, 'the other secrets are shown as before');
});
