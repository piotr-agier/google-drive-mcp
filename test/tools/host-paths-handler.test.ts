import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pdfLib from 'pdf-lib';

import * as driveTools from '../../src/tools/drive.js';
import * as docsTools from '../../src/tools/docs.js';
import * as slidesTools from '../../src/tools/slides.js';
import type { ToolContext, ToolResult } from '../../src/types.js';
import { withScratchDir } from '../../src/utils/hostFiles.js';

const { PDFDocument } = pdfLib;

// ---------------------------------------------------------------------------
// The real domain handlers, driven with a mocked getDrive(): a context that
// does not allow host filesystem access (team mode's, or one that says nothing)
// can neither read a server file into Drive nor write a Drive file to the
// server's disk, whichever route reached the handler.
// ---------------------------------------------------------------------------

const WRITE_CALLS = new Set([
  'files.create', 'files.update', 'permissions.create', 'docs.batchUpdate', 'slides.batchUpdate',
]);

async function drain(body: unknown): Promise<Buffer | undefined> {
  if (!body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Buffer | string>) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function fakeCtx(hostFilesystem?: 'allowed' | 'denied') {
  const calls: string[] = [];
  const uploads: Array<{ name?: string; bytes?: Buffer }> = [];
  let counter = 0;
  const drive = {
    files: {
      create: async (p: any) => {
        calls.push('files.create');
        const bytes = await drain(p.media?.body);
        uploads.push({ name: p.requestBody?.name, bytes });
        counter += 1;
        return { data: { id: `new-${counter}`, name: p.requestBody?.name, size: String(bytes?.length ?? 0), mimeType: p.media?.mimeType, webViewLink: 'https://drive.example/view' } };
      },
      update: async () => { calls.push('files.update'); return { data: {} }; },
      get: async (p: any) => {
        calls.push(p.alt === 'media' ? 'files.get(media)' : 'files.get');
        return { data: { id: p.fileId, name: 'drive-file.txt', mimeType: 'text/plain', parents: ['root'], webContentLink: 'https://drive.example/content' } };
      },
      export: async () => { calls.push('files.export'); return { data: {} }; },
      delete: async () => { calls.push('files.delete'); return { data: {} }; },
    },
    permissions: { create: async () => { calls.push('permissions.create'); return { data: {} }; } },
  };
  const ctx = {
    authClient: {},
    google: {
      docs: () => ({ documents: { batchUpdate: async () => { calls.push('docs.batchUpdate'); return { data: {} }; } } }),
      slides: () => ({ presentations: { batchUpdate: async () => { calls.push('slides.batchUpdate'); return { data: {} }; } } }),
    },
    getDrive: () => drive,
    log: () => {},
    runtimeConfig: { apiTimeout: 120_000, retryMax: 0, retryBaseDelay: 1 },
    resolveFolderId: async () => 'root',
    ...(hostFilesystem ? { hostFilesystem } : {}),
  } as unknown as ToolContext;
  return { ctx, calls, uploads };
}

/** The refusal message, whether the handler threw or returned an error result. */
async function refusal(call: Promise<ToolResult | null>): Promise<string> {
  try {
    const result = await call;
    assert.equal(result?.isError, true, `expected a refusal, got ${JSON.stringify(result?.content)}`);
    return String(result!.content[0].text);
  } catch (err) {
    return (err as Error).message;
  }
}

function withSecretFile<T>(fn: (dir: string, secretPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'host-paths-handler-'));
  const secretPath = join(dir, 'team-store.json');
  writeFileSync(secretPath, '{"refreshToken":"secret"}');
  return fn(dir, secretPath).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const CASES: Array<{
  tool: string;
  handle: typeof driveTools.handleTool;
  args: (secretPath: string, dir: string) => Record<string, unknown>;
}> = [
  { tool: 'uploadFile', handle: driveTools.handleTool, args: (p) => ({ localPath: p }) },
  { tool: 'uploadPdfWithSplit', handle: driveTools.handleTool, args: (p) => ({ localPath: p }) },
  { tool: 'uploadPdfWithSplit (split)', handle: driveTools.handleTool, args: (p) => ({ localPath: p, split: true }) },
  { tool: 'insertLocalImage', handle: docsTools.handleTool, args: (p) => ({ documentId: 'doc-1', localImagePath: p, index: 1 }) },
  { tool: 'insertSlidesLocalImage', handle: slidesTools.handleTool, args: (p) => ({ presentationId: 'p-1', pageObjectId: 'slide-1', localImagePath: p }) },
  { tool: 'replaceSlideImage', handle: slidesTools.handleTool, args: (p) => ({ presentationId: 'p-1', imageObjectId: 'img-1', localImagePath: p }) },
  { tool: 'downloadFile', handle: driveTools.handleTool, args: (_p, dir) => ({ fileId: 'f-1', localPath: join(dir, 'written-by-download.txt') }) },
];

for (const access of ['denied', undefined] as const) {
  const label = access ?? 'unset';
  for (const { tool, handle, args } of CASES) {
    test(`${tool} cannot touch the server's disk when host filesystem access is ${label}`, async () => {
      await withSecretFile(async (dir, secretPath) => {
        const { ctx, calls, uploads } = fakeCtx(access);
        const toolName = tool.split(' ')[0];

        const message = await refusal(handle(toolName, args(secretPath, dir), ctx));

        assert.match(message, /not available here/);
        assert.deepEqual(calls.filter((c) => WRITE_CALLS.has(c)), [], 'no Drive or editor write was made');
        assert.deepEqual(uploads, [], 'nothing was uploaded');
        assert.ok(!calls.includes('files.get(media)') && !calls.includes('files.export'), 'nothing was downloaded');
        assert.equal(existsSync(join(dir, 'written-by-download.txt')), false, 'nothing was written to disk');
      });
    });
  }
}

test('a context that allows host filesystem access still uploads a local file (single-user)', async () => {
  await withSecretFile(async (_dir, secretPath) => {
    const { ctx, uploads } = fakeCtx('allowed');
    const result = await driveTools.handleTool('uploadFile', { localPath: secretPath }, ctx);

    assert.equal(result?.isError, false, JSON.stringify(result?.content));
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].name, 'team-store.json');
    assert.equal(uploads[0].bytes?.toString(), '{"refreshToken":"secret"}');
  });
});

