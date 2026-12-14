import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseIndex, extract, hash } from '../src/index/parser';
import { MarkdownIndex } from '../src/index/project';
import { runCli } from '../src/index/cli';
import { obsidianBlockSource } from './obsidian-blocks';

const execute = promisify(execFile);
async function fixture(files: Record<string, string>) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'chroma-index-test-'));
  const root = path.join(directory, 'notes'), cache = path.join(directory, 'cache');
  await fs.mkdir(root);
  const write = async (file: string, content: string) => { await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true }); await fs.writeFile(path.join(root, file), content); };
  for (const [file, content] of Object.entries(files)) await write(file, content);
  const index = new MarkdownIndex(root, cache);
  const cli = async (...args: string[]) => {
    let stdout = '', stderr = '';
    const code = await runCli([...args, '--root', root, '--cache-dir', cache], { stdout: value => { stdout += value; }, stderr: value => { stderr += value; } });
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };
  return { root, cache, directory, index, write, cli, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
}

test('mixed preview syntax indexes sections, tables, terms and block backlinks without changing saved source', async t => {
  for (const ending of ['\n', '\r\n']) {
    const source = (obsidianBlockSource + '\n## Terms\n\n{term}`Cache`\n\n:::{glossary}\nCache\n: Stored content.\n:::\n').replace(/\n/g, ending);
    const f = await fixture({ 'guide.md': source }); t.after(f.cleanup);
    await f.index.refresh();
    const document = f.index.document('guide.md');
    assert.equal(document.diagnostics.length, 0);
    assert.deepEqual(document.sections.map(section => section.title), ['References', 'Terms']);
    assert.equal(document.tables.length, 1);
    assert.deepEqual(document.terms.map(term => term.name), ['Cache']);
    const blocks = document.outgoing.filter(reference => reference.fragment?.startsWith('^'));
    assert.equal(blocks.length, 6);
    assert.ok(blocks.every(reference => reference.resolution?.status === 'found' && reference.resolution.fragmentStatus === 'found'));
    assert.equal(document.outgoing.find(reference => reference.kind === 'term')?.resolution?.targetKind, 'term');
    const section = document.sections[0];
    const read = await f.cli('read-section', 'guide.md', '--title', section.title);
    assert.equal(read.code, 0);
    assert.equal(read.stdout, extract(source, section.startLine, section.endLine));
    const lines = await f.cli('read-lines', 'guide.md', '--start', '1', '--end', String(source.split(ending).length));
    assert.equal(lines.code, 0);
    assert.equal(lines.stdout, source);
    await f.index.refresh();
    assert.equal(f.index.stats.parsed, 0);
    assert.equal(f.index.stats.reused, 1);
  }
});

test('sections retain labels, hierarchy, Setext, reserved IDs, CRLF and raw ranges', () => {
  const source = '---\r\ntitle: Title\r\n---\r\nIntro.\r\n\r\n(setup)=\r\n# 설치\r\nParent.\r\n## Child\r\nChild body.\r\n\r\n::: {note}\r\n# Hidden heading\r\n::: \r\n\r\n설치\r\n====\r\nSecond.\r\n\r\n# preamble\r\nFinal';
  const document = parseIndex('guide.md', source);
  assert.deepEqual(document.sections.map(s => s.id), ['preamble', '설치', 'child', '설치-1', 'preamble-1']);
  assert.deepEqual(document.sections[2].headingPath, ['설치', 'Child']);
  assert.deepEqual(document.sections[1].labels, ['setup']);
  assert.equal(extract(source, document.sections[1].startLine, document.sections[1].ownEndLine), '(setup)=\r\n# 설치\r\nParent.\r\n');
  assert.ok(extract(source, document.sections[1].startLine, document.sections[1].endLine).includes('# Hidden heading'));
  assert.equal(extract(source, document.sections.at(-1)!.startLine, document.sections.at(-1)!.endLine), '# preamble\r\nFinal');
  assert.equal(parseIndex('empty.md', '---\na: 1\n---\n').sections.length, 0);
  assert.equal(parseIndex('body.md', 'Body only').sections[0].id, 'preamble');
  assert.equal(parseIndex('mixed-heading.md', '# [[Guide|문서]] #태그\n').sections[0].title, '문서 #태그');
  assert.equal(parseIndex('wiki-heading.md', '# [[Guide.md#Part]]\n').sections[0].title, 'Guide › Part');
});

test('shared syntax keeps visible headings, hides Obsidian comments and preserves occurrence positions', async t => {
  const source = ['# "Quoted" ==Marked==', '', '%%', '# Hidden', '[[hidden]] #hidden', 'Hidden block ^hidden', '%%', '',
    '%% inline hidden %% Visible [[target]] #visible', '> [[target]] #quoted', '', '- [[target]] #listed', '',
    ':::{note}', '%% hidden %% [[target]] #nested', ':::', '', '```md', '%% literal %%', '```', ''].join('\r\n');
  const f = await fixture({ 'guide.md': source, 'target.md': '# Target\n' }); t.after(f.cleanup);
  await f.index.refresh();
  const document = f.index.document('guide.md');
  assert.deepEqual(document.sections.map(item => item.title), ['"Quoted" Marked']);
  assert.deepEqual(document.tags.map(item => item.name), ['visible', 'quoted', 'listed', 'nested']);
  assert.equal(document.targets.some(item => item.label === '^hidden'), false);
  assert.equal(document.outgoing.length, 4);
  for (const reference of document.outgoing) {
    assert.equal(reference.target, 'target');
    assert.equal(source.split('\r\n')[reference.startLine - 1].slice(reference.column - 1, reference.column - 1 + reference.raw.length), reference.raw);
  }
  assert.equal((await f.cli('read-section', 'guide.md', '--title', '"Quoted" Marked')).stdout, source);
});

test('block fragments are exact local targets, with duplicate ambiguity and no global label collision', async t => {
  const f = await fixture({ 'a.md': 'One ^same\n\nTwo ^duplicate\n\nThree ^duplicate\n\n[[#^same]] [[#^duplicate]] [[#^SAME]] [[b#^same]] [local](#^same)\n',
    'b.md': 'Other ^same\n', 'c.md': '(same)=\n# Label\n' }); t.after(f.cleanup);
  await f.index.refresh();
  const references = f.index.document('a.md').outgoing;
  assert.deepEqual(references.map(item => item.resolution?.fragmentStatus), ['found', 'ambiguous', 'missing', 'found', 'found']);
  assert.deepEqual(references.filter(item => item.resolution?.fragmentStatus === 'found').map(item => item.resolution?.file), ['a.md', 'b.md', 'a.md']);
});

test('mixed tokenizer collects semantic content once and ignores code, math, comments and escapes', () => {
  const source = '# Main\n[[A *bold* name]] ![[a.png]] #한글/Sub #123\n\\[[escaped]] \\#escaped `[[inline]] #inline` $[[math]] \\#math$\n<!-- [[html]] #html -->\n% [[comment]] #comment\n\n:::{note}\n[[Nested]] #nested\n:::\n\n> [!note]\n> [[Callout]] #callout\n\n:::{code} md\n[[code]] #code\n:::\n\n```md\n[[fence]] #fence\n```\n\n[link](other.md#fragment) https://example.com/#fragment\n';
  const document = parseIndex('a.md', source);
  assert.deepEqual(document.tags.map(t => t.normalized), ['한글/sub', 'nested', 'callout']);
  assert.deepEqual(document.outgoing.map(r => r.target), ['A *bold* name', 'a.png', 'Nested', 'Callout', 'other.md']);
  assert.equal(document.outgoing[0].raw, '[[A *bold* name]]');
  assert.equal(document.outgoing[2].startLine, 8);
  assert.equal(document.outgoing[3].startLine, 12);
  assert.equal(document.images.length, 1);
});

