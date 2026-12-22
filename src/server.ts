/**
 * The HTTP surface: a small API for the app, and an admin page for the person running it.
 *
 * Binds to 127.0.0.1 unless told otherwise, because of what is in the database. Every /v1
 * route wants a bearer token; the admin page trades that token for a session cookie once so
 * the browser is not carrying it in a URL or a bookmark.
 *
 * There is no framework here on purpose. The whole router is one switch and it fits on a
 * screen, which is a better trade for a personal server than a dependency tree.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, join, normalize } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

import { Settings, jwtExpiry, randomKey, SECRET_NAMES, type SecretName } from './config.ts';
import { Store, LOG_LEVELS, type LogLevel, type User } from './db.ts';
import { Resolver, reparseByFormat } from './resolver.ts';
import { Refresher } from './refresher.ts';
import { MERGE_VERSION } from './merge.ts';
import { relookupCandidates, timingFit } from './report.ts';
import { PROVIDERS, providerById } from './providers/index.ts';
import { testSources, TEST_TRACK } from './selftest.ts';
import { backfillCanvas, backfillIsrc, canvasBackfillProgress } from './harvest.ts';
import { parseTtml, writeTtml } from './format/ttml.ts';
import { parseLrc, writePlainText } from './format/lrc.ts';
import { cacheKey, isrcFrom, spotifyIdFrom, type TrackQuery } from './match.ts';
import { isLanguage, languageOf, LANGUAGES } from './language.ts';
import {
  correctedLanguage,
  CorrectionsFull,
  CORRECTIONS_MAX_BYTES,
  listCorrections,
  noteTaggedLanguage,
  readCorrections,
  takeBack,
  uploadCorrections,
  type SongIdentity,
  type TakeBack,
} from './corrections.ts';
import { parsePlayerId, withPlayerIsrc } from './playerId.ts';
import { creditsOf, parseAttribution, sourceLabel, SPICY_LYRICS_URL } from './providers/spicylyrics.ts';
import {
  fromSpicyLyrics,
  isSpicyLyrics,
  SPICY_KEEP_MS,
  SPICY_REFUSAL,
  SPICY_SWEEP_MS,
  spicyExpiry,
  sweepSpicyLyrics,
  withdrawRaw,
} from './spicyTerms.ts';
import type { LyricsDocument, MergedDocument } from './model.ts';
import { redact } from './http.ts';

// `URL.pathname` stays percent-encoded, so a checkout under a path with a space in it would
// look for a directory literally called `%20`. fileURLToPath is the one that decodes.
const ADMIN_DIR = fileURLToPath(new URL('./admin/', import.meta.url));

/**
 * Who a request is from.
 *
 * `via` is how they proved it. Only a lookup made with a key is recorded as asked for: that is a
 * device asking, where a session is somebody looking at the page, and the page's own lookups (a
 * TTML download) are not listening to anything.
 */
type Principal =
  | { role: 'admin'; via: 'key' | 'session' }
  | { role: 'user'; user: User; via: 'key' | 'session' }
  /** No key, from the local network, when that is allowed. Recorded as the admin's. */
  | { role: 'local' };

/** Browser sessions, in memory: a restart signing everybody out is the safe default. */
const sessions = new Map<
  string,
  { expiresAt: number; principal: Exclude<Principal, { role: 'local' }> }
>();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface App {
  store: Store;
  settings: Settings;
  resolver: Resolver;
  refresher: Refresher;
}

export function createApp(databasePath: string): App {
  const store = new Store(databasePath);
  const settings = new Settings(store);
  // Before anything reads them: a removed source's settings are deleted, not carried.
  const retired = settings.retire();
  if (retired.length > 0) store.log('info', null, `removed the settings of a retired source: ${retired.join(', ')}`);
  // Before anything is served: the server may have been down past the day something fell due.
  deleteExpiredSpicyLyrics(store);
  settings.ensureApiKey();
  const resolver = new Resolver(store, settings);
  const refresher = new Refresher(store, settings);
  return { store, settings, resolver, refresher };
}

/**
 * @param overrides host and port, for tests that need an ephemeral port rather than the
 *   configured one.
 */
/**
 * Spicy Lyrics' lyrics, deleted at twenty-eight days whether or not anybody asks for the track.
 * At boot and on a timer; see `spicyTerms.ts`.
 */
function deleteExpiredSpicyLyrics(store: Store): number {
  const { raw, documents } = sweepSpicyLyrics(store);
  // Every time, not only after a deletion. A response a refresh replaced leaves its old page in
  // the write-ahead log with nothing deleted to say so, and it has a deadline too; and at boot, a
  // checkpoint the last process owed is not remembered. Held up by a reader, it stays owed.
  store.scrub();
  if (raw > 0 || documents > 0) {
    store.log('info', 'spicylyrics', `deleted at twenty-eight days: ${raw} responses, ${documents} merged documents`);
  }
  return documents;
}

