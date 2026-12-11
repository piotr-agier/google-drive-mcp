// ---------------------------------------------------------------------------
// The only way tool code touches the server's filesystem.
//
// A path a caller names is read only through the helpers below, and each of
// them refuses unless the tool context grants host filesystem access. The
// context denies it in team mode and under --no-host-files, and a context that
// does not say 'allowed' is treated as denied, so a handler reached by any
// route fails closed.
// test/schema/host-paths.test.ts keeps every other tool module from importing
// `fs` directly.
//
// withScratchDir is the exception: its paths are chosen by the server, under
// the OS temp directory, and never come from a caller.
// ---------------------------------------------------------------------------

import { createReadStream, existsSync, statSync, type ReadStream } from 'fs';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import type { HostFilesystemAccess } from '../types.js';

export class HostFilesystemDeniedError extends Error {
  constructor() {
    super(
      "Paths on the server's filesystem are not available here: the server's disk is not " +
        'your computer. Send the content in the request instead.',
    );
    this.name = 'HostFilesystemDeniedError';
  }
}

/** Anything that carries the access decision; a ToolContext does. */
export interface HostFilesystemGate {
  hostFilesystem?: HostFilesystemAccess;
}

/** Throws unless access is explicitly 'allowed'. A missing value is denied. */
export function assertHostFilesystem(access: HostFilesystemAccess | undefined): void {
  if (access !== 'allowed') throw new HostFilesystemDeniedError();
}

export function hostFileExists(gate: HostFilesystemGate, path: string): boolean {
  assertHostFilesystem(gate.hostFilesystem);
  return existsSync(path);
}

export function hostFileSize(gate: HostFilesystemGate, path: string): number {
  assertHostFilesystem(gate.hostFilesystem);
  return statSync(path).size;
}

export function openHostFile(gate: HostFilesystemGate, path: string): ReadStream {
  assertHostFilesystem(gate.hostFilesystem);
  return createReadStream(path);
}

export async function readHostFile(gate: HostFilesystemGate, path: string): Promise<Buffer> {
  assertHostFilesystem(gate.hostFilesystem);
  return readFile(path);
}

/** A server-owned temp directory; files in it are addressed by name only. */
export interface ScratchDir {
  write(name: string, bytes: Uint8Array): Promise<void>;
  open(name: string): ReadStream;
}

/**
 * Runs fn with a fresh directory under the OS temp directory and removes it
 * afterwards, whether fn succeeds or throws.
 */
export async function withScratchDir<T>(prefix: string, fn: (dir: ScratchDir) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const pathOf = (name: string): string => {
    if (basename(name) !== name || name === '.' || name === '..') {
      throw new Error(`Invalid scratch file name: ${name}`);
    }
    return join(dir, name);
  };
  try {
    return await fn({
      write: async (name, bytes) => writeFile(pathOf(name), bytes),
      open: (name) => createReadStream(pathOf(name)),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
