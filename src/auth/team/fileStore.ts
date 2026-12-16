// ---------------------------------------------------------------------------
// File-backed TeamStore: team-store.json, mode 0600.
//
// Persists the durable sections (registered clients, users, MCP token hashes)
// with the same write discipline as AccountStore: a serialized queue where
// each mutation re-reads the freshest on-disk state, applies, then writes via
// temp-file + atomic rename. Pending authorizations and authorization codes
// stay in-memory (see memoryStore.ts) — losing them on restart costs one
// login retry.
//
// The file holds members' Google tokens, which makes it the deployment's most
// sensitive asset. With a cipher (MCP_TEAM_STORE_KEY) they are encrypted and the
// file is version 2; without one they are in cleartext and it is version 1. A
// version 1 file is encrypted by the first write after a key is configured. MCP
// tokens are stored only as SHA-256 hashes either way.
// ---------------------------------------------------------------------------

import * as fs from 'fs/promises';
import * as path from 'path';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { describeErrorForLog } from '../utils.js';
import { InMemoryTeamStore } from './memoryStore.js';
import {
  STORE_ALGORITHM,
  STORE_KEY_ENV,
  STORE_PREVIOUS_KEY_ENV,
  TeamStoreCipher,
  TeamStoreKeyError,
} from './storeCipher.js';
import {
  AccessTokenRecord,
  RefreshTokenRecord,
  TeamStoreCaps,
  TeamUserRecord,
} from './types.js';

/** Message thrown when parsed JSON does not match the store shape; also the
 * signal isCorruptionError uses to classify the failure. */
const BAD_SHAPE_MESSAGE = 'unrecognized team-store file shape';

interface TeamStoreSections {
  clients: Record<string, OAuthClientInformationFull>;
  /** Per-client last-used timestamps (ms epoch) backing LRU eviction. Optional
   * for backward compatibility: pre-existing files without it load fine and the
   * next write adds it. */
  clientMeta?: Record<string, number>;
  users: Record<string, TeamUserRecord>;
  accessTokens: Record<string, AccessTokenRecord>;
  refreshTokens: Record<string, RefreshTokenRecord>;
}

/** Google tokens in cleartext. */
interface TeamStoreFileV1 extends TeamStoreSections {
  version: 1;
}

/** The GOOGLE_TOKEN_FIELDS of every user are sealed. A separate version so that
 * a release without encryption support sets the file aside instead of replaying
 * sealed values to Google as if they were tokens. */
interface TeamStoreFileV2 extends TeamStoreSections {
  version: 2;
  encryption: { algorithm: typeof STORE_ALGORITHM; keyId: string };
}

type TeamStoreFile = TeamStoreFileV1 | TeamStoreFileV2;

/** The user fields that give access to a member's Google account. The access
 * token counts too: it works for up to an hour after it is read. */
const GOOGLE_TOKEN_FIELDS = ['googleRefreshToken', 'googleAccessToken'] as const;

/** Copy `users` with every Google token replaced by `transform`'s result. The
 * context ties a sealed token to its member and field. */
function mapGoogleTokens(
  users: Iterable<[string, TeamUserRecord]>,
  transform: (token: string, context: string, sub: string) => string,
): Record<string, TeamUserRecord> {
  return Object.fromEntries(
    Array.from(users, ([sub, user]) => {
      const copy = { ...user };
      for (const field of GOOGLE_TOKEN_FIELDS) {
        const token = copy[field];
        if (typeof token === 'string') copy[field] = transform(token, `${field}:${sub}`, sub);
      }
      return [sub, copy];
    }),
  );
}

function isENOENT(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
  );
}

/** True only for genuine CONTENT corruption (unparseable JSON or wrong shape),
 * which is safe to quarantine. IO/permission failures (EACCES, EIO, …) carry an
 * errno `code` and are deliberately NOT corruption — the file may be intact. */
function isCorruptionError(err: unknown): boolean {
  return (
    err instanceof SyntaxError ||
    (err instanceof Error && err.message === BAD_SHAPE_MESSAGE)
  );
}

function isEncryptionHeader(value: unknown): value is TeamStoreFileV2['encryption'] {
  if (typeof value !== 'object' || value === null) return false;
  const h = value as Record<string, unknown>;
  return h.algorithm === STORE_ALGORITHM && typeof h.keyId === 'string';
}

function looksLikeStoreFile(parsed: unknown): parsed is TeamStoreFile {
  if (typeof parsed !== 'object' || parsed === null) return false;
  const p = parsed as Record<string, unknown>;
  return (
    (p.version === 1 || (p.version === 2 && isEncryptionHeader(p.encryption))) &&
    ['clients', 'users', 'accessTokens', 'refreshTokens'].every(
      (key) => typeof p[key] === 'object' && p[key] !== null && !Array.isArray(p[key]),
    )
  );
}

