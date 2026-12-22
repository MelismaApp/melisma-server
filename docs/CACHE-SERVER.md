# Cache server contract

The server side of the contract the app defines in its own `docs/CACHE-SERVER.md`. Both
documents describe the same wire format; this one says how the server satisfies it and why the
two disagreements were settled the way they were.

Nothing needs configuring in the app beyond the URL. That is the point of the decisions below.

## The request

```
GET {baseUrl}/v1/lyrics?title=…&artist=…&album=…&durationMs=…&spotifyId=…&isrc=…&playerId=…
```

Sent by the app with no authentication and no identifying header. `title` and `artist` arrive
as the media session reported them, uncleaned — every provider here does its own cleaning, so
that is the right way round. `album` and `durationMs` are absent for a track read from a
player's queue, which publishes neither; `spotifyId` is present when playing from Spotify and
is the most useful of the five, because it lets Apple and the community database be queried by
id instead of searched for by name.

`isrc` is also accepted, and preferred over `spotifyId` when present. The app sends it when it has
learned one: from `/v1/extras` or the `isrc` fields below, or on the phone from Deezer's own API.

`playerId=<service>:<id>` is the player's own id for the track when the player is not Spotify:
`deezer:2981739661`, `tidal:134858527`, `amazon:B0DX1H5KT5`, `soundcloud:<id>`. A malformed one is
dropped, as a malformed `spotifyId` is. With no `isrc` beside it the server resolves it, once per id
for everyone (`src/playerId.ts`): Deezer through its public track API; TIDAL through its developer
API, with client credentials set under **Tokens**; Amazon has no keyless resolver, so the track is
found in Apple's catalogue by name and accepted only when the duration matches to the second, since
Amazon's durations are exact to the millisecond. SoundCloud is only remembered once an ISRC arrives
beside it. The ISRC found is used for the lookup itself, so AMLL and Apple are asked exactly, and is
returned as `isrc` in `/v1/extras`, as `data.isrc` in the lyrics envelope, and as `X-Lyrics-Isrc` on
every lyrics response, a `404` included. A service that could not be asked leaves the lookup as it
was and is asked again next time; one that answered "none" is asked again after a week. A
`cacheOnly=1` lookup asks nobody: it uses an ISRC already remembered for the id, or goes by name.
Two lookups for one new id at once (a prefetch and the live one) share a single resolution.

A request for a track that is *about to* play looks identical to one for a track playing now.
The app prefetches the next queued item, and no special handling is needed: warming the cache
is the whole job.

## The response

`200` with the envelope the app expects:

```json
{
  "status": 200,
  "data": {
    "format": "ttml",
    "lyrics": "<?xml version=\"1.0\"?><tt …>",
    "source": "amll",
    "providerName": "AMLL TTML Database · timed by cybaka520",
    "key": "sp:7Cd17G3oNQ34OWUwS8ZxfR",
    "cache": "cache",
    "ms": 1
  }
}
```

`key`, `cache` and `ms` are not part of the contract; they are there for whoever is watching
what the server is doing. `isrc` is the recording, when known (see player ids below).

When the answer is Spicy Lyrics' (it owns the timing; what it lacks may be borrowed from another
source as for any leading source: a translation, a reading, backing vocals, word timings on lines
it has none for), four more fields carry what its terms bind. Three are its attribution, wherever the words are shown and the app renders: `credits`, a list
of `{text, url}` naming the people behind a community sync (`Made by …`, `Uploaded by …`, or one
`Made and uploaded by …`; empty for Apple's or Spotify's file served through it), `creditRequired:
true`, and `sourceUrl: "https://spicylyrics.org"`. `providerName` then names the origin: `Spicy
Lyrics`, `Apple Music via Spicy Lyrics`, `Spotify via Spicy Lyrics`, or `Spicy Lyrics (source not
identified)`. The fourth is `expiresAt`, in epoch milliseconds: when the server fetched those
lyrics, plus twenty-eight days. The server deletes its copy then and the app must delete its own, so
an answer the server has held for three weeks has one week left on the phone, not a fresh month.

