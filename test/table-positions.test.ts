import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { parseIndex, hash } from '../src/index/parser';
import { IndexService } from '../src/index/query';
import { runCli } from '../src/index/cli';
import { PARSER_VERSION, SCHEMA_VERSION } from '../src/index/types';
import { tokenizeMarkdown } from '../src/markdown-parser';

const GLOSSARY_MD = `# Glossary

:::{term-def} Term A
Definition of Term A.
:::

:::{term-def} Term B
Definition of Term B.
:::
`;

const A_MD = `# Guide A

(sec-a)=
## Section A

Section A content.
`;

const TABLE_MD = [
  '---',
  'title: Table Doc',
  '---',
  '',
  '# Table doc',
  '',
  '## Matrix',
  '',
  '| {term}`Term A` | [Header A](a.md) |',
  '| --- | --- |',
  '| Run a {term}`Term A` (한글) or {term}`alias <Term B>` | [Sec A](a.md) and {ref}`section A <sec-a>` |',
  '| a \\| b {term}`Term A` | {term}`Term A` |',
  '| `x \\| y` {ref}`sec-a` | ![alt](img.png) |',
  '',
  'Col 1 | Col 2',
  '--- | ---',
  'plain | {ref}`sec-a`',
  '',
  '> | Quoted A | Quoted B |',
  '> | --- | --- |',
  '> | {ref}`sec-a` | {term}`Term A` |',
  '',
  ':::{table} Embedded Table',
  '| Col 1 | Col 2 |',
  '| --- | --- |',
  '| {ref}`sec-a` | {term}`Term A` |',
  ':::',
  '',
].join('\n');

function collectAstNodes(node: any, type: string): any[] {
  return [
    ...(node.type === type ? [node] : []),
    ...((node.children ?? []).flatMap((child: any) => collectAstNodes(child, type))),
  ];
}

function expectedColumn(source: string, lineNumber: number, snippet: string, fromColumn = 1): number {
  const line = source.split('\n')[lineNumber - 1].replace(/\r$/, '');
  const idx = line.indexOf(snippet, fromColumn - 1);
  assert.ok(idx >= 0, `Expected snippet ${JSON.stringify(snippet)} on line ${lineNumber}: ${line}`);
  return idx + 1;
}

async function createTableFixture(t: { after(fn: () => Promise<unknown>): void }, tableSource = TABLE_MD) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'chroma-table-pos-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = path.join(root, '.cache');
  await fs.writeFile(path.join(root, 'glossary.md'), GLOSSARY_MD);
  await fs.writeFile(path.join(root, 'a.md'), A_MD);
  await fs.writeFile(path.join(root, 'table.md'), tableSource);
  await fs.writeFile(path.join(root, 'img.png'), 'png-placeholder');

  const cli = async (...args: string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli([...args, '--root', root, '--cache-dir', cache], {
      stdout: chunk => { stdout += chunk; },
      stderr: chunk => { stderr += chunk; },
    });
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };

  return { root, cache, cli, service: new IndexService(root, cache) };
}

