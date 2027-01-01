import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { drive_v3 } from 'googleapis';
import { toNodeReadable } from '../utils/streams.js';

// ---------------------------------------------------------------------------
// Shared read/write helpers for raw text/* files in Drive.
//
// Used by the text-file tools (drive.ts) and the text-file branches of
// insertText / deleteRange / findAndReplaceInDoc (docs.ts) so the media
// download, the stale-write check and the write-back live in one place.
//
// Positions in a text file are 0-based Unicode code points everywhere: what a
// tool accepts, reports and matches has to use the same unit.
// ---------------------------------------------------------------------------

/** The metadata an edit needs: what the file is, and which revision it is at. */
export type TextFileMeta = Pick<
  drive_v3.Schema$File,
  'mimeType' | 'name' | 'headRevisionId' | 'md5Checksum'
>;

export const TEXT_FILE_META_FIELDS = 'mimeType, name, headRevisionId, md5Checksum';

/** Length in Unicode code points. */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

async function downloadBytes(drive: drive_v3.Drive, fileId: string): Promise<Buffer> {
  const mediaResponse = await drive.files.get(
    { fileId, alt: 'media', supportsAllDrives: true },
    { responseType: 'stream' },
  );

  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    toNodeReadable(mediaResponse.data)
      .on('data', (chunk: Buffer) => chunks.push(chunk))
      .on('end', () => resolve())
      .on('error', (err: Error) => reject(err));
  });

  return Buffer.concat(chunks);
}

/**
 * Download a Drive file's raw bytes and decode them as UTF-8.
 * Streams the media response and concatenates chunks.
 */
export async function downloadTextContent(
  drive: drive_v3.Drive,
  fileId: string,
): Promise<string> {
  return (await downloadBytes(drive, fileId)).toString('utf-8');
}

/** The line a read or write ends with, so the next edit can lock to this revision. */
export function textRevisionLine(headRevisionId: string | null | undefined): string {
  return `revisionId: ${headRevisionId || 'unavailable'}`;
}

/**
 * Check a caller's ifRevisionId against the file's current head revision.
 * Returns the refusal message, or null when the write may go ahead.
 *
 * Drive documents no conditional content update (no etag on a v3 File, no
 * precondition on files.update), so unlike the Docs lock this runs here and
 * is not atomic with the upload. An empty string is a lock that cannot match,
 * not an absent one.
 */
export function checkTextRevision(
  meta: TextFileMeta,
  ifRevisionId: string | undefined,
): string | null {
  if (ifRevisionId === undefined) return null;
  if (!meta.headRevisionId) {
    return 'Nothing was written: Google Drive reported no revision for this file, so ifRevisionId cannot be checked.';
  }
  if (meta.headRevisionId !== ifRevisionId) {
    return (
      `Nothing was written: the file is not at the revision you passed (ifRevisionId ${ifRevisionId}, current ${meta.headRevisionId}). ` +
      'Read it again with readTextFile and retry.'
    );
  }
  return null;
}

/**
 * Download a text file in order to write an edited copy back.
 *
 * With a lock, the bytes must also match the checksum that came with the
 * checked revision: the metadata read and the download are separate requests,
 * and a write between them would otherwise be edited at stale offsets.
 *
 * Bytes that are not UTF-8 are refused. Decoding replaces them with U+FFFD, and
 * an edit uploads the whole file, so text far from the edit would be damaged.
 */
export async function loadTextForEdit(
  drive: drive_v3.Drive,
  fileId: string,
  meta: TextFileMeta,
  ifRevisionId: string | undefined,
): Promise<{ text: string } | { error: string }> {
  const stale = checkTextRevision(meta, ifRevisionId);
  if (stale) return { error: stale };

  const bytes = await downloadBytes(drive, fileId);

  if (ifRevisionId !== undefined) {
    if (!meta.md5Checksum) {
      return { error: 'Nothing was written: Google Drive reported no checksum for this file, so ifRevisionId cannot be checked.' };
    }
    if (createHash('md5').update(bytes).digest('hex') !== meta.md5Checksum) {
      return { error: 'Nothing was written: the file changed while it was being read. Read it again with readTextFile and retry.' };
    }
  }

  const text = bytes.toString('utf-8');
  if (!Buffer.from(text, 'utf-8').equals(bytes)) {
    return { error: 'Nothing was written: the file is not valid UTF-8, and editing it here would damage the characters that cannot be decoded.' };
  }
  return { text };
}

/**
 * Overwrite a Drive file's content with `text`. Returns the new head revision.
 *
 * The body is passed as a Buffer (not a raw string): googleapis skips media
 * upload when `media.body` is falsy, and the empty string `''` is falsy — so a
 * full-content deletion written as a string silently becomes a no-op metadata
 * PATCH. An empty Buffer is truthy, so the (possibly empty) content is always
 * uploaded.
 */
export async function writeTextContent(
  drive: drive_v3.Drive,
  fileId: string,
  mimeType: string,
  text: string,
): Promise<string | undefined> {
  const response = await drive.files.update({
    fileId,
    media: { mimeType, body: Buffer.from(text, 'utf-8') },
    fields: 'id, headRevisionId',
    supportsAllDrives: true,
  });
  return response.data.headRevisionId ?? undefined;
}

