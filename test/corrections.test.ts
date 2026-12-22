import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import {
  canHold,
  CorrectionsFull,
  heldCorrections,
  isSameSong,
  listCorrections,
  mergeCorrections,
  readCorrections,
  takeBack,
  uploadCorrections,
  writeCorrections,
  type Corrections,
  type MergeReport,
  type SongIdentity,
} from '../src/corrections.ts';
import { Store } from '../src/db.ts';
import { createApp, start, type App } from '../src/server.ts';

/**
 * Corrections: what a phone exported, merged by when each was made and handed to every phone. The
 * matching cases are the app's own (`CorrectionsTest.kt`), so both sides agree on what is one item.
 */

const SP1 = '4uLU6hMCjMI75M1A2tKUQC';
const SP2 = '7qiZfU4dY1lWllzX7mPBI3';
const ISRC = 'TWA450375616';
const LINE = '36fdeb1e49599f6a';

/** A real export, from the app's emulator. */
const EXPORT =
  '{"format":"melisma-corrections","version":1,"exportedAt":1797907994555,"songs":[{"title":"後來","artist":"劉若英","album":"我等你","durationMs":341400,"isrc":"TWA450375616","readings":[{"language":"zh","text":"了","from":"le","reading":null,"line":"36fdeb1e49599f6a","position":7,"at":1797907708230}]}],"everywhere":[{"language":"zh","text":"爱","from":"ài","reading":"āi","at":1797907683398}]}';

type Item = Record<string, unknown>;
const songRefOf = (store: Store, title: string) =>
  (listCorrections(store) as { songs: Array<{ ref: string; title: string }> }).songs.find((song) => song.title === title)!.ref;
const file = (songs: unknown, everywhere: unknown = [], extra: Item = {}) =>
  JSON.stringify({ format: 'melisma-corrections', version: 1, songs, everywhere, ...extra });

function read(text: string): Corrections {
  const result = readCorrections(text);
  assert.ok('corrections' in result, JSON.stringify(result));
  return result.corrections;
}

/** The merged set as plain JSON. */
const plain = (corrections: Corrections) =>
  JSON.parse(writeCorrections(corrections)) as { songs: Array<Item & { readings?: Item[]; lines?: Item[] }>; everywhere: Item[] };

function merged(...files: string[]) {
  const held = read(files[0]!);
  for (const next of files.slice(1)) mergeCorrections(held, read(next));
  return plain(held);
}

const fix = (reading: string | null, at: number, extra: Item = {}) => ({ language: 'zh', text: '了', from: 'le', reading, at, ...extra });
const song = (extra: Item = {}) => ({ title: '一首歌', artist: '某人', ...extra });

// ---- the file --------------------------------------------------------------

test("the app's export is read whole, and written back in the same form", () => {
  const result = readCorrections(EXPORT);
  assert.ok('corrections' in result);
  assert.deepEqual(result.skipped, []);
  const { exportedAt: _, ...expected } = JSON.parse(EXPORT) as Item;
  assert.deepEqual(JSON.parse(writeCorrections(result.corrections)), expected);
});

test('a file that is something else, or newer, is refused', () => {
  for (const text of ['not json', '7', 'null', '[]', '{"format":"melisma-settings","version":1}', file([], [], { version: 2 }), file([], [], { version: '1' })]) {
    assert.ok('error' in readCorrections(text), text);
  }
});

test('an item that makes no sense is left out by itself', () => {
  const result = readCorrections(
    file(
      [
        7,
        { artist: 'nobody', language: { language: 'nan', at: 1 } },
        { title: {}, language: { language: 'nan', at: 1 } },
        { title: 'x'.repeat(501), language: { language: 'nan', at: 1 } },
        song({
          language: { language: 'xx', at: 1 },
          lines: [{ line: 'the words of a line', language: 'nan', at: 1 }, { line: LINE, language: 'nan' }, { line: LINE, language: 'nan', at: 2 }],
          readings: [
            fix('too many', 1),
            fix('liǎo', 1, { line: LINE }),
            fix('liǎo', 1, { position: 2 }),
            fix('liǎo', 1, { line: LINE, position: -1 }),
            fix('liǎo', 1, { text: '一二三四五六七八九十一二三' }),
            fix('liǎo', 1, { language: 'en' }),
            { ...fix('liǎo', 1), at: '1' },
            { ...fix('liǎo', 1), at: 1e300 },
            { language: 'zh', text: '了', at: 1 },
            fix(['liǎo'] as never, 1),
            fix('<b>liǎo</b>', 1),
            'x',
            fix('liǎo', 3),
          ],
        }),
      ],
      {},
    ),
  );
  assert.ok('corrections' in result);
  const { songs, everywhere } = plain(result.corrections);
  assert.deepEqual(songs, [
    { title: '一首歌', artist: '某人', lines: [{ line: LINE, language: 'nan', at: 2 }], readings: [fix('liǎo', 3)] },
  ]);
  assert.deepEqual(everywhere, []);
  assert.equal(result.skipped.length, 4 + 1 + 2 + 12 + 1);
  assert.ok(result.skipped.some((item) => item.where === 'songs[4].readings[0]'));
});

test('an id that is not shaped like one is dropped, and the song is known by the rest', () => {
  const { songs } = merged(file([song({ spotifyId: '../../me', isrc: 'tw-a45-03-75616', language: { language: 'nan', at: 1 } })]));
  assert.deepEqual([songs[0]!.spotifyId, songs[0]!.isrc], [undefined, ISRC]);
});