test('parseIndex records exact lines, raw columns, owning sections, and snippets for all table cell cases', () => {
  const doc = parseIndex('table.md', TABLE_MD);
  const lines = TABLE_MD.split('\n');

  const verifyRef = (ref: (typeof doc.outgoing)[number], line: number, raw: string, fromCol = 1) => {
    const col = expectedColumn(TABLE_MD, line, raw, fromCol);
    assert.equal(ref.startLine, line, `startLine for ${raw}`);
    assert.equal(ref.endLine, line, `endLine for ${raw}`);
    assert.equal(ref.column, col, `column for ${raw} on line ${line}`);
    assert.equal(ref.raw, raw);
    assert.equal(ref.sectionId, 'matrix');
    assert.deepEqual(ref.headingPath, ['Table doc', 'Matrix']);
    assert.equal(lines[line - 1].slice(ref.column - 1, ref.column - 1 + raw.length), raw);
  };

  // Header row (line 9): {term}`Term A` and [Header A](a.md)
  const row9 = doc.outgoing.filter(r => r.startLine === 9);
  assert.equal(row9.length, 2);
  verifyRef(row9[0], 9, '{term}`Term A`');
  verifyRef(row9[1], 9, '[Header A](a.md)');

  // Body row 1 (line 11): 2 roles + Korean text in col 1; link + {ref} in col 2
  const row11 = doc.outgoing.filter(r => r.startLine === 11);
  assert.equal(row11.length, 4);
  verifyRef(row11[0], 11, '{term}`Term A`');
  verifyRef(row11[1], 11, '{term}`alias <Term B>`');
  verifyRef(row11[2], 11, '[Sec A](a.md)');
  verifyRef(row11[3], 11, '{ref}`section A <sec-a>`');

  // Body row 2 (line 12): escaped pipe \| in col 1 + identical role in col 2
  const row12 = doc.outgoing.filter(r => r.startLine === 12);
  assert.equal(row12.length, 2);
  verifyRef(row12[0], 12, '{term}`Term A`');
  verifyRef(row12[1], 12, '{term}`Term A`', row12[0].column + row12[0].raw.length);
  assert.ok(row12[1].column > row12[0].column + row12[0].raw.length);

  // Body row 3 (line 13): escaped pipe inside inline code + image in col 2
  const row13 = doc.outgoing.filter(r => r.startLine === 13);
  assert.equal(row13.length, 1);
  verifyRef(row13[0], 13, '{ref}`sec-a`');

  assert.equal(doc.images.length, 1);
  assert.equal(doc.images[0].startLine, 13);
  assert.equal(doc.images[0].endLine, 13);
  assert.equal(doc.images[0].sectionId, 'matrix');
  assert.deepEqual(doc.images[0].headingPath, ['Table doc', 'Matrix']);

  const ast = tokenizeMarkdown(TABLE_MD).tree;
  const imgNode = collectAstNodes(ast, 'image')[0];
  assert.equal(imgNode.position.start.line, 13);
  assert.equal(imgNode.position.start.column, expectedColumn(TABLE_MD, 13, '![alt](img.png)'));

  // Pipe-less table (line 17)
  const row17 = doc.outgoing.filter(r => r.startLine === 17);
  assert.equal(row17.length, 1);
  verifyRef(row17[0], 17, '{ref}`sec-a`');

  // Blockquote nested table (line 21)
  const row21 = doc.outgoing.filter(r => r.startLine === 21);
  assert.equal(row21.length, 2);
  verifyRef(row21[0], 21, '{ref}`sec-a`');
  verifyRef(row21[1], 21, '{term}`Term A`');

  // MyST :::{table} nested table (line 26)
  const row26 = doc.outgoing.filter(r => r.startLine === 26);
  assert.equal(row26.length, 2);
  verifyRef(row26[0], 26, '{ref}`sec-a`');
  verifyRef(row26[1], 26, '{term}`Term A`');

  // Nothing fell back to line 1 or dropped its owning section
  assert.equal(doc.outgoing.length, 14);
  assert.ok(doc.outgoing.every(r => r.startLine > 1 && r.sectionId === 'matrix'));
});

