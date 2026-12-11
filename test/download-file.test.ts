import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { downloadDriveFile } from '../src/download-file.js';

type MockDriveOptions = {
  mimeType: string;
  name: string;
  streamFactory?: () => Readable | ReadableStream<Uint8Array>;
};

function createMockDrive(options: MockDriveOptions) {
  const calls = {
    metadataGetCount: 0,
    mediaGetCount: 0,
    exportCount: 0,
    lastExportMime: undefined as string | undefined,
  };

  const drive = {
    files: {
      get: async (params: { alt?: string }) => {
        if (params.alt === 'media') {
          calls.mediaGetCount += 1;
          return { data: options.streamFactory ? options.streamFactory() : Readable.from(['payload']) };
        }

        calls.metadataGetCount += 1;
        return {
          data: {
            id: 'file-123',
            name: options.name,
            mimeType: options.mimeType,
            size: '7',
          },
        };
      },
      export: async (params: { mimeType?: string }) => {
        calls.exportCount += 1;
        calls.lastExportMime = params.mimeType;
        return { data: options.streamFactory ? options.streamFactory() : Readable.from(['payload']) };
      },
    },
  };

  return { drive, calls };
}

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'download-file-test-'));
}

function createFailingStream(message: string): Readable {
  let sent = false;
  return new Readable({
    read() {
      if (!sent) {
        sent = true;
        this.push('partial-data');
        this.destroy(new Error(message));
      }
    },
  });
}

test('rejects relative localPath before hitting Drive API', async () => {
  const { drive, calls } = createMockDrive({
    mimeType: 'text/plain',
    name: 'note.txt',
  });

  await assert.rejects(
    () => downloadDriveFile(drive, { fileId: 'file-123', localPath: 'relative/path.txt' }, () => {}, 'allowed'),
    /absolute path/
  );

  assert.equal(calls.metadataGetCount, 0);
});

