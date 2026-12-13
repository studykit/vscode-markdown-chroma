import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { parseFolderGlossaryConfig } from '../src/folder-glossary';
import { runCli } from '../src/index/cli';
import { IndexService } from '../src/index/query';
import { assertRetrievalResult } from './retrieval-contract';

const execFileAsync = promisify(execFile);
const exampleRoot = path.resolve(__dirname, '../../examples/check-validator');
const cliBundle = path.resolve(__dirname, '../cli.cjs');

async function readExampleValidator(): Promise<string> {
  return fs.readFile(path.join(exampleRoot, 'validators/evidence-pins.mjs'), 'utf8');
}

async function createFixture(files: Record<string, string>) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'chroma-validators-'));
  const root = path.join(directory, 'project');
  const cache = path.join(directory, 'cache');
  await fs.mkdir(root, { recursive: true });
  const write = async (file: string, content: string) => {
    const absolute = path.join(root, file);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, 'utf8');
  };
  for (const [file, content] of Object.entries(files)) await write(file, content);
  const cli = async (...args: string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli([...args, '--root', root, '--cache-dir', cache], {
      stdout: chunk => { stdout += chunk; },
      stderr: chunk => { stderr += chunk; },
    });
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };
  return {
    directory,
    root,
    cache,
    write,
    cli,
    cleanup: () => fs.rm(directory, { recursive: true, force: true }),
  };
}

function findingSummary(data: any) {
  return (data.findings ?? []).map((item: any) => ({
    ruleId: item.ruleId,
    path: item.path,
    line: item.line,
    severity: item.severity,
  }));
}