test('nested lists/admonitions, CRLF, Obsidian wikilinks, citations, and escaped-pipe links in tables', () => {
  const source = [
    '# Doc',
    '',
    '## Section',
    '',
    '- list intro',
    '  | Col 1 | Col 2 |',
    '  | --- | --- |',
    '  | [L1 \\| x](a.md) | [L1 \\| x](a.md) |',
    '',
    ':::{note}',
    '| [[a\\|Alias]] | @sec-a |',
    '| --- | --- |',
    '| ![[img.png\\|100]] | {ref}`sec-a` |',
    ':::',
  ].join('\r\n');

  const doc = parseIndex('extra.md', source);
  const rawLines = source.split('\n').map(l => l.replace(/\r$/, ''));

  const row8 = doc.outgoing.filter(r => r.startLine === 8);
  assert.equal(row8.length, 2);
  assert.equal(row8[0].raw, '[L1 \\| x](a.md)');
  assert.equal(row8[0].column, expectedColumn(source, 8, '[L1 \\| x](a.md)'));
  assert.equal(row8[1].raw, '[L1 \\| x](a.md)');
  assert.equal(row8[1].column, expectedColumn(source, 8, '[L1 \\| x](a.md)', row8[0].column + 1));

  const row11 = doc.outgoing.filter(r => r.startLine === 11);
  assert.equal(row11.length, 2);
  assert.equal(row11[0].raw, '[[a\\|Alias]]');
  assert.equal(row11[0].column, expectedColumn(source, 11, '[[a\\|Alias]]'));
  assert.equal(row11[1].raw, '@sec-a');
  assert.equal(row11[1].column, expectedColumn(source, 11, '@sec-a'));

  const row13 = doc.outgoing.filter(r => r.startLine === 13);
  assert.equal(row13.length, 2);
  assert.equal(row13[0].raw, '![[img.png\\|100]]');
  assert.equal(row13[0].column, expectedColumn(source, 13, '![[img.png\\|100]]'));
  assert.equal(row13[1].raw, '{ref}`sec-a`');
  assert.equal(row13[1].column, expectedColumn(source, 13, '{ref}`sec-a`'));

  for (const ref of doc.outgoing) {
    assert.equal(ref.sectionId, 'section');
    assert.deepEqual(ref.headingPath, ['Doc', 'Section']);
    assert.equal(rawLines[ref.startLine - 1].slice(ref.column - 1, ref.column - 1 + ref.raw.length), ref.raw);
  }
});

test('acceptance fixture: CLI (--json, --debug), shared Node API, and MCP parity for table backlinks and images', async t => {
  const f = await createTableFixture(t);

  // CLI backlinks --json & --debug for a.md
  const aJson = await f.cli('backlinks', 'a.md', '--no-cache', '--json');
  assert.equal(aJson.code, 0, aJson.stderr);
  assert.deepEqual(aJson.json().backlinks, [
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'link', text: '[Header A](a.md)' },
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'link', text: '[Sec A](a.md)' },
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'ref', text: '{ref}`section A <sec-a>`' },
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'ref', text: '{ref}`sec-a`' },
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'ref', text: '{ref}`sec-a`' },
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'ref', text: '{ref}`sec-a`' },
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'ref', text: '{ref}`sec-a`' },
  ]);

  const aDebug = await f.cli('backlinks', 'a.md', '--no-cache', '--debug');
  assert.equal(aDebug.code, 0, aDebug.stderr);
  const debugLinks = aDebug.json().backlinks;
  assert.deepEqual(debugLinks.map((b: any) => b.startLine), [9, 11, 11, 13, 17, 21, 26]);
  assert.deepEqual(debugLinks.map((b: any) => b.column), [
    expectedColumn(TABLE_MD, 9, '[Header A](a.md)'),
    expectedColumn(TABLE_MD, 11, '[Sec A](a.md)'),
    expectedColumn(TABLE_MD, 11, '{ref}`section A <sec-a>`'),
    expectedColumn(TABLE_MD, 13, '{ref}`sec-a`'),
    expectedColumn(TABLE_MD, 17, '{ref}`sec-a`'),
    expectedColumn(TABLE_MD, 21, '{ref}`sec-a`'),
    expectedColumn(TABLE_MD, 26, '{ref}`sec-a`'),
  ]);
  assert.ok(debugLinks.every((b: any) => b.sectionId === 'matrix'));

  // Term backlinks across header, body, escaped-pipe, duplicate-col, blockquote, and :::{table}
  const termAJson = await f.cli('backlinks', '--term', 'Term A', '--no-cache', '--json');
  assert.equal(termAJson.code, 0, termAJson.stderr);
  assert.equal(termAJson.json().backlinks.length, 6);
  assert.ok(termAJson.json().backlinks.every((b: any) =>
    b.text === '{term}`Term A`' && b.headingPath[0] === 'Table doc' && b.headingPath[1] === 'Matrix'));

  const termADebug = await f.cli('backlinks', '--term', 'Term A', '--no-cache', '--debug');
  assert.deepEqual(termADebug.json().backlinks.map((b: any) => b.startLine), [9, 11, 12, 12, 21, 26]);
  assert.deepEqual(termADebug.json().backlinks.map((b: any) => b.column), [
    expectedColumn(TABLE_MD, 9, '{term}`Term A`'),
    expectedColumn(TABLE_MD, 11, '{term}`Term A`'),
    expectedColumn(TABLE_MD, 12, '{term}`Term A`'),
    expectedColumn(TABLE_MD, 12, '{term}`Term A`', expectedColumn(TABLE_MD, 12, '{term}`Term A`') + 1),
    expectedColumn(TABLE_MD, 21, '{term}`Term A`'),
    expectedColumn(TABLE_MD, 26, '{term}`Term A`'),
  ]);

  const termBJson = await f.cli('backlinks', '--term', 'Term B', '--no-cache', '--json');
  assert.deepEqual(termBJson.json().backlinks, [
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], kind: 'term', text: '{term}`alias <Term B>`' },
  ]);

  // Shared Node API parity
  const nodeTermA = await f.service.execute({ command: 'backlinks', arguments: { term: 'Term A' } });
  assert.ok('backlinks' in nodeTermA);
  assert.deepEqual(nodeTermA.backlinks, termADebug.json().backlinks);

  const nodeImages = await f.service.execute({ command: 'images', arguments: { file: 'table.md' } });
  assert.ok('images' in nodeImages);
  assert.equal(nodeImages.images.length, 1);
  assert.equal(nodeImages.images[0].startLine, 13);
  assert.equal(nodeImages.images[0].sectionId, 'matrix');
  assert.deepEqual(nodeImages.images[0].headingPath, ['Table doc', 'Matrix']);

  // MCP parity
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('dist/mcp.cjs'), '--root', f.root, '--cache-dir', f.cache, '--no-watch'],
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(async () => { await client.close(); });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })).structuredContent as Record<string, any>;

  const mcpA = await call('get_backlinks', { file: 'a.md' });
  assert.equal(mcpA.complete, true);
  assert.deepEqual(mcpA.backlinks, aJson.json().backlinks);

  const mcpTermA = await call('get_backlinks', { term: 'Term A' });
  assert.equal(mcpTermA.complete, true);
  assert.deepEqual(mcpTermA.backlinks, termAJson.json().backlinks);

  const mcpImages = await call('list_images', { file: 'table.md' });
  assert.equal(mcpImages.complete, true);
  assert.deepEqual(mcpImages.images, [
    { file: 'table.md', headingPath: ['Table doc', 'Matrix'], source: 'img.png', alt: 'alt' },
  ]);
});

