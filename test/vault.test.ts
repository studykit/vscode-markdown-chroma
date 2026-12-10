import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fixture } from './helpers';
import { resolvePreviewRoot, isWithin } from '../src/vault';
import { parseFrontmatter } from '../src/frontmatter';

test('vault-relative, explicitly relative and extension-less paths resolve', async t => {
  const f = await fixture(t, { 'Main.md': '', 'sub/Note.md': '', 'sub/Other.md': '', 'image.svg': '<svg/>' });
  const source = path.join(f.root, 'sub/Note.md');
  assert.deepEqual(f.vault.resolve('sub/Other', source), { status: 'found', path: path.join(f.root, 'sub/Other.md') });
  assert.deepEqual(f.vault.resolve('../Main', source), { status: 'found', path: path.join(f.root, 'Main.md') });
  assert.equal(f.vault.resolve('image.svg', source).status, 'found');
  assert.equal(f.vault.resolve('', source).status, 'found');
});

test('traversal and symlink escapes cannot read outside the vault', async t => {
  const f = await fixture(t, { 'Main.md': '', 'inside.md': 'inside' });
  const outside = path.join(f.root, '..', `${path.basename(f.root)}-outside.md`);
  await fs.writeFile(outside, 'private outside contents');
  t.after(() => fs.rm(outside, { force: true }));
  await fs.symlink(outside, path.join(f.root, 'escape.md'));
  await f.vault.refresh();
  const source = path.join(f.root, 'Main.md');
  assert.equal(f.vault.resolve('../outside', source).status, 'outside');
  assert.equal(f.vault.resolve('escape', source).status, 'missing');
  assert.equal(f.vault.read(path.join(f.root, 'escape.md')), undefined);
  assert.equal(f.vault.read(outside), undefined);
  assert.equal(isWithin(f.root, `${f.root}-other/file`), false);
  assert.deepEqual([...f.vault.markdownFiles(source)].sort(), [source, path.join(f.root, 'inside.md')].sort());
  assert.deepEqual([...f.vault.markdownFiles(outside)], []);
  await fs.unlink(path.join(f.root, 'inside.md'));
  await fs.symlink(outside, path.join(f.root, 'inside.md'));
  assert.deepEqual([...f.vault.markdownFiles(source)], [source], 'Revalidate files replaced by symlinks after indexing');
});

test('alias edits and renamed or deleted files update the index', async t => {
  const f = await fixture(t, { 'Main.md': '', 'Note.md': '---\naliases: [Old]\n---\nBody' });
  const source = path.join(f.root, 'Main.md');
  const note = path.join(f.root, 'Note.md');
  f.vault.updateAliases(note, '---\naliases: [New]\n---');
  assert.equal(f.vault.resolve('Old', source).status, 'missing');
  assert.equal(f.vault.resolve('New', source).status, 'found');
  await fs.rename(note, path.join(f.root, 'Renamed.md'));
  await f.vault.refresh();
  assert.equal(f.vault.resolve('Note', source).status, 'missing');
  assert.equal(f.vault.resolve('Renamed', source).status, 'found');
});

test('reference candidates track saved and dirty labels without executing or indexing literal code', async t => {
  const f = await fixture(t, {
    'Main.md': '',
    'Target.md': '---\nexample: "(not-a-target)="\n---\n(real-label)=\n## Target\n\n```md\n(fake-label)=\n## Fake\n```',
    'Other.md': '(real-label)=\nA labeled paragraph.\n',
  });
  const source = path.join(f.root, 'Main.md'), target = path.join(f.root, 'Target.md'), other = path.join(f.root, 'Other.md');
  const candidates = (label: string) => [...f.vault.referenceFiles(label, source)].sort();
  assert.deepEqual(candidates('real-label'), [other, target].sort());
  assert.deepEqual(candidates('fake-label'), []);
  assert.deepEqual(candidates('not-a-target'), []);
  f.dirty.set(target, '(dirty-label)=\n## Unsaved\n');
  assert.deepEqual(candidates('real-label'), [other]);
  assert.deepEqual(candidates('dirty-label'), [target]);
  f.dirty.delete(target);
  assert.deepEqual(candidates('real-label'), [other, target].sort());
  await fs.writeFile(target, '(saved-label)=\n## Saved\n');
  assert.deepEqual(candidates('saved-label'), [], 'Saved files are re-inventoried by file events or refresh');
  f.vault.invalidate(target);
  assert.deepEqual(candidates('saved-label'), [target]);
  await fs.writeFile(target, '(edited-label)=\n## Edited\n');
  await f.vault.refresh();
  assert.deepEqual(candidates('saved-label'), []);
  assert.deepEqual(candidates('edited-label'), [target]);
  await fs.writeFile(target, '(saved-label)=\n## Saved\n');
  f.vault.invalidate(target);
  await fs.rm(target);
  assert.deepEqual(candidates('saved-label'), []);
  assert.deepEqual([...f.vault.referenceFiles('real-label', path.join(f.root, '..', 'outside.md'))], []);
});