test('sanitizes malicious Drive filename when localPath is a directory', async () => {
  const tempDir = createTempDir();
  try {
    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: '../../etc/passwd',
    });

    const result = await downloadDriveFile(
      drive,
      { fileId: 'file-123', localPath: tempDir },
      () => {},
      'allowed'
    );

    const expectedPath = join(tempDir, 'passwd');
    assert.equal(result.resolvedPath, expectedPath);
    assert.equal(readFileSync(expectedPath, 'utf8'), 'payload');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('uses extension-based export MIME for Workspace files', async () => {
  const tempDir = createTempDir();
  try {
    const outputPath = join(tempDir, 'sheet.csv');
    const { drive, calls } = createMockDrive({
      mimeType: 'application/vnd.google-apps.spreadsheet',
      name: 'Quarterly Plan',
    });

    const result = await downloadDriveFile(
      drive,
      { fileId: 'file-123', localPath: outputPath },
      () => {},
      'allowed'
    );

    assert.equal(calls.exportCount, 1);
    assert.equal(calls.mediaGetCount, 0);
    assert.equal(calls.lastExportMime, 'text/csv');
    assert.equal(result.exportMime, 'text/csv');
    assert.equal(readFileSync(outputPath, 'utf8'), 'payload');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('downloads a media response that is a web ReadableStream (gaxios 7 shape)', async () => {
  const tempDir = createTempDir();
  try {
    const outputPath = join(tempDir, 'web-stream.txt');
    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: 'web-stream.txt',
      streamFactory: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('web-payload'));
            controller.close();
          },
        }),
    });

    await downloadDriveFile(
      drive,
      { fileId: 'file-123', localPath: outputPath },
      () => {},
      'allowed'
    );

    assert.equal(readFileSync(outputPath, 'utf8'), 'web-payload');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('returns an error when overwrite is false and target file exists', async () => {
  const tempDir = createTempDir();
  try {
    const outputPath = join(tempDir, 'existing.txt');
    writeFileSync(outputPath, 'original-content', 'utf8');

    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: 'ignored.txt',
    });

    await assert.rejects(
      () =>
        downloadDriveFile(
          drive,
          { fileId: 'file-123', localPath: outputPath, overwrite: false },
          () => {},
          'allowed'
        ),
      /already exists/
    );

    assert.equal(readFileSync(outputPath, 'utf8'), 'original-content');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('preserves original file on failed overwrite and removes temporary partial file', async () => {
  const tempDir = createTempDir();
  try {
    const outputPath = join(tempDir, 'existing.txt');
    writeFileSync(outputPath, 'original-content', 'utf8');

    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: 'existing.txt',
      streamFactory: () => createFailingStream('network interrupted'),
    });

    await assert.rejects(
      () =>
        downloadDriveFile(
          drive,
          { fileId: 'file-123', localPath: outputPath, overwrite: true },
          () => {},
          'allowed'
        ),
      /network interrupted/
    );

    assert.equal(readFileSync(outputPath, 'utf8'), 'original-content');
    const leftoverTmpFiles = readdirSync(tempDir).filter(
      (name) => name.includes('.download-') && name.endsWith('.tmp')
    );
    assert.deepEqual(leftoverTmpFiles, []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('replaces existing file when overwrite is true and download succeeds', async () => {
  const tempDir = createTempDir();
  try {
    const outputPath = join(tempDir, 'existing.txt');
    writeFileSync(outputPath, 'old-content', 'utf8');

    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: 'existing.txt',
      streamFactory: () => Readable.from(['new-content']),
    });

    await downloadDriveFile(
      drive,
      { fileId: 'file-123', localPath: outputPath, overwrite: true },
      () => {},
      'allowed'
    );

    assert.equal(existsSync(outputPath), true);
    assert.equal(readFileSync(outputPath, 'utf8'), 'new-content');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The bytes land exactly at the named path: never through a symlink, never
// over an entry that appeared meanwhile, and never when host filesystem access
// is denied.
// ---------------------------------------------------------------------------

test('refuses when host filesystem access is denied, before any Drive call', async () => {
  const tempDir = createTempDir();
  try {
    const { drive, calls } = createMockDrive({ mimeType: 'text/plain', name: 'note.txt' });
    const target = join(tempDir, 'note.txt');

    await assert.rejects(
      () => downloadDriveFile(drive, { fileId: 'file-123', localPath: target }, () => {}, 'denied'),
      /not available here/
    );
    // A caller that passes no decision at all is denied too.
    await assert.rejects(
      () => downloadDriveFile(drive, { fileId: 'file-123', localPath: target }, () => {}, undefined as any),
      /not available here/
    );

    assert.equal(calls.metadataGetCount, 0);
    assert.equal(calls.mediaGetCount, 0);
    assert.equal(existsSync(target), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("normalizes a '..' segment in localPath and writes to the path it names", async () => {
  // downloadFile has no base directory to escape from: any absolute path is
  // accepted, so '..' is ordinary path syntax and resolves as it always has.
  const tempDir = createTempDir();
  try {
    const { drive } = createMockDrive({ mimeType: 'text/plain', name: 'note.txt' });

    const result = await downloadDriveFile(
      drive,
      { fileId: 'file-123', localPath: `${tempDir}/sub/../note.txt` },
      () => {},
      'allowed'
    );

    assert.equal(result.resolvedPath, join(tempDir, 'note.txt'));
    assert.equal(readFileSync(join(tempDir, 'note.txt'), 'utf8'), 'payload');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('does not overwrite or remove an entry that appears after the existence check', async () => {
  // streamFactory runs at the media request: after the existence check, before
  // the file is opened. The exclusive open must fail, and the cleanup must
  // leave alone a file this call did not create.
  const tempDir = createTempDir();
  try {
    const target = join(tempDir, 'note.txt');
    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: 'note.txt',
      streamFactory: () => {
        writeFileSync(target, 'theirs', 'utf8');
        return Readable.from(['payload']);
      },
    });

    await assert.rejects(
      () => downloadDriveFile(drive, { fileId: 'file-123', localPath: target }, () => {}, 'allowed'),
      /already exists/
    );

    assert.equal(readFileSync(target, 'utf8'), 'theirs');
    assert.deepEqual(readdirSync(tempDir), ['note.txt'], 'no temporary file is left behind');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('with overwrite, an entry that appears after the existence check is reported, not replaced', async () => {
  // The target did not exist at the check, so the download writes it directly
  // rather than through a temp file; the exclusive open still refuses.
  const tempDir = createTempDir();
  try {
    const target = join(tempDir, 'note.txt');
    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: 'note.txt',
      streamFactory: () => {
        writeFileSync(target, 'theirs', 'utf8');
        return Readable.from(['payload']);
      },
    });

    await assert.rejects(
      () => downloadDriveFile(drive, { fileId: 'file-123', localPath: target, overwrite: true }, () => {}, 'allowed'),
      /appeared at .* during the download; nothing was written/
    );

    assert.equal(readFileSync(target, 'utf8'), 'theirs');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('does not write through a dangling symlink at the target path', async () => {
  const tempDir = createTempDir();
  const outsideDir = createTempDir();
  try {
    const outsideTarget = join(outsideDir, 'planted.txt');
    const linkPath = join(tempDir, 'note.txt');
    symlinkSync(outsideTarget, linkPath);
    const { drive } = createMockDrive({ mimeType: 'text/plain', name: 'note.txt' });

    await assert.rejects(
      () => downloadDriveFile(drive, { fileId: 'file-123', localPath: linkPath }, () => {}, 'allowed'),
      /already exists/
    );

    assert.equal(existsSync(outsideTarget), false, 'nothing is created where the symlink points');
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true, 'the symlink is left as it was');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('does not write through a dangling symlink planted in a target directory', async () => {
  const tempDir = createTempDir();
  const outsideDir = createTempDir();
  try {
    const outsideTarget = join(outsideDir, 'planted.txt');
    symlinkSync(outsideTarget, join(tempDir, 'note.txt'));
    const { drive } = createMockDrive({ mimeType: 'text/plain', name: 'note.txt' });

    await assert.rejects(
      () => downloadDriveFile(drive, { fileId: 'file-123', localPath: tempDir }, () => {}, 'allowed'),
      /already exists/
    );

    assert.equal(existsSync(outsideTarget), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('overwrite replaces a symlink at the target, not the file it points to', async () => {
  const tempDir = createTempDir();
  const outsideDir = createTempDir();
  try {
    const outsideFile = join(outsideDir, 'precious.txt');
    writeFileSync(outsideFile, 'precious-content', 'utf8');
    const linkPath = join(tempDir, 'note.txt');
    symlinkSync(outsideFile, linkPath);
    const { drive } = createMockDrive({
      mimeType: 'text/plain',
      name: 'note.txt',
      streamFactory: () => Readable.from(['new-content']),
    });

    await downloadDriveFile(drive, { fileId: 'file-123', localPath: linkPath, overwrite: true }, () => {}, 'allowed');

    assert.equal(readFileSync(outsideFile, 'utf8'), 'precious-content', 'the symlink target is untouched');
    assert.equal(lstatSync(linkPath).isSymbolicLink(), false, 'the symlink was replaced by a regular file');
    assert.equal(readFileSync(linkPath, 'utf8'), 'new-content');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