// ---- the merge ---------------------------------------------------------------

test('the later of each item stands, whichever is uploaded first', () => {
  const a = file([song({ spotifyId: SP1, isrc: ISRC, durationMs: 200_000, language: { language: 'nan', at: 5 }, lines: [{ line: LINE, language: 'nan', at: 9 }], readings: [fix('liǎo', 9)] })]);
  const b = file([song({ durationMs: 201_500, language: { language: 'yue', at: 6 }, lines: [{ line: LINE, language: 'zh', at: 6 }], readings: [fix('lē', 8), fix('liǎo', 1, { line: LINE, position: 3 })] })]);
  for (const { songs } of [merged(a, b), merged(b, a), merged(a, b, a, b)]) {
    assert.equal(songs.length, 1);
    const [only] = songs;
    assert.deepEqual(only!.language, { language: 'yue', at: 6 });
    assert.deepEqual(only!.lines, [{ line: LINE, language: 'nan', at: 9 }]);
    assert.deepEqual(only!.readings!.map((r) => [r.reading, r.at]).sort(), [['liǎo', 1], ['liǎo', 9]]);
    assert.deepEqual([only!.spotifyId, only!.isrc], [SP1, ISRC], 'each fills in what the other lacks');
  }
});

test('uploading the same file again changes nothing, and a tie keeps what is held', () => {
  const held = read(EXPORT);
  const once = writeCorrections(held);
  const report = mergeCorrections(held, read(EXPORT));
  assert.deepEqual(report, { counts: { new: 0, newer: 0, unchanged: 2, older: 0 }, changes: [] });
  assert.equal(writeCorrections(held), once);

  const { everywhere } = merged(file([], [fix('liǎo', 5)]), file([], [fix('lē', 5)]));
  assert.equal(everywhere[0]!.reading, 'liǎo');
  assert.deepEqual(merged(file([], [fix('liǎo', 5), fix('lē', 5)])).everywhere, [fix('liǎo', 5)], 'within one file too');
});

test('a choice taken back is held and outlasts a copy that still has it', () => {
  const before = file([song({ language: { language: 'nan', at: 5 }, lines: [{ line: LINE, language: 'nan', at: 5 }], readings: [fix('liǎo', 5)] })]);
  const after = file([song({ language: { language: null, at: 6 }, lines: [{ line: LINE, language: null, at: 6 }], readings: [fix(null, 6)] })]);
  for (const { songs } of [merged(before, after), merged(after, before)]) {
    assert.deepEqual(songs, [
      { title: '一首歌', artist: '某人', language: { language: null, at: 6 }, lines: [{ line: LINE, language: null, at: 6 }], readings: [fix(null, 6)] },
    ]);
  }
});

test('what a reading was changed from is part of it for one character, and not for a word or a place', () => {
  const count = (...items: Item[]) => merged(...items.map((item) => file([song({ readings: [item] })]))).songs[0]!.readings!.length;
  assert.equal(count(fix('liǎo', 1), fix('liǎo', 2, { from: 'liào' })), 2, 'one character');
  assert.equal(count(fix('hǎo liǎo', 1, { text: '好了' }), fix('hǎo lē', 2, { text: '好了', from: 'other' })), 1, 'a word');
  const place = { line: LINE, position: 3 };
  assert.equal(count(fix('liǎo', 1, place), fix('lē', 2, { ...place, from: 'other' })), 1, 'one place');
  assert.equal(count(fix('liǎo', 1, place), fix('liǎo', 1, { ...place, position: 4 })), 2, 'two places');
  assert.equal(count(fix('ài', 1, { text: '愛', from: 'x' }), fix('āi', 2, { text: '爱', from: 'x' })), 1, 'Traditional and Simplified');
  assert.equal(count(fix('liǎo', 1), fix('liáu', 1, { language: 'nan' })), 2, 'two languages');
});

test('a reading is spelled in any of the three romanizations', () => {
  for (const [language, reading] of [['zh', 'nǚ'], ['nan', 'to\u0358h'], ['nan', 'tsia̍h'], ['yue', 'liu5']]) {
    assert.equal(merged(file([], [fix(reading!, 1, { language })])).everywhere.length, 1, reading);
  }
});

const ja = (text: string, from: string | undefined, reading: string | null, at: number, extra: Item = {}) =>
  ({ language: 'ja', text, ...(from ? { from } : {}), reading, at, ...extra });

test('a Japanese reading is hiragana for the whole of what it is for', () => {
  const place = { line: LINE, position: 0 };
  const good = [
    ja('宇宙', 'うちゅう', 'そら', 1), ja('宇宙', 'うちゅう', 'そら', 1, place), ja('行く', undefined, 'ゆく', 1),
    ja('赤い空', 'あかいそら', 'ー', 1), ja('私', 'わたし', 'あ'.repeat(30), 1), ja('運命', 'うんめい', null, 1), ja('一', 'いち', 'ぁゖ', 1),
  ];
  const { everywhere, songs } = merged(file([song({ readings: good })], good.filter((item) => !('line' in item))));
  assert.deepEqual(songs[0]!.readings, good, 'as it was sent');
  assert.equal(everywhere.length, good.length - 1);

  for (const reading of ['ソラ', 'sora', 'そ ら', ' そら', 'そら ', '', '空', 'そら1', 'そら゛', 'あ'.repeat(31)]) {
    assert.deepEqual(merged(file([], [ja('宇宙', 'うちゅう', reading, 1)])).everywhere, [], JSON.stringify(reading));
  }
  assert.deepEqual(merged(file([], [fix('そ ら', 1, { text: '宇宙', language: 'zh' })])).everywhere.length, 1, 'and Chinese is held to its own rule');
});

