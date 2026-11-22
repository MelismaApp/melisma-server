import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';

import { MERGE_VERSION, merge, mergeApart, type Candidate } from '../src/merge.ts';
import { document, line } from '../src/model.ts';
import { createApp, start } from '../src/server.ts';
import { isSpicyLyrics } from '../src/spicyTerms.ts';

/**
 * A version bump rebuilds every entry at boot, and the server has to keep answering while it does.
 *
 * `boot-sweep.test.ts` pins that with a merge that costs nothing. This is the case that failed a
 * deploy: merges that each take a real fraction of a second, with Spicy Lyrics among the sources.
 * Five of them between turns outlasted the proxy's health check, and keeping Spicy Lyrics apart had
 * made each one cost twice what it did.
 */

const WORDS = 'the quick brown fox jumps over a lazy dog and then some more words to sing along with'.split(' ');

function text(index: number): string {
  return Array.from({ length: 8 }, (_, word) => `${WORDS[(index * 3 + word * 5) % WORDS.length]}${index % 7}`).join(' ');
}

const LINES = 30;
const lrc = (shift: number) =>
  Array.from({ length: LINES }, (_, index) => {
    const at = 1 + index * 3 + shift / 1000;
    return `[${String(Math.floor(at / 60)).padStart(2, '0')}:${(at % 60).toFixed(2).padStart(5, '0')}] ${text(index)}`;
  }).join('\n');
const spicyBody = JSON.stringify({
  Type: 'Line',
  Content: Array.from({ length: LINES }, (_, index) => ({ Type: 'Vocal', Text: text(index), StartTime: 1 + index * 3, EndTime: 3.5 + index * 3 })),
});

test('the health check waits for one merge at most while a library is rebuilt', { timeout: 120_000 }, async () => {
  const app = createApp(':memory:');
  const seed = (id: number) => {
    const key = `sp:${String(id).padStart(22, '0')}`;
    app.store.putEntry({
      key, title: `Track ${id}`, artist: 'Someone', album: '', durationMs: 120_000, spotifyId: key.slice(3), isrc: null,
      merged: JSON.stringify({ kind: 'line', lines: [], songWriters: [], hasRomanization: false, hasTranslation: false, provenance: { timing: 'lrclib', syllables: [], songWriters: [] }, candidates: [], algorithmVersion: MERGE_VERSION - 1 }),
      mergeVersion: MERGE_VERSION - 1,
    });
    for (const [index, provider] of ['app:one', 'app:two', 'app:three', 'app:four', 'app:five'].entries()) {
      app.store.putRaw({ key, provider, body: lrc(index * 40), contentType: 'text/plain', ok: true, note: null });
    }
    app.store.putRaw({ key, provider: 'spicylyrics', body: spicyBody, contentType: 'application/json', ok: true, note: null });
    return key;
  };

  // What one of these costs, measured rather than assumed: the bound below is in terms of it.
  const probe = seed(0);
  const started = performance.now();
  assert.ok(app.resolver.remerge(probe), 'the fixture merges');
  const one = performance.now() - started;
  assert.ok(one > 20, `the merge should cost something for this to mean anything (${one.toFixed(0)}ms)`);

  for (let id = 1; id <= 12; id++) seed(id);
  const server = start(app, { host: '127.0.0.1', port: 0, quiet: true });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const latencies: number[] = [];
    while (app.store.keysBelowVersion(MERGE_VERSION).length > 0) {
      const asked = performance.now();
      const response = await fetch(`${base}/`, { signal: AbortSignal.timeout(30_000) });
      latencies.push(performance.now() - asked);
      assert.equal(response.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The first is set aside: this process is the client too, and opening its connection takes
    // turns of the same loop that a separate prober's would not.
    latencies.shift();
    assert.ok(latencies.length >= 3, 'the rebuild should have been polled while it ran');
    const worst = Math.max(...latencies);
    // One merge in the way, and its own turn. Five in the way is what this is here to stop.
    assert.ok(worst < one * 2.5 + 150, `worst health check ${worst.toFixed(0)}ms against a ${one.toFixed(0)}ms merge`);
  } finally {
    server.close();
    app.store.close();
  }
});

test('keeping a source apart does not cost a second cross-check', () => {
  const lines = (shift: number, timed: boolean) =>
    Array.from({ length: LINES }, (_, index) => {
      const startMs = 1_000 + index * 3_000 + shift;
      const words = text(index).split(' ');
      return line({
        text: text(index), startMs, endMs: startMs + 2_600,
        syllables: timed ? words.map((word, w) => ({ text: word, startMs: startMs + w * 300, endMs: startMs + (w + 1) * 300, partOfWord: false })) : [],
      });
    });
  const candidates: Candidate[] = ['apple', 'amll', 'netease', 'spotify', 'lrclib', 'spicylyrics'].map((provider, index) => ({
    // Spicy Lyrics line-timed and last in the reader's order: it does not lead, so one document is built.
    provider, doc: document(lines(index * 40, provider !== 'spicylyrics' && index % 2 === 0)), match: 1, priority: index,
  }));
  const fastest = (run: () => unknown) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      run();
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  const plain = fastest(() => merge(candidates, { durationMs: 120_000 }));
  const apart = fastest(() => mergeApart(candidates, { durationMs: 120_000 }, isSpicyLyrics));
  assert.ok(apart < plain * 1.5, `apart ${apart.toFixed(0)}ms against ${plain.toFixed(0)}ms for the plain merge`);
});
