import assert from 'node:assert/strict';
import test from 'node:test';

import { loadRuntimeConfig } from '../src/utils/cliArgs.js';

// ---------------------------------------------------------------------------
// Helper — save & restore GOOGLE_DRIVE_MCP_DISABLE_RESOURCES around each test
// ---------------------------------------------------------------------------
const VAR = 'GOOGLE_DRIVE_MCP_DISABLE_RESOURCES';

function withVar(value: string | undefined, fn: () => void) {
  return () => {
    const saved = process.env[VAR];
    if (value === undefined) delete process.env[VAR];
    else process.env[VAR] = value;
    try {
      fn();
    } finally {
      if (saved === undefined) delete process.env[VAR];
      else process.env[VAR] = saved;
    }
  };
}

// ---------------------------------------------------------------------------
// disableResources — default
// ---------------------------------------------------------------------------
test('disableResources defaults to false when unset and no flag', withVar(undefined, () => {
  assert.equal(loadRuntimeConfig([]).disableResources, false);
}));

// ---------------------------------------------------------------------------
// disableResources — env var truthy values
// ---------------------------------------------------------------------------
for (const v of ['1', 'true', 'yes', 'on', 'TRUE', '  Yes  ', ' ON ']) {
  test(`disableResources is true for env value ${JSON.stringify(v)}`, withVar(v, () => {
    assert.equal(loadRuntimeConfig([]).disableResources, true);
  }));
}

// ---------------------------------------------------------------------------
// disableResources — env var falsy values
// ---------------------------------------------------------------------------
for (const v of ['0', 'false', 'no', 'off', 'FALSE', 'Off', ' No ']) {
  test(`disableResources is false for env value ${JSON.stringify(v)}`, withVar(v, () => {
    assert.equal(loadRuntimeConfig([]).disableResources, false);
  }));
}

// ---------------------------------------------------------------------------
// disableResources — unrecognized env value falls back to the default (false)
// ---------------------------------------------------------------------------
test('disableResources falls back to default for unrecognized env value', withVar('maybe', () => {
  assert.equal(loadRuntimeConfig([]).disableResources, false);
}));

// enable/disable are intentionally NOT accepted: on a negated env var they form
// a double negative. They must behave like any other unrecognized value.
for (const v of ['enable', 'enabled', 'disable', 'disabled']) {
  test(`disableResources ignores non-alias env value ${JSON.stringify(v)} (falls back to default)`, withVar(v, () => {
    assert.equal(loadRuntimeConfig([]).disableResources, false);
  }));
}

// ---------------------------------------------------------------------------
// disableResources — --no-resources CLI flag
// ---------------------------------------------------------------------------
test('--no-resources flag sets disableResources true', withVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--no-resources']).disableResources, true);
}));

test('--no-resources flag overrides a falsy env value', withVar('0', () => {
  assert.equal(loadRuntimeConfig(['--no-resources']).disableResources, true);
}));

// ---------------------------------------------------------------------------
// disableResources — --no-resources=<bool> value form
// ---------------------------------------------------------------------------
test('--no-resources=true sets disableResources true', withVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--no-resources=true']).disableResources, true);
}));

test('--no-resources=false re-enables, overriding a truthy env value', withVar('1', () => {
  assert.equal(loadRuntimeConfig(['--no-resources=false']).disableResources, false);
}));

test('--no-resources=off re-enables resources', withVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--no-resources=off']).disableResources, false);
}));

test('--no-resources=<garbage> falls back to the bare-flag intent (disable)', withVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--no-resources=maybe']).disableResources, true);
}));

test('--no-resources= (empty value) disables (bare-flag intent)', withVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--no-resources=']).disableResources, true);
}));

// enable/disable are not aliases, so --no-resources=disabled is garbage and
// follows the bare-flag intent (disable) — no double-negative trap.
test('--no-resources=disabled is treated as garbage and disables', withVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--no-resources=disabled']).disableResources, true);
}));

// ---------------------------------------------------------------------------
// Sanity — other runtime config defaults are unaffected
// ---------------------------------------------------------------------------
test('unrelated runtime config defaults are preserved', withVar(undefined, () => {
  const cfg = loadRuntimeConfig([]);
  assert.equal(cfg.apiTimeout, 120_000);
  assert.equal(cfg.tokenRefreshTimeout, 15_000);
  assert.equal(cfg.retryMax, 3);
  assert.equal(cfg.retryBaseDelay, 1_000);
}));

// ---------------------------------------------------------------------------
// tokenRefreshTimeout (#169) — env fallback, flag override, 0 = disabled
// ---------------------------------------------------------------------------
const REFRESH_VAR = 'GOOGLE_DRIVE_MCP_TOKEN_REFRESH_TIMEOUT';

function withRefreshVar(value: string | undefined, fn: () => void) {
  return () => {
    const saved = process.env[REFRESH_VAR];
    if (value === undefined) delete process.env[REFRESH_VAR];
    else process.env[REFRESH_VAR] = value;
    try {
      fn();
    } finally {
      if (saved === undefined) delete process.env[REFRESH_VAR];
      else process.env[REFRESH_VAR] = saved;
    }
  };
}

test('tokenRefreshTimeout is read from the env var', withRefreshVar('4000', () => {
  assert.equal(loadRuntimeConfig([]).tokenRefreshTimeout, 4_000);
}));

test('--token-refresh-timeout sets tokenRefreshTimeout', withRefreshVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--token-refresh-timeout=2500']).tokenRefreshTimeout, 2_500);
}));

