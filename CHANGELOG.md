# Changelog

## 0.2.14

- Fix inline source positions, raw column mapping, owning `sectionId`/`headingPath`, and `text`/`raw` snippets inside GFM tables (including header cells, pipe-less tables, nested tables in blockquotes/lists/admonitions/`:::{table}`, escaped pipes `\|`, multibyte text, and repeated roles/links across cells), bumping `PARSER_VERSION` to `chroma-index@12` so stale caches refresh automatically.

## 0.2.13

- Support global (file-optional) MyST `(label)=` lookup in `read-section --label <label>`, `read --select`, `backlinks --label <label>` / `--anchor <label>`, `IndexService`, and MCP (`read_section`, `read_items`, `get_backlinks`) using explicit-before-implicit precedence with structured `ambiguousLabel` candidates.
- Add `markdown-chroma read-label` / MCP `read_label` and `{"kind":"label"}` batch selections to read non-section labeled content blocks (paragraphs, list items, admonitions/directives, tables, figures, code blocks) with exact line ranges, `targetKind`, owning `headingPath`, and optional `--owning-section` (`owningSection: true`).
- Add optional line-boundary pagination (`--max-chars <n>` and `--start-line <n>`, returning `truncated`, `nextStartLine`, and `totalEndLine`) to `read-label` and `read-section` across CLI, `IndexService`, and MCP (`read_label`, `read_section`).
- Reorganize `markdown-chroma --help` into a concise search/retrieval cheat sheet and move project configuration, indexing, `check`, `diagnostics`, `watch`, and `mcp` documentation to `markdown-chroma --setup-help` (`help setup`).
- Fix anchor-filtered `backlinks` matching for non-section labeled content blocks (`{ref}`, `[](#label)`, `@label`, `#label`) and fix `backlinks --json` `text` span tracking for wrapped, prefixed, and multibyte/Unicode lines (bumping `PARSER_VERSION` to `chroma-index@11`).

## 0.2.12

- Support opt-in project validators declared under `check.validators` in `chroma.index.yml` (`id`, root-relative `.mjs`/`.js` `path`, optional `include`/`exclude` globs, and `options`).
- Require explicit authorization via `markdown-chroma check --allow-validators` (or `IndexService` `{ allowProjectValidators: true }`), support optional `--validator <id>` filtering, skip unauthorized validators by default without loading or importing their modules, and execute authorized validators in a fresh worker (`dist/validator-worker.cjs`) with shared `ReferenceResolver` link resolution (`context.resolveLink`), lazy read-only companion document access (`context.getDocument`), and YAML frontmatter key line tracking (`frontmatterLines`).
- Report policy `findings`, `validators`, and `validatorErrors` separately from native `broken` references in text and `--json` output, fail `--strict` on validator warnings, and add the runnable `examples/check-validator` example and [validator authoring guide](docs/VALIDATORS.md).

## 0.2.11

- Serve unchanged watch-mode MCP queries directly from memory via lightweight stat verification and dirty flags, and optimize CLI warm caches with directory config memoization, stat-signature prechecks, and `assetHash` shortcuts.
- Add a single-file fast path (bypassing workspace scans and index cache locks) for `sections`, `read-section`, `read-frontmatter`, `tables <file>`, `images <file>`, and `search-text <file>`.
- Fix inline code span vs. `math_inline` tokenization so backtick spans containing `${VAR}` never misparse following prose as MyST `{role}` references.
- Recover unquoted top-level colons in YAML frontmatter as warnings by default (`frontmatter.lenient` in `chroma.index.yml`), separate non-blocking `warningsCount` (`complete: true`) from partial `errorsCount`/`diagnosticsCount`, and report `skippedFrontmatterCount` on `search`.
- Deduplicate MCP responses by default (`--response-format structured`: short summary in `content[].text` plus `structuredContent`), with `--response-format text|both` options.
- Add `markdown-chroma search-text` / MCP `search_text` combining literal or regex line matching with owning `headingPath` and budgeted `--include-content` section extraction.
- Support `MARKDOWN_CHROMA_CACHE_DIR` override and add MCP-aligned CLI command aliases (`list-notes`, `read-terms`, `get-backlinks`, `search_text`, etc.).

## 0.2.10

- Support per-directive `allowOptions` and `allowUnknownOptions` in `chroma.index.yml` (plus default `:label:` on `term-def`), suppressing unexpected-option warnings and exposing preserved option metadata under `meta` in `terms --json` and `read-term --json`.
- Add `check --checks <kinds>` and `chroma.index.yml` `check.checks` (`file`, `anchor`, `term`, `citation`) to select which reference categories fail `check`.
- Separate query command exit codes from unrelated repository warnings: query commands exit `0` when requested results succeed (retaining `complete: false` and `diagnosticsCount` in `--json`), and exit `1` on partial states only with `--strict` or per-item errors.
- Ignore numeric `@...` tokens such as `@2.6` when parsing citations, and continue indexing headings, anchors, outgoing links, and `{term}` references when a file has YAML frontmatter errors.
- Register `;`-separated `term-def` titles as individual aliases, allow omitting `<file>` in `markdown-chroma backlinks --term <id-or-name>`, and add `markdown-chroma --tutorial` and `markdown-chroma --plugin-tutorial` guides.

## 0.2.9

