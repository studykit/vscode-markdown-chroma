import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { parseIndex, extract } from '../src/index/parser';
import { IndexService } from '../src/index/query';
import { presentResult } from '../src/index/presentation';
import { runCli } from '../src/index/cli';
import { assertRetrievalResult } from './retrieval-contract';
import { customTermConfig, customTermSource, termDefBlock, termDefSource } from './term-def';

const definition = 'cache-node\n**캐시 노드**\nCache worker\nCACHE-NODE\n\n   A fictional **temporary** store.\n\n   A second paragraph with [[Related]].\n\n   - Saved records\n\n   | Key | Value |\n   | --- | --- |\n   | A | 1 |\n\n   ```text\n   [[Not a link]]\n   ```\n';
const source = `# Definitions\n\n:::{glossary}\n${definition}\nNext\n: An independent definition.\n:::\n`;

test('indented glossaries retain one canonical term, aliases and exact definition ranges', () => {
  for (const input of [source, source.replace(/:::/g, '````'), source.replace(/\n/g, '\r\n'), source.replace(/^   /gm, '    ')]) {
    const parsed = parseIndex('guide.md', input);
    assert.deepEqual(parsed.diagnostics, []);
    assert.equal(parsed.glossaries[0].termCount, 2);
    assert.deepEqual(parsed.terms.map(term => ({ name: term.name, aliases: term.aliases })), [
      { name: 'cache-node', aliases: ['캐시 노드', 'Cache worker'] }, { name: 'Next', aliases: [] },
    ]);
    const term = parsed.terms[0];
    const content = extract(input, term.startLine, term.endLine);
    assert.equal(content, definition.replace(/\n/g, input.includes('\r\n') ? '\r\n' : '\n').replace(/^   /gm, input.includes('    A fictional') ? '    ' : '   '));
    assert.deepEqual(parsed.outgoing.map(ref => ref.target), ['Related']);
    assert.equal(parsed.tables.length, 1);
  }
  assert.equal(parseIndex('plain.md', 'word\nalias\n\n   Description.').terms.length, 0);
  assert.ok(parseIndex('invalid.md', ':::{glossary}\nword\nalias\n:::').diagnostics.length);
  assert.equal(parseIndex('compact.md', ':::{glossary}\nword\nalias\n  Description.\n:::').terms[0].aliases[0], 'alias');
});

test('canonical and alias reads agree across CLI, API and real MCP, including collisions and saved updates', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'chroma-glossary-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'notes'), cache = path.join(directory, 'cache');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'guide.md'), source);
  await fs.writeFile(path.join(root, 'references.md'), '{term}`캐시 노드` {term}`shown <Cache worker>`\n');
  const service = new IndexService(root, cache);
  const query = { command: 'terms' as const, arguments: { file: 'guide.md', name: '캐시 노드' } };
  const listed = presentResult(await service.execute(query), query);
  assert.equal(listed.complete, true);
  assert.deepEqual((listed as any).terms[0].aliases, ['캐시 노드', 'Cache worker']);
  let stdout = '';
  assert.equal(await runCli(['terms', '--root', root, '--cache-dir', cache, '--name', 'Cache worker', '--json'],
    { stdout: value => { stdout += value; }, stderr: () => {} }), 0);
  assert.deepEqual(JSON.parse(stdout), listed);
  const read = await service.execute({ command: 'read-term', arguments: { names: ['cache-node', '캐시 노드', 'Cache worker'] } });
  assert.ok('items' in read);
  assert.equal(read.items.length, 1);
  assert.equal(read.items[0].status, 'ok');
  assert.equal((read.items[0] as any).content, definition);
  const batch = await service.execute({ command: 'read', arguments: { selections: [
    { kind: 'term', name: 'Cache worker' }, { kind: 'term', name: 'cache-node' },
  ] } });
  assert.ok('items' in batch);
  assert.equal(batch.items.length, 1);
  assert.equal((batch.items[0] as any).content, definition);
  const backlinks = await service.execute({ command: 'backlinks', arguments: { file: 'guide.md', term: 'term-cache-node' } });
  assert.ok('backlinks' in backlinks);
  assert.equal(backlinks.backlinks.length, 2);
  assert.ok(backlinks.backlinks.every(ref => ref.resolution?.targetId === 'guide.md#term-cache-node'));
  const client = new Client({ name: 'glossary-alias-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/mcp.cjs'), '--root', root, '--cache-dir', cache, '--no-watch'], stderr: 'pipe' }));
    const terms = await client.callTool({ name: 'list_terms', arguments: { name: '캐시 노드', file: 'guide.md' } });
    assertRetrievalResult(terms.structuredContent);
    assert.deepEqual(terms.structuredContent, listed);
    const result = await client.callTool({ name: 'read_terms', arguments: { names: ['캐시 노드', 'Cache worker'] } });
    assert.equal(result.isError, undefined);
    assert.equal((result.structuredContent as any).items[0].content, definition);
    assert.equal((result.structuredContent as any).items.length, 1);
    await fs.writeFile(path.join(root, 'other.md'), ':::{glossary}\nother-node\nCache worker\n\n   Different definition.\n:::\n');
    const ambiguous = await client.callTool({ name: 'read_terms', arguments: { names: ['Cache worker'] } });
    assert.equal((ambiguous.structuredContent as any).items[0].error.code, 'ambiguousTerm');
    const resolved = await client.callTool({ name: 'read_terms', arguments: { names: ['Cache worker'], file: 'guide.md' } });
    assert.equal((resolved.structuredContent as any).items[0].content, definition);
  } finally { await client.close(); }
  await fs.writeFile(path.join(root, 'guide.md'), source.replace('**캐시 노드**', '새 캐시 이름'));
  const updated = new IndexService(root, cache);
  const missing = await updated.execute({ command: 'read-term', arguments: { names: ['캐시 노드'] } });
  assert.ok('items' in missing);
  assert.equal((missing.items[0] as any).error.code, 'termNotFound');
  const refreshed = await updated.execute({ command: 'read-term', arguments: { names: ['새 캐시 이름'] } });
  assert.ok('items' in refreshed);
  assert.equal(refreshed.items[0].status, 'ok');
});