/** The file is a store in a format this release does not read: one from a newer
 * release, or version 2 with an encryption header it does not know. Like a
 * store the keys do not open, it is intact and must not be replaced. */
export class TeamStoreFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamStoreFormatError';
  }
}

/** The format version of a store file this release does not read, if `parsed`
 * is one. A file without a later version number is not: it is something else
 * that ended up at the store's path. */
function unreadableStoreVersion(parsed: unknown): number | undefined {
  if (typeof parsed !== 'object' || parsed === null || looksLikeStoreFile(parsed)) return undefined;
  const { version } = parsed as Record<string, unknown>;
  return typeof version === 'number' && version > 1 ? version : undefined;
}

export class FileTeamStore extends InMemoryTeamStore {
  private writeQueue: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;
  private readonly cipher?: TeamStoreCipher;

  constructor(
    private readonly filePath: string,
    opts: { caps?: Partial<TeamStoreCaps>; cipher?: TeamStoreCipher } = {},
  ) {
    super(opts);
    this.cipher = opts.cipher;
  }

  getFilePath(): string {
    return this.filePath;
  }

  override async init(): Promise<void> {
    let rekeyed: string | undefined;
    try {
      const content = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(content) as unknown;
      if (!looksLikeStoreFile(parsed)) {
        throw new Error(BAD_SHAPE_MESSAGE);
      }
      this.loadSections(this.decrypt(parsed));
      rekeyed = this.describeRekey(parsed);
    } catch (err) {
      if (isENOENT(err)) {
        // No file yet — normal first boot; fall through and create it.
      } else if (err instanceof TeamStoreKeyError) {
        // Intact but unreadable with the configured keys. Starting empty would
        // replace it and cost every member their grant.
        throw err;
      } else if (isCorruptionError(err)) {
        // The file's CONTENT is unusable (bad JSON / wrong shape). Move it aside
        // (non-destructive) and start empty — affected team members re-authorize.
        const backup = `${this.filePath}.corrupt-${Date.now()}`;
        const moved = await fs
          .rename(this.filePath, backup)
          .then(() => true)
          .catch(() => false);
        console.error(
          `TeamStore: ${this.filePath} was corrupt (${describeErrorForLog(err)}). ` +
            (moved ? `Moved it to ${backup}. ` : '') +
            'Starting fresh — team members will need to re-authorize.',
        );
      } else {
        // IO/permission error (EACCES, EIO, EMFILE, …): the file is likely
        // intact, just momentarily unreadable. Quarantining it here would
        // destroy every member's Google grant over a transient glitch, so fail
        // loudly and leave the file untouched.
        throw new Error(
          `Team store at ${this.filePath} could not be read (${describeErrorForLog(err)}). ` +
            'Refusing to start rather than risk discarding stored credentials — ' +
            'fix the file permissions/mount and restart.',
        );
      }
    }
    // Establish the file (0600) and prove the path is writable — a broken
    // store path must fail at startup, not on the first user's sign-in.
    await this.atomicWrite();
    if (rekeyed) console.error(`TeamStore: ${rekeyed}`);
  }

  override async flush(): Promise<void> {
    // Drain the queue tail so writes enqueued before shutdown reach disk. The
    // queue swallows rejections, so this never throws.
    await this.writeQueue;
  }

