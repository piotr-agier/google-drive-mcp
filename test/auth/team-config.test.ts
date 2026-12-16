import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { randomBytes } from 'node:crypto';

import { loadTeamConfig } from '../../src/auth/team/config.js';
import { clearAuthModeOverrides } from '../helpers/env.js';

// ---------------------------------------------------------------------------
// loadTeamConfig validation. env is passed explicitly, but the mode predicates
// it calls (isServiceAccountMode / isExternalTokenMode) read process.env
// directly, so the injected env alone does not make these hermetic: a
// mode-forcing variable in the shell makes loadTeamConfig throw on the
// team-mode incompatibility check before any of this is reached.
// ---------------------------------------------------------------------------

let overrides: { restore: () => void };
before(() => { overrides = clearAuthModeOverrides(); });
after(() => overrides.restore());

function makeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { MCP_TEAM_ISSUER_URL: 'https://drive-mcp.example.com', ...overrides };
}

test('a root issuer yields a host-root Google callback URI', () => {
  const config = loadTeamConfig({ transport: 'http', env: makeEnv() });
  assert.equal(
    config.googleRedirectUri,
    'https://drive-mcp.example.com/oauth/google/callback',
  );
});

test('MCP_HTTP_ALLOWED_HOSTS entries are lowercased for the case-sensitive SDK host check', () => {
  const config = loadTeamConfig({
    transport: 'http',
    env: makeEnv({ MCP_HTTP_ALLOWED_HOSTS: 'Extra.Example.COM, Another.Host' }),
  });
  // The SDK compares the Host header (always lowercased by URL parsing) against
  // this list case-sensitively, so mixed-case entries would never match.
  assert.ok(config.allowedHosts.includes('extra.example.com'));
  assert.ok(config.allowedHosts.includes('another.host'));
  assert.ok(config.allowedHosts.every((h) => h === h.toLowerCase()));
});

test('a path-bearing issuer URL is rejected at boot', () => {
  // new URL(callbackPath, issuer) would silently drop the base path, so the
  // derived redirect URI would not match what a reverse proxy forwards.
  assert.throws(
    () =>
      loadTeamConfig({
        transport: 'http',
        env: makeEnv({ MCP_TEAM_ISSUER_URL: 'https://example.com/mcp' }),
      }),
    /must not contain a path/,
  );
});

test('a query string or fragment on the issuer is still rejected', () => {
  assert.throws(
    () =>
      loadTeamConfig({
        transport: 'http',
        env: makeEnv({ MCP_TEAM_ISSUER_URL: 'https://example.com/?x=1' }),
      }),
    /query string or fragment/,
  );
});

// Either token variable enters external-token mode, and team mode refuses to
// run beside it. The refusal has to name the variable actually set, or a
// refresh-token-only deployment is told to unset something it never set.
test('team mode refuses beside a refresh token and names that variable', () => {
  const overrides = clearAuthModeOverrides({ GOOGLE_DRIVE_MCP_REFRESH_TOKEN: '1//refresh-only' });
  try {
    assert.throws(
      () => loadTeamConfig({ transport: 'http', env: makeEnv() }),
      (e: Error) => {
        assert.match(e.message, /incompatible with external-token mode/);
        assert.match(e.message, /Unset GOOGLE_DRIVE_MCP_REFRESH_TOKEN/);
        assert.doesNotMatch(
          e.message,
          /Unset GOOGLE_DRIVE_MCP_ACCESS_TOKEN/,
          'must not name a variable that is not set',
        );
        return true;
      },
    );
  } finally {
    overrides.restore();
  }
});

test('team mode names the access token when that is the one set', () => {
  const overrides = clearAuthModeOverrides({ GOOGLE_DRIVE_MCP_ACCESS_TOKEN: 'ya29.x' });
  try {
    assert.throws(
      () => loadTeamConfig({ transport: 'http', env: makeEnv() }),
      /Unset GOOGLE_DRIVE_MCP_ACCESS_TOKEN/,
    );
  } finally {
    overrides.restore();
  }
});

test('the store key is optional, and is read as base64, base64url or hex', () => {
  assert.equal(loadTeamConfig({ transport: 'http', env: makeEnv() }).storeKeys, undefined);

  const raw = randomBytes(32);
  const base64 = raw.toString('base64');
  const spellings = [base64, base64.replace('=', ''), raw.toString('base64url'), raw.toString('hex'), `${base64}\n`];
  for (const value of spellings) {
    const { storeKeys } = loadTeamConfig({
      transport: 'http',
      env: makeEnv({ MCP_TEAM_STORE_KEY: value }),
    });
    assert.deepEqual(storeKeys?.current.export(), raw);
    assert.equal(storeKeys?.previous, undefined);
  }
});

test('a malformed store key is refused by name, without echoing it', () => {
  const good = randomBytes(32).toString('base64');
  const bad = ['correct horse battery staple', randomBytes(16).toString('hex'), randomBytes(31).toString('base64'), `${good}AAAA`];
  for (const value of bad) {
    for (const name of ['MCP_TEAM_STORE_KEY', 'MCP_TEAM_STORE_PREVIOUS_KEY']) {
      assert.throws(
        () => loadTeamConfig({ transport: 'http', env: makeEnv({ MCP_TEAM_STORE_KEY: good, [name]: value }) }),
        (e: Error) => {
          assert.ok(e.message.startsWith(`Invalid ${name}:`), e.message);
          assert.ok(!e.message.includes(value), 'the value may be a real key with a typo');
          return true;
        },
      );
    }
  }
});

test('a blank store key is refused rather than leaving the store in cleartext', () => {
  for (const value of ['', '  ']) {
    assert.throws(
      () => loadTeamConfig({ transport: 'http', env: makeEnv({ MCP_TEAM_STORE_KEY: value }) }),
      /Invalid MCP_TEAM_STORE_KEY/,
    );
  }
});

test('a previous store key needs a current one; a blank previous key counts as none', () => {
  const key = randomBytes(32).toString('base64');
  assert.throws(
    () => loadTeamConfig({ transport: 'http', env: makeEnv({ MCP_TEAM_STORE_PREVIOUS_KEY: key }) }),
    /MCP_TEAM_STORE_PREVIOUS_KEY is set without MCP_TEAM_STORE_KEY/,
  );
  const { storeKeys } = loadTeamConfig({
    transport: 'http',
    env: makeEnv({ MCP_TEAM_STORE_KEY: key, MCP_TEAM_STORE_PREVIOUS_KEY: '' }),
  });
  assert.equal(storeKeys?.previous, undefined);
});
