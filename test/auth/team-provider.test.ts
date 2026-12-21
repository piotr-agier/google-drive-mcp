import assert from 'node:assert/strict';
import test from 'node:test';

import { InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';

import type { TeamConfig } from '../../src/auth/team/config.js';
import type { GoogleIdp, GoogleTokenResult } from '../../src/auth/team/googleIdp.js';
import { InMemoryTeamStore } from '../../src/auth/team/memoryStore.js';
import { isResourceOfThisServer, TeamOAuthProvider } from '../../src/auth/team/provider.js';
import { sha256Hex } from '../../src/auth/team/tokens.js';
import type { TeamUserRecord } from '../../src/auth/team/types.js';

// ---------------------------------------------------------------------------
// TeamOAuthProvider unit tests — the checks the SDK deliberately leaves to the
// provider: code↔client binding, redirect_uri equality at exchange, single-use
// codes, refresh rotation with reuse detection, and seconds-based expiry.
// ---------------------------------------------------------------------------

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents';

function makeConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    issuerUrl: new URL('http://127.0.0.1:3100'),
    googleRedirectUri: 'http://127.0.0.1:3100/oauth/google/callback',
    allowedDomains: [],
    allowedRedirectUris: [],
    tokenTtlMs: 3600_000,
    store: 'memory',
    storePath: '/unused',
    allowedHosts: ['127.0.0.1'],
    googleScopes: [DRIVE_SCOPE, DOCS_SCOPE, 'openid'],
    advertisedScopes: [DRIVE_SCOPE, DOCS_SCOPE],
    ...overrides,
  };
}

class FakeIdp implements GoogleIdp {
  buildConsentUrl(state: string): string {
    return `https://fake-google.example/consent?state=${encodeURIComponent(state)}`;
  }
  async exchangeCode(): Promise<GoogleTokenResult> {
    throw new Error('not used in provider tests');
  }
  async revokeGrant(): Promise<void> {}
}

const CLIENT_A: OAuthClientInformationFull = {
  client_id: 'client-a',
  redirect_uris: ['https://client-a.example/cb'],
};
const CLIENT_B: OAuthClientInformationFull = {
  client_id: 'client-b',
  redirect_uris: ['https://client-b.example/cb'],
};

function makeUser(sub: string): TeamUserRecord {
  const now = new Date().toISOString();
  return {
    sub,
    email: `${sub}@example.com`,
    googleRefreshToken: `g-rt-${sub}`,
    grantedScopes: [DRIVE_SCOPE],
    createdAt: now,
    updatedAt: now,
  };
}

interface Harness {
  store: InMemoryTeamStore;
  provider: TeamOAuthProvider;
}

function makeHarness(configOverrides: Partial<TeamConfig> = {}): Harness {
  const store = new InMemoryTeamStore();
  const provider = new TeamOAuthProvider({
    store,
    idp: new FakeIdp(),
    config: makeConfig(configOverrides),
  });
  return { store, provider };
}

/** Drive authorize() and return the state we sent to Google. */
async function authorize(
  h: Harness,
  opts: {
    client?: OAuthClientInformationFull;
    scopes?: string[];
    state?: string;
    resource?: string;
  } = {},
): Promise<string> {
  let redirectedTo: string | undefined;
  const res = { redirect: (url: string) => void (redirectedTo = url) } as unknown as Response;
  await h.provider.authorize(
    opts.client ?? CLIENT_A,
    {
      state: opts.state ?? 'client-state-1',
      scopes: opts.scopes,
      codeChallenge: 'challenge-1',
      redirectUri: (opts.client ?? CLIENT_A).redirect_uris[0],
      resource: opts.resource ? new URL(opts.resource) : undefined,
    },
    res,
  );
  assert.ok(redirectedTo!.startsWith('https://fake-google.example/consent?state='));
  return new URL(redirectedTo!).searchParams.get('state')!;
}

/** Complete the Google leg by hand: consume pending, mint a code record. */
async function mintCode(
  h: Harness,
  googleState: string,
  sub = 'sub-1',
): Promise<{ raw: string; sub: string }> {
  const pending = await h.store.consumePendingAuthorization(googleState);
  assert.ok(pending, 'pending authorization must exist');
  await h.store.upsertUser(makeUser(sub));
  const raw = `test-code-${Math.random().toString(36).slice(2)}`;
  const now = Date.now();
  await h.store.saveAuthorizationCode({
    codeHash: sha256Hex(raw),
    clientId: pending.clientId,
    sub,
    codeChallenge: pending.codeChallenge,
    redirectUri: pending.redirectUri,
    scopes: pending.scopes,
    resource: pending.resource,
    createdAt: now,
    expiresAt: now + 60_000,
    challengeLookups: 0,
  });
  return { raw, sub };
}

