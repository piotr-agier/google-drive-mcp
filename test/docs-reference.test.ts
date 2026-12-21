import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { TOOL_META } from '../src/tools/toolMeta.js';
import { toolDefinitions as calendarTools } from '../src/tools/calendar.js';
import { toolDefinitions as docsTools } from '../src/tools/docs.js';
import { toolDefinitions as driveTools } from '../src/tools/drive.js';
import { toolDefinitions as sheetsTools } from '../src/tools/sheets.js';
import { toolDefinitions as slidesTools } from '../src/tools/slides.js';

const repositoryRoot = process.cwd();

function markdownFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(absolute);
    return entry.isFile() && entry.name.endsWith('.md') ? [absolute] : [];
  });
}

function withoutFencedCode(markdown: string): string {
  let insideFence = false;
  return markdown
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        insideFence = !insideFence;
        return '';
      }
      return insideFence ? '' : line;
    })
    .join('\n');
}

function githubHeadingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const occurrences = new Map<string, number>();

  // Fenced blocks are dropped first so that shell comments such as `# Check ports`
  // are not collected as headings.
  for (const line of withoutFencedCode(markdown).split(/\r?\n/)) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;

    const base = match[2]
      .trim()
      .toLowerCase()
      .replace(/<[^>]*>/g, '')
      // GitHub drops these formatting markers but keeps `_`, so headings naming an
      // identifier (`manage_accounts`, `MCP_TESTING`) must keep their underscores.
      .replace(/[`*~]/g, '')
      .replace(/[^\p{L}\p{N}\-_ ]/gu, '')
      .replace(/\s+/g, '-');
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    anchors.add(occurrence === 0 ? base : `${base}-${occurrence}`);
  }

  return anchors;
}

function markdownWithoutCode(markdown: string): string {
  return withoutFencedCode(markdown).replace(/`[^`\n]*`/g, '');
}

// fs.existsSync is case-insensitive on the macOS and Windows filesystems this is
// developed on, while GitHub and Linux CI are case-sensitive. Compare every segment
// against the real directory entry so a miscased link fails here rather than in a
// reader's browser.
function existsWithExactCase(absolute: string): boolean {
  if (!fs.existsSync(absolute)) return false;

  let current = path.resolve(absolute);
  while (current !== repositoryRoot && current !== path.dirname(current)) {
    const parent = path.dirname(current);
    if (!fs.readdirSync(parent).includes(path.basename(current))) return false;
    current = parent;
  }

  return true;
}

describe('Documentation reference', () => {
  const files = [
    path.join(repositoryRoot, 'README.md'),
    path.join(repositoryRoot, 'SECURITY.md'),
    path.join(repositoryRoot, 'CHANGELOG.md'),
    path.join(repositoryRoot, 'ROADMAP.md'),
    ...markdownFiles(path.join(repositoryRoot, 'docs')),
  ];

  it('has no broken relative Markdown links or heading fragments', () => {
    const failures: string[] = [];

    for (const source of files) {
      const markdown = markdownWithoutCode(fs.readFileSync(source, 'utf8'));
      const links = markdown.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+[^)]*)?\)/g);

      for (const link of links) {
        const destination = link[1];
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(destination)) continue;

        const [rawTarget, rawFragment] = destination.split('#', 2);
        const target = rawTarget
          ? path.resolve(path.dirname(source), decodeURIComponent(rawTarget))
          : source;

        if (!existsWithExactCase(target)) {
          failures.push(`${path.relative(repositoryRoot, source)} -> missing ${rawTarget}`);
          continue;
        }

        if (rawFragment && fs.statSync(target).isFile()) {
          const anchors = githubHeadingAnchors(fs.readFileSync(target, 'utf8'));
          const fragment = decodeURIComponent(rawFragment).toLowerCase();
          if (!anchors.has(fragment)) {
            failures.push(
              `${path.relative(repositoryRoot, source)} -> missing #${fragment} in ${path.relative(repositoryRoot, target)}`,
            );
          }
        }
      }
    }

    assert.deepEqual(failures, []);
  });

  it('documents every registered tool exactly once by name', () => {
    const toolReference = fs.readFileSync(path.join(repositoryRoot, 'docs', 'tools.md'), 'utf8');
    // Sample output inside a fenced block can look exactly like a tool bullet.
    const documented = [...withoutFencedCode(toolReference).matchAll(/^- \*\*([A-Za-z_][A-Za-z0-9_]*)\*\*/gm)]
      .map((match) => match[1]);
    const registered = Object.keys(TOOL_META);

    assert.equal(new Set(documented).size, documented.length, 'tool names must not be duplicated');
    assert.deepEqual(documented.sort(), registered.sort());
  });

  // `docs/tools.md` and each tool's JSON schema both describe that tool's
  // parameters, and nothing keeps them in sync -- `addSheet` once documented
  // `sheetTitle` while its schema required `title`, so anyone who followed the
  // docs got a validation error. A docs bullet "claims" the parameter(s) named
  // in a leading run of one or more backticked identifiers, separated by `/`
  // or `,`, immediately followed by a colon -- e.g. `` `spreadsheetId`,
  // `sheetId`: Spreadsheet and sheet IDs ``. Backticks anywhere else in a
  // bullet are routinely enum members, output field names, or other tools'
  // names, so only that leading run counts.
  //
  // A second shape also counts as a claim: a short prose label carrying one
  // parenthetical annotation, e.g. `Target (use one):`, or the literal prefix
  // `Provide either`, immediately followed by two or more backticked names
  // joined by `OR`/`or`, `+`, `,`, `/`, or `with`. Each name may carry its
  // own trailing parenthetical, e.g. `` `startIndex` (1-based, inclusive) ``;
  // that annotation is skipped over, and any backticks inside it (enum
  // members such as `` `position` (`before`/`after`) ``) are not claims.
  // `` Target (use one): `index` OR `textToFind`+`matchInstance` `` claims
  // `index`, `textToFind`, and `matchInstance` this way. The annotation is
  // mandatory, not just the colon: a bare label followed by a comma-joined
  // list is exactly how a response-fields bullet reads (`` Returns: `id`,
  // `name` ``), and reading that as a parameter claim would fail the build on
  // output field names the schema never had. Every targeting bullet in the
  // docs carries an annotation, so requiring one costs no coverage.
  // Requiring at least one real separator right after the prefix is what
  // keeps this from firing on an ordinary description bullet like `` Inline
  // images are surfaced (not dropped): `markdown` renders ... `` (one name,
  // then prose, no separator).
  //
  // Both shapes only ever capture a leading run: whatever comes after the
  // last separator this gate recognizes goes unread, and any bullet whose
  // backticks never follow one of these two shapes (a free-form sentence that
  // merely mentions a name in passing) is skipped entirely. That is the blind
  // spot that remains. This only checks the direction that
  // produces a caller-facing bug -- a documented name the schema doesn't have
  // -- not the reverse (schema parameters the docs omit).
  it('never claims a parameter that is not in the tool\'s schema', () => {
    const allTools = [...docsTools, ...sheetsTools, ...slidesTools, ...driveTools, ...calendarTools];
    const schemaByName = new Map(
      allTools.map((tool) => [
        tool.name,
        new Set(
          Object.keys(
            (tool.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {},
          ),
        ),
      ]),
    );

    const toolReference = withoutFencedCode(
      fs.readFileSync(path.join(repositoryRoot, 'docs', 'tools.md'), 'utf8'),
    );
    const toolBullet = /^- \*\*([A-Za-z_][A-Za-z0-9_]*)\*\*/;
    const heading = /^#{1,6}\s/;
    // Exactly two spaces: a deeper bullet documents a nested property or an
    // enum (`type` / `value` under `addGoogleSheetConditionalFormat`), which is
    // not a key of the top-level schema, so it is deliberately not a claim.
    const paramBullet = /^ {2}- (.+)$/;
    const leadingClaim = /^((?:`[A-Za-z0-9_]+`\s*[/,]\s*)*`[A-Za-z0-9_]+`)\s*:/;

    // The second claim shape: `Label (annotation): <run>` or `Provide either
    // <run>`, where `<run>` is two or more backticked names -- each optionally
    // followed by its own parenthetical -- joined by OR/or, +, `,`, `/`, or
    // `with`. The annotation is required (a bare `Returns:` label does not
    // qualify), and so is a real separator between the first and second name:
    // a free-form bullet that opens with a label, a colon, and a single
    // backticked name (then prose) is not a claim.
    const paramToken = '`[A-Za-z0-9_]+`(?:\\s*\\([^()]*\\))?';
    const paramSep = '\\s*(?:OR|or|with|\\+|,|/)\\s*';
    const targetingRun = new RegExp(`^(${paramToken}(?:${paramSep}${paramToken})+)`);
    const targetingPrefix = /^(?:[A-Za-z][A-Za-z ]*)\s*\([^()]*\):\s*/;
    const provideEitherPrefix = /^Provide either\s+/;

    const failures: string[] = [];
    let currentTool: string | null = null;

    for (const line of toolReference.split(/\r?\n/)) {
      const toolMatch = toolBullet.exec(line);
      if (toolMatch) {
        currentTool = toolMatch[1];
        continue;
      }
      // A heading ends the previous tool's section, so a bullet under it is
      // not checked against whichever tool happened to come last.
      if (heading.test(line)) {
        currentTool = null;
        continue;
      }
      if (!currentTool) continue;

      const paramMatch = paramBullet.exec(line);
      if (!paramMatch) continue;

      let claimText: string | null = null;
      const claim = leadingClaim.exec(paramMatch[1]);
      if (claim) {
        claimText = claim[1];
      } else {
        const prefixMatch = targetingPrefix.exec(paramMatch[1]) ?? provideEitherPrefix.exec(paramMatch[1]);
        if (prefixMatch) {
          const run = targetingRun.exec(paramMatch[1].slice(prefixMatch[0].length));
          if (run) claimText = run[1];
        }
      }
      if (!claimText) continue; // a free-form note, not a parameter claim

      const schema = schemaByName.get(currentTool);
      if (!schema) continue; // an unregistered name is caught by the test above

      // A name's trailing parenthetical is an annotation, not a claim: it can
      // carry enum members (`` `position` (`before`/`after`) `` on
      // `insertText`), so it is dropped before the names are read.
      const claimedNames = claimText.replace(/\([^()]*\)/g, '');
      for (const [, name] of claimedNames.matchAll(/`([A-Za-z0-9_]+)`/g)) {
        if (!schema.has(name)) {
          failures.push(`${currentTool} claims \`${name}\`, which is not in its schema`);
        }
      }
    }

    assert.deepEqual(failures, []);
  });

  it('states the registered tool count in the README and the tool reference', () => {
    const registered = String(Object.keys(TOOL_META).length);
    const failures: string[] = [];

    for (const file of ['README.md', path.join('docs', 'tools.md')]) {
      const markdown = fs.readFileSync(path.join(repositoryRoot, file), 'utf8');
      const stated = [...markdown.matchAll(/\b(\d+)\s+(?:MCP\s+)?tools\b/g)].map((match) => match[1]);

      if (stated.length === 0) {
        failures.push(`${file} -> states no tool count`);
        continue;
      }

      for (const count of stated) {
        if (count !== registered) {
          failures.push(`${file} -> states ${count} tools, expected ${registered}`);
        }
      }
    }

    assert.deepEqual(failures, []);
  });

  // A tool description naming a tool that does not exist costs the model a
  // failed lookup before it ever reaches the tool it was told to use. #186
  // shipped `styleDocTable` pointing at `documentStyleSummary` and
  // `describeRange`, neither of which existed, and it got through review twice
  // because nothing checked. Descriptions go to every model on every listing,
  // so this is the surface where a phantom name costs the most.
  it('never names a tool that is not registered', () => {
    // Identifiers that look like tool names but are not: JSON Schema keywords,
    // Google API field names, and API method/request-type names. Descriptions
    // legitimately mention these to say what a tool reads, writes, or compiles
    // to. Extend deliberately — an unrecognised name is a phantom until someone
    // confirms it is real, which is the check this test exists to force.
    const NOT_TOOL_NAMES = new Set([
      // JSON Schema
      'anyOf', 'maxItems',
      // Google API methods and request types
      'batchUpdate', 'updateCells', 'updatePageElementsZOrder', 'tableStartLocation',
      // Google API field names
      'byteLength', 'contentUri', 'createdTime', 'dataBase64', 'externalOnly',
      'fileOrganizer', 'fullText', 'hangoutsMeet', 'hiddenByUser', 'horizontalRule',
      'mimeType', 'modifiedTime', 'nextOffset', 'objectId', 'revisionId', 'startTime',
      // Parameters shared across tools, named in prose by tools that take them
      'ifRevisionId',
      // Sheets CellData, ExtendedValue and dimension-metadata field names
      'dataValidation', 'dimensionGroups', 'dimensionSizes', 'effectiveFormat',
      'effectiveValue', 'errorValue', 'formattedValue', 'formulaValue',
      'hiddenColumns', 'hiddenRows', 'textFormatRuns', 'userEnteredFormat',
      'userEnteredValue',
      // Output field names, named in prose by the tool that returns them
      'nextRanges', 'postFingerprint', 'preImage',
    ]);

    // A tool may freely name its own parameters; only cross-tool references
    // are at issue here.
    function propertyNames(schema: unknown, into: Set<string>): Set<string> {
      if (!schema || typeof schema !== 'object') return into;
      const node = schema as Record<string, unknown>;
      if (node.properties && typeof node.properties === 'object') {
        for (const [key, value] of Object.entries(node.properties as Record<string, unknown>)) {
          into.add(key);
          propertyNames(value, into);
        }
      }
      propertyNames(node.items, into);
      return into;
    }

    const allTools = [...docsTools, ...sheetsTools, ...slidesTools, ...driveTools, ...calendarTools];
    const registered = new Set(Object.keys(TOOL_META));
    const failures: string[] = [];

    for (const tool of allTools) {
      const own = propertyNames(tool.inputSchema, new Set<string>());
      const prose = JSON.stringify({ d: tool.description, s: tool.inputSchema });

      // Any camelCase identifier, not just verb-first: #186 shipped both
      // `describeRange` and `documentStyleSummary`, and a verb-prefix rule
      // catches only the first.
      for (const [, token] of prose.matchAll(/\b([a-z][a-z0-9]*(?:[A-Z][a-zA-Z0-9]*)+)\b/g)) {
        if (registered.has(token) || own.has(token) || NOT_TOOL_NAMES.has(token)) continue;
        failures.push(`${tool.name} names "${token}", which is not a registered tool`);
      }
    }

    assert.deepEqual([...new Set(failures)].sort(), []);
  });

  // The guarded-write hazard advice exists in two copies - the tool
  // description and the docs/tools.md entry - with nothing tying them
  // together, and they have drifted once already. Both told the caller to
  // apply the returned userEnteredValue "through another tool", which no tool
  // this server registers can do: the restore happens outside the server,
  // through the Sheets API's own updateCells or by hand. Pin the shared
  // sentence so the pair has to move together.
  it('gives the guarded-write hazard advice identically in the description and the tool reference', () => {
    const SHARED = 'restore that one cell outside this server';
    const description = sheetsTools.find((tool) => tool.name === 'updateGoogleSheetIfUnchanged')!.description;
    const reference = fs.readFileSync(path.join(repositoryRoot, 'docs', 'tools.md'), 'utf8');

    assert.ok(description.includes(SHARED), 'the tool description must carry the shared hazard sentence');
    assert.ok(reference.includes(SHARED), 'docs/tools.md must carry the same sentence');

    for (const [where, text] of [['the description', description], ['docs/tools.md', reference]] as const) {
      assert.doesNotMatch(text, /through another tool/, `${where} must not send the caller to a tool that does not exist`);
    }
  });

  it('publishes every guide the README links to', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'),
    ) as { files: string[] };
    const published = new Set(manifest.files);
    const readme = markdownWithoutCode(fs.readFileSync(path.join(repositoryRoot, 'README.md'), 'utf8'));
    const linked = [...readme.matchAll(/\]\((docs\/[^)#\s]+)/g)].map((match) => match[1]);

    assert.notEqual(linked.length, 0, 'the README must link to the guides in docs/');
    assert.deepEqual(
      [...new Set(linked)].filter((guide) => !published.has(guide)).sort(),
      [],
      'each docs/ guide linked from the README must be listed individually in package.json "files"',
    );
  });
});