  protected override mutateDurable<T>(mutate: () => T): Promise<T> {
    const next = this.writeQueue.then(async () => {
      // Read-modify-write: re-read the freshest on-disk state before applying
      // the mutation so a concurrent writer's records survive instead of being
      // clobbered by our stale in-memory snapshot.
      await this.mergeFromDisk();
      const result = mutate();
      await this.atomicWrite();
      return result;
    });
    // Swallow rejections on the chain so a failed write doesn't poison
    // subsequent writes.
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Return the file's sections with every Google token in cleartext. Throws
   * TeamStoreKeyError if the file is encrypted and cannot be opened. */
  private decrypt(file: TeamStoreFile): TeamStoreSections {
    if (file.version === 1) return file;

    const { keyId } = file.encryption;
    const cipher = this.cipher;
    if (!cipher) {
      throw new TeamStoreKeyError(
        `Team store at ${this.filePath} is encrypted, but ${STORE_KEY_ENV} is not set. ` +
          `Set it to the key the store was written with (key id ${keyId}). ` +
          'The file was left untouched.',
      );
    }
    if (!cipher.keyIds.includes(keyId)) {
      throw new TeamStoreKeyError(
        `Team store at ${this.filePath} is encrypted with a different key (key id ${keyId}; ` +
          `configured: ${cipher.keyIds.join(', ')}). Set ${STORE_KEY_ENV} to the key the store ` +
          `was written with or, to change keys, set ${STORE_PREVIOUS_KEY_ENV} to that key. ` +
          'The file was left untouched.',
      );
    }
    const users = mapGoogleTokens(Object.entries(file.users), (sealed, context, sub) => {
      try {
        return cipher.open(sealed, context, keyId);
      } catch {
        // The key matches, so this one value was edited, damaged or moved here
        // from another record.
        throw new TeamStoreKeyError(
          `Team store at ${this.filePath} holds a Google token for user ${sub} that cannot be ` +
            'decrypted: it was changed outside the server. Restore the file from a backup, or ' +
            "delete that user's entry so they sign in again. The file was left untouched.",
        );
      }
    });
    return { ...file, users };
  }

  /** What the write that follows a load changes about the encryption, if
   * anything. An operator needs to know when old copies and keys can go. */
  private describeRekey(loaded: TeamStoreFile): string | undefined {
    if (!this.cipher) return undefined;
    if (loaded.version === 1) {
      return (
        `encrypted the Google tokens in ${this.filePath}. Copies made before now (backups, ` +
        'snapshots, .corrupt-* and .tmp.* files next to it) still hold them in cleartext.'
      );
    }
    if (loaded.encryption.keyId !== this.cipher.keyId) {
      return (
        `re-encrypted ${this.filePath} with the key in ${STORE_KEY_ENV}. ` +
        `${STORE_PREVIOUS_KEY_ENV} can be removed.`
      );
    }
    return undefined;
  }

  private loadSections(data: TeamStoreSections): void {
    this.clients = new Map(Object.entries(data.clients));
    // Rebuild the LRU map for exactly the clients on disk. A client missing a
    // meta entry (older file, or hand-edited) is seeded to "now" so it is not
    // immediately treated as the eviction victim on first load.
    const meta = data.clientMeta ?? {};
    const now = Date.now();
    this.clientLastUsed = new Map(
      Object.keys(data.clients).map((id) => [
        id,
        typeof meta[id] === 'number' ? meta[id] : now,
      ]),
    );
    this.seedClientClock();
    this.users = new Map(Object.entries(data.users));
    this.accessTokens = new Map(Object.entries(data.accessTokens));
    this.refreshTokens = new Map(Object.entries(data.refreshTokens));
  }

  private serialize(): TeamStoreFile {
    const sections: TeamStoreSections = {
      clients: Object.fromEntries(this.clients),
      clientMeta: Object.fromEntries(this.clientLastUsed),
      users: Object.fromEntries(this.users),
      accessTokens: Object.fromEntries(this.accessTokens),
      refreshTokens: Object.fromEntries(this.refreshTokens),
    };
    const cipher = this.cipher;
    if (!cipher) return { version: 1, ...sections };
    return {
      version: 2,
      encryption: { algorithm: STORE_ALGORITHM, keyId: cipher.keyId },
      ...sections,
      users: mapGoogleTokens(this.users, (token, context) => cipher.seal(token, context)),
    };
  }

  private async mergeFromDisk(): Promise<void> {
    try {
      const content = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(content) as unknown;
      if (looksLikeStoreFile(parsed)) {
        this.loadSections(this.decrypt(parsed));
        return;
      }
      const version = unreadableStoreVersion(parsed);
      if (version !== undefined) {
        throw new TeamStoreFormatError(
          `Team store at ${this.filePath} is in a format this release does not read ` +
            `(version ${version}), so it was probably written by a newer release. Run one ` +
            'release against a store at a time. The file was left untouched.',
        );
      }
      // Foreign-shaped content: keep the in-memory state — a queued write must
      // not be derailed by a transient bad read.
    } catch (err) {
      if (isENOENT(err)) {
        // File removed out from under us (operator reset): start empty.
        this.loadSections({ clients: {}, users: {}, accessTokens: {}, refreshTokens: {} });
        return;
      }
      // Another process put a store here that these keys do not open, or that
      // this release does not read. Fail the write: going on would replace it
      // with our older state.
      if (err instanceof TeamStoreKeyError || err instanceof TeamStoreFormatError) throw err;
      console.error(
        `TeamStore: could not re-read ${this.filePath} before write; keeping in-memory state. ` +
          `(${describeErrorForLog(err)})`,
      );
    }
  }

  private async atomicWrite(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    // Unique temp name per writer so concurrent processes sharing this file
    // never race on the same scratch path (rename stays atomic).
    const tmp = `${this.filePath}.tmp.${process.pid}.${this.tmpSeq++}`;
    await fs.writeFile(tmp, JSON.stringify(this.serialize(), null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.filePath);
  }
}