export function start(
  app: App,
  overrides: { host?: string; port?: number; quiet?: boolean; spicySweepMs?: number } = {},
): ReturnType<typeof createServer> {
  const stored = app.settings.read();
  const config = {
    ...stored,
    host: overrides.host ?? stored.host,
    port: overrides.port ?? stored.port,
  };
  const server = createServer((request, response) => {
    handle(app, request, response).catch((error: unknown) => {
      if (error instanceof CorrectionsFull && !response.headersSent) return send(response, 507, { error: error.message });
      const message = error instanceof Error ? error.message : String(error);
      app.store.log('error', null, `unhandled: ${message}`);
      if (!response.headersSent) send(response, 500, { error: 'internal error' });
    });
  });

  // Unreferenced, so it never keeps the process alive, and stopped with the server.
  const sweep = setInterval(() => {
    try {
      // A document that went with nothing kept beside it is rebuilt from what is still archived.
      if (deleteExpiredSpicyLyrics(app.store) > 0) void app.resolver.remergeAll().catch(() => undefined);
    } catch (error) {
      app.store.log('error', 'spicylyrics', `the deletion sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, overrides.spicySweepMs ?? SPICY_SWEEP_MS);
  sweep.unref();
  server.on('close', () => clearInterval(sweep));

  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : config.port;
    const where = `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${port}`;
    const say = overrides.quiet ? () => {} : (line: string) => console.log(line);

    say(`melisma-server listening on ${where}`);
    say(`admin:   ${where}/`);
    say(`api key: ${app.settings.read().apiKey}`);

    if (config.host !== '127.0.0.1' && config.host !== 'localhost') {
      // Worth being loud about: the database holds the user's Apple and Spotify
      // credentials in the clear, and this server is not the thing to put on the internet.
      if (!overrides.quiet) {
        console.warn(
          `\n!! bound to ${config.host}, so this is reachable from the network.\n` +
            `   The database holds your Apple and Spotify credentials in the clear.\n` +
            `   Only do this behind something that terminates TLS and trusts nobody.\n`,
        );
      }
      app.store.log('warn', null, `bound to ${config.host} — reachable off-host`);
    }

    // Tokens first: a container that has just started may have been down for a day, and every
    // lookup below depends on them. It runs in the background either way.
    app.refresher.start();
    const refresh = app.refresher.mechanism;
    if (refresh !== 'none') {
      say(`token refresh: every ${app.settings.read().tokenRefreshMinutes} min via the ${refresh}`);
    }

    // A merge algorithm newer than the stored entries: bring them up to date from the archive, without
    // asking any provider anything. Started rather than awaited — it takes a minute or so on a library
    // of a few hundred, and the server has to be answering before then. Any entry it has not reached
    // yet is re-merged on the way out of the cache when something asks for it.
    void app.resolver
      .remergeAll()
      .then((caught) => {
        if (caught.attempted > 0) {
          say(`re-merged ${caught.rebuilt}/${caught.attempted} cached entries at v${MERGE_VERSION}`);
        }
      })
      .catch(() => undefined);
  });

  return server;
}

async function handle(app: App, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method ?? 'GET';

  // ---- unauthenticated ---------------------------------------------------
  if (method === 'GET' && (path === '/' || path === '/index.html')) {
    return serveStatic(response, 'index.html');
  }
  if (method === 'GET' && /^\/assets\/[\w.-]+$/.test(path)) {
    return serveStatic(response, path.slice('/assets/'.length));
  }
  if (method === 'POST' && path === '/admin/api/login') {
    const body = await readJson<{ apiKey?: string }>(request);
    const offered = body?.apiKey?.trim() ?? '';
    const admin = matchesApiKey(app, offered);
    const user = admin ? null : app.store.userByKey(offered);
    if (!admin && !user) {
      app.store.log('warn', null, 'login rejected');
      return send(response, 401, { error: 'wrong key' });
    }
    const token = randomKey();
    sessions.set(token, {
      expiresAt: Date.now() + SESSION_TTL_MS,
      principal: user ? { role: 'user', user, via: 'session' } : { role: 'admin', via: 'session' },
    });
    if (user) app.store.touchUser(user.id);
    response.setHeader('Set-Cookie', sessionCookie(request, token, SESSION_TTL_MS / 1000));
    return send(response, 200, { ok: true, role: user ? 'user' : 'admin' });
  }

  // ---- authenticated -----------------------------------------------------
  const route = `${method} ${path}`;
  const principal = authenticate(app, request, route);
  if (!principal) return send(response, 401, { error: 'unauthorised' });
  if (!mayUse(principal, route)) return send(response, 403, { error: 'not with this key' });
  if (principal.role === 'user') app.store.touchUser(principal.user.id);

  // A device's lookup is recorded against whoever's key it carried. See `Principal`.
  const asker =
    principal.role === 'local' || principal.via === 'key'
      ? principal.role === 'user'
        ? principal.user.id
        : 0
      : null;
  // The user whose view this is, for the routes that show a user only their own tracks.
  const viewer = principal.role === 'user' ? principal.user : null;

  switch (route) {
    case 'GET /v1/health':
      return send(response, 200, health(app));

    case 'GET /v1/lyrics':
      return lyrics(app, url, response, asker, principal.role !== 'local');

    case 'POST /v1/warm': {
      const asked = trackFromJson(await readJson(request));
      if (!asked) return send(response, 400, { error: 'need at least a title' });
      // Fire and forget: the app is prefetching, and it is not waiting for an answer — which is
      // exactly what buys the room to find out what the recording is before asking for its words.
      void identified(app, asked)
        .then((track) => {
          if (asker !== null) app.store.recordRequest(asker, cacheKey(track), track);
          return app.resolver.resolve(track, { identityFirst: true, countHit: asker !== null });
        })
        .catch(() => undefined);
      return send(response, 202, { ok: true });
    }

    case 'POST /v1/contribute':
      return contribute(app, request, response);

    // The one write the app makes, and only with the admin key: it is not on any allowlist.
    case 'PUT /v1/language': {
      const body = await readJson<Record<string, unknown>>(request);
      const track = trackFromJson(body);
      if (!track) return send(response, 400, { error: 'need at least a title' });
      // Null clears; leaving it out is a mistake rather than a way of clearing.
      const language = body?.language;
      if (language !== null && !isLanguage(language)) {
        return send(response, 400, { error: `language must be one of ${LANGUAGES.join(', ')}, or null` });
      }
      const key = cacheKey(track);
      const at = noteTaggedLanguage(
        app.store,
        { ...track, isrc: track.isrc ?? app.store.isrcFor(key) ?? undefined },
        language,
        app.store.languageTag(key, track.isrc) !== null,
      );
      app.store.tagLanguage(key, language, track, at);
      app.store.log(
        'info',
        null,
        `${track.artist} — ${track.title}: ${language ? `tagged as ${language}` : 'language tag cleared'}`,
      );
      response.writeHead(204);
      return void response.end();
    }

    case 'GET /admin/api/languages':
      return send(response, 200, { tags: app.store.languageTags() });

    case 'GET /v1/corrections': {
      const held = app.store.corrections();
      if (!held) return send(response, 404, { error: 'no corrections have been uploaded' });
      const etag = `"${held.etag}"`;
      // Compared weakly: a proxy that compresses the answer hands the tag on as W/"…".
      const known = String(request.headers['if-none-match'] ?? '')
        .split(',')
        .map((tag) => tag.trim().replace(/^W\//, ''));
      const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
      if (known.includes(etag)) {
        response.writeHead(304, headers);
        return void response.end();
      }
      response.writeHead(200, {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(held.document),
      });
      return void response.end(held.document);
    }

    case 'GET /admin/api/corrections':
      return send(response, 200, listCorrections(app.store));

    // The same file twice: once to be told what it would change, then to have it done.
    case 'POST /admin/api/corrections/preview':
    case 'POST /admin/api/corrections': {
      const text = await readText(request, CORRECTIONS_MAX_BYTES);
      if (text === null) return send(response, 413, { error: 'that file is larger than the 8 MB the app will read' });
      const read = readCorrections(text);
      if ('error' in read) return send(response, 400, read);
      const apply = route === 'POST /admin/api/corrections';
      const report = uploadCorrections(app.store, read.corrections, apply);
      if ('error' in report) return send(response, 400, report);
      if (apply) {
        app.store.log(
          'info',
          null,
          `corrections uploaded: ${report.counts.new} new, ${report.counts.newer} newer, ` +
            `${report.counts.unchanged} unchanged, ${report.counts.older} older, ${read.skipped.length} skipped`,
        );
      }
      return send(response, 200, {
        counts: { ...report.counts, skipped: read.skipped.length },
        changed: report.changed,
        // Enough to look over; the counts are of everything.
        changes: report.changes.slice(0, 200),
        skipped: read.skipped.slice(0, 50),
      });
    }

    case 'POST /admin/api/corrections/take-back': {
      const body = await readJson<Partial<TakeBack>>(request);
      const { song, what, item } = body ?? {};
      if (
        (song !== null && typeof song !== 'string') ||
        !(['language', 'line', 'reading', 'all'] as const).includes(what as never) ||
        (item !== undefined && typeof item !== 'string')
      ) {
        return send(response, 400, { error: 'need a song and what to take back' });
      }
      const taken = takeBack(app.store, { song, what: what!, item });
      if (taken === 0) return send(response, 404, { error: 'that is not held any more; reload the page' });
      app.store.log('info', null, `took back ${taken} correction${taken === 1 ? '' : 's'}`);
      return send(response, 200, { taken });
    }

    case 'GET /v1/extras':
      return readExtras(app, url, response);

    case 'GET /v1/status':
      return status(app, response);

    case 'POST /admin/api/logout': {
      const token = cookie(request, 'bls_session');
      if (token) sessions.delete(token);
      response.setHeader('Set-Cookie', sessionCookie(request, '', 0));
      return send(response, 200, { ok: true });
    }

    case 'GET /admin/api/me':
      return send(response, 200, viewer ? { role: 'user', name: viewer.name } : { role: 'admin' });

    case 'GET /admin/api/users':
      return send(response, 200, { users: app.store.listUsers() });

    case 'POST /admin/api/users': {
      const body = await readJson<{ name?: string }>(request);
      const name = body?.name?.trim().slice(0, 80);
      if (!name) return send(response, 400, { error: 'a user needs a name' });
      const key = randomKey();
      const user = app.store.createUser(name, key);
      app.store.log('info', null, `added a key for "${name}"`);
      // The only time the key leaves the server: it is kept as a hash.
      return send(response, 200, { user, key });
    }

    case 'POST /admin/api/users/revoke': {
      const body = await readJson<{ id?: number }>(request);
      const user = app.store.userById(Number(body?.id));
      if (!user) return send(response, 404, { error: 'no such user' });
      if (app.store.revokeUser(user.id)) {
        app.store.log('info', null, `revoked the key for "${user.name}"`);
      }
      return send(response, 200, { ok: true });
    }

    case 'GET /admin/api/config':
      return send(response, 200, {
        config: app.settings.redacted(),
        providers: PROVIDERS.map(describeProvider(app)),
        appleTokenExpiresAt: jwtExpiry(app.settings.read().secrets.appleBearerToken),
        mergeVersion: MERGE_VERSION,
      });

    case 'POST /admin/api/config': {
      const body = await readJson<Record<string, string | null>>(request);
      if (!body) return send(response, 400, { error: 'expected an object' });
      app.settings.update(body);
      app.store.log('info', null, `settings updated: ${Object.keys(body).join(', ')}`);
      return send(response, 200, { config: app.settings.redacted() });
    }

    case 'POST /admin/api/reveal': {
      const body = await readJson<{ name?: string }>(request);
      const name = body?.name as SecretName | undefined;
      if (!name || !SECRET_NAMES.includes(name)) {
        return send(response, 400, { error: 'unknown secret' });
      }
      // Its terms: the key goes in and is never returned on any route.
      if (name === 'spicyLyricsKey') return send(response, 403, { error: 'this key is never shown again; paste a new one to replace it' });
      app.store.log('warn', null, `revealed ${name} to the admin page`);
      return send(response, 200, { value: app.settings.reveal(name) });
    }

    case 'POST /admin/api/test': {
      const body = await readJson<{ provider?: string }>(request);
      const provider = providerById(body?.provider ?? '');
      if (!provider) return send(response, 400, { error: 'unknown source' });
      const config = app.settings.read();
      if (!provider.isConfigured(config)) {
        return send(response, 200, {
          ok: false,
          detail: `needs ${provider.requires.join(' and ')}`,
        });
      }
      // A whole context, not two of its four members. `test` reaches code shared with `fetch` —
      // Spotify's token lookup calls `unreachable`, and its colour reporting calls `learn` — and the
      // types are stripped at runtime, so a partial object did not fail to compile, it threw
      // `ctx.unreachable is not a function` and the admin page said "internal error".
      let detail: string | null = null;
      const result = await provider.test({
        config,
        log: (level, message) => app.store.log(level, provider.id, message),
        unreachable: (reason) => {
          // Kept rather than dropped: it is usually a better account of the failure than the
          // summary the test itself returns.
          detail = reason;
          app.store.log('warn', provider.id, redact(reason));
        },
        learn: () => {
          // A test is not a lookup. Anything it happens to notice belongs to no track here, and
          // filing it under one would be worse than losing it.
        },
      });
      return send(response, 200, detail && !result.ok ? { ...result, detail } : result);
    }

    case 'POST /admin/api/sources': {
      // Every source, one known track, real lookups. See `selftest.ts` for why this exists
      // alongside the per-source credential check above.
      const reports = await testSources(app.store, app.settings.read());
      const worked = reports.filter((report) => report.ok).length;
      app.store.log('info', null, `source test: ${worked}/${reports.length} returned lyrics`);
      return send(response, 200, { track: TEST_TRACK, sources: reports });
    }

    case 'POST /admin/api/backfill-isrc': {
      // Exact, not matched: every one of these already has a Spotify id, which names one recording.
      const result = await backfillIsrc(app.store, app.settings.read(), (level, message) =>
        app.store.log(level, 'spotify', message),
      );
      return send(response, 200, result);
    }

    case 'GET /admin/api/backfill-canvas':
      return send(response, 200, canvasBackfillProgress());

    case 'POST /admin/api/backfill-canvas': {
      const { pending, skipped } = backfillCanvas(app.store, app.settings.read(), (level, message) =>
        app.store.log(level, 'spotify', message),
      );
      return send(response, 200, { pending, skipped });
    }

    case 'POST /admin/api/relookup': {
      const body = await readJson<{ keys?: string[] }>(request);
      // No keys means the whole library. Bounded by `allKeys`, which is a personal cache rather than
      // a catalogue.
      const keys = Array.isArray(body?.keys) && body.keys.length > 0
        ? body.keys.filter((key) => typeof key === 'string')
        : app.store.allKeys();

      if (app.resolver.relookupProgress.running) {
        return send(response, 409, {
          error: app.resolver.relookupProgress.paused
            ? 'a re-lookup is already running, and paused — resume or stop it first'
            : 'a re-lookup is already running',
        });
      }
      app.store.log('info', null, `re-looking up ${keys.length} track(s) with what is known now`);
      // Not awaited: this asks six sources per track and the page has a live view of the result.
      void app.resolver.relookup(keys).catch(() => undefined);
      return send(response, 202, { queued: keys.length });
    }

    case 'POST /admin/api/forget': {
      const body = await readJson<{ keys?: string[]; everything?: boolean }>(request);
      const keys = (Array.isArray(body?.keys) ? body.keys : []).filter(
        (key) => typeof key === 'string' && key,
      );
      if (keys.length === 0) return send(response, 400, { error: 'nothing selected' });

      // Opt in for the extras, the same as the single-entry delete: they hold the audio analysis,
      // which came from an endpoint Spotify has withdrawn and cannot be fetched again.
      const includeExtras = body?.everything === true;
      for (const key of keys) app.store.deleteEntry(key, { includeExtras });
      app.store.log(
        'warn',
        null,
        `deleted ${includeExtras ? 'everything for' : 'the lyrics of'} ${keys.length} track(s)`,
      );
      return send(response, 200, { deleted: keys.length });
    }

    case 'GET /admin/api/relookup/candidates':
      return send(response, 200, relookupCandidates(app.store));

    case 'GET /admin/api/fit':
      // Cheap enough to answer inline: it reads the merged documents, which already hold their timings
      // and name their source, rather than reparsing the archive.
      return send(response, 200, timingFit(app.store));

    case 'POST /admin/api/drop-source': {
      const body = await readJson<{ key?: string; provider?: string }>(request);
      const key = typeof body?.key === 'string' ? body.key : '';
      const provider = typeof body?.provider === 'string' ? body.provider : '';
      if (!key || !provider) return send(response, 400, { error: 'need a key and a provider' });

      // The body stays on disk, marked unusable, so the evidence survives and the reason is recorded
      // next to it; Spicy Lyrics' is deleted instead. Then re-merge at once: the point of the action
      // is that the answer changes now.
      withdrawRaw(app.store, key, provider, 'dropped by hand: timings did not fit the track');
      app.store.log('warn', null, `dropped ${provider} for ${key}: timings did not fit the track`);
      const document = app.resolver.remerge(key);

      return send(response, 200, {
        dropped: provider,
        // What owns the timing now — or nothing, if that source was the only one that answered.
        timing: document?.provenance?.timing ?? null,
        lines: document?.lines.length ?? 0,
      });
    }

    case 'GET /admin/api/relookup':
      return send(response, 200, app.resolver.relookupProgress);

    case 'POST /admin/api/relookup/pause': {
      const body = await readJson<{ paused?: boolean }>(request);
      // Explicit rather than a toggle: two pages open on the same run would otherwise flip each
      // other's state and neither would show what it asked for.
      const paused = body?.paused !== false;
      const changed = app.resolver.pauseRelookup(paused);
      return send(response, 200, { changed, progress: app.resolver.relookupProgress });
    }

    case 'POST /admin/api/relookup/cancel': {
      const stopping = app.resolver.cancelRelookup();
      // 200 either way: "there was nothing to stop" is an answer, not a failure, and the page may
      // simply be a second later than the run finishing.
      return send(response, 200, { stopping, progress: app.resolver.relookupProgress });
    }

    case 'GET /admin/api/refresh':
      return send(response, 200, app.refresher.status());

    case 'POST /admin/api/refresh':
      // Deliberately no way to *set* the command here: an admin session should not be able to
      // choose what the host executes. Only to run what the environment already chose.
      return send(response, 200, await app.refresher.run('manual'));

    case 'GET /admin/api/stats':
      if (viewer) return send(response, 200, { ...app.store.userStats(viewer.id), mergeVersion: MERGE_VERSION });
      return send(response, 200, {
        ...app.store.stats(),
        mergeVersion: MERGE_VERSION,
        stale: app.store.keysBelowVersion(MERGE_VERSION).length,
      });

    case 'GET /admin/api/library': {
      // The options are named once, here, so adding one means adding it in a single place. The
      // previous shape repeated each list inside its own validation, and a filter missing from
      // that copy was accepted by the URL, dropped silently, and answered with everything — which
      // reads exactly like a filter that found nothing to exclude.
      const pick = <T extends string>(name: string, allowed: readonly T[], fallback?: T) => {
        const value = url.searchParams.get(name) ?? '';
        return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
      };

      // A user sees their own tracks, whatever they ask for. The admin may narrow to anyone's.
      const askedParam = url.searchParams.get('askedBy') ?? '';
      const askedBy = viewer
        ? viewer.id
        : /^\d+$/.test(askedParam)
          ? Number(askedParam)
          : undefined;

      return send(response, 200, {
        ...app.store.library({
          search: url.searchParams.get('search') ?? undefined,
          inLyrics: url.searchParams.get('inLyrics') === '1',
          sort: pick('sort', LIBRARY_SORTS, 'song'),
          missing: pick('missing', LIBRARY_MISSING),
          askedBy,
          staleBelow: url.searchParams.get('stale') === '1' ? MERGE_VERSION : undefined,
          limit: Number(url.searchParams.get('limit') ?? 50),
          offset: Number(url.searchParams.get('offset') ?? 0),
        }),
      });
    }

    case 'GET /admin/api/entries':
      return send(response, 200, {
        entries: app.store
          .listEntries({
            search: url.searchParams.get('search') ?? undefined,
            limit: Number(url.searchParams.get('limit') ?? 50),
            offset: Number(url.searchParams.get('offset') ?? 0),
          })
          .map((entry) => {
            const document = parseMerged(entry.merged);
            return document && fromSpicyLyrics(document)
              ? { ...entry, merged: JSON.stringify(withoutSpicyWords(document)) }
              : entry;
          }),
      });

    case 'GET /admin/api/entry': {
      const key = url.searchParams.get('key') ?? '';
      // Not found rather than forbidden, so a user cannot learn what else is cached.
      if (viewer && !app.store.hasAsked(viewer.id, key)) {
        return send(response, 404, { error: 'no such entry' });
      }
      const entry = app.store.getEntry(key);
      // Somebody looking at the page, not somebody asking for the track.
      const extras = app.store.extras(key, { hit: false });
      // A track can have artwork and a tempo and no lyrics anybody has written down, so either
      // half is enough to have something to show. And one can have been asked for with nothing
      // cached at all, when every source was unreachable.
      const asked = entry || extras ? null : app.store.askedFor(key, viewer?.id);
      if (!entry && !extras && !asked) return send(response, 404, { error: 'no such entry' });
      return send(response, 200, {
        key,
        asked,
        language: languageFor(app, key, {
          title: entry?.title || extras?.title || asked?.title || '',
          artist: entry?.artist || extras?.artist || asked?.artist || '',
          album: entry?.album || '',
          durationMs: entry?.durationMs || asked?.durationMs || 0,
          spotifyId: key.startsWith('sp:') ? key.slice(3) : (entry?.spotifyId ?? undefined),
        }),
        entry: entry ? { ...entry, merged: undefined, fallback: undefined } : null,
        merged: withoutSpicyWords(parseMerged(entry?.merged)),
        extras,
        raw: app.store.getRaw(key).map((raw) => ({
          provider: raw.provider,
          contentType: raw.contentType,
          bytes: raw.body.length,
          fetchedAt: raw.fetchedAt,
          // Stored on every row and never surfaced until now: a failed archived response looked
          // exactly like a good one.
          ok: raw.ok,
          note: raw.note,
          // Spicy Lyrics' response is listed, never shown, and says when it will be deleted.
          ...(isSpicyLyrics(raw.provider) ? { withheld: true, deletedAt: raw.fetchedAt + SPICY_KEEP_MS } : {}),
        })),
      });
    }

    case 'GET /admin/api/raw': {
      const key = url.searchParams.get('key') ?? '';
      const provider = url.searchParams.get('provider') ?? '';
      // For anybody, the admin included, and before anything that says whether the track is held.
      if (isSpicyLyrics(provider)) return send(response, 403, { error: SPICY_REFUSAL });
      if (viewer && !app.store.hasAsked(viewer.id, key)) {
        return send(response, 404, { error: 'no such archived response' });
      }
      const raw = app.store.getRaw(key).find((entry) => entry.provider === provider);
      if (!raw) return send(response, 404, { error: 'no such archived response' });
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return void response.end(raw.body);
    }

    case 'DELETE /admin/api/entry': {
      const key = url.searchParams.get('key') ?? '';
      // Opt in, because the extras hold the one thing here that cannot be fetched again.
      const includeExtras = url.searchParams.get('everything') === '1';
      app.store.deleteEntry(key, { includeExtras });
      app.store.log('info', null, `deleted ${includeExtras ? 'everything for' : 'the lyrics of'} ${key}`);
      return send(response, 200, { ok: true });
    }

    case 'POST /admin/api/remerge': {
      const body = await readJson<{ key?: string }>(request);
      if (body?.key) {
        const document = app.resolver.remerge(body.key);
        return send(response, 200, { ok: Boolean(document), document: withoutSpicyWords(document) });
      }
      // Awaited: it became async so the boot sweep could yield, and an un-awaited Promise serialises as
      // `{}` — the button reported `undefined/undefined` and reloaded the library before the work was
      // done.
      return send(response, 200, await app.resolver.remergeAll());
    }

    case 'POST /admin/api/lookup': {
      const body = await readJson<Record<string, unknown>>(request);
      const track = trackFromJson(body);
      if (!track) return send(response, 400, { error: 'need at least a title' });
      // A test from the page, not somebody asking for the track.
      const resolution = await app.resolver.resolve(track, { force: body?.force === true, countHit: false });
      return send(response, 200, { ...resolution, document: withoutSpicyWords(resolution.document) });
    }

    case 'GET /admin/api/events': {
      const level = url.searchParams.get('level');
      return send(response, 200, {
        levels: LOG_LEVELS,
        events: app.store.recentEvents(Number(url.searchParams.get('limit')) || 200, {
          // An unrecognised level is ignored rather than refused: this is a log viewer, and the
          // useful failure mode is "you see everything", not a 400.
          level: LOG_LEVELS.includes(level as never) ? (level as LogLevel) : undefined,
          provider: url.searchParams.get('provider') ?? undefined,
          search: url.searchParams.get('q') ?? undefined,
        }),
      });
    }

    case 'GET /admin/api/stream':
      return stream(app, request, response);

    default:
      return send(response, 404, { error: 'no such route' });
  }
}

// ---- the app-facing lookup ------------------------------------------------

/** `languageOf`, with what an uploaded corrections file says about the song. */
function languageFor(app: App, key: string, song: SongIdentity, document?: MergedDocument | null) {
  const isrc = song.isrc ?? app.store.isrcFor(key) ?? undefined;
  return languageOf(app.store, key, isrc, document, correctedLanguage(app.store, { ...song, isrc }));
}

/** The track with its player id resolved to an ISRC, where it had one. See `src/playerId.ts`. */
function identified(app: App, track: TrackQuery, options: { network?: boolean } = {}): Promise<TrackQuery> {
  return withPlayerIsrc(
    app.store,
    app.settings.read(),
    track,
    (level, service, message) => app.store.log(level, service, message),
    options,
  );
}

async function lyrics(
  app: App,
  url: URL,
  response: ServerResponse,
  asker: number | null,
  /** Whether the request carried a key, rather than being let in from the local network without. */
  keyed: boolean,
): Promise<void> {
  const asked = trackFromParams(url.searchParams);
  if (!asked) return send(response, 400, { error: 'need at least a title' });
  const cacheOnly = url.searchParams.get('cacheOnly') === '1';
  // Resolved first, so the request and the lookup are both keyed by the recording. Cache-only is a
  // promise not to make requests, and that covers asking a catalogue what the recording is.
  const track = await identified(app, asked, { network: !cacheOnly });
  // Before the lookup, so a track nobody has lyrics for is still on the asker's list.
  if (asker !== null) app.store.recordRequest(asker, cacheKey(track), track);

  const resolution = await app.resolver.resolve(track, {
    force: url.searchParams.get('force') === '1',
    cacheOnly,
    // Only a device's lookup counts as asked for; the page's (a TTML download) does not.
    countHit: asker !== null,
  });

  // Spicy Lyrics' terms: its lyrics go only to a request that carried a key. Turning the local
  // network on stops the source being asked, and what was cached from it before is not for a
  // keyless request either: that one is served the merge of the other sources, where one is kept.
  let document = resolution.document;
  if (document && !keyed && fromSpicyLyrics(document)) {
    const kept = parseMerged(app.store.getEntry(resolution.key)?.fallback);
    document = kept && !fromSpicyLyrics(kept) ? kept : null;
  }

  // Headers, because `format=ttml` has no envelope to put it in. On a miss too: a tag is still true.
  const language = languageFor(app, resolution.key, track, document);
  if (language) {
    response.setHeader('X-Lyrics-Language', language.language);
    response.setHeader('X-Lyrics-Language-Source', language.source);
  }
  // What the recording turned out to be, so the app can ask by it next time.
  const isrc = track.isrc ?? app.store.isrcFor(resolution.key) ?? undefined;
  if (isrc) response.setHeader('X-Lyrics-Isrc', isrc);

  if (!document) {
    // Any non-2xx reads as "nothing found" to the app, which does not distinguish a miss
    // from a failure — a source that cannot answer simply contributes nothing. The body is
    // for a human debugging it.
    return send(response, 404, {
      status: 404,
      key: resolution.key,
      isrc,
      source: resolution.source,
      candidates: resolution.candidates,
      ms: resolution.ms,
    });
  }

  const format = url.searchParams.get('format');
  const credit = creditFor(app, resolution.key, document);
  const spicy = spicyAttribution(app, resolution.key, document);
  response.setHeader('X-Cache', resolution.source);
  response.setHeader('X-Lyrics-Source', document.provenance.timing);

  // Spicy Lyrics' terms: what came through it leaves in the app's envelope below and in no other
  // shape, whoever holds the key.
  if (spicy && (format === 'ttml' || format === 'json')) {
    return send(response, 403, { error: SPICY_REFUSAL });
  }

  // Bare TTML, for a source whose terms allow a file.
  if (format === 'ttml') {
    response.writeHead(200, { 'Content-Type': 'application/ttml+xml; charset=utf-8' });
    return void response.end(writeTtml(document));
  }

  // The structured document, for the admin page and anything that wants the model rather
  // than a serialisation of it.
  if (format === 'json') {
    return send(response, 200, {
      key: resolution.key,
      isrc,
      source: resolution.source,
      ms: resolution.ms,
      document,
    });
  }

  // The default, and what the app asks for: TTML in an envelope.
  //
  // TTML rather than the structured document deliberately. It carries everything the app
  // renders — syllables, agents, background vocals, readings, translations with their
  // language — and unlike a bespoke JSON shape it is a format other things already speak, so
  // the app can point at any lyrics server rather than only at this one.
  //
  // Except for a document with no timing at all, which TTML cannot express without inventing
  // some: it would go out as line-synced with every line at 0 ms, and the app would believe
  // it. Plain text says what is actually known.
  const unsynced = document.kind === 'static';
  return send(response, 200, {
    status: 200,
    data: {
      format: unsynced ? 'lrc' : 'ttml',
      lyrics: unsynced ? writePlainText(document) : writeTtml(document),
      source: document.provenance.timing,
      providerName: credit,
      // Spicy Lyrics' terms: the people behind a community sync, and a link, wherever its words show;
      // and the moment the app has to delete its copy, counted from the fetch rather than from now.
      ...(spicy
        ? {
            credits: creditsOf(spicy),
            creditRequired: true,
            sourceUrl: SPICY_LYRICS_URL,
            expiresAt: spicyExpiry(app.store, resolution.key, document),
          }
        : {}),
      isrc,
      // Not part of the contract; useful when watching what the server is doing.
      key: resolution.key,
      cache: resolution.source,
      ms: resolution.ms,
    },
  });
}

/**
 * Who to credit under the last line.
 *
 * The attribution has to survive the hop through the cache, or every track ends up claiming
 * to come from "a cache server" and the sources that actually did the work — including the
 * volunteer who hand-timed the file — go unnamed.
 */
function creditFor(app: App, key: string, document: MergedDocument): string {
  const label = (id: string): string => {
    // Named for where its file came from, as its terms ask.
    if (isSpicyLyrics(id)) return sourceLabel(spicyAttribution(app, key, document)?.source ?? null);
    const contributed = id.startsWith('app:');
    const provider = providerById(contributed ? id.slice(4) : id);
    const name = provider?.label ?? id;
    return contributed ? `${name} (via the app)` : name;
  };

  const provenance = document.provenance;
  let credit = label(provenance.timing);

  // The archived note is where a provider recorded something worth passing on, which for the
  // community database is the name of the person who timed it.
  const note = app.store.getRaw(key).find((raw) => raw.provider === provenance.timing)?.note;
  if (note && /by /i.test(note)) credit += ` · ${note}`;

  const borrowed: string[] = [];
  for (const id of provenance.syllables) borrowed.push(`${label(id)} timings`);
  if (provenance.translation && provenance.translation !== provenance.timing) {
    borrowed.push(`${label(provenance.translation)} translation`);
  }
  if (provenance.romanization && provenance.romanization !== provenance.timing) {
    borrowed.push(`${label(provenance.romanization)} reading`);
  }
  if (provenance.background && provenance.background !== provenance.timing) {
    borrowed.push(`${label(provenance.background)} backing vocals`);
  }

  return borrowed.length > 0 ? `${credit} + ${borrowed.join(', ')}` : credit;
}

/** What Spicy Lyrics said about its file, when any part of the answer came from it. */
function spicyAttribution(app: App, key: string, document: MergedDocument) {
  if (!fromSpicyLyrics(document)) return null;
  const note = app.store.getRaw(key).filter((raw) => raw.provider === 'spicylyrics').at(-1)?.note;
  return parseAttribution(note) ?? { source: null };
}

function parseMerged(merged: string | null | undefined): MergedDocument | null {
  if (!merged) return null;
  try {
    return JSON.parse(merged) as MergedDocument;
  } catch {
    return null;
  }
}

/**
 * A merged document as the admin routes may return it. One with a part from Spicy Lyrics says what
 * it is and where it came from, without the words: its terms keep those to the app's envelope.
 */
function withoutSpicyWords<T extends MergedDocument | null>(document: T): T {
  if (!document || !fromSpicyLyrics(document)) return document;
  return { ...document, lines: [], songWriters: [], lineCount: document.lines.length, withheld: SPICY_REFUSAL } as T;
}

/**
 * Accepts a document the app already fetched.
 *
 * The phone can reach sources the server sometimes cannot — a region-locked endpoint, or a
 * provider the server's IP has been rate limited by — and anything it found is worth adding to
 * the archive. It goes in as another candidate and the track is re-merged, so a contributed
 * translation can end up attached to timings the server found itself.
 */
async function contribute(
  app: App,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJson<{
    track?: Record<string, unknown>;
    provider?: string;
    format?: string;
    body?: string;
  }>(request);

  const track = trackFromJson(body?.track);
  if (!track || !body?.body) return send(response, 400, { error: 'need a track and a body' });

  const format = (body.format ?? '').toLowerCase();
  const contentType =
    format === 'ttml'
      ? 'application/ttml+xml'
      : format === 'json'
        ? 'application/json'
        : 'text/plain';

  // Validated with the very reader that will re-merge it later, so "accepted" and "usable"
  // cannot drift apart — the alternative is a 200 for something that is then quietly ignored
  // forever.
  const doc = reparseByFormat(body.body, contentType);
  if (!doc || doc.lines.length === 0) {
    return send(response, 400, { error: 'could not read that as lyrics' });
  }

  const key = cacheKey(track);
  // Namespaced so a contribution never overwrites what the server fetched itself, and so it
  // is obvious in the admin page where a line came from.
  const provider = `app:${(body.provider ?? 'unknown').replace(/[^\w-]/g, '')}`;
  // Spicy Lyrics' lyrics are asked for by the server, under its own key, and deleted on its clock.
  if (isSpicyLyrics(provider)) {
    return send(response, 403, { error: "Spicy Lyrics' terms: its lyrics are not taken as a contribution" });
  }
  app.store.putRaw({
    key,
    provider,
    body: body.body,
    contentType,
    ok: true,
    note: 'contributed by the app',
  });
  app.store.log('info', null, `contribution for ${track.artist} — ${track.title} via ${provider}`);

  const document = app.resolver.remerge(key);
  return send(response, 200, { ok: true, key, merged: Boolean(document) });
}

// ---- log tail -------------------------------------------------------------

function stream(app: App, request: IncomingMessage, response: ServerResponse): void {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  let lastId = 0;
  let lastRevision = '';
  // What the page was last told about a re-lookup, so the final state goes out exactly once.
  //
  // The running flag has to be part of this. Keying on `startedAt` alone never sends the end of a run
  // that was watched: while it goes, that value is already recorded, so the moment it finishes both
  // tests fail and the page is left showing a live job with its controls disabled until it is
  // reloaded.
  let lastRelookupState = '';
  let lastCanvasState = '';
  const push = () => {
    const events = app.store.recentEvents(50).filter((event) => event.id > lastId);
    for (const event of events.reverse()) {
      lastId = Math.max(lastId, event.id);
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    // Progress on a bulk re-lookup, while there is one. Sent every tick rather than only on a change:
    // a readout that stops updating is indistinguishable from a job that has stalled, and the whole
    // point of this is to be able to tell.
    const relookup = app.resolver.relookupProgress;
    const relookupState = `${relookup.startedAt}:${relookup.running}`;
    if (relookup.running || relookupState !== lastRelookupState) {
      lastRelookupState = relookupState;
      response.write(`data: ${JSON.stringify({ kind: 'relookup', ...relookup })}\n\n`);
    }

    // The same for a Canvas backfill, and for the same reason.
    const canvas = canvasBackfillProgress();
    const canvasState = `${canvas.startedAt}:${canvas.running}`;
    if (canvas.running || canvasState !== lastCanvasState) {
      lastCanvasState = canvasState;
      response.write(`data: ${JSON.stringify({ kind: 'canvas', ...canvas })}\n\n`);
    }

    // And whether the library changed, so the page can refresh itself instead of being reloaded.
    // Sent only when the fingerprint moves: a tick that says nothing costs the browser nothing, and
    // re-fetching a table nobody changed would fight with whatever the reader was doing to it.
    const revision = app.store.cacheRevision();
    if (revision !== lastRevision) {
      const first = lastRevision === '';
      lastRevision = revision;
      // Not on the first tick. The page has just loaded the library itself; telling it to do so again
      // immediately would be a wasted round trip on every connection.
      if (!first) response.write(`data: ${JSON.stringify({ kind: 'cache', revision })}\n\n`);
    }
  };

  // Polling the table rather than wiring an emitter through everything: the log is already
  // in SQLite, and a personal server's log does not need sub-second latency.
  push();
  const timer = setInterval(push, 1_000);
  const stop = () => {
    clearInterval(timer);
    response.end();
  };
  request.on('close', stop);
  request.on('error', stop);
}

// ---- helpers --------------------------------------------------------------

function health(app: App) {
  const config = app.settings.read();
  return {
    ok: true,
    mergeVersion: MERGE_VERSION,
    providers: PROVIDERS.map((provider) => ({
      id: provider.id,
      enabled: config.providers[provider.id]?.enabled ?? false,
      configured: provider.isConfigured(config),
      wordLevel: provider.wordLevel,
    })),
    cache: app.store.stats(),
  };
}

/**
 * What this server can currently do, source by source.
 *
 * The app has its own version of this for the sources it reaches directly, and it is the most
 * useful thing in its developer menu: a source switched off, one whose token has expired, and one
 * that answered and found nothing are indistinguishable from the lyrics screen. Pointing the app
 * at a server moves every one of those failures out of its reach — so the server has to be able
 * to answer the same question about itself.
 *
 * Asked in parallel, with the same `test` the admin page uses. No credential is returned, only
 * whether one works: the app may know that Apple's token has expired, not what it was.
 */
async function status(app: App, response: ServerResponse): Promise<void> {
  const config = app.settings.read();
  const started = performance.now();

  const sources = await Promise.all(
    PROVIDERS.map(async (provider) => {
      const named = { id: provider.id, name: provider.label };
      if (config.providers[provider.id]?.enabled === false) {
        return { ...named, ok: false, detail: 'Off on the server' };
      }
      if (!provider.isConfigured(config)) {
        return { ...named, ok: false, detail: `Needs ${provider.requires.join(' and ')}` };
      }

      try {
        const result = await provider.test({
          config,
          log: (level, message) => app.store.log(level, provider.id, redact(message)),
          unreachable: (detail) => app.store.log('warn', provider.id, redact(detail)),
          learn: () => undefined,
        });
        return { ...named, ok: result.ok, ms: result.ms, detail: redact(result.detail ?? '') };
      } catch (error) {
        return {
          ...named,
          ok: false,
          detail: redact(error instanceof Error ? error.message : 'the test threw'),
        };
      }
    }),
  );

  send(response, 200, {
    ok: sources.some((source) => source.ok),
    ms: Math.round(performance.now() - started),
    mergeVersion: MERGE_VERSION,
    cache: app.store.stats(),
    sources,
  });
}

function describeProvider(app: App) {
  const config = app.settings.read();
  return (provider: (typeof PROVIDERS)[number]) => ({
    id: provider.id,
    label: provider.label,
    description: provider.description,
    requires: provider.requires,
    wordLevel: provider.wordLevel,
    configured: provider.isConfigured(config),
    enabled: config.providers[provider.id]?.enabled ?? false,
    priority: config.providers[provider.id]?.priority ?? 99,
  });
}

function trackFromParams(params: URLSearchParams): TrackQuery | null {
  const title = (params.get('title') ?? '').trim();
  if (!title) return null;
  return {
    title,
    artist: (params.get('artist') ?? '').trim(),
    album: (params.get('album') ?? '').trim(),
    durationMs: Number.parseInt(params.get('durationMs') ?? '0', 10) || 0,
    spotifyId: spotifyIdFrom(params.get('spotifyId')),
    isrc: isrcFrom(params.get('isrc')),
    playerId: parsePlayerId(params.get('playerId')),
  };
}

/**
 * Artwork and tempo for a track, if some token has ever reported them here.
 *
 * The point of holding these: a Spotify access token lasts an hour and an Apple developer token
 * a few months, but a cover URL and a tempo, once known, are true forever. A phone with no
 * token can still be told what one found.
 */
async function readExtras(app: App, url: URL, response: ServerResponse): Promise<void> {
  const asked = trackFromParams(url.searchParams);
  if (!asked) return void send(response, 400, { error: 'need at least a title' });

  const track = await identified(app, asked);
  const key = cacheKey(track);
  const held = app.store.extras(key);
  const language = languageFor(app, key, track);
  // An ISRC the server worked out from the player's id is an answer in itself: the app re-asks by it.
  const learned = !asked.isrc && track.isrc;
  if (!held && !language && !learned) return void send(response, 404, { error: 'nothing held for this track' });
  // A tagged or identified track with nothing else held still answers, with just that.
  const found: Partial<NonNullable<typeof held>> = held ?? {};

  // Only for the Spotify id asked about. The key already implies it; checking the stored id too means
  // a Canvas can never be served for a track it was not fetched for.
  const canvas =
    track.spotifyId && found.canvas?.spotifyId === track.spotifyId ? found.canvas : null;

  send(response, 200, {
    coverUrl: found.coverUrl ?? undefined,
    canvasUrl: canvas?.url ?? undefined,
    canvasThumbnails: canvas?.url && canvas.thumbnails.length ? canvas.thumbnails : undefined,
    artistImageUrl: found.artistImageUrl ?? undefined,
    tempo: found.tempo ?? undefined,
    palette: found.palette ?? undefined,
    analysis: found.analysis ?? undefined,
    metadata: found.metadata ?? undefined,
    // Identity lives on the cache entry rather than here, because the matcher is what needs
    // it — but a caller asking about a track may as well be told.
    isrc: track.isrc ?? app.store.isrcFor(key) ?? undefined,
    // The album's, from Spotify's release for this track. Also inside `metadata`, as `albumUpc`.
    upc: typeof found.metadata?.albumUpc === 'string' ? found.metadata.albumUpc : undefined,
    language: language?.language,
    languageSource: language?.source,
    source: found.source || undefined,
  });
}

function trackFromJson(body: unknown): TrackQuery | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const title = String(record.title ?? '').trim();
  if (!title) return null;
  return {
    title,
    artist: String(record.artist ?? '').trim(),
    album: String(record.album ?? '').trim(),
    durationMs: Number(record.durationMs ?? 0) || 0,
    spotifyId: spotifyIdFrom(record.spotifyId),
    isrc: isrcFrom(record.isrc),
    playerId: parsePlayerId(record.playerId),
  };
}

/**
 * Who is asking, or null when nobody has shown anything.
 *
 * `/admin` is the only surface that can read a credential, and it always wants a key or a session.
 * `/v1` can only cause lyric lookups, and the app that calls it can be set up to send no key at
 * all, so a request arriving from this machine or the local network is allowed through when the
 * setting says so. See `allowLocalNetwork` for the reverse-proxy caveat. What each of these may do
 * is `mayUse`'s question, not this one's.
 */
function authenticate(app: App, request: IncomingMessage, route: string): Principal | null {
  const header = request.headers.authorization ?? '';
  if (header.toLowerCase().startsWith('bearer ')) {
    const offered = header.slice(7).trim();
    if (matchesApiKey(app, offered)) return { role: 'admin', via: 'key' };
    // A key that is neither is an error even from here, never a reason to fall back to the local
    // allowance: a wrong credential should fail loudly.
    const user = app.store.userByKey(offered);
    return user ? { role: 'user', user, via: 'key' } : null;
  }

  const token = cookie(request, 'bls_session');
  if (token) {
    const session = sessions.get(token);
    if (session && session.expiresAt >= Date.now()) {
      if (session.principal.role === 'admin') return session.principal;
      // Read again rather than trusted from the session, so revoking a key ends its sessions too.
      const user = app.store.userById(session.principal.user.id);
      if (user && !user.revokedAt) return { role: 'user', user, via: 'session' };
    }
    if (session) sessions.delete(token);
  }

  if (LOCAL_ROUTES.has(route) && app.settings.read().allowLocalNetwork) {
    // A forwarded request's socket belongs to whatever forwarded it, not to the client. Behind
    // kamal-proxy, nginx or a Cloudflare tunnel that socket is on the Docker bridge or
    // loopback — so without this check the "local network" exception would let the entire
    // internet through. The header cannot be trusted to say *who* the client is, but its mere
    // presence is enough to know the socket does not.
    if (request.headers['x-forwarded-for'] ?? request.headers.forwarded) return null;
    return isLocalAddress(request.socket.remoteAddress) ? { role: 'local' } : null;
  }
  return null;
}

/**
 * What each kind of caller may reach. Allowlists, so a route added later is the admin's alone
 * until somebody decides otherwise.
 */
function mayUse(principal: Principal, route: string): boolean {
  if (principal.role === 'admin') return true;
  if (principal.role === 'user') return USER_ROUTES.has(route);
  return LOCAL_ROUTES.has(route);
}

/** The library's sort and filter options: the single definition the route validates against. */
const LIBRARY_SORTS = ['song', 'recent', 'hits', 'lines', 'added', 'asked'] as const;
const LIBRARY_MISSING = [
  'lyrics',
  'extras',
  'syllables',
  'translation',
  'isrc',
  'analysis',
] as const;

/**
 * The routes the local network may use without a key.
 *
 * An allowlist rather than a `/v1/` prefix, and by method rather than by path, because the
 * things under that prefix are not alike: a lookup reads, and a `POST` writes something other
 * clients will later be served. A blanket exception let anything on the Wi-Fi persist arbitrary
 * lyrics into the merge — or, once extras existed, name any URL on the internet as a track's
 * cover art. Both are more than the app needs and more than the documentation promised.
 *
 * `POST /v1/warm` is the exception that proves the rule: it accepts no content, only a track to
 * go and look up, so it is a read that happens to populate the cache.
 */
const LOCAL_ROUTES = new Set([
  'GET /v1/lyrics',
  'GET /v1/corrections',
  'GET /v1/health',
  'GET /v1/extras',
  'GET /v1/status',
  'POST /v1/warm',
]);

/**
 * What a user's key reaches: what the app needs, and a read-only view of their own tracks.
 *
 * Not the settings, the tokens, the log (it names everybody's tracks), the source tests, or
 * anything that spends the server's tokens or changes the shared cache. `/v1/contribute` writes
 * to that cache, so it stays the admin's.
 */
const USER_ROUTES = new Set([
  ...LOCAL_ROUTES,
  'GET /admin/api/me',
  'POST /admin/api/logout',
  'GET /admin/api/stats',
  'GET /admin/api/library',
  'GET /admin/api/entry',
  'GET /admin/api/raw',
]);

/**
 * `Secure` when the request arrived over HTTPS, which behind a Cloudflare tunnel is what
 * `X-Forwarded-Proto` says. Trusting the header here is harmless: the worst it can do is make the
 * cookie stricter. Left off over plain HTTP, where a `Secure` cookie would never be sent back and a
 * local install could not sign in.
 */
function sessionCookie(request: IncomingMessage, token: string, maxAgeSeconds: number): string {
  const encrypted = Boolean((request.socket as { encrypted?: boolean }).encrypted);
  const forwarded = String(request.headers['x-forwarded-proto'] ?? '').toLowerCase();
  const secure = encrypted || forwarded.split(',')[0]?.trim() === 'https' ? '; Secure' : '';
  return `bls_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

/**
 * Whether the connecting socket is this machine or the private network.
 *
 * The socket's own address, never a header: `X-Forwarded-For` is whatever the client says it
 * is, and trusting it here would turn the whole check into a formality.
 */
export function isLocalAddress(address: string | undefined): boolean {
  if (!address) return false;
  // Node reports IPv4 over a dual-stack socket as ::ffff:192.168.1.5.
  const host = address.replace(/^::ffff:/i, '').toLowerCase();

  if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return true;
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;

  const octets = host.split('.').map((part) => Number.parseInt(part, 10));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

/** Constant-time, so a wrong key cannot be found one character at a time. */
function matchesApiKey(app: App, offered: string): boolean {
  const expected = app.settings.read().apiKey;
  if (!expected || !offered) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(offered);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function cookie(request: IncomingMessage, name: string): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

/**
 * The body as text, or null when it is over `limit`. The rest of one that is gets read and dropped:
 * answering while it is still being sent can reach the sender as a broken connection, not a reason.
 */
async function readText(request: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size <= limit) chunks.push(chunk as Buffer);
    else chunks.length = 0;
  }
  return size > limit ? null : Buffer.concat(chunks).toString('utf8');
}

async function readJson<T>(request: IncomingMessage): Promise<T | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    // A contributed TTML file is the largest thing anyone posts here; a megabyte is a
    // generous ceiling and stops an accident filling memory.
    if (size > 1_000_000) return null;
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    return null;
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function serveStatic(response: ServerResponse, name: string): Promise<void> {
  const safe = normalize(name).replace(/^(\.\.[/\\])+/, '');
  try {
    const body = await readFile(join(ADMIN_DIR, safe));
    response.writeHead(200, {
      'Content-Type': MIME[extname(safe)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    response.end(body);
  } catch {
    send(response, 404, { error: 'not found' });
  }
}