test('document sections cross MyST blocks with labels, exact CRLF ranges and content ownership', () => {
  const source = ['# Guide', 'Intro.', '', '+++', '', '(later)=', '## Later', 'Later body.', '',
    ':::{note}', '# Local heading', ':::', '', '+++ {"part":"abstract"}', '', '## Definitions', '',
    ':::{glossary}', 'AST', ': Tree.', ':::', '', '| Name | Value |', '| - | - |', '| A | B |', '',
    '![Diagram](diagram.png)', '', '> ## Quote heading', '', '```md', '# Code heading', '```', ''].join('\r\n');
  const document = parseIndex('blocks.md', source);
  assert.deepEqual(document.sections.map(s => s.title), ['Guide', 'Later', 'Definitions']);
  assert.deepEqual(document.sections[1].labels, ['later']);
  assert.deepEqual(document.sections[2].headingPath, ['Guide', 'Definitions']);
  assert.equal(document.sections[1].startLine, 6);
  assert.equal(document.sections[1].endLine, 15);
  assert.equal(extract(source, document.sections[1].startLine, document.sections[1].endLine),
    ['(later)=', '## Later', 'Later body.', '', ':::{note}', '# Local heading', ':::', '', '+++ {"part":"abstract"}', ''].join('\r\n') + '\r\n');
  assert.ok(document.targets.some(target => target.label === 'later' && target.kind === 'section' && target.id === 'later'));
  for (const item of [...document.glossaries, ...document.terms, ...document.tables, ...document.images])
    assert.deepEqual(item.headingPath, ['Guide', 'Definitions']);
  assert.equal(document.terms.length, 1); assert.equal(document.tables.length, 1); assert.equal(document.images.length, 1);
});

test('built CLI handles internationalized URLs without loading deprecated punycode', async t => {
  const source = '# <https://xn--maana-pta.com>\n\n![Remote](https://mañana.com/picture.png)\n';
  const f = await fixture({ 'urls.md': source }); t.after(f.cleanup);
  const env = { ...process.env }; delete env.NODE_NO_WARNINGS; delete env.NODE_OPTIONS;
  const cli = async (...args: string[]) => {
    const result = await execute(process.execPath, ['--pending-deprecation', path.resolve('dist/cli.cjs'), ...args,
      '--root', f.root, '--cache-dir', f.cache], { env });
    assert.doesNotMatch(result.stderr, /DEP0040|punycode.*deprecated/);
    return result.stdout;
  };
  const sections = JSON.parse(await cli('sections', 'urls.md', '--debug'));
  assert.equal(sections.sections[0].title, 'https://mañana.com');
  const images = JSON.parse(await cli('images', 'urls.md', '--json'));
  assert.equal(images.images[0].source, 'https://xn--maana-pta.com/picture.png');
  assert.equal(await cli('read-section', 'urls.md', '--title', 'https://mañana.com'), source);
});

test('tables and images survive layout containers without wrapper duplicates', () => {
  const source = '# Content\n\n::::{grid} 1\n(layout)=\n:::{grid-item}\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![A](a.png)\n![Again][asset]\n\n:::\n::::\n\n[asset]: a.png\n\n:::{list-table} Caption\n:name: list\n:header-rows: 1\n\n* - H1\n  - H2\n* - V1\n  - V2\n:::\n\n:::{table} Named\n:name: pipe\n\n| A | B |\n| - | - |\n| 1 | 2 |\n:::\n\n:::{csv-table} CSV\n:header: X, Y\n\n1,2\n3,4\n:::\n\n:::{figure}\n:name: multi\n\n![First](first.png)\n![Second](second.png)\n\nGroup caption.\n:::\n\n:::{figure} generated.png\n:name: generated\n\nGenerated caption.\n:::\n\n:::{image} direct.png\n:alt: Direct\n:::\n';
  const document = parseIndex('a.md', source);
  assert.equal(document.diagnostics.length, 0);
  assert.equal(document.tables.length, 4);
  assert.deepEqual(document.tables.map(t => t.syntax), ['markdown', 'myst-list-table', 'myst-table', 'myst-csv-table']);
  assert.deepEqual(document.tables.map(t => t.rowCount), [2, 2, 2, 3]);
  assert.deepEqual(document.tables[1].headers, ['H1', 'H2']);
  assert.equal(document.tables[1].caption, 'Caption');
  assert.equal(document.tables[1].labels[0], 'list');
  assert.equal(document.images.length, 6);
  assert.deepEqual(document.images.slice(2, 4).map(i => i.figure?.labels), [['multi'], ['multi']]);
  assert.equal(document.images[2].figure?.id, document.images[3].figure?.id);
  assert.notEqual(document.images[2].startLine, document.images[3].startLine);
  assert.equal(document.images[2].figure?.caption, 'Group caption.');
  assert.ok(!document.targets.some(target => target.label === 'layout'));
});

test('glossary definitions include paragraphs, lists, tables and exclude adjacent terms', () => {
  const source = '# Definitions\n\n{term}`shown <MyST Markdown>`\n\n(terms)=\n:::{glossary}\nMyST Markdown\n: First paragraph.\n\n    Second paragraph.\n\n    - Bullet [[Related]]\n\n    | A | B |\n    | - | - |\n    | 1 | 2 |\n\nNext\n: Definition.\n:::\n\nOutside\n: Not a glossary term.\n';
  const document = parseIndex('terms #.md', source);
  assert.equal(document.terms.length, 2);
  assert.equal(document.glossaries[0].termCount, 2);
  assert.equal(document.glossaries[0].startLine, 5);
  const first = document.terms[0];
  assert.equal(first.id, 'terms%20%23.md#term-myst-markdown');
  assert.equal(first.identifier, 'term-myst markdown');
  const content = extract(source, first.startLine, first.endLine);
  assert.ok(content.includes('Second paragraph.') && content.includes('Bullet') && content.includes('| 1 | 2 |'));
  assert.ok(!content.includes('Next') && !content.includes(':::'));
  assert.equal(document.tables.length, 1);
  assert.equal(document.outgoing[0].target, first.identifier);
  assert.equal(document.outgoing[1].target, 'Related');
});

test('tag and typed property filters combine with AND; null counts as a property', async t => {
  const f = await fixture({ 'a.md': '---\ntags: [Project/Sub]\nstatus: draft\nnumber: 7\nflag: true\nauthor: null\nchoices: [x, y]\n---\n# A\n#본문\n', 'b.md': '---\ntags: project\nstatus: published\nnumber: "7"\n---\n# B\n' }); t.after(f.cleanup);
  assert.deepEqual((await f.cli('search', '--debug', '--tag', 'PROJECT')).json().notes.map((n: any) => n.file), ['a.md', 'b.md']);
  assert.deepEqual((await f.cli('search', '--debug', '--tag', 'project', '--exact-tag')).json().notes.map((n: any) => n.file), ['b.md']);
  assert.equal((await f.cli('search', '--debug', '--tag', 'project', '--where', '{"number":7,"flag":true,"choices":"y"}', '--has-property', 'author')).json().notes[0].file, 'a.md');
  assert.equal((await f.cli('search', '--debug', '--where', '{"number":"7"}')).json().notes[0].file, 'b.md');
  assert.equal((await f.cli('search', '--debug', '--where', '{"author":null}')).json().notes.length, 1);
  assert.equal((await f.cli('search', '--debug', '--where', '{"absent":null}')).json().notes.length, 0);
  assert.equal((await f.cli('search', '--debug', '--where', '{"a":[]}')).code, 2);
});

