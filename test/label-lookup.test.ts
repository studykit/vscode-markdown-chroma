import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { IndexService } from '../src/index/query';
import { runCli } from '../src/index/cli';

const GLOSSARY_MD = `# Glossary

:::{term-def} Term A
Definition of Term A.
:::
`;

const A_MD = `# Guide A

(sec-a)=
## Section A

Section A intro prose.

(para-rule)=
Always validate inputs before writing state.

(dup-label)=
### Duplicate In A

Duplicate body in A.
`;

const B_MD = `# References

- 한글과 함께 {ref}\`section A <sec-a>\`,
  {ref}\`paragraph rule <para-rule>\`, and {term}\`Term A\`.
> 인용구에서 [](#para-rule), @para-rule, [상대 링크](a.md#para-rule) 도 참조합니다.
`;

const C_MD = `# Guide C

(dup-label)=
## Duplicate In C

Duplicate body in C.
`;

async function createAcceptanceFixture(t: { after(fn: () => Promise<unknown>): void }) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'chroma-label-lookup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = path.join(root, '.cache');
  await fs.writeFile(path.join(root, 'glossary.md'), GLOSSARY_MD);
  await fs.writeFile(path.join(root, 'a.md'), A_MD);
  await fs.writeFile(path.join(root, 'b.md'), B_MD);
  await fs.writeFile(path.join(root, 'c.md'), C_MD);

  const cli = async (...args: string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli([...args, '--root', root, '--cache-dir', cache], {
      stdout: chunk => { stdout += chunk; },
      stderr: chunk => { stderr += chunk; },
    });
    return {
      code,
      stdout,
      stderr,
      json: () => JSON.parse(stdout),
    };
  };

  return { root, cache, cli, service: new IndexService(root, cache) };
}