- Add `markdown-chroma check` for headless CI/test link verification with `--include`, `--exclude`, `--exclude-outgoing`, `--ignore-anchor`, `--no-cache`, and JSON output, plus declarative `check.ignoreAnchors` and `check.excludeOutgoing` rules in `chroma.index.yml`.
- Support links targeting existing directories inside the root (rejecting `#anchor` on directory links) and `#term-<slug>` fragment links.
- Support anchor-filtered backlinks via `markdown-chroma backlinks <file#anchor>` or `--anchor <anchor>`.
- Move bundled-only runtime packages (`katex`, `mermaid`, `puppeteer-core`, etc.) to `devDependencies` so npm installs stay lightweight.

## 0.2.8

- Split CLI help into a concise top-level command index (`markdown-chroma --help`) and per-command help (`markdown-chroma <command> --help` / `markdown-chroma help <command>`) for progressive disclosure, with `.chromaignore` and `chroma.index.yml` schema details under `index --help`.

## 0.2.7

- Support ignoring project plugin roles and directives in `chroma.index.yml` (`plugins.roles` / `plugins.directives` with `ignore`) so index, list, and backlink commands complete cleanly (`complete: true`) while preserving real `mystSyntax` errors.
- Add `markdown-chroma diagnostics [file] [--code <code>]` to summarize index warnings and errors without dumping full document records.
- Remove built-in default path exclusions (`.*`, `node_modules`, `_build`); exclude paths explicitly through `.chromaignore` (symlinks and cache directories remain excluded).
- Document `chroma.index.yml` schema, `.chromaignore` usage, and `diagnostics` in `markdown-chroma --help`.

## 0.2.5

- Add **Markdown Chroma: Export Preview to PDF**. It renders the document exactly as Preview does, including unsaved edits, embeds, math, and Mermaid diagrams, and prints with a light theme through an installed Chrome, Edge, Chromium, or Brave. `markdownChroma.pdf.browserPath` and `markdownChroma.pdf.pageSize` configure the browser and paper size.

## 0.2.4

- Add the `{src}` role for evidence citations. `` {src}`s1` `` shows a superscript label link, and `` {src}`s1, s2` `` groups labels in `⟨ ⟩`. The CLI and MCP index record each label as a reference.
- Remove the angle-bracket label display for `<@label, @label>` added in 0.2.3; bare `@label` shows its target's text again.

## 0.2.3

- Show labels for angle-bracketed citations such as `<@src-1, @src-2>` regardless of the target, including labeled headings and numbered targets. Bare `@label` keeps MyST's target text.

## 0.2.2

- Show the label for a reference without text to an untitled, unnumbered target such as a labeled paragraph. `<@src-1, @src-2>` previously displayed as `<Paragraph, Paragraph>`.

## 0.2.1

- Exclude `_build` output from Preview lookup, as the CLI and MCP index already did. Repeated MyST builds no longer duplicate every label, which made `{ref}` targets ambiguous and slowed rendering.
- Add a root-level `.chromaignore` with `.gitignore` syntax to exclude more paths from Preview, CLI, and MCP. Writes to excluded paths no longer re-index the root or refresh previews.
- Look up cross-file reference targets through an identifier index instead of rechecking every Markdown file per reference.

## 0.2.0

- Organize a MyST glossary as one Markdown file per term. Preview, CLI, API, and MCP resolve canonical names and aliases, and the new MyST book transform generates term links and subject index entries.
- Preview standalone term definitions and index definitions from supported project directive mappings.
- Resolve cross-file MyST section and figure references, including shorthand labels and document links. Explicit labels take precedence over implicit heading targets.
- Share Markdown syntax across Preview, CLI, API, and MCP so visible headings, Obsidian comments, highlights, and footnotes stay consistent. Source reads still return the original saved Markdown.
- Resolve file-local Obsidian block IDs in backlinks and explicit embeds, report duplicate IDs as ambiguous, and rebuild older indexes automatically.
- Preserve prose after Obsidian comments and serialize dropdown summaries, chemistry roles, and supported inline formatting in directive expansion.
- Use one MyST parser with Obsidian syntax for all previews, including project-plugin bodies. Highlights, callouts, tags, and inline footnotes compose with MyST directives and roles.
- Apply MyST math, definition lists, and comments without requiring a project or another MyST construct, and preserve straight quotes.
- Keep footnote return links inside the final paragraph, including multiple references.
- Render code line numbers and emphasis with native syntax highlighting, table/code captions above their content, heading contents lists, dropdowns, and chemical formula subscripts.
- Avoid duplicate Mermaid diagrams when VS Code already supplies a Mermaid renderer.

## 0.1.2

- Preserve Obsidian block anchors, wikilinks, and block embeds in documents that also use MyST syntax or project configuration.
- Keep block markers hidden, preserve MyST heading labels, and exclude code examples from block reference targets.

## 0.1.1

- Render indented glossary names on separate lines, with the first name as the canonical term and subsequent names as aliases.
- Support alias lookup and references across Preview, CLI, the shared API, and MCP while preserving original definition source and backlinks.
- Report ambiguous aliases and automatically rebuild existing indexes for the updated glossary records.

## 0.1.0

- Preview Obsidian Markdown with wikilinks, note embeds, foldable callouts, highlights, tags, tasks, and footnotes.
- Preview MyST / Jupyter Book 2 syntax, including equations, references, citations, glossaries, tabs, cards, local includes, and saved notebook outputs.
- Enable project-defined JavaScript directives, roles, and aliases in trusted workspaces, with plugin logs and reload commands.
- Read saved Markdown documents through the CLI and MCP server, with automatic indexing, section and glossary reads, batch reads, and explicit directive expansion.
