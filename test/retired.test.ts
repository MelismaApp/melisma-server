import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { RETIRED_SETTINGS, Settings } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { MERGE_VERSION } from '../src/merge.ts';
import { line, type MergedDocument } from '../src/model.ts';
import { createApp, start, type App } from '../src/server.ts';

/**
 * A retired source's settings are deleted rather than ignored. What the archive holds from it is
 * left alone, by acsu's choice: the server is private, and the words are already in hand — so they
 * are still read when a document is rebuilt, or a merge-version bump would strip them.
 */

const RETIRED = 'musixmatch';

function merged(timing: string, providers: string[]): string {
  const document: MergedDocument = {
    kind: 'line',
    lines: [line({ text: 'I said ooh', startMs: 1_000, endMs: 2_000 })],
    songWriters: [],
    hasRomanization: false,
    hasTranslation: false,
    provenance: { timing, syllables: [], songWriters: [] },
    candidates: providers.map((provider) => ({ provider, kind: 'line', lines: 1, match: 1, note: '' })) as never,
    algorithmVersion: MERGE_VERSION,
  };
  return JSON.stringify(document);
}

function seed(store: Store, key: string, timing: string, providers: string[]) {
  store.putEntry({
    key,
    title: key,
    artist: 'Someone',
    album: '',
    durationMs: 20_000,
    spotifyId: key.startsWith('sp:') ? key.slice(3) : null,
    isrc: null,
    merged: merged(timing, providers),
    mergeVersion: MERGE_VERSION,
  });
  for (const provider of providers) {
    store.putRaw({ key, provider, body: '[00:01.00] I said ooh', contentType: 'text/plain', ok: true, note: null });
    store.recordAttempt(key, provider, 'lyrics');
  }
}

test('retire() deletes every setting of a retired source and leaves the rest', () => {
  const store = new Store(':memory:');
  for (const key of RETIRED_SETTINGS) store.setSetting(key, 'x');
  store.setSetting('secret.neteaseCookie', 'MUSIC_U=1');
  store.setSetting('provider.netease.enabled', '0');

  const gone = new Settings(store).retire();

  assert.deepEqual([...gone].sort(), [...RETIRED_SETTINGS].sort());
  const left = store.allSettings();
  for (const key of RETIRED_SETTINGS) assert.equal(key in left, false, key);
  assert.equal(left['secret.neteaseCookie'], 'MUSIC_U=1');
  assert.equal(left['provider.netease.enabled'], '0');
  // Nothing to do the second time, and nothing else touched.
  assert.deepEqual(new Settings(store).retire(), []);
  store.close();
});

test('the retired secrets are not read back, even from the environment', () => {
  const store = new Store(':memory:');
  const previous = process.env.BL_MUSIXMATCH_USER_TOKEN;
  process.env.BL_MUSIXMATCH_USER_TOKEN = 'from-env';
  try {
    const config = new Settings(store).read();
    assert.equal('musixmatchUserToken' in config.secrets, false);
    assert.equal(JSON.stringify(config).includes('from-env'), false);
    assert.equal(JSON.stringify(config).includes(RETIRED), false);
  } finally {
    if (previous === undefined) delete process.env.BL_MUSIXMATCH_USER_TOKEN;
    else process.env.BL_MUSIXMATCH_USER_TOKEN = previous;
    store.close();
  }
});

// ---- at boot --------------------------------------------------------------

