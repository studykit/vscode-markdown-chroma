# Project Validators for `markdown-chroma check`

Project validators let a repository declare custom semantic validation rules in JavaScript (ESM) and run them alongside native link, anchor, term, and citation checks in a single `markdown-chroma check` invocation.

See [examples/check-validator](../examples/check-validator/README.md) for a complete runnable project using a cross-document frontmatter pin check.

## Registration in `chroma.index.yml`

Declare validators under `check.validators` in `chroma.index.yml` at the index root:

```yaml
version: 1
check:
  checks:
    - file
    - anchor
    - term
    - citation
  validators:
    - id: evidence-pins
      path: ./validators/evidence-pins.mjs
      include:
        - "*.md"
      exclude:
        - "evidence/**"
      options:
        requireFrontmatter: true
```

Each entry in `check.validators` (up to 32 entries) supports:

| Field | Required | Description |
| --- | --- | --- |
| `id` | Yes | Unique identifier matching `^[A-Za-z0-9][A-Za-z0-9._-]*$` (1–128 chars). Used with `--validator` and reported in findings. |
| `path` | Yes | Root-relative `.mjs` or `.js` ESM module path inside the index root. Absolute paths, URL schemes, `..` traversal, symlinks, `.chromaignore`-excluded files, and files over 2 MiB are rejected. |
| `include` | No | Optional list of root-relative globs narrowing which checked files are passed to this validator. Cannot expand beyond CLI `--include` / `--exclude` / `excludeOutgoing`. |
| `exclude` | No | Optional list of root-relative globs excluded from this validator's `validateDocument` calls. |
| `options` | No | Optional JSON-compatible mapping passed to the validator via `context.options`. |

## Trust and authorization

Validator modules execute arbitrary Node.js JavaScript and are **disabled by default**:

- **Never implicit:** Opening a project, indexing (`index`, `watch`, `notes`, `search`, MCP queries), enabling VS Code Preview plugins (`markdownChroma.preview.projectPlugins`), or passing `--allow-project-plugins` for `expand-directive` never authorizes or executes validators. Passing `--allow-project-plugins` to `check` is rejected with exit code `2`.
- **Explicit authorization:** Pass `--allow-validators` on `markdown-chroma check` (or `{ allowProjectValidators: true }` on `new IndexService(root, cacheDir, options)` in the Node API). Authorization cannot be enabled through `chroma.index.yml` or query arguments.
- **Default check without authorization:** If `check.validators` is declared in `chroma.index.yml` and `--allow-validators` is omitted, `check` does not load or import any validator module. Declared validators are reported as skipped (`status: "skipped", reason: "unauthorized"`) and `check` exits according to native reference checks.
- **Explicit `--validator <id>` without authorization:** Requesting `--validator <id>` without `--allow-validators` fails with exit `1`, emits `validatorUnauthorized` naming the validator, and does not load or execute the module.
- **Worker boundary:** Authorized validators run in a dedicated Node `Worker` per invocation with a fresh ESM module graph, a loader that restricts local relative imports to files inside the root (excluding `.git` and `.obsidian`), a 256 MiB old-generation memory limit, and a 15-second default timeout. Like MyST project plugins, workers bound crashes and timeouts rather than OS file/network permissions—enable `--allow-validators` only for repositories you trust.

## CLI usage

```sh
# Default check: skips declared validators without loading them
markdown-chroma check --root ./project --json

# Authorize all declared validators in strict CI mode
markdown-chroma check --root ./project --allow-validators --strict --json

# Check only selected files while keeping the full directory as the index root
markdown-chroma check --root ./project --include send.md --allow-validators --json

# Run specific declared validator IDs only (repeatable or comma-separated)
markdown-chroma check --root ./project --allow-validators --validator evidence-pins --json

# Bypass persistent cache
markdown-chroma check --root ./project --allow-validators --no-cache --json

# Retrieve full diagnostic records and captured worker stdout/stderr logs
markdown-chroma check --root ./project --allow-validators --debug
```

## Validator module API

A validator module must be an ES module (`.mjs` or `.js`) whose default export implements `ProjectValidator` (exported from `markdown-chroma/index`):

```javascript
export default {
  description: 'Optional human-readable summary of the validator.',

  /**
   * @param {import('markdown-chroma/index').ValidatorDocument} document
   * @param {import('markdown-chroma/index').ValidatorContext} context
   * @returns {import('markdown-chroma/index').ValidatorFindingInput[] | void | Promise<import('markdown-chroma/index').ValidatorFindingInput[] | void>}
   */
  validateDocument(document, context) {
    return [];
  },
};
```