test('standalone definitions index Korean, alternate and former names with exact source and no project plugins', async t => {
  for (const source of [termDefSource, termDefSource.replace(/\n/g, '\r\n'), termDefSource.replace(/:::/g, '```')]) {
    const parsed = parseIndex('definitions.md', source);
    assert.deepEqual(parsed.diagnostics, []);
    assert.equal(parsed.glossaries.length, 1);
    assert.equal(parsed.terms[0].glossaryId, 'definitions.md#glossary-1');
    const term = parsed.terms[1];
    assert.equal(term.glossaryId, null);
    assert.equal(term.id, 'definitions.md#term-cache-worker');
    assert.equal(term.ko, '캐시 작업자');
    assert.deepEqual(term.aliases, ['Cache handler']);
    assert.deepEqual(term.formerly, ['Store worker', '이전 작업자']);
    const fence = source.includes(':::') ? ':::' : '```';
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    assert.equal(extract(source, term.startLine, term.endLine), termDefBlock.replace(/:::/g, fence).replace(/\n/g, newline) + newline);
  }
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'chroma-term-def-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'notes'), cache = path.join(directory, 'cache');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'definitions.md'), termDefSource);
  await fs.writeFile(path.join(root, 'reference.md'), '{term}`이전 작업자`');
  const client = new Client({ name: 'term-def-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/mcp.cjs'), '--root', root, '--cache-dir', cache, '--no-watch'], stderr: 'pipe' }));
    const listed = (await client.callTool({ name: 'list_terms', arguments: { name: 'store worker' } })).structuredContent;
    assert.deepEqual(listed, { complete: true, terms: [{
      id: 'definitions.md#term-cache-worker', name: 'Cache worker', ko: '캐시 작업자',
      aliases: ['Cache handler'], formerly: ['Store worker', '이전 작업자'], file: 'definitions.md',
    }] });
    const read = (await client.callTool({ name: 'read_terms', arguments: { names: ['Cache worker', 'Cache handler', 'Store worker', '캐시 작업자'] } })).structuredContent;
    assert.deepEqual(read, { complete: true, items: [{ kind: 'term', name: 'Cache worker', file: 'definitions.md', content: termDefBlock + '\n' }] });
    let stdout = '';
    assert.equal(await runCli(['terms', '--root', root, '--cache-dir', cache, '--name', '이전 작업자', '--json'],
      { stdout: value => { stdout += value; }, stderr: () => {} }), 0);
    assert.deepEqual(JSON.parse(stdout), listed);
    const service = new IndexService(root, cache);
    const links = await service.execute({ command: 'backlinks', arguments: { file: 'definitions.md', term: 'term-cache-worker' } });
    assert.ok('backlinks' in links && links.backlinks.some(link => link.file === 'reference.md'));
    await fs.writeFile(path.join(root, 'other.md'), ':::{term-def} Store worker\nAnother term.\n:::');
    const ambiguous = await client.callTool({ name: 'read_terms', arguments: { names: ['Store worker'] } });
    assert.equal((ambiguous.structuredContent as any).items[0].error.code, 'ambiguousTerm');
  } finally { await client.close(); }
});