test('.chromaignore patterns are excluded from lookup and reference candidates', async t => {
  const label = '(shared)=\n## Shared\n';
  const f = await fixture(t, {
    'Main.md': '', 'Target.md': label, '_build/site/Target-0123.md': label, 'node_modules/pkg/Target.md': label,
    'archive/Old.md': label, 'archive/Keep.md': label, 'drafts/Draft.md': label, 'notes/Draft.md': label, 'image.png': '',
    '.chromaignore': '# Gitignore syntax\n_build/\nnode_modules/\n.claude/\narchive/\n!archive/Keep.md\n/drafts\n*.png\n',
  });
  const source = path.join(f.root, 'Main.md');
  assert.deepEqual([...f.vault.referenceFiles('shared', source)].map(file => path.relative(f.root, file)).sort(),
    ['Target.md', 'notes/Draft.md'], 'A file inside an excluded directory cannot be re-included, as in Git');
  assert.equal(f.vault.resolve('Old', source).status, 'missing');
  assert.equal(f.vault.resolve('image.png', source).status, 'missing');
  assert.deepEqual(f.vault.resolve('Draft', source), { status: 'found', path: path.join(f.root, 'notes/Draft.md') });
  assert.equal(f.vault.excludes(path.join(f.root, '_build/site/Target-0123.md')), true);
  assert.equal(f.vault.excludes(path.join(f.root, '.claude/state.json')), true);
  assert.equal(f.vault.excludes(path.join(f.root, 'archive'), true), true);
  assert.equal(f.vault.excludes(path.join(f.root, 'Target.md')), false);
  assert.equal(f.vault.excludes(path.join(f.root, '.chromaignore')), false, 'Ignore-file edits must refresh the index');
  f.dirty.set(path.join(f.root, '.chromaignore'), 'notes/\n');
  await f.vault.refresh();
  assert.equal(f.vault.resolve('Old', source).status, 'found', 'Unsaved ignore-file edits apply to the preview');
  assert.equal(f.vault.resolve('image.png', source).status, 'found');
  assert.equal(f.vault.resolve('Draft', source).status, 'found');
  assert.deepEqual(f.vault.resolve('Draft', source), { status: 'found', path: path.join(f.root, 'drafts/Draft.md') });
});

test('preview roots use the workspace or containing folder regardless of .obsidian directories', async t => {
  const f = await fixture(t, { 'vault/.obsidian/app.json': '{}', 'vault/sub/Note.md': '' });
  const source = path.join(f.root, 'vault/sub/Note.md');
  assert.equal(resolvePreviewRoot(source, f.root), f.root);
  assert.equal(resolvePreviewRoot(source), path.dirname(source));
});

test('configured preview roots must be existing directories inside the workspace containing the source', async t => {
  const f = await fixture(t, { 'notes/sub/Note.md': '', 'other/Note.md': '' });
  const source = path.join(f.root, 'notes/sub/Note.md');
  assert.equal(resolvePreviewRoot(source, f.root, 'notes'), path.join(f.root, 'notes'));
  assert.equal(resolvePreviewRoot(source, f.root, path.join(f.root, 'notes/sub')), path.join(f.root, 'notes/sub'));
  for (const configured of ['..', 'missing', 'other', 'notes/sub/Note.md']) {
    assert.equal(resolvePreviewRoot(source, f.root, configured), f.root);
  }
});

test('configured preview roots reject symlink escapes from the workspace', async t => {
  const f = await fixture(t, { 'Main.md': '' });
  const outside = await fs.mkdtemp(path.join(path.dirname(f.root), 'chroma-outside-root-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'Note.md'), 'outside');
  await fs.symlink(outside, path.join(f.root, 'linked'), 'dir');
  assert.equal(resolvePreviewRoot(path.join(f.root, 'linked/Note.md'), f.root, 'linked'), f.root);
});

test('large notes are linkable but are not synchronously read for embedding', async t => {
  const f = await fixture(t, { 'Main.md': '', 'Large.md': 'x'.repeat(2 * 1024 * 1024 + 1) });
  assert.equal(f.vault.resolve('Large', path.join(f.root, 'Main.md')).status, 'found');
  assert.equal(f.vault.read(path.join(f.root, 'Large.md')), undefined);
});

test('invalid YAML and excessive alias expansion fail without throwing', () => {
  assert.ok(parseFrontmatter('---\na: 1\na: 2\n---')?.error);
  assert.ok(parseFrontmatter('---\n- invalid\n---')?.error);
  const bomb = '---\na: &a [1, 2]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a]\nc: &c [*b, *b, *b, *b, *b, *b, *b, *b]\nd: [*c, *c, *c, *c, *c, *c, *c, *c]\n---';
  assert.ok(parseFrontmatter(bomb)?.error);
});