test('authorize stores the pending request and defaults scopes to the configured set', async () => {
  const h = makeHarness();
  const googleState = await authorize(h);
  const pending = await h.store.consumePendingAuthorization(googleState);
  assert.ok(pending);
  assert.equal(pending.clientId, 'client-a');
  assert.equal(pending.clientState, 'client-state-1');
  assert.equal(pending.codeChallenge, 'challenge-1');
  assert.deepEqual(pending.scopes, [DRIVE_SCOPE, DOCS_SCOPE]);
});

test('authorize intersects requested scopes with the configured set', async () => {
  const h = makeHarness();
  const googleState = await authorize(h, { scopes: [DRIVE_SCOPE, 'https://evil.example/scope'] });
  const pending = await h.store.consumePendingAuthorization(googleState);
  assert.deepEqual(pending!.scopes, [DRIVE_SCOPE]);
});

test('authorize rejects a request with no supported scopes', async () => {
  const h = makeHarness();
  await assert.rejects(
    () => authorize(h, { scopes: ['https://evil.example/scope'] }),
    InvalidScopeError,
  );
});

test('challengeForAuthorizationCode returns the stored challenge only to the owning client', async () => {
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h));
  assert.equal(await h.provider.challengeForAuthorizationCode(CLIENT_A, raw), 'challenge-1');
  await assert.rejects(
    () => h.provider.challengeForAuthorizationCode(CLIENT_B, raw),
    InvalidGrantError,
  );
});

test('exchangeAuthorizationCode mints a token pair and the code is single-use', async () => {
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h));

  const tokens = await h.provider.exchangeAuthorizationCode(
    CLIENT_A,
    raw,
    undefined,
    CLIENT_A.redirect_uris[0],
  );
  assert.ok(tokens.access_token.startsWith('mcp_at_'));
  assert.ok(tokens.refresh_token!.startsWith('mcp_rt_'));
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, `${DRIVE_SCOPE} ${DOCS_SCOPE}`);

  await assert.rejects(
    () => h.provider.exchangeAuthorizationCode(CLIENT_A, raw, undefined, CLIENT_A.redirect_uris[0]),
    InvalidGrantError,
  );
});

test('exchangeAuthorizationCode rejects a code minted for another client', async () => {
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h));
  await assert.rejects(
    () => h.provider.exchangeAuthorizationCode(CLIENT_B, raw, undefined, CLIENT_A.redirect_uris[0]),
    InvalidGrantError,
  );
  // The failed attempt consumed the code: the legitimate client is locked out
  // too, which is the correct fail-closed behavior for a phished code.
  await assert.rejects(
    () => h.provider.exchangeAuthorizationCode(CLIENT_A, raw, undefined, CLIENT_A.redirect_uris[0]),
    InvalidGrantError,
  );
});

test('exchangeAuthorizationCode re-validates redirect_uri against the authorization request', async () => {
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h));
  await assert.rejects(
    () =>
      h.provider.exchangeAuthorizationCode(CLIENT_A, raw, undefined, 'https://attacker.example/cb'),
    InvalidGrantError,
  );
});

test('exchangeAuthorizationCode accepts an omitted redirect_uri (OAuth 2.1 clients drop it)', async () => {
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h));
  // redirect_uri undefined at the token step must NOT be rejected — the code is
  // already bound to its client and PKCE. Previously this threw invalid_grant.
  const tokens = await h.provider.exchangeAuthorizationCode(CLIENT_A, raw, undefined, undefined);
  assert.ok(tokens.access_token.startsWith('mcp_at_'));
});

test('exchangeAuthorizationCode inherits the bound resource when the token request omits it', async () => {
  const RESOURCE = 'http://127.0.0.1:3100/mcp';
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h, { resource: RESOURCE }));
  // resource present at /authorize, omitted at /token: inherit it (don't reject).
  const tokens = await h.provider.exchangeAuthorizationCode(
    CLIENT_A,
    raw,
    undefined,
    CLIENT_A.redirect_uris[0],
    undefined,
  );
  const info = await h.provider.verifyAccessToken(tokens.access_token);
  assert.equal(info.resource?.href, RESOURCE, 'token bound to the authorized resource');
});

