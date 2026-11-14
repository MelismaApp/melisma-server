/**
 * Readers for the archived bodies of sources that were removed.
 *
 * A removed source is asked nothing, is not configured and is not listed; but the archive still holds
 * what it answered, and a merge-version bump rebuilds every document from the archive. Without a
 * reader those bodies would be skipped, and a track whose word timing came from the source would
 * come back line-timed — or as a miss, if nothing else had answered. So the readers stay, apart from
 * the providers. A retired source has no priority setting, so its words are the last pick in a tie.
 */

import { parseLrc } from '../format/lrc.ts';
import { parseRichSync } from '../format/musixmatch.ts';
import type { LyricsDocument } from '../model.ts';

export type ArchiveReader = (body: string, contentType: string) => LyricsDocument | null;

export const RETIRED_READERS: Record<string, ArchiveReader> = {
  // Either a richsync payload or an LRC subtitle; the content type recorded alongside says which.
  musixmatch: (body, contentType) => (contentType.includes('json') ? parseRichSync(body) : parseLrc(body)),
};