test('acceptance fixture: cross-document pin validator, cache invalidation, filtering, warnings, and --no-cache parity', async t => {
  const validatorSource = await readExampleValidator();
  const validSend = '# Send Scenario\n\nSee claim [1](#ev-send-1).\n';
  const validEvidence = '---\ngit_refs: { chat-server: demo-v1 }\n---\n# Evidence\n\n(ev-send-1)=\n## Claim 1\n\n- chat-server\n';
  const other = '# Other\n';
  const f = await createFixture({
    'chroma.index.yml': 'version: 1\ncheck:\n  validators:\n    - id: evidence-pins\n      path: ./validators/evidence-pins.mjs\n',
    'validators/evidence-pins.mjs': validatorSource,
    'send.md': validSend,
    'evidence/send.md': validEvidence,
    'other.md': other,
  });
  t.after(f.cleanup);

  // 1. Valid pair, authorized plugin, strict mode -> exit 0, link resolves, 0 findings
  const valid = await f.cli('check', '--allow-validators', '--strict', '--json');
  assert.equal(valid.code, 0, valid.stdout + valid.stderr);
  const validJson = valid.json();
  assertRetrievalResult(validJson);
  assert.equal(validJson.complete, true);
  assert.equal(validJson.checkedFiles, 3);
  assert.equal(validJson.brokenCount, 0);
  assert.equal(validJson.validatorFindingCount, 0);
  assert.deepEqual(validJson.findings, []);
  assert.deepEqual(validJson.validators, [{ id: 'evidence-pins', status: 'ran', checkedFiles: 3, findingCount: 0, errorCount: 0, warningCount: 0 }]);

  // 2a. Remove just the pin (empty git_refs map); check only send.md with full project as root -> exit 1 in normal and strict
  await f.write('evidence/send.md', '---\ngit_refs: {}\n---\n# Evidence\n\n(ev-send-1)=\n## Claim 1\n\n- chat-server\n');
  for (const extra of [[], ['--strict']]) {
    const missingPin = await f.cli('check', '--include', 'send.md', '--allow-validators', ...extra, '--json');
    assert.equal(missingPin.code, 1);
    const data = missingPin.json();
    assertRetrievalResult(data);
    assert.equal(data.complete, false);
    assert.equal(data.checkedFiles, 1);
    assert.equal(data.brokenCount, 0);
    assert.equal(data.validatorFindingCount, 1);
    assert.equal(data.validatorErrorCount, 1);
    assert.equal(data.findings[0].ruleId, 'example.missing-pin');
    assert.equal(data.findings[0].validator, 'evidence-pins');
    assert.equal(data.findings[0].path, 'send.md');
    assert.equal(data.findings[0].line, 3);
    assert.equal(data.findings[0].severity, 'error');
    assert.equal(data.findings[0].related[0].path, 'evidence/send.md');
    assert.equal(data.findings[0].related[0].line, 2);
    assert.equal(data.findings[0].related[0].anchor, 'ev-send-1');
  }

  // Human-readable text output also reports the finding and companion clearly
  const missingPinText = await f.cli('check', '--include', 'send.md', '--allow-validators');
  assert.equal(missingPinText.code, 1);
  assert.match(missingPinText.stdout, /send\.md:3(?::\d+)? \[error\] evidence-pins\/example\.missing-pin/);
  assert.match(missingPinText.stdout, /evidence\/send\.md:2#ev-send-1/);

  // 2b. Remove git_refs completely -> still reports a useful frontmatter line (line 1)
  await f.write('evidence/send.md', '---\ntitle: Evidence\n---\n# Evidence\n\n(ev-send-1)=\n## Claim 1\n\n- chat-server\n');
  const omittedField = await f.cli('check', '--include', 'send.md', '--allow-validators', '--json');
  assert.equal(omittedField.code, 1);
  assert.equal(omittedField.json().findings[0].ruleId, 'example.missing-pin');
  assert.equal(omittedField.json().findings[0].line, 3);
  assert.equal(omittedField.json().findings[0].related[0].path, 'evidence/send.md');
  assert.equal(omittedField.json().findings[0].related[0].line, 1);

  // 3. With pin still absent, move claim link from line 3 to line 5 -> cached run updates line to 5 and matches --no-cache
  await f.write('send.md', '# Send Scenario\n\nIntro.\n\nSee claim [1](#ev-send-1).\n');
  const movedCached = await f.cli('check', '--include', 'send.md', '--allow-validators', '--json');
  const movedNoCache = await f.cli('check', '--include', 'send.md', '--allow-validators', '--no-cache', '--json');
  assert.equal(movedCached.code, 1);
  assert.equal(movedNoCache.code, 1);
  assert.deepEqual(findingSummary(movedCached.json()), [{ ruleId: 'example.missing-pin', path: 'send.md', line: 5, severity: 'error' }]);
  assert.deepEqual(findingSummary(movedCached.json()), findingSummary(movedNoCache.json()));

  // 4. Add an ordinary link to a missing file -> single run reports both broken link and plugin error
  await f.write('send.md', '# Send Scenario\n\nIntro.\n\nSee claim [1](#ev-send-1) and [Missing](missing.md).\n');
  const bothJsonRes = await f.cli('check', '--include', 'send.md', '--allow-validators', '--json');
  assert.equal(bothJsonRes.code, 1);
  const bothJson = bothJsonRes.json();
  assertRetrievalResult(bothJson);
  assert.equal(bothJson.brokenCount, 1);
  assert.equal(bothJson.broken[0].kind, 'file');
  assert.equal(bothJson.broken[0].target, 'missing.md');
  assert.equal(bothJson.validatorFindingCount, 1);
  assert.equal(bothJson.findings[0].ruleId, 'example.missing-pin');
  assert.equal(bothJson.findings[0].line, 5);
  const bothTextRes = await f.cli('check', '--include', 'send.md', '--allow-validators');
  assert.equal(bothTextRes.code, 1);
  assert.match(bothTextRes.stdout, /send\.md:5 \[file\] \[Missing\]\(missing\.md\)/);
  assert.match(bothTextRes.stdout, /send\.md:5(?::\d+)? \[error\] evidence-pins\/example\.missing-pin/);
  assert.match(bothTextRes.stdout, /1 broken reference, 1 validator error/);

  // 5. Restore pin and remove broken link without clearing cache -> exit 0; then edit only plugin to emit a warning
  await f.write('send.md', validSend);
  await f.write('evidence/send.md', validEvidence);
  const restored = await f.cli('check', '--allow-validators', '--strict', '--json');
  assert.equal(restored.code, 0);
  assert.equal(restored.json().brokenCount, 0);
  assert.equal(restored.json().validatorFindingCount, 0);

  await f.write('validators/evidence-pins.mjs', [
    'export default {',
    '  validateDocument(document) {',
    '    if (document.path !== "send.md") return [];',
    '    return [{ ruleId: "example.style-warning", severity: "warning", line: 3, message: "Style note on claim." }];',
    '  },',
    '};',
  ].join('\n'));
  const warnNormalCached = await f.cli('check', '--allow-validators', '--json');
  const warnNormalNoCache = await f.cli('check', '--allow-validators', '--no-cache', '--json');
  assert.equal(warnNormalCached.code, 0);
  assert.equal(warnNormalNoCache.code, 0);
  assert.equal(warnNormalCached.json().complete, true);
  assert.equal(warnNormalCached.json().validatorWarningCount, 1);
  assert.deepEqual(findingSummary(warnNormalCached.json()), [{ ruleId: 'example.style-warning', path: 'send.md', line: 3, severity: 'warning' }]);
  assert.deepEqual(findingSummary(warnNormalCached.json()), findingSummary(warnNormalNoCache.json()));

  const warnStrictCached = await f.cli('check', '--allow-validators', '--strict', '--json');
  const warnStrictNoCache = await f.cli('check', '--allow-validators', '--strict', '--no-cache', '--json');
  assert.equal(warnStrictCached.code, 1);
  assert.equal(warnStrictNoCache.code, 1);
  assert.deepEqual(findingSummary(warnStrictCached.json()), findingSummary(warnStrictNoCache.json()));

  // 6. Invalid pair + unrelated page -> checking only other.md exits 0 with 0 findings; reading companion does not validate companion
  await f.write('validators/evidence-pins.mjs', validatorSource);
  await f.write('evidence/send.md', '---\ntitle: Missing pin\n---\n# Evidence\n\n(ev-send-1)=\n## Claim 1\n\n- chat-server\n');
  const onlyOther = await f.cli('check', '--include', 'other.md', '--allow-validators', '--strict', '--json');
  assert.equal(onlyOther.code, 0, onlyOther.stdout);
  assert.equal(onlyOther.json().checkedFiles, 1);
  assert.equal(onlyOther.json().validatorFindingCount, 0);

  // Reading evidence/send.md via getDocument during --include send.md must not validate evidence/send.md or other.md
  await f.write('validators/evidence-pins.mjs', validatorSource.replace(
    'const findings = [];',
    'const findings = [];\n    if (document.path !== "send.md") findings.push({ ruleId: "example.unexpected-file", severity: "error", line: 1, message: "Should not validate " + document.path });',
  ));
  const onlySend = await f.cli('check', '--include', 'send.md', '--allow-validators', '--json');
  assert.equal(onlySend.code, 1);
  assert.deepEqual(findingSummary(onlySend.json()), [{ ruleId: 'example.missing-pin', path: 'send.md', line: 3, severity: 'error' }]);
});

test('trust boundary: withholding authorization skips default check, fails explicit request, and never imports validator', async t => {
  const f = await createFixture({
    'chroma.index.yml': 'version: 1\ncheck:\n  validators:\n    - id: evidence-pins\n      path: ./validators/marker.mjs\n',
    'validators/marker.mjs': [
      'import * as fs from "node:fs";',
      'fs.writeFileSync(new URL("../IMPORTED.txt", import.meta.url), "loaded\\n");',
      'export default { validateDocument() { return []; } };',
    ].join('\n'),
    'send.md': '# Send\n\nSee [1](#ev-send-1).\n',
    'evidence/send.md': '---\ngit_refs: { chat-server: demo-v1 }\n---\n# Evidence\n\n(ev-send-1)=\n## Claim 1\n\n- chat-server\n',
  });
  t.after(f.cleanup);

  const markerPath = path.join(f.root, 'IMPORTED.txt');

  // Default check without --allow-validators exits 0, reports skip, never imports module
  const skippedText = await f.cli('check');
  assert.equal(skippedText.code, 0);
  assert.match(skippedText.stdout, /skipped validator \[evidence-pins\]/);
  const skippedJson = await f.cli('check', '--json');
  assert.equal(skippedJson.code, 0);
  assertRetrievalResult(skippedJson.json());
  assert.equal(skippedJson.json().complete, true);
  assert.equal(skippedJson.json().validators[0].status, 'skipped');
  assert.equal(skippedJson.json().validators[0].reason, 'unauthorized');
  await assert.rejects(fs.stat(markerPath), { code: 'ENOENT' });

  // Explicit --validator without --allow-validators fails and names validator without importing it
  const explicitDenied = await f.cli('check', '--validator', 'evidence-pins', '--json');
  assert.equal(explicitDenied.code, 1);
  const deniedData = explicitDenied.json();
  assertRetrievalResult(deniedData);
  assert.equal(deniedData.complete, false);
  assert.equal(deniedData.validatorErrors[0].validator, 'evidence-pins');
  assert.equal(deniedData.validatorErrors[0].code, 'validatorUnauthorized');
  assert.match(deniedData.validatorErrors[0].message, /evidence-pins/);
  await assert.rejects(fs.stat(markerPath), { code: 'ENOENT' });

  // Indexing, queries, --allow-project-plugins on check, and Node API allowProjectPlugins must never run validators
  assert.equal((await f.cli('index', '--json')).code, 0);
  assert.equal((await f.cli('notes', '--json')).code, 0);
  assert.equal((await f.cli('search', '--has-property', 'git_refs', '--json')).code, 0);
  assert.equal((await f.cli('check', '--allow-project-plugins')).code, 2);
  const serviceWithPluginOnly = new IndexService(f.root, f.cache, { allowProjectPlugins: true });
  const pluginOnlyCheck = await serviceWithPluginOnly.execute({ command: 'check', arguments: {} });
  assert.ok('validators' in pluginOnlyCheck);
  assert.equal(pluginOnlyCheck.validators[0].status, 'skipped');
  await assert.rejects(fs.stat(markerPath), { code: 'ENOENT' });

  // Authorizing executes the module and creates the import marker
  const authorized = await f.cli('check', '--allow-validators', '--json');
  assert.equal(authorized.code, 0);
  assert.equal(authorized.json().validators[0].status, 'ran');
  assert.equal(await fs.readFile(markerPath, 'utf8'), 'loaded\n');
});

test('execution failures, missing module, invalid output, timeouts, helper reload, and context API', async t => {
  const f = await createFixture({
    'chroma.index.yml': 'version: 1\ncheck:\n  validators:\n    - id: broken-check\n      path: ./validators/throwing.mjs\n',
    'validators/throwing.mjs': [
      'export default {',
      '  validateDocument(doc) {',
      '    if (doc.path === "a.md") throw new Error("VALIDATOR_BOOM");',
      '    return [];',
      '  },',
      '};',
    ].join('\n'),
    'a.md': '# A\nSee [Broken](missing.md) and [B](b.md#sec).\n',
    'b.md': '---\nmeta: ok\n---\n# B\n\n(my-sec)=\n## Sec\n\nLine in section.\n',
  });
  t.after(f.cleanup);

  // 1. Throwing validator + native broken link -> exit 1, both validatorErrors and broken appear
  const threw = await f.cli('check', '--allow-validators', '--json');
  assert.equal(threw.code, 1);
  const threwJson = threw.json();
  assertRetrievalResult(threwJson);
  assert.equal(threwJson.complete, false);
  assert.equal(threwJson.brokenCount, 1);
  assert.equal(threwJson.broken[0].target, 'missing.md');
  assert.equal(threwJson.validatorErrors[0].validator, 'broken-check');
  assert.equal(threwJson.validatorErrors[0].code, 'validatorExecutionFailed');
  assert.match(threwJson.validatorErrors[0].message, /VALIDATOR_BOOM/);
  const threwText = await f.cli('check', '--allow-validators');
  assert.equal(threwText.code, 1);
  assert.match(threwText.stdout, /validator error \[broken-check\] \(validatorExecutionFailed\)/);
  assert.match(threwText.stdout, /\[Missing\]|missing\.md/);

  // 2. Missing validator module + native broken link -> exit 1, both validatorLoadFailed and broken appear
  await f.write('chroma.index.yml', 'version: 1\ncheck:\n  validators:\n    - id: missing-mod\n      path: ./validators/does-not-exist.mjs\n');
  const missingMod = await f.cli('check', '--allow-validators', '--json');
  assert.equal(missingMod.code, 1);
  assert.equal(missingMod.json().brokenCount, 1);
  assert.equal(missingMod.json().validatorErrors[0].validator, 'missing-mod');
  assert.equal(missingMod.json().validatorErrors[0].code, 'validatorLoadFailed');

  // 3. Unknown --validator ID -> exit 1 with validatorNotFound
  const unknownId = await f.cli('check', '--allow-validators', '--validator', 'nope', '--json');
  assert.equal(unknownId.code, 1);
  assert.equal(unknownId.json().validatorErrors[0].code, 'validatorNotFound');
  assert.equal((await f.cli('check', '--validator', ',')).code, 2);

  // 4. Invalid finding output -> validatorInvalidOutput
  await f.write('chroma.index.yml', 'version: 1\ncheck:\n  validators:\n    - id: bad-output\n      path: ./validators/bad-output.mjs\n');
  await f.write('validators/bad-output.mjs', 'export default { validateDocument() { return [{ ruleId: "", severity: "fatal", line: 0, message: "bad" }]; } };\n');
  const invalidOut = await f.cli('check', '--allow-validators', '--json');
  assert.equal(invalidOut.code, 1);
  assert.equal(invalidOut.json().validatorErrors[0].code, 'validatorInvalidOutput');

  // 5. Timeout -> validatorTimeout
  await f.write('chroma.index.yml', 'version: 1\ncheck:\n  validators:\n    - id: slow\n      path: ./validators/hang.mjs\n');
  await f.write('validators/hang.mjs', 'export default { validateDocument() { while (true) {} } };\n');
  const timedService = new IndexService(f.root, f.cache, { allowProjectValidators: true, validatorTimeoutMs: 150 });
  const timedResult = await timedService.execute({ command: 'check', arguments: {} });
  assert.ok('validators' in timedResult);
  assert.equal(timedResult.complete, false);
  assert.equal(timedResult.validatorErrors?.[0].code, 'validatorTimeout');
  assert.equal(timedResult.brokenCount, 1);

  // 6. Helper module reload across cached runs, console.log isolation, resolveLink equivalence, frozen read-only views
  await f.write('a.md', '# A\nSee [B](#my-sec) and [B2](b.md#sec).\n');
  await f.write('chroma.index.yml', 'version: 1\ncheck:\n  validators:\n    - id: api-check\n      path: ./validators/api-check.mjs\n      options:\n        mode: v1\n');
  await f.write('validators/helper.mjs', 'export const tag = "HELPER_V1";\n');
  await f.write('validators/api-check.mjs', [
    'import { tag } from "./helper.mjs";',
    'export default {',
    '  validateDocument(doc, ctx) {',
    '    console.log("VALIDATOR_LOG_LINE");',
    '    if (doc.path !== "a.md") return [];',
    '    const r1 = ctx.resolveLink("#my-sec");',
    '    const r2 = ctx.resolveLink("my-sec", { kind: "ref" });',
    '    const r3 = ctx.resolveLink("b.md#sec");',
    '    const b = ctx.getDocument("b.md");',
    '    if (!b || b.frontmatterLines.meta !== 2) throw new Error("Bad frontmatterLines");',
    '    if (b.sliceLines(b.frontmatterRange.startLine, b.frontmatterRange.endLine) !== "---\\nmeta: ok\\n---\\n") throw new Error("Bad sliceLines");',
    '    let froze = false;',
    '    try { b.frontmatter.meta = "mutated"; } catch { froze = true; }',
    '    if (!froze) throw new Error("Expected frozen frontmatter");',
    '    if (r1.status !== "found" || r1.path !== "b.md" || r1.anchor !== "my-sec") throw new Error("Bad r1: " + JSON.stringify(r1));',
    '    if (r2.status !== "found" || r2.path !== "b.md" || r2.anchor !== "my-sec") throw new Error("Bad r2: " + JSON.stringify(r2));',
    '    if (r3.status !== "found" || r3.path !== "b.md" || r3.fragmentStatus !== "found") throw new Error("Bad r3: " + JSON.stringify(r3));',
    '    if (ctx.listDocuments().length !== 2) throw new Error("Expected 2 indexed documents");',
    '    return [{ ruleId: "test." + tag + "." + ctx.options.mode, severity: "warning", line: 2, message: "Checked " + tag }];',
    '  },',
    '};',
  ].join('\n'));
  const v1 = await f.cli('check', '--allow-validators', '--json');
  assert.equal(v1.code, 0);
  assert.equal(v1.json().findings[0].ruleId, 'test.HELPER_V1.v1');
  assert.doesNotMatch(v1.stdout, /VALIDATOR_LOG_LINE/);

  const v1Debug = await f.cli('check', '--allow-validators', '--debug');
  assert.equal(v1Debug.code, 0);
  assert.match(v1Debug.json().validatorLogs, /VALIDATOR_LOG_LINE/);

  // Modify ONLY helper module without clearing cache -> fresh worker picks up HELPER_V2
  await f.write('validators/helper.mjs', 'export const tag = "HELPER_V2";\n');
  const v2 = await f.cli('check', '--allow-validators', '--json');
  assert.equal(v2.code, 0);
  assert.equal(v2.json().findings[0].ruleId, 'test.HELPER_V2.v1');
});

test('compatibility: projects without validators keep legacy output and MyST rendering plugin warning policy', async t => {
  const f = await createFixture({
    'myst.yml': 'version: 1\nproject:\n  plugins:\n    - ./plugin.mjs\n',
    'plugin.mjs': 'export default { directives: [{ name: "demo:note", body: { type: String }, run() { return [{ type: "paragraph", children: [{ type: "text", value: "OK" }] }]; } }] };\n',
    'send.md': '# Send\n\nSee [Evidence](evidence/send.md#claim-1).\n\n:::{demo:note}\nHello\n:::\n',
    'evidence/send.md': '# Evidence\n\n## Claim 1\nBody.\n',
  });
  t.after(f.cleanup);

  const normal = await f.cli('check', '--no-cache', '--json');
  assert.equal(normal.code, 0);
  const data = normal.json();
  assert.equal(data.brokenCount, 0);
  assert.equal(data.complete, false);
  assert.ok(data.diagnosticsCount >= 1);
  assert.equal('validators' in data, false);
  assert.equal('findings' in data, false);
  assert.equal('validatorFindingCount' in data, false);

  const normalText = await f.cli('check', '--no-cache');
  assert.equal(normalText.code, 0);
  assert.equal(normalText.stdout, 'Checked 2 files. No broken links found.\n');

  const strict = await f.cli('check', '--no-cache', '--strict', '--json');
  assert.equal(strict.code, 1);

  await f.write('send.md', '# Send\n\nSee [Broken](missing.md).\n');
  const broken = await f.cli('check', '--no-cache', '--json');
  assert.equal(broken.code, 1);
  assert.equal(broken.json().brokenCount, 1);
  assert.equal('validators' in broken.json(), false);
});

test('config validation and boundary checks reject invalid validator paths and symlinks', async t => {
  const duplicateIds = parseFolderGlossaryConfig('version: 1\ncheck:\n  validators:\n    - id: a\n      path: ./a.mjs\n    - id: a\n      path: ./b.mjs\n');
  assert.ok(duplicateIds.error);
  const escapingPath = parseFolderGlossaryConfig('version: 1\ncheck:\n  validators:\n    - id: a\n      path: ../outside.mjs\n');
  assert.ok(escapingPath.error);
  const nonJsPath = parseFolderGlossaryConfig('version: 1\ncheck:\n  validators:\n    - id: a\n      path: ./a.py\n');
  assert.ok(nonJsPath.error);

  const f = await createFixture({
    'chroma.index.yml': 'version: 1\ncheck:\n  validators:\n    - id: link-mod\n      path: ./validators/symlink.mjs\n',
    'outside.mjs': 'export default { validateDocument() { return []; } };\n',
    'doc.md': '# Doc\n',
  });
  t.after(f.cleanup);
  await fs.mkdir(path.join(f.root, 'validators'), { recursive: true });
  await fs.symlink(path.join(f.root, 'outside.mjs'), path.join(f.root, 'validators/symlink.mjs'));
  const res = await f.cli('check', '--allow-validators', '--json');
  assert.equal(res.code, 1);
  assert.equal(res.json().validatorErrors[0].code, 'validatorLoadFailed');
});

test('subprocess CLI bundle runs checked-in examples/check-validator end-to-end', async () => {
  const skipped = await execFileAsync(process.execPath, [cliBundle, 'check', '--root', exampleRoot, '--no-cache', '--json']);
  const skippedJson = JSON.parse(skipped.stdout);
  assert.equal(skippedJson.complete, true);
  assert.equal(skippedJson.validators[0].status, 'skipped');

  const authorized = await execFileAsync(process.execPath, [cliBundle, 'check', '--root', exampleRoot, '--allow-validators', '--strict', '--no-cache', '--json']);
  const authJson = JSON.parse(authorized.stdout);
  assert.equal(authJson.complete, true);
  assert.equal(authJson.brokenCount, 0);
  assert.equal(authJson.validatorFindingCount, 0);
  assert.equal(authJson.validators[0].status, 'ran');
});
