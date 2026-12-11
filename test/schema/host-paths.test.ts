import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

import * as driveTools from '../../src/tools/drive.js';
import * as docsTools from '../../src/tools/docs.js';
import * as sheetsTools from '../../src/tools/sheets.js';
import * as slidesTools from '../../src/tools/slides.js';
import * as calendarTools from '../../src/tools/calendar.js';
import { HOST_PATH_TOOLS, teamModeRefusal, teamModeToolDefinition } from '../../src/tools/hostPaths.js';
import type { ToolDefinition } from '../../src/types.js';

// ---------------------------------------------------------------------------
// Server-filesystem paths are refused in team mode (src/tools/hostPaths.ts).
// These tests keep that list complete: a new tool that takes a path, or reads
// the disk without going through src/utils/hostFiles.ts, fails here instead of
// shipping unguarded.
// ---------------------------------------------------------------------------

type Schema = { properties?: Record<string, { description?: string }>; required?: string[] };

const definitions: ToolDefinition[] = [driveTools, docsTools, sheetsTools, slidesTools, calendarTools]
  .flatMap((m) => m.toolDefinitions);
const byName = new Map(definitions.map((d) => [d.name, d]));
const schemaOf = (def: ToolDefinition) => def.inputSchema as Schema;

test('every registry entry names a registered tool and arguments it has', () => {
  for (const [tool, policy] of Object.entries(HOST_PATH_TOOLS)) {
    const def = byName.get(tool);
    assert.ok(def, `HOST_PATH_TOOLS names an unregistered tool: ${tool}`);
    assert.ok(policy.args.length > 0, `${tool}: no arguments listed`);
    for (const arg of policy.args) {
      assert.ok(schemaOf(def).properties?.[arg], `${tool}: inputSchema has no "${arg}"`);
    }
  }
});

test("a hidden tool's path is required, a trimmed tool's path is optional", () => {
  // 'hide-tool' is for tools that can do nothing without the path; 'hide-args'
  // is for tools that stay callable once the path is gone. The schema's
  // `required` list must agree, or the classification is wrong.
  for (const [tool, policy] of Object.entries(HOST_PATH_TOOLS)) {
    const required = schemaOf(byName.get(tool)!).required ?? [];
    for (const arg of policy.args) {
      if (policy.teamMode === 'hide-tool') {
        assert.ok(required.includes(arg), `${tool} is hidden in team mode, so "${arg}" should be required`);
      } else {
        assert.ok(!required.includes(arg), `${tool} keeps working in team mode, so "${arg}" must be optional`);
      }
    }
  }
});

// A property whose name mentions a path, or whose description talks about an
// absolute or local path, is presumed to name a file on the server. List a
// property here only after checking it does not (e.g. a Drive folder path).
const NOT_HOST_PATHS = new Set<string>([]);

test('every path-like tool argument is in HOST_PATH_TOOLS', () => {
  const unclassified: string[] = [];
  for (const def of definitions) {
    for (const [prop, spec] of Object.entries(schemaOf(def).properties ?? {})) {
      const looksLikeHostPath =
        /path/i.test(prop) || /\b(absolute|local)\b[^.;]*\bpath\b/i.test(spec?.description ?? '');
      if (!looksLikeHostPath) continue;
      const key = `${def.name}.${prop}`;
      if (NOT_HOST_PATHS.has(key)) continue;
      if (!HOST_PATH_TOOLS[def.name]?.args.includes(prop)) unclassified.push(key);
    }
  }
  assert.deepEqual(
    unclassified,
    [],
    'Add these to HOST_PATH_TOOLS (src/tools/hostPaths.ts), or to NOT_HOST_PATHS here if they are not server paths',
  );
});

test('the registry covers exactly the six known server-path tools', () => {
  // Spelled out independently of the registry, so a removal shows up in review.
  assert.deepEqual(
    Object.entries(HOST_PATH_TOOLS)
      .map(([tool, p]) => `${tool}:${p.args.join(',')}:${p.teamMode}`)
      .sort(),
    [
      'downloadFile:localPath:hide-tool',
      'insertLocalImage:localImagePath:hide-tool',
      'insertSlidesLocalImage:localImagePath:hide-tool',
      'replaceSlideImage:localImagePath:hide-args',
      'uploadFile:localPath:hide-args',
      'uploadPdfWithSplit:localPath:hide-tool',
    ],
  );
});