test('Japanese has 後 and 后 as two words, where Chinese has one', () => {
  const count = (...items: Item[]) => merged(file([], items)).everywhere.length;
  assert.equal(count(ja('後', 'あと', 'のち', 1), ja('后', 'あと', 'きさき', 2)), 2);
  assert.equal(count(fix('hòu', 1, { text: '後', from: 'x' }), fix('hōu', 2, { text: '后', from: 'x' })), 1);
  // Otherwise the same item by the same rules.
  assert.equal(count(ja('私', 'わたし', 'あたし', 1), ja('私', 'わたくし', 'あたし', 2)), 2, 'one character, by what it was');
  assert.equal(count(ja('宇宙', 'うちゅう', 'そら', 1), ja('宇宙', undefined, 'ほし', 2)), 1, 'a word, whatever it was');
  assert.equal(count(ja('了', 'りょう', 'おわり', 1), fix('liǎo', 1, { from: 'りょう' })), 2, 'and not the Chinese one');
});

test('a song is known by either id, or by its name and length', () => {
  const base: SongIdentity = { title: 'A Song', artist: 'Someone', album: '', durationMs: 200_000, spotifyId: SP1, isrc: ISRC };
  const bare: SongIdentity = { title: ' a song', artist: 'SOMEONE ', album: '', durationMs: 203_000 };
  assert.equal(isSameSong(base, bare), true);
  assert.equal(isSameSong(base, { ...bare, durationMs: 203_001 }), false, 'another version');
  assert.equal(isSameSong(base, { ...bare, durationMs: 0 }), true, 'a length nobody knows');
  assert.equal(isSameSong(base, { ...base, spotifyId: SP2, isrc: 'TWA000000001' }), true, 'a single and its album, or a reissue');
  assert.equal(isSameSong(base, { ...bare, title: 'another name', spotifyId: SP1 }), true, 'one Spotify id');
  assert.equal(isSameSong(base, { ...bare, title: '', artist: '', spotifyId: SP2 }), false, 'another id, and nothing else to go by');
  assert.equal(isSameSong({ ...bare, title: '' }, { ...bare, title: '' }), false, 'no name is not a name in common');
});

test('entries that turn out to be one song become one', () => {
  const byId = file([{ title: '', artist: '', spotifyId: SP1, language: { language: 'nan', at: 1 } }]);
  const byName = file([song({ readings: [fix('liǎo', 1)] })]);
  const both = file([song({ spotifyId: SP1, isrc: ISRC, lines: [{ line: LINE, language: 'zh', at: 1 }] })]);
  assert.equal(merged(byId, byName).songs.length, 2, 'nothing connects them yet');
  const { songs } = merged(byId, byName, both);
  assert.equal(songs.length, 1);
  assert.deepEqual(Object.keys(songs[0]!).sort(), ['artist', 'isrc', 'language', 'lines', 'readings', 'spotifyId', 'title']);
});

test('a name that fits two songs goes to the first, as in the app, and stays with it', () => {
  // Five seconds apart, so two songs, and the upload's length is within reach of both.
  const two = file([song({ durationMs: 200_000, language: { language: 'nan', at: 1 } }), song({ durationMs: 205_000, language: { language: 'nan', at: 1 } })]);
  const between = file([song({ durationMs: 202_000, isrc: 'TWA000000001', language: { language: 'zh', at: 2 } })]);
  for (const files of [[two, between], [two, between, between]]) {
    assert.deepEqual(merged(...files).songs.map((s) => (s.language as Item).language), ['zh', 'nan']);
  }
});