test('backlinks resolve files, aliases, sections, term targets and ambiguous references in a second pass', async t => {
  const f = await fixture({
    'source.md': '# Source\n[[Target#Part]] [[Alias]] [[Dup]] [[Target#^block]] [local](Target.md#part)\n{term}`shown <MyST Markdown>` {term}`Missing` {ref}`part-label` @part-label @unclassified\n',
    'Target.md': '---\naliases: Alias\n---\n# Target\n(part-label)=\n## Part\n\n:::{glossary}\nMyST Markdown\n: A definition.\n:::\n', 'one/Dup.md': '# One\n', 'two/Dup.md': '# Two\n',
  }); t.after(f.cleanup); await f.index.refresh();
  const refs = f.index.document('source.md').outgoing;
  assert.equal(refs.find(r => r.target === 'Dup')!.resolution!.status, 'ambiguous');
  assert.equal(refs.find(r => r.fragment === '^block')!.resolution!.fragmentStatus, 'missing');
  assert.equal(refs.find(r => r.kind === 'term' && r.target === 'term-myst markdown')!.resolution!.targetId, 'Target.md#term-myst-markdown');
  assert.equal(refs.find(r => r.target === 'part-label' && r.kind === 'citation')!.resolution!.targetKind, 'section');
  assert.equal(f.index.backlinks(f.index.document('Target.md')).length, 7);
  assert.equal(f.index.backlinks(f.index.document('Target.md'), 'term-myst-markdown').length, 1);
  assert.equal((await f.cli('notes', '--debug', '--unresolved')).json().notes[0].file, 'source.md');
  await f.write('Target.md', '# Changed\n'); await f.index.refresh();
  assert.equal(f.index.document('source.md').outgoing.find(r => r.target === 'Alias')!.resolution!.status, 'missing');
  assert.equal(f.index.document('source.md').outgoing.find(r => r.kind === 'term')!.resolution!.status, 'missing');
});

test('wiki precedence, explicit paths and ordinary links use their documented bases', async t => {
  const f = await fixture({ 'Name.md': '# Root\n', 'sub/Name.md': '# Local\n', 'sub/source.md': '[[Name]] [[Name.md]] [[./Name]] [[../Name]] [[sub/Name]] [relative](Name.md) [outside](../../outside.md)\n', 'deep/unique.md': '---\naliases: [Chosen]\n---\nUnique\n' }); t.after(f.cleanup); await f.index.refresh();
  const refs = f.index.document('sub/source.md').outgoing;
  assert.deepEqual(refs.slice(0, 6).map(r => r.resolution?.file), ['sub/Name.md', 'sub/Name.md', 'sub/Name.md', 'Name.md', 'sub/Name.md', 'sub/Name.md']);
  assert.equal(refs[6].resolution?.status, 'outside');
  assert.equal(f.index.resolveFile('Chosen', 'sub/source.md', true).file, 'deep/unique.md');
});

test('CLI supports project-wide lists, batch/mixed reads, duplicates and partial ambiguity', async t => {
  const a = '(g)=\n:::{glossary}\nAST\n: First definition.\n\nRole\n: A role.\n:::\n';
  const b = ':::{glossary}\nAST\n: Other definition.\n\nUnique\n: Unique definition.\n:::\n';
  const f = await fixture({ 'a.md': a, 'b.md': b }); t.after(f.cleanup);
  assert.equal((await f.cli('glossaries', '--debug')).json().glossaries.length, 2);
  assert.equal((await f.cli('terms', '--debug')).json().terms.length, 4);
  assert.equal((await f.cli('terms', '--debug', 'a.md', '--glossary', 'glossary-1')).json().terms.length, 2);
  assert.equal((await f.cli('terms', '--debug', '--glossary', 'b.md#glossary-1')).json().terms.length, 2);
  const partial = await f.cli('read-term', 'Unique', 'AST', 'Missing', '--debug');
  assert.equal(partial.code, 1); assert.equal(partial.json().complete, false);
  assert.deepEqual(partial.json().items.map((i: any) => i.status), ['ok', 'error', 'error']);
  assert.equal(partial.json().items[1].error.code, 'ambiguousTerm');
  assert.equal(partial.json().items[1].error.details.length, 2);
  assert.equal((await f.cli('read-term', 'AST', '--file', 'a.md')).stdout, 'AST\n: First definition.\n');
  const mixed = (await f.cli('read', '--id', 'b.md#term-unique', '--id', 'a.md#glossary-1', '--id', 'b.md#term-unique', '--id', 'a.md#term-role', '--debug')).json();
  assert.deepEqual(mixed.items.map((i: any) => i.kind), ['term', 'glossary', 'term']);
  assert.equal(mixed.items[1].content, a);
  assert.equal((await f.cli('read-glossary', '--id', 'a.md#glossary-1', '--id', 'b.md#glossary-1', '--debug')).json().items.length, 2);
  const markdown = await f.cli('read-term', '--id', 'a.md#term-role', '--id', 'b.md#term-unique');
  assert.ok(markdown.stdout.includes('a.md') && markdown.stdout.includes('b.md') && markdown.stdout.includes('Unique definition.'));
  assert.ok(!markdown.stdout.includes('term-role') && !markdown.stdout.includes('term-unique'));
  assert.equal((await f.cli('read-term', '--id', 'a.md#term-role', 'Role', '--debug')).code, 2);
  assert.equal((await f.cli('read-term', '--id', 'a.md#term-role', '--id', 'b.md#term-unique', '--source-hash', hash(a), '--debug')).code, 2);
});

test('section reads verify fresh source hashes and section-scoped lists include descendants', async t => {
  const source = '(parent)=\n# Parent\nBody\n## Child\n![Image](a.png)\n# Next\nEnd\n';
  const f = await fixture({ 'a.md': source, 'a.png': 'image' }); t.after(f.cleanup);
  const listed = (await f.cli('sections', 'a.md', '--debug')).json();
  const read = await f.cli('read-section', 'a.md', '--label', 'parent', '--no-children', '--source-hash', listed.sourceHash, '--debug');
  assert.equal(read.json().content, '(parent)=\n# Parent\nBody\n');
  assert.equal((await f.cli('images', '--debug', 'a.md', '--section', 'parent')).json().images.length, 1);
  assert.equal((await f.cli('images', '--debug', 'a.md', '--section', 'next')).json().images.length, 0);
  await f.write('a.md', source.replace('Body', 'Changed'));
  const stale = await f.cli('read-section', 'a.md', '--title', 'Parent', '--source-hash', listed.sourceHash, '--debug');
  assert.equal(stale.code, 1); assert.equal(stale.json().error.code, 'documentChanged');
  assert.equal((await f.cli('sections', '../outside.md', '--debug')).json().error.code, 'outsideRoot');
});

test('CLI sections list titles by hierarchy and title reads retain exact source and debug metadata', async t => {
  const source = 'Intro.\r\n\r\n(parent)=\r\n# **설치**\r\nParent body.\r\n### macOS\r\nChild body.\r\n# End\r\nDone.\r\n';
  const f = await fixture({ 'guide.md': source, 'empty.md': '', 'body.md': 'Body only.' }); t.after(f.cleanup);
  const outline = await f.cli('sections', 'guide.md');
  assert.equal(outline.code, 0);
  assert.equal(outline.stdout, '[preamble]\n설치\n  macOS\nEnd\n');
  assert.equal(outline.stderr, '');
  const detailed = (await f.cli('sections', 'guide.md', '--debug')).json();
  assert.equal(detailed.complete, true);
  assert.equal(detailed.sourceHash, hash(source));
  assert.deepEqual(detailed.sections[1].labels, ['parent']);
  assert.ok(detailed.sections[1].ownEndLine < detailed.sections[1].endLine);
  const own = await f.cli('read-section', 'guide.md', '--title', '설치', '--no-children');
  assert.equal(own.code, 0);
  assert.equal(own.stdout, '(parent)=\r\n# **설치**\r\nParent body.\r\n');
  assert.equal((await f.cli('read-section', 'guide.md', '--title', 'macOS')).stdout, '### macOS\r\nChild body.\r\n');
  assert.equal((await f.cli('read-section', 'guide.md', '--title', 'end', '--debug')).json().error.code, 'sectionNotFound');
  assert.equal((await f.cli('sections', 'empty.md')).stdout, '');
  assert.equal((await f.cli('sections', 'body.md')).stdout, '[preamble]\n');
  assert.equal((await f.cli('read-section', 'body.md', '--id', 'preamble')).stdout, 'Body only.');
  for (const args of [
    ['--title', 'macOS', '--id', 'macos'], ['--title', 'macOS', '--label', 'parent'],
    ['--title', 'macOS', '--heading-path', '["설치","macOS"]'], ['--title', 'macOS', '--title', 'End'],
    ...['broken', 'null', '[]', '[""]', '["설치",2]'].map(value => ['--heading-path', value])
  ]) assert.equal((await f.cli('read-section', 'guide.md', ...args, '--debug')).code, 2);
  const missing = await f.cli('sections', 'missing.md');
  assert.equal(missing.code, 1); assert.equal(missing.stdout, ''); assert.match(missing.stderr, /fileNotFound/);
  const invalid = await f.cli('sections');
  assert.equal(invalid.code, 2); assert.equal(invalid.stdout, ''); assert.match(invalid.stderr, /invalidArguments/);
});