test('teamModeToolDefinition hides or trims exactly the registered tools', () => {
  for (const def of definitions) {
    const policy = HOST_PATH_TOOLS[def.name];
    const teamDef = teamModeToolDefinition(def);
    if (!policy) {
      assert.equal(teamDef, def, `${def.name} must be advertised unchanged`);
      continue;
    }
    if (policy.teamMode === 'hide-tool') {
      assert.equal(teamDef, null, `${def.name} must be hidden in team mode`);
      continue;
    }
    assert.ok(teamDef);
    const before = schemaOf(def);
    const after = schemaOf(teamDef);
    for (const arg of policy.args) {
      assert.equal(after.properties?.[arg], undefined, `${def.name}.${arg} must be stripped`);
      assert.ok(!(after.required ?? []).includes(arg));
    }
    assert.deepEqual(
      Object.keys(after.properties ?? {}),
      Object.keys(before.properties ?? {}).filter((p) => !policy.args.includes(p)),
      `${def.name}: only the path arguments are removed`,
    );
    assert.ok(before.properties?.[policy.args[0]], 'the shared definition itself is not mutated');
  }
});

test('teamModeRefusal refuses hidden tools always and trimmed tools only when the path is sent', () => {
  assert.equal(teamModeRefusal('search', { localPath: '/etc/passwd' }), null, 'unregistered tools pass');

  for (const [tool, policy] of Object.entries(HOST_PATH_TOOLS)) {
    const withPath = teamModeRefusal(tool, { [policy.args[0]]: '/srv/secret' });
    assert.ok(withPath, `${tool} with a path must be refused`);
    assert.match(withPath, /not available in team mode/);
    assert.ok(withPath.endsWith(policy.alternative), `${tool}: the refusal ends with the alternative`);

    const withoutPath = teamModeRefusal(tool, {});
    if (policy.teamMode === 'hide-tool') {
      assert.ok(withoutPath, `${tool} is refused even without a path`);
    } else {
      assert.equal(withoutPath, null, `${tool} without a path must go through`);
    }
  }

  // Any value counts as "sent", including an empty string or null.
  assert.ok(teamModeRefusal('uploadFile', { localPath: '' }));
  assert.ok(teamModeRefusal('uploadFile', { localPath: null }));
});

// ---------------------------------------------------------------------------
// Tool code reaches the disk only through src/utils/hostFiles.ts (gated by
// ctx.hostFilesystem) and src/download-file.ts (gated by its access argument).
// ---------------------------------------------------------------------------

const FS_ALLOWED = new Set(['src/utils/hostFiles.ts', 'src/download-file.ts']);
const FS_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:node:)?fs(?:\/promises)?['"]/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|js)$/.test(entry) ? [full] : [];
  });
}

test('only the gated modules import fs among the tool and utility sources', () => {
  const root = process.cwd();
  const files = [
    ...sourceFiles(resolve(root, 'src/tools')),
    ...sourceFiles(resolve(root, 'src/utils')),
    resolve(root, 'src/utils.ts'),
    resolve(root, 'src/download-file.ts'),
  ];
  assert.ok(files.length > 10, 'the scan found the sources');

  const offenders = files
    .map((file) => relative(root, file).split('\\').join('/'))
    .filter((rel) => !FS_ALLOWED.has(rel) && FS_IMPORT.test(readFileSync(resolve(root, rel), 'utf8')));
  assert.deepEqual(
    offenders,
    [],
    'Read and write caller-named paths through src/utils/hostFiles.ts instead of importing fs',
  );

  for (const allowed of FS_ALLOWED) {
    assert.match(readFileSync(resolve(root, allowed), 'utf8'), FS_IMPORT, `${allowed} is expected to import fs`);
  }
});