test('exchangeAuthorizationCode rejects a resource that differs from the authorization request', async () => {
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h, { resource: 'http://127.0.0.1:3100/mcp' }));
  await assert.rejects(
    () =>
      h.provider.exchangeAuthorizationCode(
        CLIENT_A,
        raw,
        undefined,
        CLIENT_A.redirect_uris[0],
        // This server's own, but not what the authorization asked for.
        new URL('http://127.0.0.1:3100/'),
      ),
    InvalidTargetError,
  );
});

test('verifyAccessToken returns AuthInfo with seconds-based expiry and the user identity', async () => {
  const h = makeHarness();
  const { raw, sub } = await mintCode(h, await authorize(h));
  const tokens = await h.provider.exchangeAuthorizationCode(
    CLIENT_A,
    raw,
    undefined,
    CLIENT_A.redirect_uris[0],
  );

  const info = await h.provider.verifyAccessToken(tokens.access_token);
  assert.equal(info.clientId, 'client-a');
  assert.deepEqual(info.scopes, [DRIVE_SCOPE, DOCS_SCOPE]);
  assert.equal(info.extra?.sub, sub);
  assert.equal(info.extra?.email, `${sub}@example.com`);
  // requireBearerAuth compares expiresAt against Date.now()/1000: a
  // milliseconds value (>= 1e11 for any modern date) would never expire.
  assert.ok(typeof info.expiresAt === 'number' && info.expiresAt < 1e11, 'expiresAt must be SECONDS');
  assert.ok(info.expiresAt! > Date.now() / 1000);
});

test('verifyAccessToken rejects unknown tokens, expired tokens, and needsReauth users', async () => {
  const h = makeHarness();
  await assert.rejects(() => h.provider.verifyAccessToken('mcp_at_bogus'), InvalidTokenError);

  const { raw, sub } = await mintCode(h, await authorize(h));
  const tokens = await h.provider.exchangeAuthorizationCode(
    CLIENT_A,
    raw,
    undefined,
    CLIENT_A.redirect_uris[0],
  );

  // Google grant died between mint and use: the token must stop working.
  await h.store.upsertUser({ ...makeUser(sub), needsReauth: true });
  await assert.rejects(() => h.provider.verifyAccessToken(tokens.access_token), InvalidTokenError);

  // Expired token: reject and forget.
  await h.store.upsertUser(makeUser(sub));
  const record = await h.store.getAccessToken(sha256Hex(tokens.access_token));
  await h.store.saveAccessToken({ ...record!, expiresAt: Date.now() - 1 });
  await assert.rejects(() => h.provider.verifyAccessToken(tokens.access_token), InvalidTokenError);
});

async function mintPair(h: Harness) {
  const { raw, sub } = await mintCode(h, await authorize(h));
  const tokens = await h.provider.exchangeAuthorizationCode(
    CLIENT_A,
    raw,
    undefined,
    CLIENT_A.redirect_uris[0],
  );
  return { tokens, sub };
}

test('exchangeRefreshToken rotates: new pair works, old token stays valid within the grace window', async () => {
  const h = makeHarness();
  const { tokens } = await mintPair(h);

  const rotated = await h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!);
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);
  await h.provider.verifyAccessToken(rotated.access_token);

  // A client that lost the rotation response may retry with the old token.
  const retried = await h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!);
  assert.ok(retried.access_token);
});

test('refresh-token reuse after the grace window revokes the whole family', async () => {
  const h = makeHarness();
  const { tokens } = await mintPair(h);

  const rotated = await h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!);

  // Force the tombstone past its grace window.
  const oldRecord = await h.store.getRefreshToken(sha256Hex(tokens.refresh_token!));
  await h.store.updateRefreshToken({ ...oldRecord!, graceUntil: Date.now() - 1 });

  await assert.rejects(
    () => h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!),
    InvalidGrantError,
  );
  // Theft response: the successor tokens die with the family.
  await assert.rejects(() => h.provider.verifyAccessToken(rotated.access_token), InvalidTokenError);
  await assert.rejects(
    () => h.provider.exchangeRefreshToken(CLIENT_A, rotated.refresh_token!),
    InvalidGrantError,
  );
});

test('exchangeRefreshToken allows scope narrowing but rejects expansion, and checks the client', async () => {
  const h = makeHarness();
  const { tokens } = await mintPair(h);

  await assert.rejects(
    () => h.provider.exchangeRefreshToken(CLIENT_B, tokens.refresh_token!),
    InvalidGrantError,
  );

  const narrowed = await h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!, [
    DRIVE_SCOPE,
  ]);
  assert.equal(narrowed.scope, DRIVE_SCOPE);

  await assert.rejects(
    () =>
      h.provider.exchangeRefreshToken(CLIENT_A, narrowed.refresh_token!, [
        DRIVE_SCOPE,
        'https://www.googleapis.com/auth/calendar',
      ]),
    InvalidScopeError,
  );
});