test('cache invalidation upgrades stale pre-fix index and preserves cached/--no-cache parity', async t => {
  const f = await createTableFixture(t);
  const service = new IndexService(f.root, f.cache);

  // Seed a stale cache file written with the previous PARSER_VERSION and corrupted line-1/col-1 records.
  const staleDoc = parseIndex('table.md', TABLE_MD);
  staleDoc.outgoing = staleDoc.outgoing.map(ref => ({
    ...ref,
    startLine: 1,
    endLine: 1,
    column: 1,
    raw: '',
    sectionId: null,
    headingPath: [],
  }));
  const realRoot = await fs.realpath(f.root);
  const cacheFile = path.join(f.cache, hash(realRoot).slice(7), 'index.json');
  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  await fs.writeFile(cacheFile, JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    parserVersion: 'myst-parser@1.7.4/chroma-index@11',
    root: realRoot,
    generation: 1,
    documents: [staleDoc],
    diagnostics: [],
  }));

  // Cached run must automatically invalidate the stale PARSER_VERSION and match --no-cache.
  const cached = await f.cli('backlinks', 'a.md', '--debug');
  const noCache = await f.cli('backlinks', 'a.md', '--no-cache', '--debug');
  assert.equal(cached.code, 0, cached.stderr);
  assert.equal(noCache.code, 0, noCache.stderr);
  assert.deepEqual(cached.json().backlinks, noCache.json().backlinks);

  const cachedJson = await f.cli('backlinks', '--term', 'Term A', '--json');
  const noCacheJson = await f.cli('backlinks', '--term', 'Term A', '--no-cache', '--json');
  assert.deepEqual(cachedJson.json(), noCacheJson.json());

  // Confirm persisted cache now holds the bumped PARSER_VERSION.
  const upgraded = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
  assert.equal(upgraded.parserVersion, PARSER_VERSION);
  assert.ok(service.cacheFile === cacheFile);
});
