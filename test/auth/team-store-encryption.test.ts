import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { FileTeamStore, TeamStoreFormatError } from '../../src/auth/team/fileStore.js';
import {
  parseStoreKey,
  TeamStoreCipher,
  TeamStoreKeyError,
} from '../../src/auth/team/storeCipher.js';
import type { TeamUserRecord } from '../../src/auth/team/types.js';

// ---------------------------------------------------------------------------
// Encryption of the Google tokens in team-store.json. The properties that
// matter: no token is readable in a file written with a key, an existing store
// is taken over without anyone signing in again, and a store that cannot be
// opened is neither served from nor overwritten.
// ---------------------------------------------------------------------------

const REFRESH = '1//refresh-token-of-';
const ACCESS = 'ya29.access-token-of-';

function newKey(): string {
  return randomBytes(32).toString('base64');
}

function makeCipher(current: string, previous?: string): TeamStoreCipher {
  return new TeamStoreCipher({
    current: parseStoreKey(current, 'KEY'),
    previous: previous === undefined ? undefined : parseStoreKey(previous, 'PREVIOUS'),
  });
}

function makeUser(sub: string, overrides: Partial<TeamUserRecord> = {}): TeamUserRecord {
  const now = new Date().toISOString();
  return {
    sub,
    email: `${sub}@example.com`,
    googleRefreshToken: REFRESH + sub,
    googleAccessToken: ACCESS + sub,
    googleTokenExpiry: Date.now() + 3600_000,
    grantedScopes: ['https://www.googleapis.com/auth/drive'],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function withStorePath(fn: (filePath: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gdrive-mcp-teamstore-enc-'));
  try {
    await fn(path.join(dir, 'team-store.json'), dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function openStore(filePath: string, cipher?: TeamStoreCipher): Promise<FileTeamStore> {
  const store = new FileTeamStore(filePath, { cipher });
  await store.init();
  return store;
}

/** Run `fn` with console.error captured, and return what it logged. */
async function captureLog(fn: () => Promise<unknown>): Promise<string> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => void lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines.join('\n');
}

function assertNoGoogleToken(content: string): void {
  assert.ok(!content.includes(REFRESH), 'no refresh token may be readable in the file');
  assert.ok(!content.includes(ACCESS), 'no access token may be readable in the file');
}

/** init() must refuse with `message`, and leave the file byte-for-byte alone. */
async function assertRefused(filePath: string, message: RegExp, cipher?: TeamStoreCipher): Promise<void> {
  const before = await fs.readFile(filePath, 'utf-8');
  await assert.rejects(
    () => openStore(filePath, cipher),
    (err: Error) => {
      assert.ok(err instanceof TeamStoreKeyError, `unexpected error: ${err}`);
      assert.match(err.message, message);
      return true;
    },
  );
  assert.equal(await fs.readFile(filePath, 'utf-8'), before, 'the store must be left untouched');
  assert.deepEqual(await fs.readdir(path.dirname(filePath)), [path.basename(filePath)], 'nothing set aside');
}

test('encrypted store: tokens round-trip and are not readable in the file', async () => {
  await withStorePath(async (filePath) => {
    const key = newKey();
    const store = await openStore(filePath, makeCipher(key));
    await store.upsertUser(makeUser('alice'));
    await store.upsertUser(makeUser('bob', { googleAccessToken: undefined }));

    const content = await fs.readFile(filePath, 'utf-8');
    assertNoGoogleToken(content);
    assert.ok(!content.includes(key), 'the key must not be in the file');
    assert.equal(JSON.parse(content).version, 2);
    assert.equal((await fs.stat(filePath)).mode & 0o777, 0o600);

    const reopened = await openStore(filePath, makeCipher(key));
    assert.equal((await reopened.getUser('alice'))?.googleRefreshToken, `${REFRESH}alice`);
    assert.equal((await reopened.getUser('alice'))?.googleAccessToken, `${ACCESS}alice`);
    assert.equal((await reopened.getUser('bob'))?.googleRefreshToken, `${REFRESH}bob`);
    assert.equal((await reopened.getUser('bob'))?.googleAccessToken, undefined);
  });
});

test('encrypted store: a changed token is re-encrypted, an unchanged one keeps its ciphertext', async () => {
  await withStorePath(async (filePath) => {
    const store = await openStore(filePath, makeCipher(newKey()));
    const sealedTokens = async () => {
      const { alice } = JSON.parse(await fs.readFile(filePath, 'utf-8')).users;
      return { refresh: alice.googleRefreshToken as string, access: alice.googleAccessToken as string };
    };
    await store.upsertUser(makeUser('alice'));
    const first = await sealedTokens();

    await store.updateUser('alice', (u) => ({ ...u, googleAccessToken: `${ACCESS}alice-2` }));
    const second = await sealedTokens();
    assert.equal(second.refresh, first.refresh);
    assert.notEqual(second.access, first.access);

    // Back to the first value: a fresh nonce, not the ciphertext from before.
    await store.updateUser('alice', (u) => ({ ...u, googleAccessToken: `${ACCESS}alice` }));
    assert.notEqual((await sealedTokens()).access, first.access);
  });
});

test('without a key the store stays version 1 in cleartext', async () => {
  await withStorePath(async (filePath) => {
    const store = await openStore(filePath);
    await store.upsertUser(makeUser('alice'));
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf-8'));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.encryption, undefined);
    assert.equal(parsed.users.alice.googleRefreshToken, `${REFRESH}alice`);
  });
});

test('a cleartext store is encrypted on load and keeps every member and token', async () => {
  await withStorePath(async (filePath) => {
    const plain = await openStore(filePath);
    await plain.saveClient({ client_id: 'client-1', redirect_uris: ['https://example.com/cb'] });
    await plain.upsertUser(makeUser('alice'));
    await plain.upsertUser(makeUser('bob', { needsReauth: true }));
    await plain.saveAccessToken({
      tokenHash: 'a'.repeat(64),
      clientId: 'client-1',
      sub: 'alice',
      scopes: [],
      expiresAt: Date.now() + 3600_000,
      familyId: 'family-1',
    });
    const alice = await plain.getUser('alice');

    const key = newKey();
    let store!: FileTeamStore;
    const log = await captureLog(async () => {
      store = await openStore(filePath, makeCipher(key));
    });
    assert.match(log, /encrypted the Google tokens/);
    assert.match(log, /Copies made before now .* cleartext/);

    // Encrypted by startup itself, not by some later write.
    assertNoGoogleToken(await fs.readFile(filePath, 'utf-8'));
    assert.deepEqual(await store.getUser('alice'), alice);
    assert.equal((await store.getUser('bob'))?.needsReauth, true);
    assert.ok(await store.getClient('client-1'));
    assert.ok(await store.getAccessToken('a'.repeat(64)), 'MCP sign-ins survive the migration');

    // The second start has nothing to migrate and says nothing.
    assert.equal(await captureLog(() => openStore(filePath, makeCipher(key))), '');
  });
});

test('an encrypted store is refused without a key', async () => {
  await withStorePath(async (filePath) => {
    const store = await openStore(filePath, makeCipher(newKey()));
    await store.upsertUser(makeUser('alice'));
    await assertRefused(filePath, /is encrypted, but MCP_TEAM_STORE_KEY is not set/);
  });
});

test('an encrypted store is refused with a wrong key, also before anyone has signed in', async () => {
  await withStorePath(async (filePath) => {
    const store = await openStore(filePath, makeCipher(newKey()));
    await assertRefused(filePath, /encrypted with a different key/, makeCipher(newKey()));
    await store.upsertUser(makeUser('alice'));
    await assertRefused(filePath, /encrypted with a different key/, makeCipher(newKey()));
    await assertRefused(filePath, /encrypted with a different key/, makeCipher(newKey(), newKey()));
  });
});

test('rotation: the previous key opens the store once, then only the new key does', async () => {
  await withStorePath(async (filePath) => {
    const oldKey = newKey();
    const key = newKey();
    const store = await openStore(filePath, makeCipher(oldKey));
    await store.upsertUser(makeUser('alice'));

    const log = await captureLog(() => openStore(filePath, makeCipher(key, oldKey)));
    assert.match(log, /MCP_TEAM_STORE_PREVIOUS_KEY can be removed/);

    const rotated = await openStore(filePath, makeCipher(key));
    assert.equal((await rotated.getUser('alice'))?.googleRefreshToken, `${REFRESH}alice`);
    await assertRefused(filePath, /encrypted with a different key/, makeCipher(oldKey));
  });
});

test('an altered token is refused, and so is one moved to another member or field', async () => {
  await withStorePath(async (filePath) => {
    const key = newKey();
    const store = await openStore(filePath, makeCipher(key));
    await store.upsertUser(makeUser('alice'));
    await store.upsertUser(makeUser('mallory'));
    const intact = await fs.readFile(filePath, 'utf-8');

    const edits: Array<(users: Record<string, TeamUserRecord>) => void> = [
      (users) => {
        const data = Buffer.from(users.mallory.googleRefreshToken, 'base64');
        data[20] ^= 1;
        users.mallory.googleRefreshToken = data.toString('base64');
      },
      (users) => { users.mallory.googleRefreshToken = users.alice.googleRefreshToken; },
      (users) => { users.mallory.googleRefreshToken = users.mallory.googleAccessToken!; },
      (users) => { users.mallory.googleRefreshToken = `${REFRESH}mallory`; },
      (users) => { users.mallory.googleRefreshToken = ''; },
    ];
    for (const edit of edits) {
      const parsed = JSON.parse(intact);
      edit(parsed.users);
      await fs.writeFile(filePath, JSON.stringify(parsed));
      await assertRefused(filePath, /user mallory that cannot be decrypted/, makeCipher(key));
    }
  });
});

test('a running server does not overwrite a store that its key does not open', async () => {
  await withStorePath(async (filePath, dir) => {
    const running = await openStore(filePath, makeCipher(newKey()));
    await running.upsertUser(makeUser('alice'));

    // Another server's store, under another key, lands at the same path.
    const otherPath = path.join(dir, 'other.json');
    const otherKey = newKey();
    const other = await openStore(otherPath, makeCipher(otherKey));
    await other.upsertUser(makeUser('bob'));
    await fs.rename(otherPath, filePath);
    const replaced = await fs.readFile(filePath, 'utf-8');

    await assert.rejects(() => running.upsertUser(makeUser('carol')), TeamStoreKeyError);
    assert.equal(await fs.readFile(filePath, 'utf-8'), replaced);

    // A failed write does not poison the queue: with the file gone, as after an
    // operator reset, the next one goes through.
    await fs.rm(filePath);
    await running.upsertUser(makeUser('carol'));
    assertNoGoogleToken(await fs.readFile(filePath, 'utf-8'));
  });
});

test('a running server without a key does not overwrite a store another instance encrypted', async () => {
  await withStorePath(async (filePath) => {
    const running = await openStore(filePath);
    await running.upsertUser(makeUser('alice'));

    // A deploy that sets the key starts a second instance before this one stops.
    let keyed!: FileTeamStore;
    await captureLog(async () => {
      keyed = await openStore(filePath, makeCipher(newKey()));
    });
    await keyed.upsertUser(makeUser('bob'));
    const encrypted = await fs.readFile(filePath, 'utf-8');
    assertNoGoogleToken(encrypted);

    await assert.rejects(() => running.upsertUser(makeUser('carol')), TeamStoreKeyError);
    assert.equal(await fs.readFile(filePath, 'utf-8'), encrypted);
  });
});

test('a running server does not overwrite a store in a format it does not read', async () => {
  for (const cipher of [undefined, makeCipher(newKey())]) {
    await withStorePath(async (filePath) => {
      const running = await openStore(filePath, cipher);
      await running.upsertUser(makeUser('alice'));
      const current = JSON.parse(await fs.readFile(filePath, 'utf-8'));

      // What a later release might write, with this one still running next to it.
      const unreadable = [
        { ...current, version: 3 },
        { ...current, version: 2, encryption: { algorithm: 'a-later-algorithm', keyId: 'k' } },
      ];
      for (const file of unreadable) {
        const content = JSON.stringify(file);
        await fs.writeFile(filePath, content);
        await assert.rejects(
          () => running.upsertUser(makeUser('bob')),
          (err: Error) => {
            assert.ok(err instanceof TeamStoreFormatError, `unexpected error: ${err}`);
            assert.match(err.message, new RegExp(`version ${file.version}\\b.*left untouched`));
            return true;
          },
        );
        assert.equal(await fs.readFile(filePath, 'utf-8'), content);
      }
      assert.equal(await running.getUser('bob'), undefined, 'a refused write changes nothing');

      // Content that is no store at all is still replaced, as it always was.
      await fs.writeFile(filePath, JSON.stringify({ unrelated: true }));
      await running.upsertUser(makeUser('bob'));
      assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(filePath, 'utf-8')).users), ['alice', 'bob']);
    });
  }
});

test('a cleartext store restored under a running server is encrypted by the next write', async () => {
  await withStorePath(async (filePath, dir) => {
    const backupPath = path.join(dir, 'backup.json');
    const backup = await openStore(backupPath);
    await backup.upsertUser(makeUser('alice'));

    const running = await openStore(filePath, makeCipher(newKey()));
    await fs.rename(backupPath, filePath);
    await running.upsertUser(makeUser('bob'));

    assert.equal((await running.getUser('alice'))?.googleRefreshToken, `${REFRESH}alice`);
    assertNoGoogleToken(await fs.readFile(filePath, 'utf-8'));
  });
});

test('a key prints no key material', async () => {
  const { inspect } = await import('node:util');
  const raw = randomBytes(32);
  const key = parseStoreKey(raw.toString('base64'), 'KEY');
  const cipher = new TeamStoreCipher({ current: key });
  for (const printed of [JSON.stringify({ key, cipher }), inspect({ key, cipher }, { depth: 10 })]) {
    assert.ok(!printed.includes(raw.toString('base64')) && !printed.includes(raw.toString('hex')));
  }
});