test('acceptance fixture: file-less heading label read, batch read, labeled paragraph read, and errors via CLI and Node API', async t => {
  const f = await createAcceptanceFixture(t);

  // 1. File-less heading label read (sec-a)
  const secCli = await f.cli('read-section', '--label', 'sec-a', '--no-cache', '--json');
  assert.equal(secCli.code, 0, secCli.stderr);
  const secJson = secCli.json();
  assert.equal(secJson.complete, true);
  assert.equal(secJson.file, 'a.md');
  assert.equal(secJson.label, 'sec-a');
  assert.equal(secJson.targetKind, 'section');
  assert.equal(secJson.startLine, 3);
  assert.equal(secJson.endLine, 14);
  assert.deepEqual(secJson.headingPath, ['Guide A', 'Section A']);
  assert.match(secJson.content, /## Section A/);
  assert.match(secJson.content, /Always validate inputs/);

  // Node API parity for file-less read-section
  const secApi = await f.service.execute({ command: 'read-section', arguments: { label: 'sec-a', includeChildren: false } });
  assert.ok('content' in secApi);
  assert.equal(secApi.file, 'a.md');
  assert.equal(secApi.startLine, 3);
  assert.equal(secApi.endLine, 10);

  // read-section still preserves notASection semantics for content-block labels (both file-qualified and file-less)
  const notSecQualified = await f.cli('read-section', 'a.md', '--label', 'para-rule', '--no-cache', '--json');
  assert.equal(notSecQualified.code, 1);
  assert.equal(notSecQualified.json().error.code, 'notASection');

  const notSecGlobal = await f.cli('read-section', '--label', 'para-rule', '--no-cache', '--json');
  assert.equal(notSecGlobal.code, 1);
  assert.equal(notSecGlobal.json().error.code, 'notASection');

  // 2. Labeled paragraph read (para-rule, with a.md and file-less)
  const paraGlobal = await f.cli('read-label', 'para-rule', '--no-cache', '--json');
  assert.equal(paraGlobal.code, 0, paraGlobal.stderr);
  const paraJson = paraGlobal.json();
  assert.equal(paraJson.complete, true);
  assert.equal(paraJson.file, 'a.md');
  assert.equal(paraJson.label, 'para-rule');
  assert.equal(paraJson.targetKind, 'paragraph');
  assert.equal(paraJson.startLine, 8);
  assert.equal(paraJson.endLine, 9);
  assert.deepEqual(paraJson.headingPath, ['Guide A', 'Section A']);
  assert.equal(paraJson.content, '(para-rule)=\nAlways validate inputs before writing state.\n');

  const paraFileFlag = await f.cli('read-label', 'para-rule', '--file', 'a.md', '--no-cache', '--json');
  assert.equal(paraFileFlag.code, 0, paraFileFlag.stderr);
  assert.deepEqual(paraFileFlag.json(), paraJson);

  const paraPositionalFile = await f.cli('read-label', 'a.md', '--label', 'para-rule', '--no-cache', '--json');
  assert.equal(paraPositionalFile.code, 0, paraPositionalFile.stderr);
  assert.deepEqual(paraPositionalFile.json(), paraJson);

  // Requesting owning section via --owning-section
  const paraOwning = await f.cli('read-label', 'para-rule', '--owning-section', '--no-children', '--no-cache', '--json');
  assert.equal(paraOwning.code, 0, paraOwning.stderr);
  assert.equal(paraOwning.json().startLine, 3);
  assert.equal(paraOwning.json().endLine, 10);
  assert.match(paraOwning.json().content, /## Section A/);

  // 3. File-less batch read --select combining sec-a, para-rule, and Term A
  const selectPayload = JSON.stringify([
    { kind: 'section', label: 'sec-a' },
    { kind: 'label', label: 'para-rule' },
    { kind: 'term', name: 'Term A' },
  ]);
  const batchCli = await f.cli('read', '--select', selectPayload, '--no-cache', '--json');
  assert.equal(batchCli.code, 0, batchCli.stderr);
  const batchJson = batchCli.json();
  assert.equal(batchJson.complete, true);
  // sec-a (lines 3-10) and para-rule (lines 8-9) overlap in a.md and merge into 1 item; Term A is item 2.
  assert.equal(batchJson.items.length, 2);
  assert.equal(batchJson.items[0].file, 'a.md');
  assert.equal(batchJson.items[0].kind, 'section');
  assert.equal(batchJson.items[0].covers.length, 1);
  assert.equal(batchJson.items[0].covers[0].kind, 'label');
  assert.equal(batchJson.items[0].covers[0].label, 'para-rule');
  assert.match(batchJson.items[0].content, /## Section A/);
  assert.match(batchJson.items[0].content, /Always validate inputs/);
  assert.equal(batchJson.items[1].kind, 'term');
  assert.equal(batchJson.items[1].file, 'glossary.md');
  assert.equal(batchJson.items[1].name, 'Term A');

  // Batch --max-chars honored on label selections
  const budgeted = await f.cli('read', '--select', JSON.stringify([{ kind: 'label', label: 'para-rule' }]), '--max-chars', '5', '--no-cache', '--json');
  assert.equal(budgeted.code, 1);
  assert.equal(budgeted.json().complete, false);
  assert.equal(budgeted.json().items[0].omitted, true);

  // 4. Duplicate label dup-label (defined in a.md and c.md)
  const dupGlobal = await f.cli('read-label', 'dup-label', '--no-cache', '--json');
  assert.equal(dupGlobal.code, 1);
  const dupError = dupGlobal.json().error;
  assert.equal(dupError.code, 'ambiguousLabel');
  assert.deepEqual(dupError.candidates.map((c: any) => c.file).sort(), ['a.md', 'c.md']);

  const dupSecGlobal = await f.cli('read-section', '--label', 'dup-label', '--no-cache', '--json');
  assert.equal(dupSecGlobal.code, 1);
  assert.equal(dupSecGlobal.json().error.code, 'ambiguousLabel');

  const dupDisambiguated = await f.cli('read-label', 'dup-label', '--file', 'a.md', '--no-cache', '--json');
  assert.equal(dupDisambiguated.code, 0, dupDisambiguated.stderr);
  assert.equal(dupDisambiguated.json().file, 'a.md');
  assert.match(dupDisambiguated.json().content, /Duplicate body in A/);

  // 5. Missing label
  const missingLabel = await f.cli('read-label', 'missing-label', '--no-cache', '--json');
  assert.equal(missingLabel.code, 1);
  assert.equal(missingLabel.json().error.code, 'labelNotFound');

  const missingSec = await f.cli('read-section', '--label', 'missing-label', '--no-cache', '--json');
  assert.equal(missingSec.code, 1);
  assert.equal(missingSec.json().error.code, 'sectionNotFound');
});

test('acceptance fixture: anchor-filtered backlinks for content blocks, file-less label backlinks, and accurate multibyte/wrapped snippets', async t => {
  const f = await createAcceptanceFixture(t);

  const expectedParaTexts = [
    '{ref}`paragraph rule <para-rule>`',
    '[](#para-rule)',
    '@para-rule',
    '[상대 링크](a.md#para-rule)',
  ];

  // a.md#para-rule
  const hashBacklinks = await f.cli('backlinks', 'a.md#para-rule', '--no-cache', '--json');
  assert.equal(hashBacklinks.code, 0, hashBacklinks.stderr);
  assert.equal(hashBacklinks.json().file, 'a.md');
  assert.equal(hashBacklinks.json().anchor, 'para-rule');
  assert.deepEqual(hashBacklinks.json().backlinks.map((b: any) => b.text), expectedParaTexts);

  // a.md --anchor para-rule
  const anchorBacklinks = await f.cli('backlinks', 'a.md', '--anchor', 'para-rule', '--no-cache', '--json');
  assert.equal(anchorBacklinks.code, 0, anchorBacklinks.stderr);
  assert.deepEqual(anchorBacklinks.json().backlinks.map((b: any) => b.text), expectedParaTexts);

  // File-less --label para-rule and --anchor para-rule
  const globalLabelBacklinks = await f.cli('backlinks', '--label', 'para-rule', '--no-cache', '--json');
  assert.equal(globalLabelBacklinks.code, 0, globalLabelBacklinks.stderr);
  assert.equal(globalLabelBacklinks.json().file, 'a.md');
  assert.equal(globalLabelBacklinks.json().anchor, 'para-rule');
  assert.deepEqual(globalLabelBacklinks.json().backlinks.map((b: any) => b.text), expectedParaTexts);

  const globalAnchorBacklinks = await f.cli('backlinks', '--anchor', 'para-rule', '--no-cache', '--json');
  assert.equal(globalAnchorBacklinks.code, 0, globalAnchorBacklinks.stderr);
  assert.deepEqual(globalAnchorBacklinks.json().backlinks.map((b: any) => b.text), expectedParaTexts);

  // File-less heading label backlinks (sec-a) with Korean prefix
  const secBacklinks = await f.cli('backlinks', '--anchor', 'sec-a', '--no-cache', '--json');
  assert.equal(secBacklinks.code, 0, secBacklinks.stderr);
  assert.equal(secBacklinks.json().file, 'a.md');
  assert.deepEqual(secBacklinks.json().backlinks.map((b: any) => b.text), ['{ref}`section A <sec-a>`']);

  // Term backlinks with wrapped Korean prefix
  const termBacklinks = await f.cli('backlinks', '--term', 'Term A', '--no-cache', '--json');
  assert.equal(termBacklinks.code, 0, termBacklinks.stderr);
  assert.deepEqual(termBacklinks.json().backlinks.map((b: any) => b.text), ['{term}`Term A`']);

  // Ambiguous file-less label backlinks
  const dupBacklinks = await f.cli('backlinks', '--label', 'dup-label', '--no-cache', '--json');
  assert.equal(dupBacklinks.code, 1);
  assert.equal(dupBacklinks.json().error.code, 'ambiguousLabel');
  assert.deepEqual(dupBacklinks.json().error.candidates.map((c: any) => c.file).sort(), ['a.md', 'c.md']);

  // Missing file-less label backlinks
  const missingBacklinks = await f.cli('backlinks', '--label', 'missing-label', '--no-cache', '--json');
  assert.equal(missingBacklinks.code, 1);
  assert.equal(missingBacklinks.json().error.code, 'labelNotFound');
});

test('acceptance fixture: cache parity when moving (para-rule)= from a.md to c.md', async t => {
  const f = await createAcceptanceFixture(t);

  // Prime cache
  const initial = await f.cli('read-label', 'para-rule', '--json');
  assert.equal(initial.code, 0, initial.stderr);
  assert.equal(initial.json().file, 'a.md');

  // Move (para-rule)= from a.md to c.md
  await fs.writeFile(path.join(f.root, 'a.md'), A_MD.replace('(para-rule)=\nAlways validate inputs before writing state.\n\n', ''));
  await fs.writeFile(path.join(f.root, 'c.md'), C_MD + '\n(para-rule)=\nMoved rule text in C.\n');

  const cachedRead = await f.cli('read-label', 'para-rule', '--json');
  const noCacheRead = await f.cli('read-label', 'para-rule', '--no-cache', '--json');
  assert.equal(cachedRead.code, 0, cachedRead.stderr);
  assert.equal(noCacheRead.code, 0, noCacheRead.stderr);
  assert.equal(cachedRead.json().file, 'c.md');
  assert.equal(cachedRead.json().content, '(para-rule)=\nMoved rule text in C.\n');
  assert.deepEqual(cachedRead.json(), noCacheRead.json());

  const cachedBacklinks = await f.cli('backlinks', '--label', 'para-rule', '--json');
  const noCacheBacklinks = await f.cli('backlinks', '--label', 'para-rule', '--no-cache', '--json');
  assert.equal(cachedBacklinks.code, 0, cachedBacklinks.stderr);
  assert.equal(cachedBacklinks.json().file, 'c.md');
  assert.deepEqual(cachedBacklinks.json(), noCacheBacklinks.json());
  assert.ok(cachedBacklinks.json().backlinks.some((b: any) => b.text === '{ref}`paragraph rule <para-rule>`'));
});

test('all labeled content block kinds, explicit-before-implicit precedence, and obsidian-block exclusion', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'chroma-label-blocks-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = path.join(root, '.cache');

  await fs.writeFile(path.join(root, 'blocks.md'), `# Blocks

(para-b)=
A labeled paragraph.

- (item-b)=
  A labeled list item.

(admon-b)=
:::{note}
An admonition note.
:::

(table-b)=
| A | B |
| --- | --- |
| 1 | 2 |

(fig-b)=
:::{figure} img.png
Caption text.
:::

(code-b)=
\`\`\`js
console.log(1);
\`\`\`

Block with obsidian id. ^obs-block
`);

  await fs.writeFile(path.join(root, 'precedence.md'), `# Implicit Heading

Body under implicit heading.

(implicit-heading)=
Explicit label wins over implicit heading slug.
`);

  const service = new IndexService(root, cache);

  for (const [label, expectedKind, expectedSnippet] of [
    ['para-b', 'paragraph', 'A labeled paragraph.'],
    ['item-b', 'paragraph', 'A labeled list item.'],
    ['admon-b', 'note', 'An admonition note.'],
    ['table-b', 'table', '| A | B |'],
    ['fig-b', 'figure', 'Caption text.'],
    ['code-b', 'code', 'console.log(1);'],
  ] as const) {
    const res = await service.execute({ command: 'read-label', arguments: { label } });
    assert.ok('content' in res && 'targetKind' in res);
    assert.equal(res.file, 'blocks.md');
    assert.equal(res.targetKind, expectedKind);
    assert.ok(res.content.includes(expectedSnippet), `Expected ${label} content to include ${expectedSnippet}`);
  }

  // Explicit-before-implicit precedence matches ReferenceResolver.labelResolution
  const prec = await service.execute({ command: 'read-label', arguments: { label: 'implicit-heading' } });
  assert.ok('content' in prec && 'targetKind' in prec);
  assert.equal(prec.targetKind, 'paragraph');
  assert.match(prec.content, /Explicit label wins/);

  // Obsidian block IDs stay out of global MyST label lookup
  await assert.rejects(
    service.execute({ command: 'read-label', arguments: { label: '^obs-block' } }),
    { code: 'labelNotFound' },
  );
});

test('MCP parity for read_label, file-less read_section, get_backlinks, and read_items', async t => {
  const f = await createAcceptanceFixture(t);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('dist/mcp.cjs'), '--root', f.root, '--cache-dir', f.cache, '--no-watch'],
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });

  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })).structuredContent as Record<string, any>;

  const sec = await call('read_section', { label: 'sec-a' });
  assert.equal(sec.complete, true);
  assert.equal(sec.file, 'a.md');
  assert.deepEqual(sec.headingPath, ['Guide A', 'Section A']);
  assert.equal(sec.targetKind, 'section');
  assert.equal(sec.startLine, 3);

  const para = await call('read_label', { label: 'para-rule' });
  assert.equal(para.complete, true);
  assert.equal(para.file, 'a.md');
  assert.equal(para.targetKind, 'paragraph');
  assert.equal(para.startLine, 8);
  assert.equal(para.endLine, 9);
  assert.deepEqual(para.headingPath, ['Guide A', 'Section A']);
  assert.equal(para.content, '(para-rule)=\nAlways validate inputs before writing state.\n');

  const bl = await call('get_backlinks', { label: 'para-rule' });
  assert.equal(bl.complete, true);
  assert.equal(bl.file, 'a.md');
  assert.equal(bl.anchor, 'para-rule');
  assert.ok(bl.backlinks.some((b: any) => b.text === '{ref}`paragraph rule <para-rule>`'));

  const batch = await call('read_items', {
    selections: [
      { kind: 'section', label: 'sec-a' },
      { kind: 'label', label: 'para-rule' },
      { kind: 'term', name: 'Term A' },
    ],
  });
  assert.equal(batch.complete, true);
  assert.equal(batch.items.length, 2);
  assert.equal(batch.items[0].file, 'a.md');
  assert.equal(batch.items[1].name, 'Term A');

  const dup = await call('read_label', { label: 'dup-label' });
  assert.equal(dup.complete, false);
  assert.equal(dup.error.code, 'ambiguousLabel');
  assert.deepEqual(dup.error.candidates.map((c: any) => c.file).sort(), ['a.md', 'c.md']);

  // MCP pagination on read_label
  const page1 = await call('read_label', { label: 'sec-a', maxChars: 60 });
  assert.equal(page1.complete, true);
  assert.equal(page1.truncated, true);
  assert.equal(typeof page1.nextStartLine, 'number');
  assert.equal(page1.totalEndLine, 14);
  const page2 = await call('read_label', { label: 'sec-a', startLine: page1.nextStartLine, maxChars: 500 });
  assert.equal(page2.complete, true);
  assert.equal(page2.truncated, undefined);
  assert.equal(page2.endLine, 14);
});