test('refresh scope narrowing binds the access token only; the rotated grant keeps its full scope', async () => {
  const h = makeHarness();
  const { tokens } = await mintPair(h); // grant = [DRIVE, DOCS]

  // One-time narrowing to DRIVE for the issued access token.
  const narrowed = await h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!, [
    DRIVE_SCOPE,
  ]);
  assert.equal(narrowed.scope, DRIVE_SCOPE, 'issued access token is narrowed');

  // The rotated refresh token must still carry the FULL grant, so a later
  // refresh can request DOCS again. Before the fix the narrowing was persisted
  // and this threw invalid_scope, permanently shrinking the grant.
  const rewidened = await h.provider.exchangeRefreshToken(CLIENT_A, narrowed.refresh_token!, [
    DRIVE_SCOPE,
    DOCS_SCOPE,
  ]);
  assert.equal(rewidened.scope, `${DRIVE_SCOPE} ${DOCS_SCOPE}`, 'full grant preserved on rotation');
});

test('rotation bounds the superseded tombstone lifetime to the reuse-detection horizon', async () => {
  const h = makeHarness();
  const { tokens } = await mintPair(h);
  const before = await h.store.getRefreshToken(sha256Hex(tokens.refresh_token!));
  const originalExpiry = before!.expiresAt;

  await h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!);
  const tombstone = await h.store.getRefreshToken(sha256Hex(tokens.refresh_token!));
  assert.ok(tombstone!.supersededByHash, 'old token is now a tombstone');
  // expiresAt is pulled in from the ~30-day grant TTL to the ~24h horizon so
  // tombstones cannot accumulate for the full grant lifetime.
  assert.ok(tombstone!.expiresAt < originalExpiry, 'tombstone TTL shortened');
  assert.ok(tombstone!.expiresAt <= Date.now() + 24 * 60 * 60 * 1000 + 5_000);
});

test('revokeToken kills an access token directly and a refresh token by family', async () => {
  const h = makeHarness();
  const { tokens } = await mintPair(h);

  await h.provider.revokeToken(CLIENT_A, { token: tokens.access_token });
  await assert.rejects(() => h.provider.verifyAccessToken(tokens.access_token), InvalidTokenError);

  await h.provider.revokeToken(CLIENT_A, { token: tokens.refresh_token! });
  await assert.rejects(
    () => h.provider.exchangeRefreshToken(CLIENT_A, tokens.refresh_token!),
    InvalidGrantError,
  );

  // Unknown token: silent no-op per RFC 7009.
  await h.provider.revokeToken(CLIENT_A, { token: 'mcp_at_unknown' });
});

test('a phished code cannot be brute-forced: challenge lookups are capped', async () => {
  const h = makeHarness();
  const { raw } = await mintCode(h, await authorize(h));
  for (let i = 0; i < 3; i++) {
    await h.provider.challengeForAuthorizationCode(CLIENT_A, raw);
  }
  await assert.rejects(
    () => h.provider.challengeForAuthorizationCode(CLIENT_A, raw),
    InvalidGrantError,
  );
  // The code itself is burned too.
  await assert.rejects(
    () => h.provider.exchangeAuthorizationCode(CLIENT_A, raw, undefined, CLIENT_A.redirect_uris[0]),
    InvalidGrantError,
  );
});

// ---------------------------------------------------------------------------
// RFC 8707 resource: tokens are issued for, and accepted from, this server only
// ---------------------------------------------------------------------------

const FOREIGN = 'https://other-mcp.example/mcp';

test('isResourceOfThisServer: the issuer scheme and port, on a host this server answers to', () => {
  const config = {
    issuerUrl: new URL('https://drive-mcp.example.com'),
    allowedHosts: ['drive-mcp.example.com', 'mcp.internal'],
  };
  for (const resource of [
    'https://drive-mcp.example.com',
    'https://drive-mcp.example.com/',
    'https://drive-mcp.example.com/mcp',
    'https://DRIVE-MCP.example.com/mcp',
    'https://drive-mcp.example.com:443/mcp',
    'https://mcp.internal/mcp',
  ]) {
    assert.equal(isResourceOfThisServer(config, resource), true, resource);
  }
  for (const resource of [
    FOREIGN,
    'http://drive-mcp.example.com/mcp',
    'https://drive-mcp.example.com:8443/mcp',
    'https://drive-mcp.example.com.other.example/mcp',
    'https://other.example/drive-mcp.example.com',
    'urn:drive-mcp.example.com',
    'not a url',
    '',
  ]) {
    assert.equal(isResourceOfThisServer(config, resource), false, resource);
  }
});