test('project term mappings index source without running the registered renderer and refresh on config changes', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'chroma-term-config-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'notes');
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  const config = path.join(root, 'kb/myst.yml');
  const pluginConfig = customTermConfig.replace('project:\n', 'project:\n  plugins: [renderer.mjs]\n');
  await fs.writeFile(config, pluginConfig);
  await fs.writeFile(path.join(root, 'kb/renderer.mjs'),
    "export default { directives: [{ name: 'kb-term', run() { throw new Error('The index must never run this.'); } }] };");
  await fs.writeFile(path.join(root, 'kb/terms.md'), customTermSource);
  const front = customTermConfig.slice('project:\n'.length).replace(/^  /gm, '');
  await fs.writeFile(path.join(root, 'outside.md'), `---\n${front}---\n\n${customTermSource}`);
  const service = new IndexService(root, path.join(directory, 'cache'));
  const query = { command: 'terms' as const, arguments: { file: 'kb/terms.md', name: 'Store worker' } };
  const result = presentResult(await service.execute(query), query);
  assert.deepEqual(result, { complete: true, terms: [{
    id: 'kb/terms.md#term-cache-worker', name: 'Cache worker', aliases: ['Cache handler'], formerly: ['Store worker'], file: 'kb/terms.md',
  }] });
  const outside = await service.execute({ command: 'terms', arguments: { file: 'outside.md' } });
  assert.ok('terms' in outside && outside.terms.length === 0);
  await fs.writeFile(config, pluginConfig.replace('previous', 'retired'));
  const changed = await service.execute(query);
  assert.ok('terms' in changed && changed.terms.length === 0);
});

test('term-def supports allowOptions, allowUnknownOptions, :label:, semicolon titles, and file-optional backlinks --term', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'chroma-term-meta-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'notes'), cache = path.join(directory, 'cache');
  await fs.mkdir(path.join(root, 'docs/glossary'), { recursive: true });
  await fs.writeFile(path.join(root, 'chroma.index.yml'), [
    'version: 1',
    'plugins:',
    '  directives:',
    '    term-def:',
    '      allowOptions:',
    '        - status',
    '        - rules',
    '      allowUnknownOptions: true',
  ].join('\n'));
  await fs.writeFile(path.join(root, 'docs/glossary/workflows.md'), [
    '# Workflows',
    '',
    ':::{term-def} Starter; started session',
    ':label: term-starter-custom',
    ':status: active',
    ':rules: always check state',
    ':other-products: Legacy IDE',
    '',
    'Starts a new session.',
    ':::',
    '',
    ':::{term-def} Worker; Worker session',
    ':ko: 워커',
    '',
    'Executes tasks.',
    ':::',
  ].join('\n'));
  await fs.writeFile(path.join(root, 'docs/guide.md'), [
    '# Guide',
    'See {term}`Starter`, {term}`started session`, and {term}`Worker session`.',
  ].join('\n'));

  const cli = async (...args: string[]) => {
    let stdout = '', stderr = '';
    const code = await runCli([...args, '--root', root, '--cache-dir', cache], {
      stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
    });
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };

  // Zero mystSyntax warnings on allowed/unknown options
  const diag = await cli('diagnostics', '--no-cache', '--json');
  assert.equal(diag.code, 0);
  assert.equal(diag.json().entries.length, 0);

  // Semicolon-separated titles resolve {term} references cleanly
  const check = await cli('check', '--no-cache', '--json');
  assert.equal(check.code, 0);
  assert.equal(check.json().brokenCount, 0);

  // Meta options are preserved in terms --json and read-term --json
  const listed = await cli('terms', '--name', 'started session', '--json');
  assert.equal(listed.code, 0);
  assertRetrievalResult(listed.json());
  assert.deepEqual(listed.json().terms[0].aliases, ['Starter', 'started session']);
  assert.deepEqual(listed.json().terms[0].meta, {
    label: 'term-starter-custom',
    status: 'active',
    rules: 'always check state',
    'other-products': 'Legacy IDE',
  });

  const read = await cli('read-term', 'Starter', '--json');
  assert.equal(read.code, 0);
  assertRetrievalResult(read.json());
  assert.deepEqual(read.json().items[0].meta, {
    label: 'term-starter-custom',
    status: 'active',
    rules: 'always check state',
    'other-products': 'Legacy IDE',
  });

  // File-optional backlinks --term by ID, identifier, or name
  const byId = await cli('backlinks', '--term', 'term-starter-started-session', '--json');
  assert.equal(byId.code, 0);
  assert.equal(byId.json().file, 'docs/glossary/workflows.md');
  assert.equal(byId.json().backlinks.length, 2);

  const byName = await cli('backlinks', '--term', 'Worker session', '--json');
  assert.equal(byName.code, 0);
  assert.equal(byName.json().file, 'docs/glossary/workflows.md');
  assert.equal(byName.json().backlinks.length, 1);

  // Ambiguous term across files reports ambiguousTerm
  await fs.writeFile(path.join(root, 'docs/glossary/extra.md'), ':::{term-def} Starter\nDuplicate.\n:::\n');
  const ambiguous = await cli('backlinks', '--term', 'Starter', '--no-cache', '--json');
  assert.equal(ambiguous.code, 1);
  assert.equal(ambiguous.json().error.code, 'ambiguousTerm');
});