test('merging settles', () => {
  // A small generator with a fixed seed, so a failure is the same failure next time.
  let state = 7;
  const pick = <T>(from: T[]): T => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return from[Math.floor((state / 2_147_483_648) * from.length)]!;
  };
  const at = () => pick([1, 2, 3, 4, 5]);
  const said = () => ({
    language: pick([undefined, { language: pick(['nan', 'zh', null]), at: at() }]),
    readings: [fix(pick(['liǎo', 'lē', null]), at(), pick([{}, { line: LINE, position: 1 }]))],
  });
  // Ids that contradict each other, as no real songs' do.
  const anything = () => ({
    title: pick(['a', 'A ', 'b']), artist: pick(['x', 'y']), durationMs: pick([0, 200_000, 202_000, 205_000]),
    spotifyId: pick([undefined, SP1, SP2]), isrc: pick([undefined, ISRC, 'TWA000000001']),
  });
  // Each file knowing some of what is true of a song. Two of these are versions with one name.
  type Real = readonly [string, number, string?, string?];
  const songs: Real[] = [['a', 200_000, SP1, ISRC], ['a', 260_000, SP2, 'TWA000000001'], ['b', 200_000]];
  // The first again on another release, with ids of its own.
  const releases: Real[] = [...songs, ['a', 201_000, '1'.repeat(22), 'TWA000000003']];
  const known = (from: Real[]) => () => {
    const [title, durationMs, spotifyId, isrc] = pick(from);
    const named = !isrc || pick([true, true, false]);
    return {
      ...(named ? { title, artist: 'x', durationMs: durationMs + pick([-1_000, 0, 1_000]) } : {}),
      ...(!named || pick([true, false]) ? { spotifyId } : {}),
      ...(pick([true, false]) ? { isrc } : {}),
    };
  };

  for (const [identity, consistent] of [[anything, false], [known(songs), true], [known(releases), true]] as const) {
    for (let round = 0; round < 300; round++) {
      const files = [1, 2, 3].map(() => file(Array.from({ length: pick([1, 2, 4]) }, () => ({ ...identity(), ...said() }))));
      const held = read(file([]));
      for (const next of files) {
        mergeCorrections(held, read(next));
        const once = writeCorrections(held);
        if (!consistent) continue;
        const { counts } = mergeCorrections(held, read(next));
        assert.deepEqual([counts.new, counts.newer], [0, 0], `the same file again: ${next}`);
        assert.equal(writeCorrections(held), once, next);
      }
      const settled = writeCorrections(held);
      assert.equal(writeCorrections(read(settled)), settled, 'and it reads back as it was written');
      const entries = [...held.songs].map((entry) => entry.song);
      for (const a of entries) for (const b of entries) assert.ok(a === b || !canHold(a, b), 'no two that could be one');
      const ids = (from: Array<Item | SongIdentity>) => new Set(from.flatMap((s) => [s.isrc, s.spotifyId]).filter(Boolean));
      const uploaded = files.flatMap((next) => (JSON.parse(next) as { songs: Item[] }).songs);
      assert.deepEqual([...ids(entries)].sort(), [...ids(uploaded)].sort(), 'and every id is still known');
      if (!consistent) continue;
      for (const next of files) mergeCorrections(held, read(next));
      assert.equal(writeCorrections(held), settled, `every file again: ${files.join('\n')}`);
    }
  }
});

test('a large file is merged without comparing every song with every other', () => {
  const many = file(Array.from({ length: 20_000 }, (_, index) => ({ title: `song ${index}`, artist: 'x', language: { language: 'nan', at: 1 } })));
  const started = performance.now();
  const held = read(many);
  mergeCorrections(held, read(many));
  assert.equal(held.songs.size, 20_000);
  assert.ok(performance.now() - started < 3_000, `${Math.round(performance.now() - started)} ms`);
});

// ---- on the server -------------------------------------------------------------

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
  const made = await admin('/admin/api/users', { method: 'POST', body: JSON.stringify({ name: 'Family' }) });
  userKey = ((await made.json()) as { key: string }).key;
});

after(() => {
  server.close();
  app.store.close();
});

beforeEach(() => {
  for (const tag of app.store.languageTags()) app.store.tagLanguage(tag.key, null);
  app.store.saveCorrections(file([]), `reset-${Math.random()}`);
});

const withKey = (key: string | null, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...init.headers } });
const admin = (path: string, init: RequestInit = {}) => withKey(adminKey, path, init);
const upload = (body: string, preview = false) =>
  admin(`/admin/api/corrections${preview ? '/preview' : ''}`, { method: 'POST', body });
const served = async () => (await (await admin('/v1/corrections')).json()) as ReturnType<typeof plain>;

test('nothing uploaded is a 404, and what is uploaded is served to any key a lookup takes', async () => {
  const fresh = createApp(':memory:');
  assert.equal(fresh.store.corrections(), null);
  fresh.store.close();

  assert.equal((await upload(EXPORT)).status, 200);
  for (const key of [adminKey, userKey]) {
    const response = await withKey(key, '/v1/corrections');
    assert.equal(response.status, 200);
    assert.deepEqual(plain(read(await response.text())), plain(read(EXPORT)));
  }
  assert.equal((await withKey(null, '/v1/corrections')).status, 401);
  app.settings.update({ 'server.allowLocalNetwork': '1' });
  try {
    assert.equal((await withKey(null, '/v1/corrections')).status, 200, 'as a lookup is, from the local network');
  } finally {
    app.settings.update({ 'server.allowLocalNetwork': '0' });
  }
});