**A document with no timing goes out as `format: "lrc"`** — plain text, one line per line —
because TTML has no way to say "unsynced". Serialising it anyway would mean
`itunes:timing="Line"` with every paragraph at 0 ms, and the app would believe it: ordinary
unsynced lyrics would render as line-synced and stuck at the start of the song. The app already
accepts LRC, so this costs nothing.

`404` means nothing was found. The body still carries the key and the full candidate list — the
app treats any non-2xx as "this source contributed nothing", so that detail is for a human
debugging it rather than for the client.

Two other formats are available to anything that asks, and the app never does:

| Query | Response |
|---|---|
| *(none)* | the envelope above |
| `format=ttml` | the bare TTML file, `application/ttml+xml` |
| `format=json` | `{key, source, ms, document}` — the structured model |

Neither exists for an answer that is Spicy Lyrics': both are `403`, for every key, and
only the envelope is served. See [its section](#spicy-lyrics-and-what-its-terms-bind).

`force=1` ignores the cache; `cacheOnly=1` answers only if it is already cached.

## Decision: TTML in an envelope, not a bespoke JSON document

The server originally returned its internal model as JSON. The app expects TTML — or LRC — in
an envelope. The app's design wins, for a reason that outlives this pairing:

**TTML loses nothing the app renders.** Syllable timings, duet agents, background vocals,
readings, translations with their declared language, songwriters — all of it is already in the
format, which is why Apple and the community database use it. There is a round-trip test.

**And it is a format other things already speak.** A bespoke JSON shape means the app can only
ever point at *this* server. TTML means it can point at a directory of files, a fork of
`amll-ttml-api`, or something not written yet. That is worth more than the small convenience of
the app skipping a parse it already has to be able to do anyway.

The structured model is still served under `format=json`, for anything that wants the provenance
and the candidate list rather than a serialisation.

### Attribution survives the hop

`providerName` is what the app prints under the last line. Without it every track would claim
to come from "a cache server" and the sources that did the work would go unnamed — including,
for the community database, the person who hand-timed the file.

It is built from the merge's provenance, so it says what actually happened:

```
AMLL TTML Database · timed by cybaka520
Apple Music + NetEase translation, NetEase reading
LRCLIB + AMLL TTML Database timings
```

## Decision: no key for a lookup, always a key for the admin page

The app states that it sends no authentication, and suggests putting the server behind
something that handles it at the network layer. Taken literally that means the app cannot talk
to this server at all, since it required a key everywhere. Taken as advice it is worse than it
sounds: this database holds Apple Music and Spotify credentials, and "put a reverse proxy in
front of it" is more setup than pasting a key, not less.

But the two concerns are not actually in tension, because they are about different surfaces:

- **`/admin/*` can read a credential.** It always requires the API key, or a session cookie
  obtained by presenting it. No exceptions.
- **A lookup can only cause a lyric lookup.** Nothing in `/v1/lyrics`, `/v1/health` or
  `/v1/warm` returns a token or stores anything a caller chose. So a request from this machine
  or from a private network address is allowed through without a key.
- **`/v1/contribute` writes to the archive permanently**, so it is on the admin side of the
  line and always wants the key. An allowlist of routes rather than a `/v1/` prefix, because the
  prefix would have let anything on the Wi-Fi persist arbitrary lyrics into the merge.
- **`PUT /v1/language` writes a tag every lookup of that song is then told**, so it is the admin
  key's alone: `401` without a key, from the local network too, and `403` with a user key.

The result: the app works exactly as written, the credentials are never reachable without the
key, and a server exposed to the internet is not open by default. An explicit `Authorization:
Bearer` header that does *not* match is still an error rather than something to shrug off and
fall back on — a wrong credential should fail loudly.

The check uses the connecting socket's address and never `X-Forwarded-For`, which is whatever
the client says it is.

**The one case this cannot see:** a public reverse proxy on the same host, whose connections
look local no matter who is really on the other end. Turn off **Settings → Allow the local
network to look lyrics up without the key** for that, and give the app the key.

### User keys

Beside the admin key there can be one per person or device, made under **Users**. The app sends one
exactly as it sends the admin key, as `Authorization: Bearer`, so nothing on the app's side changes.

- **What a user key reaches** is an allowlist: the `/v1` routes the app uses, and a read-only slice
  of the admin page (their library, an entry, its archived responses, their counters). Everything
  else answers `403`, including any route added later, until it is listed.
- **What it sees** is only the tracks asked for with it. The cache stays shared; a `requests` table
  records who asked for which key, and the library, an entry and its raw bodies are filtered by it.
  A track the user did not ask for is a `404`, so the answer says nothing about what else is cached.
  The one exception is `GET /v1/corrections`, which is the same whole set for everybody and so names
  every song somebody has corrected.
- **What counts as asked** is a lookup made with a key, or from the local network without one. A
  page session is somebody looking, so the page's own lookups (a TTML download) are not recorded.
  Admin-key lookups are recorded too, as user 0, which is what **Recently asked** sorts by.
- **Keys are stored as a SHA-256 hash** and shown once. They are random 192-bit values, so a fast
  hash is enough. **Revoke** stops the key and every session opened with it, because a session is
  checked against the user on every request rather than trusted.
- **The session cookie** is `HttpOnly; SameSite=Strict`, and `Secure` when the request arrived over
  HTTPS, which behind the Cloudflare tunnel is what `X-Forwarded-Proto` says. Over plain HTTP it is
  left off, since a local install could not sign in otherwise.

## Everything that is not the words

`GET /v1/extras`, documented on the app's side. There is no write endpoint: the server collects
its own, so nothing needs one, and an endpoint nothing needs is surface nobody should have.

Two things are worth saying here about *why* the server holds what it holds.

**Every source contributes, including the keyless ones.** The community TTML database indexes
each song against every service — ISRC, Spotify, Apple, NetEase and QQ ids — and hands the lot
over with the lyrics, to anybody, with no token of any kind. That makes it the only *free* source
of an ISRC here, which means a server with no credentials configured at all still accumulates
identity simply by being used. LRCLIB and NetEase each report the album name and a
duration from the match they had already made.

NetEase's cover art is the one thing deliberately left: its search returns a `picId` rather than a
URL, and turning one into the other is another request for something iTunes gives away keylessly.

**It collects more than anything reads, on its own, on every lookup** — not only on a cache
miss, or a track whose words were cached before a token existed would never be harvested at all.
`harvest.ts` asks whatever tokens are configured for the rest of what they know and files it;
providers also report what they already hold through `ctx.learn()`, which is how Spotify's album
colours arrive without a second request and how Apple's ISRC, songwriter and palette arrive from
the search the lyrics lookup was making anyway. The reason is that the tokens are the
scarce resource, not the storage: a Spotify access token is good for about an hour, an Apple
developer token for a few months, and `audio-attributes` — which carries the tempo, the key, the
loudness and the beat, bar and section grids — was withdrawn from the public Web API in November
2024, so a cached copy is the only durable one that exists. A field nobody reads today costs a
few hundred bytes. A field nobody collected today is gone.

What is kept, and what is not: `segments` is dropped. It is one entry per note-level event with a
twelve-value timbre vector each, megabytes for a long track, and nothing a lyrics renderer will
ever read. `beats`, `bars` and `sections` are two orders of magnitude smaller and are the part
that could actually change the rendering — a background can pulse on the beat grid rather than
drift at a rate derived from the tempo.

**Canvas is the exception to "true forever".** The URL of a track's Spotify Canvas, and the JPEG
stills of it beside it, come from `spclient`'s `canvaz-cache` with the player token, as protobuf with no
published schema (`src/protobuf.ts` reads it by field number). It is served as `canvasUrl` and
`canvasThumbnails` only when the caller's `spotifyId` is the one it was fetched for, and never
harvested for an id found by searching: a Canvas for another release would be obvious. The server
stores the URL, not the video. An artist can add, swap or remove a Canvas, so the answer is kept
with the time it was given — "none" included, so a track without one is not asked about on every
play — and asked again after a week. A failed request records nothing. **Library → Fill in Canvas**
asks for the tracks played before this existed.

**Identity is not presentation.** An ISRC and an authoritative duration go on the `entries` row,
not into the extras payload, because the code that needs them is the matcher rather than the
renderer. An ISRC identifies a recording globally and never goes stale, which turns a fuzzy name
match into an exact lookup for every later caller — and the community TTML database indexes on it
directly. An authoritative duration in milliseconds turns the matcher's duration term from a
neutral 0.5 into a decision, which is precisely what is missing for AMLL results, since that
corpus carries no durations at all.

The album's UPC is identity too, one level up. An ISRC names a recording, which usually appears on
several releases (single, album, compilation), each with its own cover and its own Apple song id.
Spotify's UPC for the album of the track id says which release is playing. It is kept in `metadata`
as `albumUpc`, served as `upc`, and used to pick the Apple song for an ISRC. UPCs arrive
zero-padded to different widths, so they are compared without the padding. A label can also give
each store its own barcode for one album, so when no UPC matches, the release whose name matches
the album being played is taken, ignoring Apple's " - Single" and " - EP" suffixes.

Both are only ever filled in, never overwritten. The first source to identify a recording is as
good as the second, and overwriting invites a worse answer to replace a better one — LRCLIB's
duration is in whole seconds where Spotify's is in milliseconds, and whichever arrives first
should not shut the other out.

Identity is also mirrored onto the extras row, and that is not redundancy. A provider reports an
ISRC *while* it is being asked for lyrics, before any entry row exists, so writing it only to
`entries` was an UPDATE that matched nothing and silently discarded the most valuable field
collected. Creating a bare `entries` row instead is not an option: one with no merged document
*means* "asked, and there are no lyrics", which the negative cache would then serve.

One consequence worth knowing: extras are filed under the key the *asking* phone will have, which
is the name-and-duration form. `cacheKey` prefers an ISRC when it has one, so filing under an ISRC
the server has just learned would put the row under an identity no reader has yet — a phone with
no token knows a title and an artist, which is why it is asking in the first place.

## What language a song is sung in

Taiwanese Hokkien is often written in the same characters as Mandarin, so the words alone cannot
say which to romanize it as. The server detects Hokkien in the lyrics it holds, and the admin can tag
what detection misses.

```
GET /v1/lyrics …   →  X-Lyrics-Language: nan          X-Lyrics-Language-Source: tagged|detected
GET /v1/extras …   →  {"language": "nan", "languageSource": "tagged"|"detected", …}
PUT /v1/language   {spotifyId?, isrc?, title, artist, album?, durationMs?, language}   →  204
GET /admin/api/languages   →  {tags: [{key, language, isrc, spotifyId, title, artist, album, durationMs, taggedAt}]}
```

- **Values** are BCP 47 primary subtags: `nan` Hokkien, `zh` Mandarin, `yue` Cantonese. `null`
  clears a tag; anything else, a missing `language` included, is a `400`. Absent means unknown.
- **Headers on a lookup**, because `format=ttml` has no envelope. On a `404` too: a tagged song
  nobody has lyrics for is still that language. `/v1/extras` answers `200` for a tagged track even
  when nothing else is held for it.
- **Keyed like the lyrics:** the Spotify id, else the ISRC, else the name and duration. A tag is
  about the recording, so it also reaches another key with the same ISRC (a song's single and
  album releases share one), including an ISRC learned after the tag was made. Setting or clearing
  it from any of those keys sets or clears it for all of them.
- **Only the admin key writes it**, and the tag always wins over detection. **Forget everything**
  drops it; **Forget the lyrics** keeps it.
- **Detection** (`src/hokkien.ts`) is a port of the app's `HokkienDetector`, with its tables, so
  the two reach the same answer. It runs over the cached lyrics when a song has no tag, and only
  ever answers `nan`: a song it does not flag is unknown, not Mandarin. Kana anywhere makes a song
  Japanese and skips it, as the app does. It is built to rather miss a Hokkien song than misread
  a Mandarin one, and a song written in characters both languages share is the miss a tag is for.
  The tables in `src/hokkien/` are copies of the app's and are updated with it; they are CC BY-SA
  4.0 data (see `NOTICE.txt` there), not AGPL code.
- **The export** is `GET /admin/api/languages`, with the names and ids each tag was made on, for
  contributing upstream.

## Corrections

What listeners have said about how songs are read: a song's language, lines in another, and how
particular characters are said. The app exports them to a file (**Language → Export my
corrections**), the file is uploaded under **Corrections** on the admin page, and every phone fetches
the merged set. The app never sends them itself. The app's own
[contract](https://github.com/MelismaApp/melisma/blob/main/docs/CACHE-SERVER.md#corrections) is the
source of truth; this is the server's half.

```
GET  /v1/corrections                   (as a lookup: any key, or none from the local network when that is on)
POST /admin/api/corrections/preview    the file: what it would change
POST /admin/api/corrections            the file: merge it
GET  /admin/api/corrections            what is held, for the page
POST /admin/api/corrections/take-back  {song, what: "language"|"line"|"reading"|"all", item?}
```

`GET /v1/corrections` answers `200` with the file below and an `ETag`, `304` when `If-None-Match`
still matches it, or `404` when nothing has been uploaded. The rest is the admin's alone.

```json
{
  "format": "melisma-corrections", "version": 1,
  "songs": [{
    "title": "…", "artist": "…", "album": "…", "durationMs": 214000, "spotifyId": "…", "isrc": "…",
    "language": { "language": "nan", "at": 1797800000000 },
    "lines": [{ "line": "6239d7762c25f04f", "language": "zh", "at": 1797800000000 }],
    "readings": [
      { "language": "zh", "text": "了", "from": "le", "reading": "liǎo", "at": 1797800000000 },
      { "language": "zh", "text": "了", "from": "le", "reading": "liǎo",
        "line": "6239d7762c25f04f", "position": 3, "at": 1797800000000 }
    ]
  }],
  "everywhere": [
    { "language": "zh", "text": "著", "from": "zhe", "reading": "zhuó", "at": 1797800000000 },
    { "language": "ja", "text": "宇宙", "from": "うちゅう", "reading": "そら", "at": 1797800000000 }
  ]
}
```

- **Merged item by item, the later `at` standing**, and what is held on a tie. `at` is when the
  choice was made, so the same file again changes nothing and an old file undoes nothing.
- **`null` is the choice to have none**, stored and served like any other. Taking one back on the
  page stores that too, later than what it replaces: an item merely removed would return with the next
  file or phone that still had it.
- **The same item**: for `lines`, the song and `line`. For `readings`, the song or `everywhere`,
  `language`, `text` in Simplified (as it is for Japanese, where 後 and 后 are two words), then `line`
  and `position`, or with no line `from` when `text` is one character.
- **What a reading is**: pinyin, Tâi-lô or Jyutping, one syllable to a character; for Japanese (`ja`)
  hiragana for the whole of `text`, 1 to 30 of them, `ー` included. Japanese is only a reading's
  language: a song or a line marked `ja` is skipped, and none is ever told on a lookup.
- **The same song**: by `isrc`, by `spotifyId`, or by title and artist ignoring case, with lengths
  within three seconds or one unknown. Any one is enough, and ids that differ do not make two songs: a
  single and its album have a Spotify id each and are sung the same.
- **An entry has one of each id**, so songs whose ids differ stay two entries and neither id is
  forgotten. They are read as one, the later of what they say standing. Entries with no such difference
  become one, each filling in what the other lacks. What is said of a song that fits two is written in
  the first that can hold it, and taking it back covers both.
- **The upload is not trusted.** Every value is checked, an item that makes no sense is skipped and
  named in the preview, and a `version` above 1 is refused. An `at` past 8640000000000000 is skipped.
- **Never more than the app reads.** An upload is at most 8,000,000 bytes and leaves no more than that
  held; taking back and tagging may use the rest of the app's 8 MiB, and past it are refused with `507`.
- **Kept apart from the lyrics**, in a table of its own: a re-lookup, a re-merge, a version bump or
  "Forget everything" leaves them. `make backup` includes them. There are no lyrics in them.

A song's `language` here and a tag from `PUT /v1/language` are the same choice made two ways, so the
later stands for both: the `X-Lyrics-Language` header, the extras and this file say the same thing. An
upload is weighed against the time a song was tagged, a later correction updates or clears the tag, and
a tag set or cleared later is written here when a correction speaks for that song.

## Asking the server about itself

```
GET {baseUrl}/v1/status
```

```json
{
  "ok": true,
  "ms": 940,
  "mergeVersion": 7,
  "cache": { "entries": 412, "found": 388, "extras": 401, "bytes": 9138422 },
  "sources": [
    { "id": "amll", "name": "AMLL TTML DB", "ok": true, "ms": 210, "detail": "reachable, 1 result(s) for a known track" },
    { "id": "apple", "name": "Apple Music", "ok": false, "detail": "Needs appleBearerToken and appleMediaUserToken" },
    { "id": "spotify", "name": "Spotify", "ok": false, "detail": "the token has expired — copy a fresh one" }
  ]
}
```

Each source is asked in parallel using the same `test` the admin page runs, so this reports what
actually happens on the wire rather than what the configuration claims. No key needed from the
local network, on the same footing as a lookup.

**No credential is ever returned** — only whether one works. The app may know that Apple's token
has expired; it may not know what the token was. A test asserts that on the whole payload, not
just on the detail strings.

This exists because pointing the app at a server moves every source failure out of the app's
reach. Its own developer menu can say why LRCLIB found nothing; it cannot say why the *server*
found nothing, and "the server returned no lyrics" covers a source switched off, a token that
expired last week and a track nobody has transcribed. Those need telling apart from a phone.

## Spicy Lyrics, and what its terms bind

`api.spicylyrics.org` serves community word syncs with Apple's and Spotify's files behind them, by
Spotify id (preferred: an ISRC links to one release and can miss a sync the id finds), by ISRC, or
by a search taken only when it calls the match `exact`. It is asked first, ahead of Apple. The
application's secret key (`sl_sk_…`) is pasted under **Tokens**, saved once and never returned on
any route, the Reveal button included. Adding
[Melisma from the catalog](https://developers.spicylyrics.org/catalog/melisma) makes such an
application, with the client key the app takes beside the secret one. Their terms, and how the
server keeps them:

- **A key on every lookup.** The source is off while **Allow the local network** is on, since that
  setting lets a lookup through without one. `isConfigured` says so, and the Sources tab shows it.
  Lyrics cached from it before the setting was turned on are not served to a keyless request
  either: that request gets the kept merge of the other sources, or a miss.
- **Attribution wherever shown.** The envelope fields above, from the answer's `source` and
  `UploadAttribution`, kept beside the response and deleted with it.
- **Never merged into what is kept.** Lyrics that may not be kept cannot be mixed into lyrics
  that are, so nothing of Spicy Lyrics ever goes into another source's document. The other way is
  harmless: its own document may borrow what it lacks from the others, as any leading source does
  (a translation, a reading, backing vocals, word timings on lines it has none for), since that
  document is deleted anyway. It is served when it is the best answer, meaning it leads the
  merge of everything under the same ranking and cross-check as any source; otherwise it is not
  used. The other sources are merged either way, and that merge is stored beside it and kept for
  good. In that merge Spicy Lyrics is still a witness: if it and another source agree that a third
  has the wrong song, the third is rejected, which takes nothing from Spicy Lyrics' words.
- **Not archived.** The archive this server keeps of every other source does not include Spicy
  Lyrics. Its response is held for twenty-eight days from the fetch, so its document can be rebuilt
  in that time, and is then deleted together with that document. The merge of the other sources is
  served from then on, and Spicy Lyrics is asked again the next time the track is. Where no such
  merge was kept (an entry from before this rule), the document is rebuilt from the other sources'
  archived responses; a track only Spicy Lyrics answered has nothing cached until it is asked for.
  The deletion runs at boot and every hour, not on lookup, so a track nobody plays again is deleted
  like any other; a read checks too, for the hour between sweeps. Twenty-eight days rather than
  their thirty, so that hour never crosses it. Deleted rows are overwritten in the database file
  (`secure_delete`, and a checkpoint of the write-ahead log after every deletion), a response
  withdrawn as the wrong recording is deleted rather than kept marked, and `make backup` leaves
  Spicy Lyrics' lyrics out of the copy. The envelope's `expiresAt` tells the app the same moment.
- **No files, no documents, no raw responses.** Its lyrics leave the server in the app's envelope
  and no other way, whoever holds the key:
  - `GET /v1/lyrics` with `format=ttml` or `format=json` is `403`.
  - `GET /admin/api/raw` is `403` for its response, for the admin and a user key alike. The entry
    view lists that it is held, its size and when it will be deleted, with no link to it.
  - The admin routes that return a merged document (`/admin/api/entry`, `/admin/api/entries`,
    `/admin/api/lookup`, `/admin/api/remerge`) return it without its lines: kind, line count and
    provenance only. The admin page shows that in place of a preview and offers no download.
  - `POST /v1/contribute` refuses lyrics offered in its name; the server asks under its own key.
- **One operator, one application.** This server is run by one person for their own devices.
  Whoever runs a copy needs their own Spicy Lyrics application and secret key; the key is never
  returned by any route, and the server's own API key is the operator's and is not to be shared.
  Spicy-sourced lyrics are served only to an authenticated request, only in the envelope.
- **One key.** The server has one, so nothing fetched under another key is ever merged with it.
- 404 is a settled miss; 401 and 403 (the key), 429 and 503 (with `Retry-After`) are "not now" and
  never cached as a miss.

## What the server deliberately does not do

- **Interludes.** The app inserts its own three-dot lines from the gaps between lines. The
  server never emits one.
- **Romanization or translation it would have to generate.** Only what a source actually
  supplied is passed on. Kuromoji and ML Kit are on the phone and belong there — the server
  would be guessing where the app can do it properly, per syllable, into the language the user
  actually chose.

## Two endpoints the app does not use yet

Both exist; neither is needed for the app to work.

```
POST /v1/warm        {title, artist, album, durationMs, spotifyId?}
```

Returns `202` and resolves in the background. The app's current prefetch does a plain `GET`
instead, which warms the cache just as well and needs no extra code — the only difference is
that it waits for a response nobody reads.

```
POST /v1/contribute  {track:{…}, provider, format:"lrc"|"ttml"|"json", body}
```

For lyrics the app found and the server could not: the phone can reach a region-locked
endpoint, or a provider whose rate limit the server's address has hit. Archived as
`app:<provider>` so it can never overwrite a real fetch, and merged in immediately — a
contributed translation can end up attached to timings the server found itself.

Requires the API key, since it writes to the archive permanently — the local-network exception
does not cover it. Lyrics offered as Spicy Lyrics' are refused: its terms do not allow them to be
archived.

Validated with the same reader that will re-merge it later, so a body cannot be accepted and
then silently never used. Markup that is not TTML is refused: the realistic accident is an error
page arriving where lyrics were expected, and a permanent archive entry reading `502 Bad Gateway`
is worse than a rejection. Plain text with no timestamps is accepted, because unsynced lyrics
are a real answer.