test('duplicate section titles require paths, identical paths require IDs, and errors retain candidates', async t => {
  const source = '# Linux > Desktop\n## Setup\nFirst.\n# macOS\n## Setup\nMac.\n# Linux > Desktop\n## Setup\nSecond.\n';
  const f = await fixture({ 'guide.md': source }); t.after(f.cleanup);
  const ambiguous = await f.cli('read-section', 'guide.md', '--title', 'Setup', '--debug');
  assert.equal(ambiguous.code, 1);
  assert.equal(ambiguous.json().error.code, 'ambiguousSection');
  assert.deepEqual(ambiguous.json().error.details, [
    { title: 'Setup', headingPath: ['Linux > Desktop', 'Setup'], id: 'setup' },
    { title: 'Setup', headingPath: ['macOS', 'Setup'] },
    { title: 'Setup', headingPath: ['Linux > Desktop', 'Setup'], id: 'setup-2' },
  ]);
  const plainError = await f.cli('read-section', 'guide.md', '--title', 'Setup');
  assert.equal(plainError.stdout, ''); assert.match(plainError.stderr, /ambiguousSection/);
  assert.equal(plainError.stderr.split('\n').slice(1).join('\n'), '  - Setup (Linux > Desktop > Setup; id: setup)\n  - Setup (macOS > Setup)\n  - Setup (Linux > Desktop > Setup; id: setup-2)\n');
  const mac = await f.cli('read-section', 'guide.md', '--heading-path', '["macOS","Setup"]');
  assert.equal(mac.code, 0); assert.equal(mac.stdout, '## Setup\nMac.\n');
  const repeated = await f.cli('read-section', 'guide.md', '--heading-path', '["Linux > Desktop","Setup"]', '--debug');
  assert.equal(repeated.json().error.code, 'ambiguousSection');
  assert.deepEqual(repeated.json().error.details.map((candidate: any) => candidate.id), ['setup', 'setup-2']);
  assert.equal((await f.cli('read-section', 'guide.md', '--id', 'setup-2')).stdout, '## Setup\nSecond.\n');
  assert.equal((await f.cli('read-section', 'guide.md', '--heading-path', '["Setup"]', '--debug')).json().error.code, 'sectionNotFound');
});

test('glossaries read by owning title or full heading path and retain exact directive source', async t => {
  const first = '(first)=\r\n:::{glossary}\r\nAST\r\n: First definition.\r\n:::\r\n';
  const second = ':::{glossary}\r\nRole\r\n: Second definition.\r\n:::\r\n';
  const f = await fixture({ 'guide.md': `# Linux\r\n## Terms\r\n${first}# macOS\r\n## Terms\r\n${second}`, 'single.md': `# Definitions\r\n${first}` }); t.after(f.cleanup);
  const listed = await f.cli('glossaries', 'guide.md');
  assert.equal(listed.stdout, '- Linux > Terms (guide.md; 1 term)\n- macOS > Terms (guide.md; 1 term)\n');
  const ambiguous = await f.cli('read-glossary', 'guide.md', '--title', 'Terms', '--json');
  assert.equal(ambiguous.code, 1); assert.equal(ambiguous.json().error.code, 'ambiguousGlossary');
  assert.deepEqual(ambiguous.json().error.candidates, [
    { title: 'Terms', headingPath: ['Linux', 'Terms'], file: 'guide.md' },
    { title: 'Terms', headingPath: ['macOS', 'Terms'], file: 'guide.md' },
  ]);
  assert.equal((await f.cli('read-glossary', 'guide.md', '--heading-path', '["Linux","Terms"]')).stdout, first);
  assert.equal((await f.cli('read-glossary', 'single.md', '--title', 'Definitions')).stdout, first);
  const compact = (await f.cli('read-glossary', 'guide.md', '--heading-path', '["macOS","Terms"]', '--json')).json();
  assert.deepEqual(compact, { complete: true, items: [{ kind: 'glossary', file: 'guide.md', content: second }] });
  const missing = await f.cli('read-glossary', 'guide.md', '--title', 'Linux');
  assert.equal(missing.code, 1); assert.equal(missing.stdout, ''); assert.match(missing.stderr, /glossaryNotFound/);
  for (const args of [[], ['guide.md'], ['--title', 'Terms'], ['guide.md', '--title', 'Terms', '--heading-path', '["Linux","Terms"]'],
    ['guide.md', '--id', 'guide.md#glossary-1'], ['guide.md', '--heading-path', '[]']])
    assert.equal((await f.cli('read-glossary', ...args)).code, 2);
});

