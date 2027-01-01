import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import { setupTestServer, callTool, type TestContext } from '../helpers/setup-server.js';

// Edits of text/* files run against one fake Drive file that keeps its bytes
// and moves to a new head revision on every upload, as Drive does.
describe('text-file edits', () => {
  let ctx: TestContext;
  let bytes: Buffer;
  let revision: number;
  /** Runs between the metadata read and the download, to stage a concurrent write. */
  let beforeDownload: (() => void) | null;

  before(async () => { ctx = await setupTestServer(); });
  after(async () => { await ctx.cleanup(); });

  function setFile(content: string | Buffer) {
    bytes = Buffer.from(content as any);
    revision = 1;
  }
  function remoteWrite(content: string) {
    bytes = Buffer.from(content);
    revision++;
  }

  beforeEach(() => {
    beforeDownload = null;
    ctx.mocks.drive.tracker.reset();
    ctx.mocks.docs.tracker.reset();
    const files = ctx.mocks.drive.service.files;
    files.get._setImpl(async (p: any) => {
      if (p.alt === 'media') {
        beforeDownload?.();
        return { data: Readable.from([bytes]) };
      }
      return {
        data: {
          name: 'notes.md',
          mimeType: 'text/markdown',
          headRevisionId: `rev-${revision}`,
          md5Checksum: createHash('md5').update(bytes).digest('hex'),
        },
      };
    });
    files.update._setImpl(async (p: any) => {
      // googleapis sends no media for a falsy body. The mock has drained a
      // stream by now; the one sent for empty content is the only stream here.
      const body = p.media?.body;
      if (body) remoteWrite(typeof body.pipe === 'function' ? '' : body.toString());
      return { data: { id: 'f', name: 'notes.md', modifiedTime: 'now', headRevisionId: `rev-${revision}` } };
    });
  });
  afterEach(() => {
    ctx.mocks.drive.service.files.get._resetImpl();
    ctx.mocks.drive.service.files.update._resetImpl();
  });

  const uploads = () => ctx.mocks.drive.tracker.getCalls('files.update').length;
  const downloads = () => ctx.mocks.drive.tracker.getCalls('files.get').filter((c) => c.args[0].alt === 'media').length;
  async function call(name: string, args: Record<string, unknown>) {
    const idKey = name === 'readTextFile' || name === 'updateTextFile' ? 'fileId' : 'documentId';
    const res = await callTool(ctx.client, name, { [idKey]: 'f', ...args });
    return { isError: res.isError, text: res.content[0].text! };
  }
  const replace = (args: Record<string, unknown>) => call('findAndReplaceInDoc', args);

  describe('findAndReplaceInDoc', () => {
    it('replaces every match in one upload and reports the new revision', async () => {
      setFile('a cat, a cat');
      const res = await replace({ findText: 'cat', replaceText: 'dog' });
      assert.equal(res.isError, false);
      assert.match(res.text, /Replaced 2 occurrence\(s\).*notes\.md/);
      assert.match(res.text, /revisionId: rev-2$/);
      assert.equal(bytes.toString(), 'a dog, a dog');
      assert.equal(uploads(), 1);
      assert.equal(ctx.mocks.drive.tracker.getCalls('files.update')[0].args[0].media.mimeType, 'text/markdown');
      assert.equal(ctx.mocks.docs.tracker.calls.length, 0);
    });

    it('treats findText and replaceText literally', async () => {
      setFile('cost (a+b)* is $1');
      await replace({ findText: '(a+b)*', replaceText: "$& $1 $'" });
      assert.equal(bytes.toString(), "cost $& $1 $' is $1");
    });

    it('matches findText that spans lines, and can delete it', async () => {
      setFile('one\ntwo\nthree\n');
      await replace({ findText: 'one\ntwo\n', replaceText: '' });
      assert.equal(bytes.toString(), 'three\n');
    });

    it('ignores case by default and honours matchCase', async () => {
      setFile('Cat cat');
      await replace({ findText: 'cat', replaceText: 'x', matchCase: true });
      assert.equal(bytes.toString(), 'Cat x');
      await replace({ findText: 'CAT', replaceText: 'y' });
      assert.equal(bytes.toString(), 'y x');
    });

    it('keeps positions right after a character whose lowercase form is longer', async () => {
      setFile('İİ Żółw żółw end');
      await replace({ findText: 'ŻÓŁW', replaceText: '-' });
      assert.equal(bytes.toString(), 'İİ - - end');
    });

    it('never matches half of an emoji', async () => {
      setFile('😀');
      const res = await replace({ findText: '\ud83d', replaceText: 'x', matchCase: true });
      assert.match(res.text, /Replaced 0/);
      assert.equal(bytes.toString(), '😀');
    });

    it('dry run lists code-point offsets that insertText accepts', async () => {
      setFile('😀😀\n😀 here');
      const dry = await replace({ findText: 'here', replaceText: '', dryRun: true });
      assert.match(dry.text, /found 1 occurrence/);
      assert.match(dry.text, /- offset 5 \(line 2\)/);
      assert.match(dry.text, /revisionId: rev-1$/);
      assert.equal(uploads(), 0);
      await call('insertText', { text: 'X', index: 5 });
      assert.equal(bytes.toString(), '😀😀\n😀 Xhere');
    });

    it('dry run lists at most 20 matches', async () => {
      setFile('x'.repeat(25));
      const res = await replace({ findText: 'x', replaceText: '', dryRun: true });
      assert.match(res.text, /found 25/);
      assert.equal(res.text.match(/- offset/g)!.length, 20);
      assert.match(res.text, /and 5 more/);
    });

    it('expectedCount mismatch writes nothing', async () => {
      setFile('cat cat');
      const res = await replace({ findText: 'cat', replaceText: 'dog', expectedCount: 1 });
      assert.equal(res.isError, true);
      assert.match(res.text, /Aborted without writing: expectedCount=1 but found 2/);
      assert.equal(uploads(), 0);
      const ok = await replace({ findText: 'cat', replaceText: 'dog', expectedCount: 2 });
      assert.equal(ok.isError, false);
      assert.equal(uploads(), 1);
    });

    it('zero matches upload nothing and name CRLF as the cause', async () => {
      setFile('one\r\ntwo\r\n');
      const res = await replace({ findText: 'one\ntwo', replaceText: 'x' });
      assert.equal(res.isError, false);
      assert.match(res.text, /Replaced 0/);
      assert.match(res.text, /has Windows \(CRLF\) line endings there.*anyLineEnding: true/);
      assert.equal(uploads(), 0);
      await replace({ findText: 'one\r\ntwo', replaceText: 'x' });
      assert.equal(bytes.toString(), 'x\r\n');
    });

    it('names LF as the cause when findText has CRLF, and keeps the other hints', async () => {
      setFile('one\ntwo “q”');
      assert.match((await replace({ findText: 'one\r\ntwo', replaceText: '' })).text, /has \\n line endings there.*anyLineEnding: true/);
      assert.match((await replace({ findText: '"q"', replaceText: '' })).text, /curly quotes/);
    });

    describe('anyLineEnding', () => {
      const cases: Array<[string, string, string, string, string]> = [
        ['\\n in findText matches CRLF, and the replacement keeps CRLF', 'a\r\n😀 one\r\ntwo\r\nb', 'one\ntwo', 'X\nY\nZ', 'a\r\n😀 X\r\nY\r\nZ\r\nb'],
        ['\\r\\n in findText matches LF, and the replacement keeps LF', 'one\ntwo\n', 'one\r\ntwo', 'X\r\nY', 'X\nY\n'],
        ['a break at either end of findText takes the whole CRLF', 'a\r\nb\r\nc', '\nb\n', '\n', 'a\r\nc'],
        ['each match in a mixed file keeps its own kind', 'a\nb\r\na\r\nb\n', 'a\nb', 'x\ny', 'x\ny\r\nx\r\ny\n'],
        ['one match can span both kinds', 'a\r\nb\nc', 'a\nb\nc', 'x\ny', 'x\r\ny'],
        ['a match without a break follows the file', 'a\r\nb', 'b', 'x\ny', 'a\r\nx\r\ny'],
        ['a file without breaks takes replaceText as given', 'ab', 'b', 'x\r\ny\nz', 'ax\r\ny\nz'],
        ['a lone \\r in findText never matches half of a CRLF', 'a\r\nb\rc', '\r', '-', 'a\r\nb-c'],
        ['the rest of both texts stays literal', 'a.b\r\n(c)* a-b\r\n(c)*', 'a.b\n(c)*', "$&\n$'", "$&\r\n$' a-b\r\n(c)*"],
      ];
      for (const [title, file, findText, replaceText, expected] of cases) {
        it(title, async () => {
          setFile(file);
          const res = await replace({ findText, replaceText, anyLineEnding: true });
          assert.equal(res.isError, false);
          assert.equal(bytes.toString(), expected);
          assert.equal(uploads(), 1);
        });
      }

      it('counts for dryRun and expectedCount, with offsets in the real file', async () => {
        setFile('😀\r\na\r\nb\na\nb');
        const args = { findText: 'A\nB', replaceText: 'x', anyLineEnding: true };
        const dry = await replace({ ...args, dryRun: true });
        assert.match(dry.text, /found 2 occurrence[^]*\n- offset 3 \(line 2\)\n- offset 8 \(line 4\)\n/);
        assert.match((await replace({ ...args, expectedCount: 1 })).text, /expectedCount=1 but found 2/);
        assert.match((await replace({ ...args, matchCase: true })).text, /Replaced 0/);
        assert.equal(uploads(), 0);
        await replace({ ...args, expectedCount: 2 });
        assert.equal(bytes.toString(), '😀\r\nx\nx');
      });

      // A pattern with \r?\n in it is refused by V8 at this size, and takes
      // seconds at a tenth of it.
      it('handles a findText of thousands of lines, as does the hint', async () => {
        const long = Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join('\n');
        setFile(`a\r\n${long.replace(/\n/g, '\r\n')}\r\nb`);
        const args = { findText: long, replaceText: 'x\ny', matchCase: true };
        const exact = await replace(args);
        assert.equal(exact.isError, false);
        assert.match(exact.text, /has Windows \(CRLF\) line endings there.*anyLineEnding: true/);
        assert.equal(uploads(), 0);
        assert.equal((await replace({ ...args, anyLineEnding: true })).isError, false);
        assert.equal(bytes.toString(), 'a\r\nx\r\ny\r\nb');
      });

      it('is off by default: breaks match and are written exactly as given', async () => {
        setFile('one\r\ntwo');
        await replace({ findText: '\ntwo', replaceText: '\nX\nY' });
        assert.equal(bytes.toString(), 'one\r\nX\nY');
      });

      it('is what the hint for a file with mixed line endings leads to', async () => {
        setFile('a\r\nb\nc');
        const res = await replace({ findText: 'a\nb\nc', replaceText: 'x' });
        assert.match(res.text, /Replaced 0[^]*mixed \(CRLF and \\n\).*anyLineEnding: true/);
        assert.equal(uploads(), 0);
      });

      it('is refused on a Google Doc', async () => {
        ctx.mocks.drive.service.files.get._setImpl(async () => ({ data: { mimeType: 'application/vnd.google-apps.document' } }));
        const res = await replace({ findText: 'a', replaceText: 'b', anyLineEnding: true });
        assert.equal(res.isError, true);
        assert.match(res.text, /anyLineEnding is only supported on text files/);
        assert.equal(ctx.mocks.docs.tracker.calls.length, 0);
      });

      it('is advertised as a text-file argument', async () => {
        const { tools } = await ctx.client.listTools();
        const props = tools.find((t) => t.name === 'findAndReplaceInDoc')!.inputSchema.properties as any;
        assert.equal(props.anyLineEnding.type, 'boolean');
        assert.match(props.anyLineEnding.description, /^Text files only/);
      });
    });

    it('does not upload a replacement that changes nothing', async () => {
      setFile('cat');
      const res = await replace({ findText: 'cat', replaceText: 'cat' });
      assert.match(res.text, /Nothing was written/);
      assert.equal(uploads(), 0);
    });

    it('says how to proceed when findText is too long to match without case', async () => {
      const long = 'aé. '.repeat(100_000);
      setFile(long);
      const res = await replace({ findText: long, replaceText: 'x' });
      assert.equal(res.isError, true);
      assert.match(res.text, /Set matchCase: true/);
      await replace({ findText: long, replaceText: 'x', matchCase: true });
      assert.equal(bytes.toString(), 'x');
    });

    it('refuses tabId on a text file, and a file that is neither text nor a Doc', async () => {
      setFile('cat');
      assert.match((await replace({ findText: 'cat', replaceText: '', tabId: 't' })).text, /tabId is not supported/);
      ctx.mocks.drive.service.files.get._setImpl(async () => ({ data: { name: 'a.pdf', mimeType: 'application/pdf' } }));
      const res = await replace({ findText: 'cat', replaceText: '' });
      assert.equal(res.isError, true);
      assert.match(res.text, /application\/pdf/);
      assert.equal(uploads(), 0);
    });

    it('falls back to the Docs API when the metadata read fails', async () => {
      ctx.mocks.drive.service.files.get._setImpl(async () => { throw new Error('File not found'); });
      const res = await replace({ findText: 'Hello', replaceText: 'Hi' });
      assert.equal(res.isError, false);
      assert.equal(ctx.mocks.docs.tracker.getCalls('documents.batchUpdate').length, 1);
    });
  });

  describe('insertText', () => {
    it('atEnd appends exactly the given text, also to an empty file', async () => {
      setFile('');
      await call('insertText', { text: '😀\n', atEnd: true });
      const res = await call('insertText', { text: '- b😀', atEnd: true });
      assert.equal(bytes.toString(), '😀\n- b😀');
      // Both the length and the offset are code points: 4 and 2, not 5 and 3.
      assert.match(res.text, /inserted 4 characters at offset 2 /);
      assert.match(res.text, /revisionId: rev-3$/);
    });

    it('wants exactly one of index, textToFind and atEnd', async () => {
      setFile('abc');
      for (const args of [{}, { atEnd: false }, { atEnd: true, index: 0 }, { atEnd: true, textToFind: 'a' }]) {
        const res = await call('insertText', { text: 'x', ...args });
        assert.equal(res.isError, true);
        assert.match(res.text, /exactly one of index, textToFind or atEnd/);
      }
      assert.equal((await call('insertText', { text: 'x', atEnd: false, index: 0 })).isError, false);
    });

    it('refuses atEnd on a Google Doc', async () => {
      ctx.mocks.drive.service.files.get._setImpl(async () => ({ data: { mimeType: 'application/vnd.google-apps.document' } }));
      const res = await call('insertText', { text: 'x', atEnd: true });
      assert.equal(res.isError, true);
      assert.match(res.text, /atEnd is only supported on text files/);
      assert.equal(ctx.mocks.docs.tracker.calls.length, 0);
    });
  });

  // \r and \n are one code point each, and an emoji is one, so the offsets are
  // 😀=0 \r=1 \n=2 a=3 b=4 \r=5 \n=6 c=7, length 8.
  describe('insertText and deleteRange by offset in a CRLF file with emoji', () => {
    const file = '😀\r\nab\r\nc';

    for (const [where, index, expected] of [
      ['start', 0, 'é🎉\n😀\r\nab\r\nc'],
      ['middle', 4, '😀\r\naé🎉\nb\r\nc'],
      ['end', 8, '😀\r\nab\r\ncé🎉\n'],
    ] as const) {
      it(`insertText at the ${where} changes nothing else`, async () => {
        setFile(file);
        const res = await call('insertText', { text: 'é🎉\n', index });
        assert.equal(res.isError, false);
        assert.match(res.text, new RegExp(`inserted 3 characters at offset ${index} .*\nrevisionId: rev-2$`));
        assert.equal(bytes.toString(), expected);
      });
    }

    for (const [where, startIndex, endIndex, expected] of [
      ['start', 0, 3, 'ab\r\nc'],
      ['middle', 3, 7, '😀\r\nc'],
      ['end', 5, 8, '😀\r\nab'],
    ] as const) {
      it(`deleteRange at the ${where} changes nothing else`, async () => {
        setFile(file);
        const res = await call('deleteRange', { startIndex, endIndex });
        assert.equal(res.isError, false);
        assert.match(res.text, new RegExp(`from offset ${startIndex} to ${endIndex} .*\nrevisionId: rev-2$`));
        assert.equal(bytes.toString(), expected);
      });
    }

    it('both refuse an offset beyond the end and write nothing', async () => {
      setFile(file);
      assert.match((await call('insertText', { text: 'x', index: 9 })).text, /index 9 is beyond end of file \(length 8\)/);
      assert.match((await call('deleteRange', { startIndex: 7, endIndex: 9 })).text, /endIndex 9 is beyond end of file \(length 8\)/);
      assert.equal(uploads(), 0);
    });
  });

  describe('ifRevisionId', () => {
    const writes: Array<[string, Record<string, unknown>]> = [
      ['insertText', { text: 'X', index: 0 }],
      ['deleteRange', { startIndex: 0, endIndex: 1 }],
      ['findAndReplaceInDoc', { findText: 'a', replaceText: 'b' }],
      ['updateTextFile', { content: 'new' }],
    ];

    for (const [name, args] of writes) {
      it(`${name} writes at the current revision and refuses a stale one`, async () => {
        setFile('abc');
        const first = await call(name, { ...args, ifRevisionId: 'rev-1' });
        assert.equal(first.isError, false);
        assert.match(first.text, /revisionId: rev-2$/);

        const current = bytes.toString();
        const downloaded = downloads();
        for (const stale of ['rev-1', '']) {
          const res = await call(name, { ...args, ifRevisionId: stale });
          assert.equal(res.isError, true);
          assert.match(res.text, /Nothing was written.*current rev-2/);
        }
        assert.equal(uploads(), 1);
        assert.equal(downloads(), downloaded);
        assert.equal(bytes.toString(), current);
      });

      it(`${name} advertises ifRevisionId and says the check is not atomic`, async () => {
        const { tools } = await ctx.client.listTools();
        const props = tools.find((t) => t.name === name)!.inputSchema.properties as any;
        assert.match(props.ifRevisionId.description, /not atomic/);
      });
    }

    it('refuses when the file changes between the check and the download', async () => {
      setFile('abc');
      beforeDownload = () => remoteWrite('zabc');
      const res = await call('deleteRange', { startIndex: 0, endIndex: 1, ifRevisionId: 'rev-1' });
      assert.equal(res.isError, true);
      assert.match(res.text, /changed while it was being read/);
      assert.equal(uploads(), 0);
    });

    it('refuses a lock it cannot check', async () => {
      for (const meta of [{ md5Checksum: 'x' }, { headRevisionId: 'rev-1' }]) {
        ctx.mocks.drive.service.files.get._setImpl(async (p: any) =>
          p.alt === 'media' ? { data: Readable.from([Buffer.from('abc')]) } : { data: { mimeType: 'text/plain', ...meta } });
        const res = await call('insertText', { text: 'X', index: 0, ifRevisionId: 'rev-1' });
        assert.equal(res.isError, true);
        assert.match(res.text, /cannot be checked/);
      }
      assert.equal(uploads(), 0);
    });
  });

  it('refuses to edit a file that is not UTF-8 instead of damaging it', async () => {
    setFile(Buffer.from([0x63, 0x61, 0x66, 0xe9])); // "café" in Latin-1
    for (const [name, args] of [
      ['insertText', { text: 'X', index: 0 }],
      ['deleteRange', { startIndex: 0, endIndex: 1 }],
      ['findAndReplaceInDoc', { findText: 'c', replaceText: 'k' }],
    ] as const) {
      const res = await call(name, args);
      assert.equal(res.isError, true);
      assert.match(res.text, /not valid UTF-8/);
    }
    assert.equal(uploads(), 0);
  });

  it('updateTextFile empties a file when content is empty', async () => {
    setFile('abc');
    const res = await call('updateTextFile', { content: '' });
    assert.equal(res.isError, false);
    assert.equal(bytes.length, 0);
  });

  describe('readTextFile', () => {
    it('reports the revision and pages by code-point offset', async () => {
      setFile('😀b😀de');
      const page = await call('readTextFile', { offset: 1, maxLength: 2 });
      assert.match(page.text, /Length: 5 characters\nrevisionId: rev-1\nOffset: 1\n/);
      assert.match(page.text, /Truncated: yes \(showing 2 from offset 1; next offset 3\)/);
      assert.ok(page.text.endsWith('---\nb😀'));
      const last = await call('readTextFile', { offset: 3, maxLength: 2 });
      assert.match(last.text, /Truncated: no/);
      assert.ok(last.text.endsWith('---\nde'));
    });

    it('accepts the end of the file and refuses an offset beyond it', async () => {
      setFile('abc');
      assert.ok((await call('readTextFile', { offset: 3 })).text.endsWith('---\n'));
      const res = await call('readTextFile', { offset: 4 });
      assert.equal(res.isError, true);
      assert.match(res.text, /offset 4 is beyond end of file \(length 3\)/);
    });
  });
});