/**
 * The media body for an upload that also sends metadata (`requestBody`).
 *
 * googleapis builds those as multipart and takes a string or a stream there;
 * a Buffer, which writeTextContent uses, throws. An empty string is still
 * falsy and would skip the upload, so empty content goes as an empty stream.
 */
export function multipartTextBody(text: string): string | Readable {
  return text === '' ? Readable.from([Buffer.alloc(0)]) : text;
}

// ---------------------------------------------------------------------------
// Find and replace
// ---------------------------------------------------------------------------

/** A match as UTF-16 positions in the searched string, for slicing. */
export interface TextMatch {
  start: number;
  end: number;
}

/**
 * Literal, non-overlapping matches, left to right.
 *
 * A regex rather than countOccurrences' lowercase-and-indexOf: lowercasing can
 * change a string's length ('İ' becomes two units), which would shift every
 * later position. The `u` flag also keeps a lone surrogate in `findText` from
 * matching half of an emoji.
 *
 * With `anyLineEnding`, a line break in `findText` matches \n and \r\n alike.
 * That searches with every CRLF as \n and maps the positions back, instead of
 * putting \r?\n in the pattern: a pattern that is no longer plain text takes V8
 * seconds to compile at a few hundred lines, and blocks the server meanwhile.
 */
export function findTextMatches(
  text: string,
  findText: string,
  matchCase: boolean,
  anyLineEnding = false,
): TextMatch[] {
  if (anyLineEnding) {
    const toLf = (s: string): string => s.replace(/\r\n/g, '\n');
    return restoreCrlfPositions(text, findTextMatches(toLf(text), toLf(findText), matchCase));
  }
  const pattern = findText.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const matches: TextMatch[] = [];
  try {
    for (const m of text.matchAll(new RegExp(pattern, matchCase ? 'gu' : 'giu'))) {
      matches.push({ start: m.index, end: m.index + m[0].length });
    }
  } catch (error) {
    // V8 cannot compile a case-insensitive pattern of tens of thousands of
    // characters; the case-sensitive form of the same text is fine.
    if (error instanceof SyntaxError || error instanceof RangeError) {
      throw new Error(
        `findText is too long to search for${matchCase ? '' : ' without matching case. Set matchCase: true, or use a shorter findText'}.`,
      );
    }
    throw error;
  }
  return matches;
}

/** Turn matches found in `text` with every CRLF as \n into positions in `text`. */
function restoreCrlfPositions(text: string, matches: TextMatch[]): TextMatch[] {
  const crlfs = text.matchAll(/\r\n/g);
  let next = crlfs.next();
  let removed = 0;
  // Positions only grow from call to call, so one pass over the CRLFs is enough.
  const restore = (position: number): number => {
    while (!next.done && next.value.index - removed < position) {
      removed++;
      next = crlfs.next();
    }
    return position + removed;
  };
  return matches.map((m) => ({ start: restore(m.start), end: restore(m.end) }));
}

/**
 * Replace the given matches. `replaceText` is literal: `$&` has no meaning.
 *
 * With `anyLineEnding`, line breaks in `replaceText` are written as the first
 * one in the match, or as the first one in the file when the match has none. In
 * a file without line breaks they stay as given.
 */
export function replaceTextMatches(
  text: string,
  matches: TextMatch[],
  replaceText: string,
  anyLineEnding = false,
): string {
  const firstLineBreak = (s: string): string | undefined => /\r?\n/.exec(s)?.[0];
  const fileLineBreak = anyLineEnding ? firstLineBreak(text) : undefined;
  const parts: string[] = [];
  let from = 0;
  for (const m of matches) {
    const lineBreak = fileLineBreak && (firstLineBreak(text.slice(m.start, m.end)) ?? fileLineBreak);
    parts.push(
      text.slice(from, m.start),
      lineBreak ? replaceText.replace(/\r?\n/g, lineBreak) : replaceText,
    );
    from = m.end;
  }
  parts.push(text.slice(from));
  return parts.join('');
}

/** Code-point offset and 1-based line of the first `limit` matches. */
export function locateTextMatches(
  text: string,
  matches: TextMatch[],
  limit: number,
): Array<{ offset: number; line: number }> {
  const located: Array<{ offset: number; line: number }> = [];
  let position = 0;
  let offset = 0;
  let line = 1;
  for (const m of matches.slice(0, limit)) {
    for (const ch of text.slice(position, m.start)) {
      offset++;
      if (ch === '\n') line++;
    }
    position = m.start;
    located.push({ offset, line });
  }
  return located;
}

/**
 * When a multi-line findText matched nothing, say so if only the line endings
 * differ. Returns null when they are not the cause.
 */
export function diagnoseLineEndings(text: string, findText: string, matchCase: boolean): string | null {
  if (!findText.includes('\n')) return null;
  const [match] = findTextMatches(text, findText, matchCase, true);
  if (!match) return null;
  const matched = text.slice(match.start, match.end);
  const hasCrlf = matched.includes('\r\n');
  const hasLf = /(?<!\r)\n/.test(matched);
  const found = hasCrlf && hasLf ? 'mixed (CRLF and \\n)' : hasCrlf ? 'Windows (CRLF)' : '\\n';
  return `the file has ${found} line endings there, unlike findText; set anyLineEnding: true to match either kind, with the line breaks in replaceText written like the first one in the match`;
}