test('glossaries sharing one heading require listed IDs instead of choosing the first', async t => {
  const first = ':::{glossary}\nAST\n: First.\n:::\n';
  const second = ':::{glossary}\nAPI\n: Second.\n:::\n';
  const f = await fixture({ 'guide.md': `# Terms\n${first}\n${second}` }); t.after(f.cleanup);
  const selected = await f.cli('read-glossary', 'guide.md', '--title', 'Terms', '--json');
  assert.equal(selected.json().error.code, 'ambiguousGlossary');
  assert.deepEqual(selected.json().error.candidates.map((candidate: any) => candidate.id), ['guide.md#glossary-1', 'guide.md#glossary-2']);
  assert.match((await f.cli('glossaries')).stdout, /id: guide.md#glossary-2/);
  assert.equal((await f.cli('read-glossary', '--id', 'guide.md#glossary-2')).stdout, second);
});

test('disk cache reuses parsed records, rebuilds corruption/version changes and updates deletions/assets', async t => {
  const f = await fixture({ 'a.md': '# A\nPrivate body text.\n[[B]] ![asset](a.png)\n', 'b.markdown': '# B\n' }); t.after(f.cleanup);
  await f.index.refresh(); assert.equal(f.index.stats.parsed, 2);
  const stored = await fs.readFile(f.index.cacheFile, 'utf8'); assert.ok(!stored.includes('Private body text.'));
  const second = new MarkdownIndex(f.root, f.cache); await second.refresh(); assert.equal(second.stats.reused, 2);
  assert.equal(second.data.generation, f.index.data.generation);
  await f.write('a.png', 'image'); await second.refresh(); assert.equal(second.document('a.md').images[0].resolution?.status, 'found'); assert.equal(second.stats.parsed, 0);
  const assetSnapshot = JSON.parse(await fs.readFile(second.cacheFile, 'utf8')); assert.equal(assetSnapshot.documents[0].images[0].resolution.status, 'found');
  await fs.unlink(path.join(f.root, 'b.markdown')); await second.refresh(); assert.equal(second.stats.removed, 1); assert.equal(second.document('a.md').outgoing[0].resolution?.status, 'missing');
  await fs.writeFile(second.cacheFile, '{corrupt'); await second.refresh(); assert.equal(second.stats.parsed, 1);
  const wrongVersion = JSON.parse(await fs.readFile(second.cacheFile, 'utf8')); wrongVersion.parserVersion = 'old'; await fs.writeFile(second.cacheFile, JSON.stringify(wrongVersion));
  await second.refresh(); assert.equal(second.stats.parsed, 1);
  await second.refresh(true); assert.equal(second.stats.parsed, 1);
});

test('same-size edits and duplicate term changes refresh hashes and references without reparsing unchanged sources', async t => {
  const f = await fixture({ 'source.md': '{term}`AST`\n', 'a.md': ':::{glossary}\nAST\n: First.\n:::\n', 'b.md': ':::{glossary}\nAST\n: Other.\n:::\n' }); t.after(f.cleanup);
  await f.index.refresh(); assert.equal(f.index.document('source.md').outgoing[0].resolution?.status, 'ambiguous');
  const before = await fs.stat(path.join(f.root, 'b.md'));
  await f.write('b.md', ':::{glossary}\nNEW\n: Other.\n:::\n'); await fs.utimes(path.join(f.root, 'b.md'), before.atime, before.mtime);
  await f.index.refresh(); assert.equal(f.index.stats.parsed, 1); assert.equal(f.index.stats.reused, 2);
  assert.equal(f.index.document('source.md').outgoing[0].resolution?.targetId, 'a.md#term-ast');
  await fs.rename(path.join(f.root, 'a.md'), path.join(f.root, 'renamed.md')); await f.index.refresh();
  assert.equal(f.index.document('source.md').outgoing[0].resolution?.targetId, 'renamed.md#term-ast');
  await fs.unlink(path.join(f.root, 'renamed.md')); await f.index.refresh();
  assert.equal(f.index.document('source.md').outgoing[0].resolution?.status, 'missing');
});

test('separate CLI processes share a cache safely, including concurrent updates and stale locks', async t => {
  const f = await fixture({ 'a.md': '# A\n', 'b.md': '# B\n' }); t.after(f.cleanup);
  const argv = [path.resolve('dist/cli.cjs'), 'index', '--root', f.root, '--cache-dir', f.cache, '--debug'];
  const first = JSON.parse((await execute(process.execPath, argv)).stdout); assert.equal(first.parsed, 2);
  const results = await Promise.all(Array.from({ length: 4 }, () => execute(process.execPath, argv)));
  for (const result of results) { assert.equal(JSON.parse(result.stdout).reused, 2); assert.equal(JSON.parse(result.stdout).generation, first.generation); }
  const lock = path.join(path.dirname(f.index.cacheFile), 'lock'); await fs.mkdir(lock); await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: 2147483647, owner: 'dead-process' }));
  const recovered = await Promise.all(Array.from({ length: 4 }, () => execute(process.execPath, argv)));
  for (const result of recovered) assert.equal(JSON.parse(result.stdout).reused, 2);
  await fs.access(f.index.cacheFile);
});

test('labels include separated label lines; math, empty links and MyST embeds resolve semantic targets', async t => {
  const f = await fixture({
    'a.md': '[](glossary-label) [](#equation) {ref}`image-label`\n\n:::{embed} #glossary-label\n:::\n',
    'b.md': '(glossary-label)=\n\n:::{glossary}\nWord\n: Definition.\n:::\n\n$$\nx=1\n$$ (equation)\n\n(image-label)=\n\n:::{image} asset.png\n:::\n',
    'asset.png': 'image',
  }); t.after(f.cleanup); await f.index.refresh();
  assert.equal(f.index.document('b.md').glossaries[0].startLine, 1);
  assert.equal(f.index.document('b.md').images[0].startLine, 12);
  const refs = f.index.document('a.md').outgoing;
  assert.deepEqual(refs.map(r => r.resolution?.targetKind), ['glossary', 'math', 'image', 'glossary']);
  assert.equal(refs[0].resolution?.targetId, 'b.md#glossary-1');
  assert.equal((await f.cli('read-glossary', '--id', 'b.md#glossary-1')).stdout, '(glossary-label)=\n\n:::{glossary}\nWord\n: Definition.\n:::\n');
  assert.equal((await f.cli('read-section', 'b.md', '--label', 'image-label', '--debug')).json().error.code, 'notASection');
});

test('declared external tables retain metadata without loading data, including unsupported parser declarations', () => {
  const document = parseIndex('a.md', ':::{csv-table} External CSV\n:file: data.csv\n:::\n\n:::{figure} #notebook-table\n:kind: table\n\nTable caption.\n:::\n\n:::{code} md\n:::{table} Not a real table\n:::\n:::\n');
  assert.equal(document.tables.length, 2);
  assert.ok(document.tables.every(table => table.contentStatus === 'referenceOnly' && table.rowCount === null));
  assert.equal(document.tables[1].caption, 'Table caption.');
  assert.equal(document.images.length, 0);
  assert.ok(document.diagnostics.some(d => d.message.includes('csv-table')));
});

test('implicit MyST heading references prefer local targets and exact Markdown fragments select unique section IDs', async t => {
  const f = await fixture({ 'a.md': '# Heading Name\n@heading-name [](heading-name)\n\n## Same\nOne\n## Same\nTwo\n[exact](#same) [[#Same]]\n', 'b.md': '# Heading Name\nOther\n' }); t.after(f.cleanup); await f.index.refresh();
  const refs = f.index.document('a.md').outgoing;
  assert.equal(refs[0].resolution?.file, 'a.md'); assert.equal(refs[1].resolution?.file, 'a.md');
  assert.equal(refs[2].resolution?.targetId, 'same'); assert.equal(refs[2].resolution?.fragmentStatus, 'found');
  assert.equal(refs[3].resolution?.fragmentStatus, 'ambiguous');
  assert.equal((await f.cli('read-section', 'a.md', '--label', 'heading-name', '--debug')).json().section.id, 'heading-name');
});

test('text-bearing label fragments resolve project labels, preserve local heading links and refresh without reparsing', async t => {
  const f = await fixture({ 'target.md': '(parts:site)=\n# Site parts\n',
    'source.md': '# Local\n[site parts](#parts:site) [encoded](#parts%3Asite) [heading](#local) [missing](#unknown)\n',
    'other.md': '# Local\n[explicit path](source.md#local) [[#Local]]\n' }); t.after(f.cleanup);
  await f.index.refresh();
  const refs = f.index.document('source.md').outgoing;
  assert.deepEqual(refs.slice(0, 2).map(r => [r.resolution?.file, r.resolution?.fragmentStatus]), [['target.md', 'found'], ['target.md', 'found']]);
  assert.equal(refs[2].resolution?.file, 'source.md'); assert.equal(refs[2].resolution?.targetId, 'local');
  assert.equal(refs[3].resolution?.file, 'source.md'); assert.equal(refs[3].resolution?.fragmentStatus, 'missing');
  assert.deepEqual(f.index.document('other.md').outgoing.map(r => r.resolution?.file), ['source.md', 'other.md']);
  assert.equal(f.index.backlinks(f.index.document('target.md')).length, 2);
  const snapshot = JSON.parse(await fs.readFile(f.index.cacheFile, 'utf8'));
  snapshot.documents.find((d: any) => d.file === 'source.md').outgoing[0].resolution = { status: 'found', file: 'source.md', fragmentStatus: 'missing' };
  await fs.writeFile(f.index.cacheFile, JSON.stringify(snapshot));
  await f.index.refresh(); assert.equal(f.index.stats.parsed, 0); assert.equal(f.index.document('source.md').outgoing[0].resolution?.file, 'target.md');
  await f.write('duplicate.md', '(parts:site)=\n# Duplicate\n'); await f.index.refresh();
  assert.equal(f.index.document('source.md').outgoing[0].resolution?.status, 'ambiguous');
});