test('a server with none held answers 404', async () => {
  const none = createApp(':memory:');
  const listening = start(none, { host: '127.0.0.1', port: 0, quiet: true });
  await new Promise((resolve) => listening.once('listening', resolve));
  try {
    const url = `http://127.0.0.1:${(listening.address() as AddressInfo).port}/v1/corrections`;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${none.settings.read().apiKey}` } });
    assert.equal(response.status, 404);
  } finally {
    listening.close();
    none.store.close();
  }
});

test('an ETag that still matches is a 304, a proxy’s weak one included', async () => {
  await upload(EXPORT);
  const etag = (await admin('/v1/corrections')).headers.get('etag')!;
  assert.match(etag, /^"[0-9a-f]+"$/);
  for (const sent of [etag, `W/${etag}`, `"other", ${etag}`]) {
    const response = await admin('/v1/corrections', { headers: { 'If-None-Match': sent } });
    assert.equal(response.status, 304, sent);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('etag'), etag);
  }
  assert.equal((await admin('/v1/corrections', { headers: { 'If-None-Match': '"other"' } })).status, 200);

  await upload(EXPORT);
  assert.equal((await admin('/v1/corrections')).headers.get('etag'), etag, 'the same file again');
  await upload(file([], [fix('liǎo', 1)]));
  assert.notEqual((await admin('/v1/corrections')).headers.get('etag'), etag);
});

test('only the admin uploads, lists or takes back', async () => {
  for (const [method, path] of [
    ['GET', '/admin/api/corrections'],
    ['POST', '/admin/api/corrections'],
    ['POST', '/admin/api/corrections/preview'],
    ['POST', '/admin/api/corrections/take-back'],
  ] as const) {
    assert.equal((await withKey(userKey, path, { method, body: method === 'POST' ? EXPORT : undefined })).status, 403, path);
    assert.equal((await withKey(null, path, { method, body: method === 'POST' ? EXPORT : undefined })).status, 401, path);
  }
  assert.deepEqual((await served()).everywhere, []);
});

test('an upload is described before it is made, and only then changes anything', async () => {
  const older = file([song({ language: { language: 'nan', at: 5 }, readings: [fix('liǎo', 5)] })]);
  const next = file([song({ language: { language: 'zh', at: 6 }, readings: [fix('lē', 4)], lines: [{ line: LINE, language: 'nan', at: 1 }] }), 7]);
  await upload(older);
  const expected = {
    changed: true,
    counts: { new: 1, newer: 1, unchanged: 0, older: 1, skipped: 1 },
    changes: [
      { outcome: 'newer', song: { title: '一首歌', artist: '某人' }, what: 'language', before: 'nan', after: 'zh' },
      { outcome: 'new', song: { title: '一首歌', artist: '某人' }, what: 'line', before: null, after: 'nan' },
    ],
    skipped: [{ where: 'songs[1]', why: 'not an object' }],
  };
  assert.deepEqual(await (await upload(next, true)).json(), expected);
  assert.deepEqual((await served()).songs[0]!.language, { language: 'nan', at: 5 }, 'not yet');
  assert.deepEqual(await (await upload(next)).json(), expected);
  assert.deepEqual((await served()).songs[0]!.language, { language: 'zh', at: 6 });
});

test('a file that is too large, or not one, is refused with a reason', async () => {
  // Well over, so it is still being sent when the answer comes.
  const large = await upload(' '.repeat(30_000_000));
  assert.equal(large.status, 413);
  assert.match(((await large.json()) as { error: string }).error, /8 MB/);
  for (const text of ['', 'nope', '{}']) assert.equal((await upload(text)).status, 400);
  assert.equal((await admin('/v1/health')).status, 200);
});

test('together they may not outgrow what the app will read', () => {
  const store = new Store(':memory:');
  // Each fits; the two do not.
  const half = (name: string) =>
    read(file(Array.from({ length: 9_000 }, (_, index) => ({ title: `${name} ${index} ${'x'.repeat(440)}`, artist: 'x', language: { language: 'nan', at: 1 } }))));
  assert.ok('counts' in uploadCorrections(store, half('a'), true));
  const etag = store.correctionsEtag();
  for (const apply of [false, true]) assert.ok('error' in uploadCorrections(store, half('b'), apply));
  assert.equal(store.correctionsEtag(), etag);
  store.close();
});

/** What is served, filled to just under `bytes`, with a song whose lines grow by about 4 KB when taken back. */
function filled(bytes: number): string {
  const lines = Array.from({ length: 400 }, (_, index) => ({ line: index.toString(16).padStart(16, '0'), language: 'nan', at: 1 }));
  const row = (index: number) => ({ title: `song ${String(index).padStart(6, '0')}`, artist: 'x'.repeat(400), language: { language: 'nan', at: 1 } });
  const each = JSON.stringify(row(0)).length + 1;
  const start = file([{ title: 'grows', artist: 'x', lines }]).length;
  return file([{ title: 'grows', artist: 'x', lines }, ...Array.from({ length: Math.floor((bytes - start) / each) }, (_, index) => row(index))]);
}

const APP_READS = 8 * 1024 * 1024;

test('taking back may use the room an upload may not, and never more than the app will read', () => {
  const store = new Store(':memory:');
  store.saveCorrections(filled(8_002_000), 'past what an upload may leave');
  assert.ok(Buffer.byteLength(store.corrections()!.document) > 8_000_000);
  assert.equal(takeBack(store, { song: songRefOf(store, 'grows'), what: 'all' }), 400);

  store.saveCorrections(filled(APP_READS), 'full');
  const full = store.corrections()!.document;
  assert.throws(() => takeBack(store, { song: songRefOf(store, 'grows'), what: 'all' }), CorrectionsFull);
  assert.equal(store.corrections()!.document, full, 'and nothing was stored');
  store.close();
});

test('a tag that could not be written beside the corrections is not made, and says why', async () => {
  await tag('nan', { title: 'x', artist: 'y'.repeat(499), album: 'z'.repeat(499), spotifyId: SP1 });
  app.store.saveCorrections(filled(APP_READS), 'full');
  const refused = await tag(null, { title: 'x', artist: 'y'.repeat(499), album: 'z'.repeat(499), spotifyId: SP1 });
  assert.equal(refused.status, 507);
  assert.match(((await refused.json()) as { error: string }).error, /more corrections than the app will read/);
  assert.equal(app.store.languageTags().length, 1);
});

test('an upload that changes only what is served can still be added', async () => {
  // Older than the tag, so nothing in it is new; but the tag then has to be in what phones are given.
  await tag('yue');
  const preview = (await (await upload(said('nan', 5), true)).json()) as { changed: boolean; counts: Item };
  assert.deepEqual([preview.changed, preview.counts.new, preview.counts.newer, preview.counts.older], [true, 0, 0, 1]);
  await upload(said('nan', 5));
  assert.equal(((await served()).songs[0]!.language as Item).language, 'yue');
  assert.equal(((await (await upload(said('nan', 5), true)).json()) as { changed: boolean }).changed, false);
});

test('what is served is brought up to date when songs held apart are now one', async () => {
  // As a server with another idea of what is one song would have stored them.
  const one = song({ durationMs: 200_000, spotifyId: SP1, language: { language: 'nan', at: 5 } });
  const other = song({ durationMs: 200_000, language: { language: 'zh', at: 6 } });
  app.store.saveCorrections(file([one, other]), 'before');
  const report = (await (await upload(file([one, other]))).json()) as { changed: boolean; counts: Item };
  assert.deepEqual([report.changed, report.counts.new, report.counts.newer], [true, 0, 0]);
  assert.equal((await served()).songs.length, 1);
  assert.notEqual((await admin('/v1/corrections')).headers.get('etag'), '"before"');
});

test('a file with nothing in it is nothing to add', async () => {
  const none = new Store(':memory:');
  assert.deepEqual(uploadCorrections(none, read(file([])), true), { counts: { new: 0, newer: 0, unchanged: 0, older: 0 }, changes: [], changed: false });
  assert.equal(none.corrections(), null);
  none.close();
});

test('nothing done to a track’s lyrics reaches its corrections', async () => {
  await upload(file([song({ spotifyId: SP1, readings: [fix('liǎo', 5)] })]));
  const before = await (await admin('/v1/corrections')).text();
  await admin(`/admin/api/entry?key=sp:${SP1}&everything=1`, { method: 'DELETE' });
  await admin('/admin/api/forget', { method: 'POST', body: JSON.stringify({ keys: [`sp:${SP1}`], everything: true }) });
  await admin('/admin/api/remerge', { method: 'POST', body: '{}' });
  assert.equal(await (await admin('/v1/corrections')).text(), before);
});

// ---- taking back ---------------------------------------------------------------

interface Listed {
  songs: Array<{ ref: string; title: string; readings: Array<{ item: string; reading: string | null }>; lines: Item[]; language?: Item }>;
  everywhere: Array<{ item: string; reading: string | null }>;
}
const listed = async () => (await (await admin('/admin/api/corrections')).json()) as Listed;
const back = (body: Item) => admin('/admin/api/corrections/take-back', { method: 'POST', body: JSON.stringify(body) });

test('taking one back stores that it was, so no older file returns it', async () => {
  const all = file(
    [song({ language: { language: 'nan', at: 5 }, lines: [{ line: LINE, language: 'nan', at: 5 }], readings: [fix('liǎo', 5), fix('hǎo liǎo', 5, { text: '好了' })] })],
    [fix('liǎo', 5)],
  );
  await upload(all);
  const list = await listed();
  const [only] = list.songs;
  const started = Date.now();
  assert.equal((await back({ song: only!.ref, what: 'reading', item: only!.readings[0]!.item })).status, 200);
  assert.equal((await back({ song: null, what: 'reading', item: list.everywhere[0]!.item })).status, 200);

  await upload(all);
  const held = await served();
  assert.deepEqual(held.songs[0]!.readings!.map((r) => r.reading), [null, 'hǎo liǎo']);
  assert.ok((held.songs[0]!.readings![0]!.at as number) >= started);
  assert.equal(held.songs[0]!.readings![0]!.from, 'le', 'the item is otherwise as it was');
  assert.equal(held.everywhere[0]!.reading, null);
  assert.deepEqual(held.songs[0]!.language, { language: 'nan', at: 5 }, 'and nothing else is touched');

  assert.equal((await back({ song: only!.ref, what: 'reading', item: only!.readings[0]!.item })).status, 404, 'already');
  assert.deepEqual(await (await back({ song: only!.ref, what: 'all' })).json(), { taken: 3 });
  const [gone] = (await served()).songs;
  assert.equal((gone!.language as Item).language, null);
  assert.equal(gone!.lines![0]!.language, null);
  assert.ok(gone!.readings!.every((r) => r.reading === null));
});

test('the latest an upload may say can still be taken back', async () => {
  const latest = 8_640_000_000_000_000;
  await upload(file([], [fix('liǎo', latest), fix('lē', latest + 1, { text: '著' }), fix('lē', Number.MAX_SAFE_INTEGER, { text: '著' })]));
  assert.equal((await served()).everywhere.length, 1, 'and nothing later is taken');
  await back({ song: null, what: 'all' });
  await upload(file([], [fix('liǎo', latest)]));
  assert.deepEqual((await served()).everywhere.map((r) => [r.reading, r.at]), [[null, latest + 1]]);
  assert.equal((await listed()).everywhere[0]!.reading, null, 'read back as it was written');
});

test('taking back beats a choice from a phone whose clock runs ahead', async () => {
  const ahead = Date.now() + 90 * 86_400_000;
  const all = file([], [fix('liǎo', ahead)]);
  await upload(all);
  await back({ song: null, what: 'all' });
  await upload(all);
  assert.deepEqual((await served()).everywhere.map((r) => [r.reading, r.at]), [[null, ahead + 1]]);
});

test('a request to take back that names nothing held is refused', async () => {
  await upload(EXPORT);
  assert.equal((await back({ song: 'nope', what: 'all' })).status, 404);
  for (const body of [{}, { what: 'all' }, { song: null, what: 'everything' }, { song: 7, what: 'all' }, { song: null, what: 'reading', item: 7 }]) {
    assert.equal((await back(body)).status, 400, JSON.stringify(body));
  }
});

// ---- and the language tags -------------------------------------------------------

const TRACK = { title: '一首歌', artist: '某人', durationMs: 200_000, spotifyId: SP1 };
const tag = (language: string | null, track: Item = TRACK) =>
  admin('/v1/language', { method: 'PUT', body: JSON.stringify({ ...track, language }) });
const languageHeader = async (track: Item = TRACK) => {
  const query = new URLSearchParams(Object.entries(track).map(([name, value]) => [name, String(value)]));
  return (await admin(`/v1/lyrics?${query}&cacheOnly=1`)).headers.get('x-lyrics-language');
};
const said = (language: string | null, at: number, extra: Item = {}) => file([{ ...TRACK, ...extra, language: { language, at } }]);

test('a language from a file is told on a lookup and the extras, however the song is named', async () => {
  await upload(said('nan', 5, { isrc: ISRC }));
  assert.equal(await languageHeader(), 'nan');
  assert.equal(await languageHeader({ title: '一首歌', artist: '某人', durationMs: 201_000 }), 'nan');
  assert.equal(await languageHeader({ title: 'another name', artist: 'x', isrc: ISRC }), 'nan');
  assert.equal(await languageHeader({ title: '一首歌', artist: '某人', durationMs: 260_000 }), null);
  const extras = (await (await admin(`/v1/extras?${new URLSearchParams({ title: 'x', isrc: ISRC })}`)).json()) as Item;
  assert.deepEqual([extras.language, extras.languageSource], ['nan', 'tagged']);
});

test('a correction made on the single reaches the album, which has a Spotify id of its own', async () => {
  await upload(said('nan', 5));
  assert.equal(await languageHeader({ ...TRACK, spotifyId: SP2 }), 'nan');
  await upload(file([{ ...TRACK, spotifyId: SP2, language: { language: 'zh', at: 6 } }]));
  // Two entries, so that neither id is forgotten, read as one song with the later choice standing.
  assert.deepEqual((await served()).songs.map((s) => s.spotifyId), [SP1, SP2]);
  for (const spotifyId of [SP1, SP2]) {
    assert.equal(await languageHeader({ ...TRACK, spotifyId }), 'zh');
    assert.equal(await languageHeader({ title: 'as another player has it', artist: '', spotifyId }), spotifyId === SP1 ? 'nan' : 'zh');
  }
});

test('taking back covers both entries of a song that has two', async () => {
  const both = file([
    { ...TRACK, language: { language: 'nan', at: 5 }, readings: [fix('liǎo', 5)] },
    { ...TRACK, spotifyId: SP2, language: { language: 'zh', at: 6 }, readings: [fix('lē', 4), fix('hǎo liǎo', 5, { text: '好了' })] },
    { title: 'another song', artist: 'x', readings: [fix('liǎo', 5)] },
  ]);
  await upload(both);
  const [first] = (await listed()).songs;
  assert.deepEqual(await (await back({ song: first!.ref, what: 'reading', item: first!.readings[0]!.item })).json(), { taken: 2 });
  assert.deepEqual((await served()).songs.map((s) => s.readings!.map((r) => r.reading)), [[null], [null, 'hǎo liǎo'], ['liǎo']]);
  await back({ song: first!.ref, what: 'all' });
  await upload(both);
  const held = (await served()).songs;
  assert.deepEqual(held.slice(0, 2).map((s) => (s.language as Item).language), [null, null]);
  assert.ok(held.slice(0, 2).every((s) => s.readings!.every((r) => r.reading === null)));
  assert.equal(held[2]!.readings![0]!.reading, 'liǎo', 'and no other song');
});

test('uploading again changes nothing when a song has two entries and a tag', async () => {
  await tag('yue', { ...TRACK, spotifyId: '3'.repeat(22) });
  const later = Date.now() + 1_000;
  const both = file([{ ...TRACK, language: { language: 'nan', at: later } }, { ...TRACK, spotifyId: SP2, language: { language: 'zh', at: later + 1 } }]);
  await upload(both);
  const once = await (await admin('/v1/corrections')).text();
  assert.equal(((await (await upload(both)).json()) as { changed: boolean }).changed, false);
  assert.equal(await (await admin('/v1/corrections')).text(), once);
  assert.deepEqual(app.store.languageTags().map((held) => held.language), ['zh']);
});

test('the later of a tag and a correction stands, and the two then agree', async () => {
  // Tagged after the correction was made: the file is the older.
  await tag('yue');
  const report = (await (await upload(said('nan', 5))).json()) as MergeReport;
  assert.deepEqual([report.counts.older, report.counts.new], [1, 0]);
  assert.equal(await languageHeader(), 'yue');
  assert.equal(((await served()).songs[0]!.language as Item).language, 'yue', 'and the phones are told the same');

  // Corrected after it was tagged: the tag follows.
  const later = Date.now() + 1_000;
  await upload(said('zh', later));
  assert.equal(await languageHeader(), 'zh');
  assert.deepEqual(app.store.languageTags().map((held) => [held.language, held.taggedAt]), [['zh', later]]);

  // And a tag set now stands, though the correction's clock ran ahead.
  await tag('nan');
  assert.equal(await languageHeader(), 'nan');
  assert.equal(((await served()).songs[0]!.language as Item).language, 'nan');
});

test('the later stands when only the lookup knows a tag and a correction are for one song', async () => {
  // The tag knows a Spotify id and the correction an ISRC, under names that differ.
  const asked = { title: 'as played', artist: 'x', spotifyId: SP2, isrc: ISRC };
  await tag('yue', { title: 'as tagged', artist: 'x', spotifyId: SP2 });
  const corrected = (language: string, at: number) => file([{ title: 'as corrected', artist: 'x', isrc: ISRC, language: { language, at } }]);
  await upload(corrected('nan', 5));
  assert.equal(await languageHeader(asked), 'yue', 'tagged since');
  await upload(corrected('zh', Date.now() + 1_000));
  assert.equal(await languageHeader(asked), 'zh', 'corrected since');
});

test('a tag cleared stays cleared when an older file still has the language', async () => {
  await tag('nan');
  await tag(null);
  await upload(said('nan', 5));
  assert.equal(await languageHeader(), null);
  assert.equal(((await served()).songs[0]!.language as Item).language, null);
});

test('a tag whose names are longer than a file may hold does not cost the song its corrections', async () => {
  await upload(file([{ spotifyId: SP1, language: { language: 'nan', at: 5 }, readings: [fix('liǎo', 5)] }]));
  await tag('zh', { ...TRACK, album: 'x'.repeat(501) });
  const { songs } = await served();
  assert.equal(songs.length, 1);
  assert.deepEqual([(songs[0]!.language as Item).language, songs[0]!.album, songs[0]!.title], ['zh', undefined, '一首歌']);
  const again = readCorrections(JSON.stringify(await served()));
  assert.ok('skipped' in again && again.skipped.length === 0, 'all of it reads back');
  assert.equal(songs[0]!.readings!.length, 1);
  await tag(null, { ...TRACK, title: 'y'.repeat(501), spotifyId: SP2 });
  assert.equal((await served()).songs.length, 1);
});

test('a song or a line is never marked Japanese, and a Japanese reading says nothing of the song', async () => {
  const report = (await (
    await upload(
      file([{ ...TRACK, language: { language: 'ja', at: 5 }, lines: [{ line: LINE, language: 'ja', at: 5 }], readings: [ja('宇宙', 'うちゅう', 'そら', 5)] }]),
    )
  ).json()) as { counts: Item; skipped: Array<{ where: string }>; changes: Item[] };
  assert.deepEqual(report.skipped.map((item) => item.where), ['songs[0].language', 'songs[0].lines[0]']);
  assert.deepEqual(report.changes.map((change) => [change.what, change.language, change.after]), [['reading', 'ja', 'そら']]);
  const [only] = (await served()).songs;
  assert.deepEqual([only!.language, only!.lines, only!.readings!.length], [undefined, undefined, 1]);
  assert.equal(await languageHeader(), null);
  assert.deepEqual(app.store.languageTags(), []);
  assert.equal((await tag('ja')).status, 400);

  // Held and taken back like any other.
  await back({ song: (await listed()).songs[0]!.ref, what: 'all' });
  assert.equal((await served()).songs[0]!.readings![0]!.reading, null);
});

test('an artist too long to hold is not taken for a song with no artist', async () => {
  await upload(file([{ title: TRACK.title, durationMs: TRACK.durationMs, language: { language: 'nan', at: 5 } }]));
  const track = { ...TRACK, artist: 'x'.repeat(501) };
  assert.equal(await languageHeader(track), null);
  await tag('zh', track);
  await tag(null, track);
  const { songs } = await served();
  assert.deepEqual(songs.map((s) => [s.title, s.spotifyId, (s.language as Item).language]), [[TRACK.title, undefined, 'nan'], ['', SP1, null]]);

  // Its ids still say which song it is.
  await upload(file([{ spotifyId: SP1, language: { language: 'yue', at: Date.now() + 1_000 } }]));
  assert.equal(await languageHeader(track), 'yue');
});

test('a language taken back in a file clears the tag', async () => {
  await tag('nan');
  await upload(said(null, Date.now() + 1_000));
  assert.equal(await languageHeader(), null);
  assert.deepEqual(app.store.languageTags(), []);
});

test('tagging a song nobody corrected leaves the corrections alone', async () => {
  const before = app.store.correctionsEtag();
  await tag('nan');
  await tag(null, { title: 'never tagged', artist: 'x' });
  assert.equal(app.store.correctionsEtag(), before);
});

test('what is held is read again when it changes', () => {
  const store = new Store(':memory:');
  uploadCorrections(store, read(EXPORT), true);
  const first = heldCorrections(store);
  assert.equal(heldCorrections(store), first, 'and not when it has not');
  takeBack(store, { song: null, what: 'all' });
  assert.notEqual(heldCorrections(store), first);
  store.close();
});