test('uploadPdfWithSplit uploads each part from a scratch dir it then removes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-paths-split-'));
  const scratchBefore = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('gdrive-mcp-split-')));
  try {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 5; i++) pdf.addPage();
    const pdfPath = join(dir, 'source.pdf');
    writeFileSync(pdfPath, await pdf.save());

    const { ctx, uploads } = fakeCtx('allowed');
    const result = await driveTools.handleTool(
      'uploadPdfWithSplit',
      { localPath: pdfPath, split: true, maxPagesPerChunk: 2, namePrefix: 'invoice' },
      ctx,
    );

    assert.equal(result?.isError, false, JSON.stringify(result?.content));
    assert.deepEqual(uploads.map((u) => u.name), ['invoice-part-1.pdf', 'invoice-part-2.pdf', 'invoice-part-3.pdf']);
    const pageCounts = await Promise.all(
      uploads.map(async (u) => (await PDFDocument.load(u.bytes!)).getPageCount()),
    );
    assert.deepEqual(pageCounts, [2, 2, 1]);

    const leftover = readdirSync(tmpdir()).filter((n) => n.startsWith('gdrive-mcp-split-') && !scratchBefore.has(n));
    assert.deepEqual(leftover, [], 'the scratch dir is removed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withScratchDir accepts plain names only and cleans up when fn throws', async () => {
  const ours = () => readdirSync(tmpdir()).filter((n) => n.startsWith('host-paths-scratch-'));
  const before = new Set(ours());
  let created: string[] = [];
  await assert.rejects(
    withScratchDir('host-paths-scratch-', async (scratch) => {
      await scratch.write('ok.bin', new Uint8Array([1]));
      created = ours().filter((n) => !before.has(n));
      await assert.rejects(scratch.write('../escape.bin', new Uint8Array([1])), /Invalid scratch file name/);
      assert.throws(() => scratch.open('..'), /Invalid scratch file name/);
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(created.length, 1, 'the scratch dir existed during fn');
  assert.equal(existsSync(join(tmpdir(), created[0])), false, 'and is removed afterwards');
});