test('pagination on read-label and read-section via CLI and Node API', async t => {
  const f = await createAcceptanceFixture(t);

  // Page 1 in JSON
  const p1 = await f.cli('read-label', 'sec-a', '--max-chars', '60', '--no-cache', '--json');
  assert.equal(p1.code, 0, p1.stderr);
  const j1 = p1.json();
  assert.equal(j1.truncated, true);
  assert.equal(j1.startLine, 3);
  assert.equal(j1.totalEndLine, 14);
  assert.equal(j1.nextStartLine, j1.endLine + 1);

  // Page 1 in plain text appends continuation comment
  const p1Text = await f.cli('read-label', 'sec-a', '--max-chars', '60', '--no-cache');
  assert.equal(p1Text.code, 0, p1Text.stderr);
  assert.match(p1Text.stdout, new RegExp(`continue with --start-line ${j1.nextStartLine}`));

  // Page 2 resumes cleanly to end of section
  const p2 = await f.cli('read-label', 'sec-a', '--start-line', String(j1.nextStartLine), '--max-chars', '500', '--no-cache', '--json');
  assert.equal(p2.code, 0, p2.stderr);
  const j2 = p2.json();
  assert.equal(j2.truncated, undefined);
  assert.equal(j2.startLine, j1.nextStartLine);
  assert.equal(j2.endLine, 14);

  // Full concatenation matches unpaginated read
  const full = await f.cli('read-label', 'sec-a', '--no-cache', '--json');
  assert.equal(j1.content + j2.content, full.json().content);

  // read-section pagination works too
  const secP1 = await f.cli('read-section', 'a.md', '--label', 'sec-a', '--max-chars', '60', '--no-cache', '--json');
  assert.equal(secP1.code, 0, secP1.stderr);
  assert.equal(secP1.json().truncated, true);
  assert.equal(secP1.json().nextStartLine, j1.nextStartLine);

  // Out-of-range --start-line fails with lineNotFound
  const bad = await f.cli('read-label', 'sec-a', '--start-line', '99', '--no-cache', '--json');
  assert.equal(bad.code, 1);
  assert.equal(bad.json().error.code, 'lineNotFound');
});