test('local MyST config and frontmatter overrides invalidate parsing; bibliography citations are excluded', async t => {
  const f = await fixture({ 'myst.yml': 'extends: base.yml\nproject:\n  bibliography: refs.bib\n', 'base.yml': 'project:\n  settings:\n    parser:\n      dollarmath: false\n', 'refs.bib': '@article{known, title={Title}, author={Author}, year={2025}}\n',
    'a.md': '# A\n$[[InMath]]$ @known @unknown\n', 'b.md': '---\nsettings:\n  parser:\n    dollarmath: true\n---\n# B\n$[[InMath]]$\n' }); t.after(f.cleanup);
  await f.index.refresh();
  assert.ok(f.index.document('a.md').outgoing.some(r => r.target === 'InMath'));
  assert.ok(!f.index.document('b.md').outgoing.some(r => r.target === 'InMath'));
  assert.equal(f.index.document('a.md').outgoing.find(r => r.target === 'known')!.resolution!.status, 'citation');
  assert.equal(f.index.document('a.md').outgoing.find(r => r.target === 'unknown')!.resolution!.status, 'missing');
  await f.write('base.yml', 'project:\n  settings:\n    parser:\n      dollarmath: true\n'); await f.index.refresh();
  assert.ok(!f.index.document('a.md').outgoing.some(r => r.target === 'InMath'));
  assert.ok(f.index.stats.parsed > 0);
});

test('excluded paths and symlinks cannot become indexed or readable; invalid documents are partial', async t => {
  const f = await fixture({ 'a.md': '# A\n', '.obsidian/secret.md': '# Secret\n', '.hidden.md': '# Hidden\n', 'node_modules/module.md': '# Module\n', '_build/built.md': '# Build\n', '.chromaignore': '.obsidian/\n.hidden.md\nnode_modules/\n_build/\n', 'bad.md': '---\nduplicate: 1\nduplicate: 2\n---\n# Still parsed\n', 'large.md': 'x'.repeat(2 * 1024 * 1024 + 1) }); t.after(f.cleanup);
  await fs.writeFile(path.join(f.directory, 'outside.md'), '# Outside\n');
  await fs.symlink(path.join(f.directory, 'outside.md'), path.join(f.root, 'link.md'));
  await fs.symlink(f.directory, path.join(f.root, 'linked-dir'));
  const result = await f.cli('notes', '--debug'); assert.equal(result.code, 1); assert.equal(result.json().complete, false);
  assert.deepEqual(result.json().notes.map((n: any) => n.file), ['a.md', 'bad.md', 'large.md']);
  assert.ok(result.json().diagnostics.some((d: any) => d.file === 'large.md'));
  const partialOutline = await f.cli('sections', 'bad.md');
  assert.equal(partialOutline.code, 0); assert.equal(partialOutline.stdout, 'Still parsed\n'); assert.match(partialOutline.stderr, /bad.md/); assert.doesNotMatch(partialOutline.stderr, /large.md/);
  assert.equal((await f.cli('sections', 'bad.md', '--strict')).code, 1);
  assert.equal((await f.cli('sections', 'bad.md', '--debug')).json().sections[0].title, 'Still parsed');
  assert.equal((await f.cli('sections', 'link.md', '--debug')).json().error.code, 'fileNotFound');
});

test('hidden paths are indexed and resolvable unless excluded by .chromaignore', async t => {
  const f = await fixture({ 'a.md': '# A\nSee [Guide](.claude/guide.md).\n', '.claude/guide.md': '# Claude Guide\n' }); t.after(f.cleanup);
  const notes = await f.cli('notes', '--json');
  assert.equal(notes.code, 0); assert.equal(notes.json().complete, true);
  assert.deepEqual(notes.json().notes.map((n: any) => n.file), ['.claude/guide.md', 'a.md']);
  const backlinks = await f.cli('backlinks', '.claude/guide.md', '--json');
  assert.equal(backlinks.code, 0); assert.equal(backlinks.json().complete, true);
  assert.equal(backlinks.json().backlinks.length, 1);
  assert.equal(backlinks.json().backlinks[0].file, 'a.md');
});

test('diagnostics command summarizes warnings and errors without dumping document records', async t => {
  const f = await fixture({ 'ok.md': '# Ok\n', 'bad.md': '# Bad\n{unknown}`x`\n', 'front.md': '---\na: 1\na: 2\n---\n# Front\n' }); t.after(f.cleanup);
  const all = await f.cli('diagnostics', '--json');
  assert.equal(all.code, 1); assert.equal(all.stderr, '');
  const json = all.json();
  assert.equal(json.complete, false);
  assert.ok(json.summary.some((s: any) => s.code === 'mystSyntax' && s.count === 1 && s.files === 1));
  assert.ok(json.summary.some((s: any) => s.code === 'invalidFrontmatter' && s.count === 1 && s.files === 1));
  assert.equal(json.entries.length, 2);
  const filtered = await f.cli('diagnostics', '--code', 'mystSyntax', '--json');
  assert.equal(filtered.code, 1); assert.equal(filtered.json().entries.length, 1);
  assert.equal(filtered.json().entries[0].file, 'bad.md');
  const clean = await f.cli('diagnostics', 'ok.md');
  assert.equal(clean.code, 0); assert.equal(clean.stdout, 'No diagnostics.\n');
  const text = await f.cli('diagnostics', 'bad.md');
  assert.equal(text.code, 1); assert.match(text.stdout, /Summary:/); assert.match(text.stdout, /bad\.md:2 \[error\] mystSyntax/);
});

test('.chromaignore uses gitignore syntax for traversal, reads and invalid configuration', async t => {
  const f = await fixture({ 'a.md': '# A\n', 'archive/old.md': '# Old\n', 'archive/keep.md': '# Keep\n', 'notes/b.md': '# B\n', 'notes/tmp.md': '# Tmp\n', '.chromaignore': 'archive/\n!archive/keep.md\n**/tmp.md\n' }); t.after(f.cleanup);
  const result = await f.cli('notes', '--debug');
  assert.equal(result.code, 0);
  assert.deepEqual(result.json().notes.map((n: any) => n.file), ['a.md', 'notes/b.md']);
  assert.equal((await f.cli('sections', 'archive/old.md', '--debug')).json().error.code, 'fileNotFound');
  await f.write('.chromaignore', 'notes/\n');
  assert.deepEqual((await f.cli('notes', '--debug')).json().notes.map((n: any) => n.file), ['a.md', 'archive/keep.md', 'archive/old.md']);
  await fs.rm(path.join(f.root, '.chromaignore'));
  await fs.mkdir(path.join(f.root, '.chromaignore'));
  const invalid = await f.cli('notes', '--debug');
  assert.equal(invalid.code, 1);
  assert.ok(invalid.json().diagnostics.some((d: any) => d.code === 'invalidIgnoreFile'));
  assert.equal(invalid.json().notes.length, 5, 'Built-in exclusions still apply when the ignore file is unusable');
});

test('{src} labels are indexed as references and resolve to local and cross-file targets', async t => {
  const f = await fixture({ 'a.md': '# A\nClaim{src}`s1, s2, missing`.\n\n(s1)=\n`One.kt#L1`\n', 'b.md': '(s2)=\n# Two\n' }); t.after(f.cleanup);
  await f.index.refresh();
  const references = f.index.document('a.md').outgoing;
  assert.deepEqual(references.map(item => [item.kind, item.target, item.syntax, item.raw]),
    [['ref', 's1', 'myst', '{src}`s1, s2, missing`'], ['ref', 's2', 'myst', '{src}`s1, s2, missing`'], ['ref', 'missing', 'myst', '{src}`s1, s2, missing`']]);
  assert.deepEqual(references.map(item => item.resolution?.file ?? null), ['a.md', 'b.md', null]);
  assert.equal(f.index.document('a.md').diagnostics.some(item => /unknown role/.test(item.message)), false);
});

