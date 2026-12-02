import assert from 'node:assert/strict';
import test from 'node:test';

import { describeGoogleError, isGoogleRefusal, googleErrorBody, googleHttpStatus } from '../src/utils/googleError.js';
import { TimeoutError } from '../src/utils/retry.js';
import { apiErrorFixture, gaxiosErrorFor } from './helpers/gaxios-error.js';

// The errors below are what googleapis really throws for recorded Google
// bodies (see helpers/gaxios-error.ts), so a gaxios bump that moves the body
// or the status breaks these tests rather than the error replies.

test('describeGoogleError: legacy body gives the HTTP status, errors[].reason and message', async () => {
  const err = await gaxiosErrorFor(403, apiErrorFixture('insufficient-permission.json'));
  assert.equal(describeGoogleError(err), 'HTTP 403 (insufficientPermissions): Insufficient Permission');
});

test('describeGoogleError: canonical status is included when Google sends it', async () => {
  const err = await gaxiosErrorFor(404, apiErrorFixture('not-found.json'));
  assert.equal(describeGoogleError(err), 'HTTP 404 NOT_FOUND (notFound): Requested entity was not found.');
});

test('describeGoogleError: ErrorInfo reason is used when errors[] is absent; message is capped at 200 chars', async () => {
  const err = await gaxiosErrorFor(403, apiErrorFixture('service-disabled-errorinfo.json'));
  const text = describeGoogleError(err);
  assert.ok(text.startsWith('HTTP 403 PERMISSION_DENIED (SERVICE_DISABLED): Google Slides API has not been used'), text);
  const message = text.slice(text.indexOf(': ') + 2);
  assert.equal(message.length, 200);
});

test('describeGoogleError: never includes the request token from a real gaxios error', async () => {
  const err = await gaxiosErrorFor(403, apiErrorFixture('insufficient-permission.json'));
  assert.ok(!describeGoogleError(err).includes('test-token-not-a-secret'));
});

test('describeGoogleError: a timeout gives its code and message', () => {
  const err = new TimeoutError(5, 'drive.files.create(googleSheet)');
  assert.equal(describeGoogleError(err), 'ETIMEDOUT: drive.files.create(googleSheet) timed out after 5ms');
});

test('describeGoogleError: only the first line of a multi-line message is kept', () => {
  assert.equal(describeGoogleError(new Error('first line\nsecond line')), 'first line');
});

test('describeGoogleError: a string body is parsed; a non-error value is stringified', () => {
  const err = Object.assign(new Error('ignored'), {
    response: { status: 400, data: JSON.stringify({ error: { message: 'Bad value', errors: [{ reason: 'invalid' }] } }) },
  });
  assert.equal(describeGoogleError(err), 'HTTP 400 (invalid): Bad value');
  assert.equal(describeGoogleError('plain failure'), 'plain failure');
  assert.equal(describeGoogleError(undefined), 'unknown error');
});

test('isGoogleRefusal: 4xx only; 5xx, timeouts and transport errors are not refusals', async () => {
  assert.equal(isGoogleRefusal(await gaxiosErrorFor(403, apiErrorFixture('insufficient-permission.json'))), true);
  assert.equal(isGoogleRefusal({ status: 429 }), true);
  assert.equal(isGoogleRefusal({ response: { status: 503 } }), false);
  assert.equal(isGoogleRefusal(new TimeoutError(5, 'op')), false);
  assert.equal(isGoogleRefusal(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), false);
});

test('googleErrorBody / googleHttpStatus read a real gaxios error', async () => {
  const err = await gaxiosErrorFor(404, apiErrorFixture('not-found.json'));
  assert.equal(googleHttpStatus(err), 404);
  assert.equal(googleErrorBody(err)?.status, 'NOT_FOUND');
  assert.equal(googleErrorBody(new Error('no body')), undefined);
});