All document summaries, documents, frontmatter objects, link lists, and resolution results passed to `validateDocument` are read-only (deeply frozen) views of saved files on disk.

### `ValidatorDocument` and `ValidatorDocumentSummary`

`context.listDocuments()` returns `ValidatorDocumentSummary[]` across the entire indexed root. Both `document` (the first argument to `validateDocument`) and `context.getDocument(relativePath)` provide full `ValidatorDocument` fields:

| Property / Method | Type | Description |
| --- | --- | --- |
| `path` | `string` | Root-relative POSIX path (for example `send.md` or `evidence/send.md`). |
| `title` | `string` | Document title from frontmatter `title`, first heading, or path stem. |
| `sourceHash` | `string` | SHA-256 content hash (`sha256:...`) of the saved file. |
| `frontmatter` | `Readonly<Record<string, unknown>>` | Parsed YAML frontmatter mapping (`{}` when absent). |
| `aliases` | `readonly string[]` | Document aliases from frontmatter. |
| `tags` | `readonly { name: string; normalized: string }[]` | Frontmatter and body tags. |
| `sections` | `readonly ValidatorSection[]` | Indexed sections with `id`, `title`, `level`, `headingPath`, `labels`, `startLine`, `endLine`, `ownEndLine`. |
| `targets` | `readonly ValidatorTarget[]` | Explicit and implicit MyST/Obsidian targets with `label`, `kind`, `id`, `startLine`, `endLine`, `nodeStartLine`, `implicit`. |
| `links` | `readonly ValidatorLink[]` | Outgoing references (`line`, `endLine`, `column`, `kind`, `syntax`, `target`, `fragment`, `raw`, `sectionId`, `headingPath`, `resolution`). |
| `text` | `string` | Saved UTF-8 file text (`ValidatorDocument` only). |
| `lines` | `readonly string[]` | 0-indexed array of saved lines without trailing `\r` (`lines[line - 1]` is 1-based line `line`). |
| `frontmatterRange` | `{ startLine: number; endLine: number } \| null` | 1-based inclusive line range of the YAML frontmatter block, or `null` when absent. |
| `frontmatterRaw` | `string` | Raw YAML frontmatter text including delimiters (`""` when absent). |
| `frontmatterLines` | `Readonly<Record<string, number>>` | Map of top-level YAML frontmatter keys to their 1-based line numbers in the file. |
| `frontmatterError` | `string \| undefined` | YAML frontmatter parse error if present. |
| `frontmatterWarning` | `string \| undefined` | Non-blocking YAML frontmatter recovery warning if present. |
| `sliceLines(startLine, endLine?)` | `(number, number?) => string` | Returns saved source from 1-based `startLine` through `endLine` (defaults to `startLine`). |

#### Reporting useful lines when fields are absent

- For a finding caused by a link in the selected document, attribute the finding to `document.path` and `link.line` (and `link.column`).
- When inspecting a companion document whose frontmatter omits an expected key (such as `git_refs`), report the companion's `frontmatterLines[key]` if present, or fall back to `companion.frontmatterRange?.startLine ?? 1` inside `related` (or as the finding line when checking a document directly).

### `ValidatorContext`

| Property / Method | Type | Description |
| --- | --- | --- |
| `validatorId` | `string` | The configured `id` of the running validator. |
| `options` | `Readonly<Record<string, unknown>>` | The frozen `options` object from `chroma.index.yml` (`{}` if omitted). |
| `selectedPaths` | `readonly string[]` | Root-relative paths selected for this validator after `--include` / `--exclude` / `excludeOutgoing` and validator `include` / `exclude`. |
| `listDocuments()` | `() => readonly ValidatorDocumentSummary[]` | Lists summaries for all indexed Markdown files in the root (including files outside `--include`). |
| `getDocument(relativePath)` | `(string) => ValidatorDocument \| null` | Lazily loads a saved indexed document (selected or companion) by root-relative path. Reading an unselected companion does **not** run `validateDocument` on it. Returns `null` if not indexed or outside the root. |
| `resolveLink(target, options?)` | `(string, ValidatorResolveLinkOptions?) => ValidatorResolvedLink` | Resolves a link/reference string using Chroma's built-in `ReferenceResolver`. `options.from` defaults to the current document's `path`; `options.kind` defaults to `'link'` (`'link' \| 'ref' \| 'doc' \| 'wiki' \| 'embed' \| 'term'`). |