test('--token-refresh-timeout overrides the env var', withRefreshVar('4000', () => {
  assert.equal(loadRuntimeConfig(['--token-refresh-timeout=2500']).tokenRefreshTimeout, 2_500);
}));

test('--token-refresh-timeout=0 disables the refresh timeout', withRefreshVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--token-refresh-timeout=0']).tokenRefreshTimeout, 0);
}));

test('garbage tokenRefreshTimeout values fall back to the default', withRefreshVar('soon', () => {
  assert.equal(loadRuntimeConfig(['--token-refresh-timeout=-5']).tokenRefreshTimeout, 15_000);
}));

test('--token-refresh-timeout leaves --api-timeout alone', withRefreshVar(undefined, () => {
  const cfg = loadRuntimeConfig(['--token-refresh-timeout=2500']);
  assert.equal(cfg.apiTimeout, 120_000);
}));

// ---------------------------------------------------------------------------
// maxBodyBytes
// ---------------------------------------------------------------------------

const BODY_VAR = 'GOOGLE_DRIVE_MCP_MAX_BODY_BYTES';

function withBodyVar(value: string | undefined, fn: () => void) {
  return () => {
    const saved = process.env[BODY_VAR];
    if (value === undefined) delete process.env[BODY_VAR];
    else process.env[BODY_VAR] = value;
    try {
      fn();
    } finally {
      if (saved === undefined) delete process.env[BODY_VAR];
      else process.env[BODY_VAR] = saved;
    }
  };
}

test('maxBodyBytes is read from the env var', withBodyVar('1048576', () => {
  assert.equal(loadRuntimeConfig([]).maxBodyBytes, 1_048_576);
}));

test('--max-body-bytes sets maxBodyBytes', withBodyVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--max-body-bytes=2097152']).maxBodyBytes, 2_097_152);
}));

test('--max-body-bytes overrides the env var', withBodyVar('1048576', () => {
  assert.equal(loadRuntimeConfig(['--max-body-bytes=2097152']).maxBodyBytes, 2_097_152);
}));

test('a garbage maxBodyBytes falls back to the default', withBodyVar('plenty', () => {
  assert.equal(loadRuntimeConfig([]).maxBodyBytes, 4 * 1024 * 1024);
}));

// 0 means "off" for retryMax and apiTimeout, but express.json({ limit: 0 })
// rejects every POST with 413 — including `{}`. There is no "off" to express
// here, so anything below 1 falls back to the default rather than bricking the
// transport.
test('maxBodyBytes of 0 falls back to the default rather than rejecting everything',
  withBodyVar('0', () => {
    assert.equal(loadRuntimeConfig([]).maxBodyBytes, 4 * 1024 * 1024);
  }));

test('--max-body-bytes=0 falls back to the default too', withBodyVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--max-body-bytes=0']).maxBodyBytes, 4 * 1024 * 1024);
}));

test('--max-body-bytes leaves --api-timeout alone', withBodyVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--max-body-bytes=2097152']).apiTimeout, 120_000);
}));

// ---------------------------------------------------------------------------
// disableHostFiles: GOOGLE_DRIVE_MCP_DISABLE_HOST_FILES / --no-host-files
// ---------------------------------------------------------------------------
const HOST_FILES_VAR = 'GOOGLE_DRIVE_MCP_DISABLE_HOST_FILES';

function withHostFilesVar(value: string | undefined, fn: () => void) {
  return () => {
    const saved = process.env[HOST_FILES_VAR];
    if (value === undefined) delete process.env[HOST_FILES_VAR];
    else process.env[HOST_FILES_VAR] = value;
    try {
      fn();
    } finally {
      if (saved === undefined) delete process.env[HOST_FILES_VAR];
      else process.env[HOST_FILES_VAR] = saved;
    }
  };
}

test('disableHostFiles defaults to false: a personal install keeps its local paths', withHostFilesVar(undefined, () => {
  assert.equal(loadRuntimeConfig([]).disableHostFiles, false);
}));

for (const v of ['1', 'true', 'yes', 'on', ' TRUE ']) {
  test(`disableHostFiles is true for env value ${JSON.stringify(v)}`, withHostFilesVar(v, () => {
    assert.equal(loadRuntimeConfig([]).disableHostFiles, true);
  }));
}

for (const v of ['0', 'false', 'no', 'off', '']) {
  test(`disableHostFiles is false for env value ${JSON.stringify(v)}`, withHostFilesVar(v, () => {
    assert.equal(loadRuntimeConfig([]).disableHostFiles, false);
  }));
}

test('--no-host-files sets disableHostFiles true, over a falsy env value too', withHostFilesVar('0', () => {
  assert.equal(loadRuntimeConfig(['--no-host-files']).disableHostFiles, true);
}));

test('--no-host-files=false re-enables, overriding a truthy env value', withHostFilesVar('1', () => {
  assert.equal(loadRuntimeConfig(['--no-host-files=false']).disableHostFiles, false);
}));

// The safe side for this flag: a mistyped value must not leave host files on.
test('--no-host-files=<garbage> keeps host files disabled', withHostFilesVar(undefined, () => {
  assert.equal(loadRuntimeConfig(['--no-host-files=maybe']).disableHostFiles, true);
  assert.equal(loadRuntimeConfig(['--no-host-files=']).disableHostFiles, true);
}));

test('--no-host-files and --no-resources are independent', withHostFilesVar(undefined, () => {
  const cfg = loadRuntimeConfig(['--no-host-files']);
  assert.equal(cfg.disableHostFiles, true);
  assert.equal(cfg.disableResources, false);
}));