test('CLI supports progressive per-command --help output', async () => {
  const run = async (...args: string[]) => {
    let stdout = '', stderr = '';
    const code = await runCli(args, { stdout: v => { stdout += v; }, stderr: v => { stderr += v; } });
    return { code, stdout, stderr };
  };
  const root = await run('--help');
  assert.equal(root.code, 0); assert.equal(root.stderr, '');
  assert.match(root.stdout, /markdown-chroma <command> --help/);
  assert.match(root.stdout, /markdown-chroma --setup-help/);
  assert.match(root.stdout, /markdown-chroma --tutorial/);
  assert.match(root.stdout, /markdown-chroma --plugin-tutorial/);
  assert.match(root.stdout, /read --select/);
  assert.match(root.stdout, /backlinks \(--label/);
  assert.doesNotMatch(root.stdout, /definitionHeading:/);
  const setupHelpFlag = await run('--setup-help');
  const setupHelpCmd = await run('help', 'setup');
  assert.equal(setupHelpFlag.code, 0); assert.equal(setupHelpFlag.stderr, '');
  assert.equal(setupHelpFlag.stdout, setupHelpCmd.stdout);
  assert.match(setupHelpFlag.stdout, /chroma\.index\.yml/);
  assert.match(setupHelpFlag.stdout, /--allow-validators/);
  const tutorialFlag = await run('--tutorial');
  const tutorialCmd = await run('tutorial');
  assert.equal(tutorialFlag.code, 0); assert.equal(tutorialFlag.stderr, '');
  assert.equal(tutorialCmd.code, 0); assert.equal(tutorialCmd.stderr, '');
  assert.equal(tutorialFlag.stdout, tutorialCmd.stdout);
  assert.match(tutorialFlag.stdout, /chroma\.index\.yml/);
  assert.match(tutorialFlag.stdout, /--checks/);
  assert.match(tutorialFlag.stdout, /--strict/);
  assert.match(tutorialFlag.stdout, /backlinks --term/);
  assert.match(tutorialFlag.stdout, /read-section/);
  assert.match(tutorialFlag.stdout, /--plugin-tutorial/);
  assert.doesNotMatch(tutorialFlag.stdout, /export default/);
  const pluginTutorialFlag = await run('--plugin-tutorial');
  const pluginTutorialCmd = await run('plugin-tutorial');
  assert.equal(pluginTutorialFlag.code, 0); assert.equal(pluginTutorialFlag.stderr, '');
  assert.equal(pluginTutorialCmd.code, 0); assert.equal(pluginTutorialCmd.stderr, '');
  assert.equal(pluginTutorialFlag.stdout, pluginTutorialCmd.stdout);
  assert.match(pluginTutorialFlag.stdout, /project\.plugins/);
  assert.match(pluginTutorialFlag.stdout, /--allow-project-plugins/);
  assert.match(pluginTutorialFlag.stdout, /chroma\.index\.yml/);
  assert.match(pluginTutorialFlag.stdout, /term_directives/);
  const indexHelp = await run('index', '--help');
  assert.equal(indexHelp.code, 0);
  assert.match(indexHelp.stdout, /chroma\.index\.yml/);
  assert.match(indexHelp.stdout, /\.chromaignore/);
  assert.match(indexHelp.stdout, /plugins:/);
  assert.equal((await run('help', 'index')).stdout, indexHelp.stdout);
  const diagHelp = await run('diagnostics', '--help');
  assert.equal(diagHelp.code, 0);
  assert.match(diagHelp.stdout, /--code <code>/);
  assert.match(diagHelp.stdout, /chroma\.index\.yml/);
  const sectionHelp = await run('read-section', '--help');
  assert.equal(sectionHelp.code, 0);
  assert.match(sectionHelp.stdout, /--heading-path/);
  assert.match(sectionHelp.stdout, /--no-children/);
});

test('check validates directory links, ignoreAnchors, excludeOutgoing, --include, --no-cache and backlinks #anchor', async t => {
  const f = await fixture({
    'chroma.index.yml': 'version: 1\ncheck:\n  ignoreAnchors:\n    - "^fb-"\n  excludeOutgoing:\n    - "docs/archive/**"\n',
    'docs/inbox/item.md': '# Item\n',
    'docs/archive/old.md': '# Old\nSee [Broken](does-not-exist.md).\n',
    '.aide/guide/organizer.md': '# Organizer\n\n## Before Delegating\nRule body.\n\n## Other\nOther body.\n',
    'docs/guide.md': [
      '# Guide',
      'Dir link: [Inbox](inbox/) and [Archive](archive/old.md).',
      'Feedback anchor: [FB](inbox/item.md#fb-20261206-1848).',
      'Section ref: [Before](../.aide/guide/organizer.md#before-delegating) and [Other](../.aide/guide/organizer.md#other).',
      'Term ref: [Term](terms.md#term-ast).',
    ].join('\n') + '\n',
    'docs/terms.md': '# Terms\n\n:::{glossary}\nAST\n: Abstract syntax tree.\n:::\n',
  }); t.after(f.cleanup);
  const emptyCache = path.join(f.directory, 'unused-cache');
  const clean = await runCli(['check', '--root', f.root, '--cache-dir', emptyCache, '--no-cache', '--include', 'docs/**', '--include', '.aide/guide/**', '--json'], {
    stdout: () => {}, stderr: () => {},
  });
  assert.equal(clean, 0);
  await assert.rejects(fs.stat(emptyCache), { code: 'ENOENT' });

  // Anchor-filtered backlinks via file#anchor
  const bl = await f.cli('backlinks', '.aide/guide/organizer.md#before-delegating', '--json');
  assert.equal(bl.code, 0);
  const blData = bl.json();
  assert.equal(blData.complete, true);
  assert.equal(blData.anchor, 'before-delegating');
  assert.equal(blData.backlinks.length, 1);
  assert.equal(blData.backlinks[0].file, 'docs/guide.md');
  assert.match(blData.backlinks[0].text, /#before-delegating/);

  // Broken directory anchor, missing file, and missing heading fail with exit 1
  await f.write('docs/broken.md', '# Broken\n[DirAnchor](inbox/#nope) [Missing](missing.md) [BadAnchor](inbox/item.md#nope)\n');
  const bad = await f.cli('check', '--no-cache', '--json');
  assert.equal(bad.code, 1);
  const badData = bad.json();
  assert.equal(badData.complete, false);
  assert.equal(badData.brokenCount, 3);
  assert.deepEqual(badData.broken.map((b: any) => [b.kind, b.status]).sort(), [
    ['anchor', 'missing'],
    ['anchor', 'missing'],
    ['file', 'missing'],
  ]);
});

test('check supports --checks and chroma.index.yml check.checks while ignoring numeric @2.6 citations', async t => {
  const f = await fixture({
    'chroma.index.yml': 'version: 1\ncheck:\n  checks:\n    - file\n    - anchor\n',
    'docs/a.md': '# A\nSee @2.6 and @2026-01 and @missing-cite and {term}`MissingTerm` and [Good](b.md#sec).\n',
    'docs/b.md': '---\ndup: 1\ndup: 2\n---\n# B\n\n## Sec\nSee [A](a.md) and {term}`Worker`.\n',
    'docs/terms.md': ':::{term-def} Worker; Worker session\nDefinition.\n:::\n',
  }); t.after(f.cleanup);

  // Configured check.checks (file, anchor) passes with exit 0 even with invalidFrontmatter and unresolved term/citation
  const configured = await f.cli('check', '--no-cache', '--json');
  assert.equal(configured.code, 0);
  assert.equal(configured.json().brokenCount, 0);
  assert.equal(configured.json().complete, false);
  assert.ok(configured.json().diagnosticsCount >= 1);

  // --strict on check fails when checked files have diagnostics
  assert.equal((await f.cli('check', '--no-cache', '--strict', '--json')).code, 1);

  // Explicit --checks term catches the unresolved term
  const termOnly = await f.cli('check', '--no-cache', '--checks', 'term', '--json');
  assert.equal(termOnly.code, 1);
  assert.equal(termOnly.json().brokenCount, 1);
  assert.equal(termOnly.json().broken[0].kind, 'term');

  // Explicit --checks citation catches @missing-cite but NOT @2.6 or @2026-01
  const citeOnly = await f.cli('check', '--no-cache', '--checks', 'citation', '--json');
  assert.equal(citeOnly.code, 1);
  assert.equal(citeOnly.json().brokenCount, 1);
  assert.equal(citeOnly.json().broken[0].target, 'missing-cite');

  // Invalid frontmatter still indexes headings, anchors, outgoing links, and {term}
  const backlinks = await f.cli('backlinks', 'docs/b.md#sec', '--no-cache', '--json');
  assert.equal(backlinks.code, 0);
  assert.equal(backlinks.json().complete, false);
  assert.ok(backlinks.json().diagnosticsCount >= 1);
  assert.equal(backlinks.json().backlinks.length, 1);
  assert.equal(backlinks.json().backlinks[0].file, 'docs/a.md');
  assert.equal((await f.cli('backlinks', 'docs/b.md#sec', '--no-cache', '--strict')).code, 1);
  assert.equal((await f.cli('read-section', 'docs/b.md', '--title', 'Sec', '--no-cache')).code, 0);
  assert.equal((await f.cli('search', '--has-property', 'nonexistent', '--no-cache')).code, 0);
  assert.equal((await f.cli('terms', '--no-cache')).code, 0);
  assert.equal((await f.cli('read-term', 'Worker', '--no-cache')).code, 0);

  // Invalid --checks rejects with exit 2
  assert.equal((await f.cli('check', '--checks', 'bogus')).code, 2);
});

test('inline code spans with ${VAR} do not trigger math/role misparsing', () => {
  const line = '`${NAME}` inside HTTP/stdio fields (**${API_HOST}: URL**) `${NAME}` fields aren\'t auto-masked; `${cwd}`/`${node}` resolve natively;';
  const parsed = parseIndex('presentation.md', line);
  assert.deepEqual(parsed.diagnostics, []);
});

test('lenient frontmatter recovers unquoted colons with warningsCount while reporting unrecoverable skippedFrontmatterCount', async t => {
  const f = await fixture({
    'recovered.md': '---\ntitle: Recovered note\ndescription: Subagent: handoff context\n---\n# Recovered note\n',
    'broken.md': '---\ntitle: Broken\nfoo: 1\nfoo: 2\n---\n# Broken\n',
  }); t.after(f.cleanup);

  // Recovered document keeps complete: true with warningsCount, while broken.md keeps index complete: false
  const recoveredSections = await f.cli('sections', 'recovered.md', '--json');
  assert.equal(recoveredSections.code, 0);
  assert.equal(recoveredSections.json().complete, true);
  assert.equal(recoveredSections.json().warningsCount, 1);

  const indexRes = await f.cli('index', '--json');
  assert.equal(indexRes.code, 1);
  assert.equal(indexRes.json().complete, false);
  assert.equal(indexRes.json().errorsCount, 1);
  assert.equal(indexRes.json().warningsCount, 1);

  const searchRes = await f.cli('search', '--has-property', 'description', '--json');
  assert.equal(searchRes.code, 0);
  assert.equal(searchRes.json().complete, false);
  assert.equal(searchRes.json().skippedFrontmatterCount, 1);
  assert.deepEqual(searchRes.json().notes.map((n: any) => n.file), ['recovered.md']);

  const strict = await f.cli('sections', 'recovered.md', '--strict', '--json');
  assert.equal(strict.code, 1);

  // Disabling lenient frontmatter restores strict YAML error on recovered.md
  await f.write('chroma.index.yml', 'version: 1\nfrontmatter:\n  lenient: false\n');
  const strictSearch = await f.cli('search', '--has-property', 'description', '--json');
  assert.equal(strictSearch.json().skippedFrontmatterCount, 2);
  assert.equal(strictSearch.json().notes.length, 0);
});

test('single-file fast path bypasses index lock for sections, read-section, read-frontmatter, tables, images, and search-text', async t => {
  const f = await fixture({
    'guide.md': '---\ntitle: Guide\n---\n# Guide\nBody text with needle.\n\n![Pic](pic.png)\n\n| A | B |\n| - | - |\n| 1 | 2 |\n',
    'pic.png': 'png',
  }); t.after(f.cleanup);
  const lock = path.join(path.dirname(f.index.cacheFile), 'lock');
  await fs.mkdir(lock, { recursive: true });
  await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, owner: 'test-lock' }));
  try {
    assert.equal((await f.cli('sections', 'guide.md', '--json')).code, 0);
    assert.equal((await f.cli('read-section', 'guide.md', '--line', '5', '--json')).code, 0);
    assert.equal((await f.cli('read-frontmatter', 'guide.md', '--json')).code, 0);
    assert.equal((await f.cli('tables', 'guide.md', '--json')).code, 0);
    const imgRes = await f.cli('images', 'guide.md', '--json');
    assert.equal(imgRes.code, 0);
    assert.equal(imgRes.json().images[0].missing, undefined);
    const stRes = await f.cli('search-text', 'needle', 'guide.md', '--include-content', '--json');
    assert.equal(stRes.code, 0);
    assert.equal(stRes.json().totalMatches, 1);
    assert.match(stRes.json().results[0].content, /needle/);
  } finally {
    await fs.rm(lock, { recursive: true });
  }
});