test('starting up deletes the retired settings and leaves the archive as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retired-'));
  const path = join(dir, 'cache.db');
  try {
    const before = new Store(path);
    for (const key of RETIRED_SETTINGS) before.setSetting(key, 'x');
    before.setSetting('secret.neteaseCookie', 'MUSIC_U=1');
    seed(before, 'a', RETIRED, [RETIRED, 'lrclib']);
    seed(before, 'b', 'lrclib', ['lrclib']);
    before.close();

    const app = createApp(path);
    const settings = app.store.allSettings();
    for (const key of RETIRED_SETTINGS) assert.equal(key in settings, false, key);
    assert.equal(settings['secret.neteaseCookie'], 'MUSIC_U=1');
    assert.ok(app.store.getEntry('a'), 'the document it had a part in is kept');
    assert.deepEqual(app.store.getRaw('a').map((r) => r.provider).sort(), ['lrclib', RETIRED]);
    assert.ok(app.store.getEntry('b'));
    app.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- on read --------------------------------------------------------------

let app: App;
let server: ReturnType<typeof start>;
let base: string;

before(async () => {
  app = createApp(':memory:');
  for (const id of ['spicylyrics', 'apple', 'lrcred', 'amll', 'netease', 'spotify', 'lrclib']) {
    app.settings.update({ [`provider.${id}.enabled`]: '0' });
  }
  server = start(app, { host: '127.0.0.1', port: 0, quiet: true });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  app.store.close();
});

const query = (spotifyId: string) => `title=${spotifyId}&artist=Someone&durationMs=20000&spotifyId=${spotifyId}&cacheOnly=1`;

test('a cached document the retired source had a part in is still served', async () => {
  seed(app.store, 'sp:1111111111111111111111', RETIRED, [RETIRED, 'lrclib']);
  const served = await fetch(`${base}/v1/lyrics?${query('1111111111111111111111')}`);
  assert.equal(served.status, 200);
  assert.ok(app.store.getEntry('sp:1111111111111111111111'), 'and not deleted by being read');
  assert.deepEqual(app.store.getRaw('sp:1111111111111111111111').map((r) => r.provider).sort(), ['lrclib', RETIRED]);
});

const WORDS = ['Is this the real life', 'Is this just fantasy', 'Caught in a landslide'];

/** The richsync body the source archived: one object per line, chunks with offsets, spaces between. */
function richsync(): string {
  return JSON.stringify(
    WORDS.map((text, index) => {
      const ts = 1 + index * 3;
      const chunks: { c: string; o: number }[] = [];
      text.split(' ').forEach((word, w) => {
        if (w > 0) chunks.push({ c: ' ', o: w * 0.4 - 0.05 });
        chunks.push({ c: word, o: w * 0.4 });
      });
      return { ts, te: ts + 2, x: text, l: chunks };
    }),
  );
}

function lrc(): string {
  return WORDS.map((text, index) => `[00:0${1 + index * 3}.00] ${text}`).join('\n');
}

/** Cached at an older merge version, so the next read rebuilds it from the archive. */
function archived(spotifyId: string, providers: Record<string, { body: string; contentType: string }>) {
  const key = `sp:${spotifyId}`;
  app.store.putEntry({
    key,
    title: key,
    artist: 'Someone',
    album: '',
    durationMs: 20_000,
    spotifyId,
    isrc: null,
    merged: merged('lrclib', Object.keys(providers)),
    mergeVersion: MERGE_VERSION - 1,
  });
  for (const [provider, raw] of Object.entries(providers)) {
    app.store.putRaw({ key, provider, ...raw, ok: true, note: null });
  }
  return key;
}

test('a rebuild still reads the retired source, so its word timing is not lost to a merge bump', async () => {
  const key = archived('3333333333333333333333', {
    lrclib: { body: lrc(), contentType: 'text/plain' },
    [RETIRED]: { body: richsync(), contentType: 'application/json' },
  });
  const response = await fetch(`${base}/v1/lyrics?${query('3333333333333333333333')}&format=json`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cache'), 'remerge');
  const { document } = (await response.json()) as { document: MergedDocument };
  assert.equal(document.kind, 'syllable');
  assert.equal(document.provenance.timing, RETIRED);
  assert.equal(app.store.getEntry(key)?.mergeVersion, MERGE_VERSION);
});

test('a track only the retired source answered is rebuilt, not turned into a miss', async () => {
  const key = archived('4444444444444444444444', {
    [RETIRED]: { body: richsync(), contentType: 'application/json' },
  });
  const response = await fetch(`${base}/v1/lyrics?${query('4444444444444444444444')}&format=json`);
  assert.equal(response.status, 200);
  const { document } = (await response.json()) as { document: MergedDocument };
  assert.equal(document.lines.length, WORDS.length);
  assert.ok(app.store.getEntry(key)?.merged, 'still a document, at the new version');
});

test('the status page lists no retired source', async () => {
  const status = (await (await fetch(`${base}/v1/status`)).json()) as { providers?: { id: string }[] };
  assert.equal(JSON.stringify(status).includes(RETIRED), false);
});