test('isResourceOfThisServer: every loopback spelling of a loopback issuer, same port only', () => {
  const config = {
    issuerUrl: new URL('http://localhost:3100'),
    allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
  };
  for (const resource of ['http://localhost:3100/', 'http://127.0.0.1:3100/mcp', 'http://[::1]:3100/mcp']) {
    assert.equal(isResourceOfThisServer(config, resource), true, resource);
  }
  for (const resource of ['http://127.0.0.1:3101/mcp', 'http://localhost/mcp', 'https://localhost:3100/mcp']) {
    assert.equal(isResourceOfThisServer(config, resource), false, resource);
  }
});

test('authorize refuses another server as the resource before redirecting to Google', async () => {
  const h = makeHarness();
  let redirectedTo: string | undefined;
  const res = { redirect: (url: string) => void (redirectedTo = url) } as unknown as Response;
  await assert.rejects(
    () =>
      h.provider.authorize(
        CLIENT_A,
        {
          state: 'client-state-1',
          codeChallenge: 'challenge-1',
          redirectUri: CLIENT_A.redirect_uris[0],
          resource: new URL(FOREIGN),
        },
        res,
      ),
    InvalidTargetError,
  );
  assert.equal(redirectedTo, undefined, 'no consent redirect');
});

/** A code bound to another server can only predate the check at /authorize. */
async function plantForeignCode(h: Harness): Promise<string> {
  await h.store.upsertUser(makeUser('sub-1'));
  const raw = `test-code-${Math.random().toString(36).slice(2)}`;
  const now = Date.now();
  await h.store.saveAuthorizationCode({
    codeHash: sha256Hex(raw),
    clientId: CLIENT_A.client_id,
    sub: 'sub-1',
    codeChallenge: 'challenge-1',
    redirectUri: CLIENT_A.redirect_uris[0],
    scopes: [DRIVE_SCOPE],
    resource: FOREIGN,
    createdAt: now,
    expiresAt: now + 60_000,
    challengeLookups: 0,
  });
  return raw;
}

test('exchangeAuthorizationCode refuses a code bound to another server', async () => {
  const h = makeHarness();
  const raw = await plantForeignCode(h);
  await assert.rejects(
    () => h.provider.exchangeAuthorizationCode(CLIENT_A, raw, undefined, CLIENT_A.redirect_uris[0]),
    InvalidGrantError,
  );
});

test('exchangeRefreshToken refuses a grant bound to another server and leaves it in place', async () => {
  const h = makeHarness();
  await h.store.upsertUser(makeUser('sub-1'));
  const raw = 'mcp_rt_foreign';
  const record = {
    tokenHash: sha256Hex(raw),
    clientId: CLIENT_A.client_id,
    sub: 'sub-1',
    scopes: [DRIVE_SCOPE],
    familyId: 'family-foreign',
    createdAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    resource: FOREIGN,
  };
  await h.store.saveRefreshToken(record);
  await assert.rejects(() => h.provider.exchangeRefreshToken(CLIENT_A, raw), InvalidGrantError);
  assert.deepEqual(await h.store.getRefreshToken(record.tokenHash), record, 'not rotated or revoked');
});

test('verifyAccessToken refuses a token bound to another server; a token with no resource still works', async () => {
  const h = makeHarness();
  await h.store.upsertUser(makeUser('sub-1'));
  const base = {
    clientId: CLIENT_A.client_id,
    sub: 'sub-1',
    scopes: [DRIVE_SCOPE],
    expiresAt: Date.now() + 3600_000,
    familyId: 'family-1',
  };
  await h.store.saveAccessToken({ ...base, tokenHash: sha256Hex('mcp_at_foreign'), resource: FOREIGN });
  await assert.rejects(() => h.provider.verifyAccessToken('mcp_at_foreign'), InvalidTokenError);

  await h.store.saveAccessToken({ ...base, tokenHash: sha256Hex('mcp_at_unbound') });
  const info = await h.provider.verifyAccessToken('mcp_at_unbound');
  assert.equal(info.resource, undefined);
  assert.equal(info.extra?.sub, 'sub-1');
});