`ValidatorResolvedLink` provides `status` (`'found' | 'missing' | 'ambiguous' | 'outside' | 'external' | 'citation'`), `path`, `fragmentStatus`, `targetKind`, `targetId`, `anchor`, `startLine`, `endLine`, `ownEndLine`, `headingPath`, and `candidates`.

### Findings and cross-document attribution

Each object returned by `validateDocument` must conform to `ValidatorFindingInput`:

| Field | Required | Description |
| --- | --- | --- |
| `ruleId` | Yes | Stable non-empty rule identifier (for example `example.missing-pin`, max 256 chars). |
| `severity` | Yes | `'error'` or `'warning'`. |
| `message` | Yes | Actionable non-empty description (max 4096 chars). |
| `line` | Yes | 1-based positive integer line number. |
| `column` | No | Optional 1-based positive integer column number. |
| `path` | No | Optional root-relative path; defaults to the checked `document.path`. |
| `related` | No | Optional array (up to 32 entries) of `{ path, line?, anchor?, message? }` pointing to companion documents or anchors. |

To attribute a cross-document issue to a claim in the selected document while identifying the companion page:

```javascript
return [
  {
    ruleId: 'example.missing-pin',
    severity: 'error',
    path: document.path,
    line: link.line,
    column: link.column,
    message: `Evidence page "${evidence.path}" (#${resolved.anchor}) is missing a pin.`,
    related: [
      {
        path: evidence.path,
        line: evidence.frontmatterLines.git_refs ?? evidence.frontmatterRange?.startLine ?? 1,
        anchor: resolved.anchor,
        message: 'Add git_refs in YAML frontmatter.',
      },
    ],
  },
];
```

## Output format and exit codes

When no validators are configured in `chroma.index.yml` and no `--validator` flag is passed, `check` keeps its exact pre-existing text output, JSON fields, and exit codes.

When validators are configured or requested, `check --json` includes:

- Native fields: `complete`, `checkedFiles`, `brokenCount`, `broken` (plus `diagnosticsCount`, `errorsCount`, `warningsCount` when diagnostics exist).
- Policy findings (distinct from `broken` references): `validatorFindingCount`, `validatorErrorCount`, `validatorWarningCount`, `findings` (`ruleId`, `validator`, `path`, `line`, optional `column`, `severity`, `message`, optional `related`).
- Validator execution status: `validators` (`id`, `status`: `'ran' | 'skipped' | 'error'`, plus `checkedFiles`, `findingCount`, `errorCount`, `warningCount`, `reason`, `code`, `message`).
- Execution/load diagnostics (when a validator fails to authorize, load, validate output, time out, or throws): `validatorErrors` (`validator`, `code`, `message`, optional `path`) and matching `Error` diagnostics (`validatorUnauthorized`, `validatorNotFound`, `validatorLoadFailed`, `validatorExecutionFailed`, `validatorInvalidOutput`, `validatorTimeout`).

To retrieve detailed internal records (`schemaVersion`, `checkedFileNames`, full `diagnostics`, and captured worker `validatorLogs`), pass `--debug` (or call `IndexService.execute({ command: 'check', arguments: ... })` via the Node API).

### Exit codes

| Outcome | Normal `check` | `check --strict` |
| --- | --- | --- |
| Clean check (no broken links, errors, warnings, or partial diagnostics) | `0` | `0` |
| Validator declared in `chroma.index.yml`, `--allow-validators` omitted (clean native links) | `0` (reports skip) | `0` (unless native warnings/diagnostics exist) |
| Explicit `--validator <id>` without `--allow-validators` | `1` (`validatorUnauthorized`) | `1` |
| Validator emits only `warning` findings (no errors or broken links) | `0` | `1` |
| Validator emits any `error` finding | `1` | `1` |
| Built-in broken reference (`brokenCount > 0`) | `1` | `1` |
| Validator missing, invalid, throws, invalid output, or times out | `1` (still returns native `broken` results) | `1` |
| Invalid CLI arguments (for example `--validator ""` or `--allow-project-plugins` on `check`) | `2` | `2` |

## Caching and repeat runs

With caching enabled (default) or disabled (`--no-cache`):

1. `IndexService` refreshes the saved-file snapshot across the whole project root—including companion documents outside `--include` and `chroma.index.yml`.
2. Authorized `check` runs spawn a fresh worker for each invocation, reloading the validator module and any local helpers it imports.
3. Edits to the selected Markdown file, any companion Markdown file, `chroma.index.yml`, or the validator/helper modules affect the very next run and produce equivalent findings with or without the index cache.
