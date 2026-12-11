/**
 * Asserts the actual server wiring honours --no-host-files, not just that
 * loadRuntimeConfig() parses it (covered in cli-args-config.test.ts).
 *
 * A hosted single-identity deployment (service account or external token
 * behind a proxy) has remote callers, like team mode, but nothing in its
 * configuration says so: the operator does, with this switch. With it set the
 * server must list and accept what team mode does, and with it unset a
 * personal install must keep every local-path input. These tests build a real
 * Server via the injectable createMcpServer(config) and drive it with a real
 * MCP Client over InMemoryTransport.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { google } from 'googleapis';
import { createAllMocks, type AllMocks } from '../helpers/mock-google-apis.js';
import { HOST_PATH_TOOLS } from '../../src/tools/hostPaths.js';
import { RUNTIME_DEFAULTS } from '../../src/utils/cliArgs.js';

const HIDDEN_TOOLS = Object.entries(HOST_PATH_TOOLS)
  .filter(([, policy]) => policy.whenDenied === 'hide-tool')
  .map(([tool]) => tool);

let serverModule: any;
let mocks: AllMocks;

async function connectClient(disableHostFiles: boolean): Promise<Client> {
  const server = serverModule.createMcpServer({ ...RUNTIME_DEFAULTS, disableHostFiles });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'host-files-test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: String((result.content as any[])[0]?.text ?? '') };
}

describe('--no-host-files (server wiring)', () => {
  let dir: string;
  let secret: string;

  before(async () => {
    mocks = createAllMocks();
    (google as any).drive = mocks.google.drive;
    (google as any).docs = mocks.google.docs;
    (google as any).sheets = mocks.google.sheets;
    (google as any).slides = mocks.google.slides;
    (google as any).calendar = mocks.google.calendar;

    serverModule = await import('../../src/index.js');
    serverModule._setAuthClientForTesting({ request: async () => ({ data: {} }) });

    dir = mkdtempSync(join(tmpdir(), 'host-files-gating-'));
    secret = join(dir, 'service-account.json');
    writeFileSync(secret, '{"private_key":"secret"}');
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mocks.drive.tracker.reset();
  });

  it('lists the path-only tools hidden and the rest without their path argument', async () => {
    const client = await connectClient(true);
    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      for (const name of HIDDEN_TOOLS) {
        assert.equal(byName.get(name), undefined, `${name} must be hidden`);
      }

      const upload = byName.get('uploadFile');
      assert.ok(upload, 'uploadFile stays available');
      const uploadProps = upload.inputSchema.properties as Record<string, unknown>;
      assert.equal(uploadProps.localPath, undefined, 'without localPath');
      assert.ok(uploadProps.contentBase64, 'with contentBase64');
      assert.ok((upload.inputSchema.required as string[]).includes('contentBase64'), 'which is now required');
      // The single-identity surface is otherwise intact: `account` is still offered.
      assert.ok(uploadProps.account, 'the account parameter is still injected');

      const replace = byName.get('replaceSlideImage');
      assert.ok(replace, 'replaceSlideImage stays available');
      const replaceProps = replace.inputSchema.properties as Record<string, unknown>;
      assert.equal(replaceProps.localImagePath, undefined, 'without localImagePath');
      assert.ok((replace.inputSchema.required as string[]).includes('imageUrl'), 'and imageUrl required');

      // Nothing advertised points at an argument or tool that is not there.
      for (const tool of [upload, replace]) {
        const texts = [
          tool.description ?? '',
          ...Object.values(tool.inputSchema.properties as Record<string, { description?: string }>).map(
            (p) => p.description ?? '',
          ),
        ];
        for (const text of texts) {
          assert.doesNotMatch(text, /\blocal(Image)?Path\b/, `${tool.name}: "${text}"`);
        }
      }
    } finally {
      await client.close();
    }
  });

  it('refuses every server path before reading the disk or calling Drive', async () => {
    const client = await connectClient(true);
    try {
      const downloadTarget = join(dir, 'written-by-download.txt');
      const calls: Array<[string, Record<string, unknown>, RegExp]> = [
        ['uploadFile', { localPath: secret }, /localPath is not available on this server.*--no-host-files.*contentBase64/s],
        ['replaceSlideImage', { presentationId: 'p', imageObjectId: 'i', localImagePath: secret }, /localImagePath is not available on this server.*imageUrl/s],
        ['insertLocalImage', { documentId: 'd', localImagePath: secret, index: 1 }, /insertLocalImage is not available on this server.*insertImageFromUrl/s],
        ['insertSlidesLocalImage', { presentationId: 'p', pageObjectId: 's', localImagePath: secret }, /insertSlidesImageFromUrl/],
        ['uploadPdfWithSplit', { localPath: secret }, /uploadPdfWithSplit is not available on this server/],
        ['downloadFile', { fileId: 'file-1', localPath: downloadTarget, overwrite: true }, /downloadFile is not available on this server/],
        // The `account` argument does not route around the refusal.
        ['uploadFile', { localPath: secret, account: 'default' }, /localPath is not available on this server/],
        // A path that does not exist gets the same answer: no existence oracle.
        ['uploadFile', { localPath: join(dir, 'missing.json') }, /localPath is not available on this server/],
      ];
      for (const [name, args, expected] of calls) {
        const res = await call(client, name, args);
        assert.equal(res.isError, true, `${name} must be refused`);
        assert.match(res.text, expected);
        assert.ok(!res.text.includes(dir), `${name}: the refusal does not echo the path`);
      }

      for (const method of ['files.create', 'files.get', 'files.update', 'files.export', 'files.list', 'permissions.create']) {
        assert.equal(mocks.drive.tracker.getCalls(method).length, 0, `no Drive ${method} call`);
      }
      assert.equal(existsSync(downloadTarget), false, 'nothing was written to the server disk');
    } finally {
      await client.close();
    }
  });

  it('still uploads content sent in the request, and asks for it by its own name', async () => {
    const client = await connectClient(true);
    try {
      const uploaded = await call(client, 'uploadFile', {
        contentBase64: Buffer.from('hello hosted').toString('base64'),
        name: 'hello.txt',
      });
      assert.equal(uploaded.isError, false, uploaded.text);
      const creates = mocks.drive.tracker.getCalls('files.create');
      assert.equal(creates.length, 1);
      assert.equal(creates[0].args[0].requestBody.name, 'hello.txt');

      // With no content source at all, the error names what this server offers.
      const noSource = await call(client, 'uploadFile', { name: 'empty.txt' });
      assert.equal(noSource.isError, true);
      assert.equal(noSource.text, 'Error: Provide contentBase64');

      const noImage = await call(client, 'replaceSlideImage', { presentationId: 'p', imageObjectId: 'i' });
      assert.equal(noImage.isError, true);
      assert.equal(noImage.text, 'Error: Provide imageUrl');
    } finally {
      await client.close();
    }
  });

  it('leaves a personal install untouched when the switch is off', async () => {
    const client = await connectClient(false);
    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const name of HIDDEN_TOOLS) {
        assert.ok(byName.get(name), `${name} stays listed`);
      }
      const upload = byName.get('uploadFile')!;
      assert.ok((upload.inputSchema.properties as Record<string, unknown>).localPath, 'uploadFile keeps localPath');
      assert.ok(!(upload.inputSchema.required as string[]).includes('contentBase64'), 'contentBase64 stays optional');

      const uploaded = await call(client, 'uploadFile', { localPath: secret });
      assert.equal(uploaded.isError, false, uploaded.text);
      const creates = mocks.drive.tracker.getCalls('files.create');
      assert.equal(creates.length, 1);
      assert.equal(creates[0].args[0].requestBody.name, 'service-account.json');

      const noSource = await call(client, 'uploadFile', { name: 'empty.txt' });
      assert.equal(noSource.text, 'Error: Provide exactly one of localPath or contentBase64');
      const noImage = await call(client, 'replaceSlideImage', { presentationId: 'p', imageObjectId: 'i' });
      assert.equal(noImage.text, 'Error: Provide exactly one of imageUrl or localImagePath');
    } finally {
      await client.close();
    }
  });
});