test('search-text, MARKDOWN_CHROMA_CACHE_DIR, and CLI MCP aliases work end-to-end', async t => {
  const f = await fixture({
    'a.md': '# Top\nFirst needle line.\n## Sub\nSecond NEEDLE line.\n',
    'b.md': ':::{term-def} Starter\nDefinition body.\n:::\n',
  }); t.after(f.cleanup);

  const regexRes = await f.cli('search-text', 'Second.*line', '--regex', '--include-content', '--json');
  assert.equal(regexRes.code, 0);
  assert.equal(regexRes.json().totalMatches, 1);
  assert.deepEqual(regexRes.json().results[0].headingPath, ['Top', 'Sub']);
  assert.match(regexRes.json().results[0].content, /Second NEEDLE line/);

  // Budget omission keeps earlier match content and reports omitted entry
  const budgetRes = await f.cli('search-text', 'needle', '--include-content', '--max-chars', '35', '--json');
  assert.equal(budgetRes.code, 0);
  assert.equal(budgetRes.json().complete, false);
  assert.ok(budgetRes.json().results.some((r: any) => r.omitted === true));

  // CLI <-> MCP aliases
  assert.equal((await f.cli('list-notes', '--json')).json().notes.length, 2);
  assert.equal((await f.cli('list_sections', 'a.md', '--json')).json().sections[0].title, 'Top');
  assert.equal((await f.cli('read-terms', 'Starter', '--json')).json().items[0].name, 'Starter');
  assert.equal((await f.cli('search_text', 'Starter', '--json')).json().totalMatches, 1);

  // MARKDOWN_CHROMA_CACHE_DIR override
  const envCache = path.join(f.root, '.env-cache-outside-check');
  const prev = process.env.MARKDOWN_CHROMA_CACHE_DIR;
  process.env.MARKDOWN_CHROMA_CACHE_DIR = envCache;
  try {
    const { stdout } = await execute(process.execPath, [path.resolve('dist/cli.cjs'), 'index', '--root', f.root, '--debug'], {
      env: { ...process.env, MARKDOWN_CHROMA_CACHE_DIR: envCache },
    });
    assert.ok((await fs.realpath(JSON.parse(stdout).cacheFile)).startsWith(await fs.realpath(envCache)));
  } finally {
    if (prev === undefined) delete process.env.MARKDOWN_CHROMA_CACHE_DIR;
    else process.env.MARKDOWN_CHROMA_CACHE_DIR = prev;
  }
});
