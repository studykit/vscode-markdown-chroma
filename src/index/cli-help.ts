const globalFooter = `Global options: --root <dir> (default: cwd), --cache-dir <dir>, --no-cache, --strict, --json, --debug, --help`;

export const rootHelp = `Markdown Chroma — saved Markdown/MyST search and retrieval CLI

Usage: markdown-chroma <command> [arguments] [options]

Search & Read (use --json when you need owning file paths, headingPath, or line ranges):
  read --select '<JSON>' [--max-chars <n>]
      Batch sections, MyST labels (sections or blocks), and terms in ONE call (merges overlaps;
      default --max-chars 12000; sections return own body unless "includeChildren":true):
      '[{"kind":"label","label":"<l>"},{"kind":"term","name":"<n>"},{"kind":"section","file":"<f>","title":"<t>"}]'
  read-label <label> [--file <f>] [--owning-section] [--no-children] [--max-chars <n>] [--start-line <n>]
      Read any MyST (label)= section or block (file optional; paginate large targets via --max-chars 8000 + --start-line)
  read-section [file] (--title <t> | --heading-path '<JSON>' | --label <l> | --id <id> | --line <n>) [--no-children] [--max-chars <n>] [--start-line <n>]
      Read one section (includes children by default; file optional with --label; supports pagination)
  read-term <name...> [--file <f>]
      Read term definitions by English/Korean/alias/former name (or --id <global-id>...)
  backlinks (--label <l> | --term <name-or-id> | <file[#anchor]>) [--anchor <a>]
      List incoming references (file optional with --label, --anchor, or --term; --json for structured list)
  sections <file>                 List a document's heading outline (--json for title tree)
  search-text <pattern> [file]    Search lines grouped by headingPath [--regex] [--include-content]
  notes [--unresolved]            List indexed files and titles
  search                          Filter notes [--tag <t>...] [--where '<JSON>'] [--has-property <p>...]
  terms [file]                    List term definitions [--name <n>] [--glossary <id>] [--reviewed true|false]
  read-lines <file> --start <n> [--end <n>]   Read exact saved lines (default 20 lines; pass --end for larger ranges)
  read-frontmatter <file>         Read YAML frontmatter | read-glossary <file> --title <t>
  tables [file] | images [file] | glossaries [file] | expand-directive <file> --line <n>

Tips: Batch small reads via "read --select" (default 12000 chars). If a large target is omitted or >10 KB,
paginate with "read-label <l> --max-chars 8000 --start-line <nextStartLine>" (or read its returned file/lines directly).
${globalFooter}
Output: readable text by default; --json for concise JSON (recommended for structured file/anchor metadata); --debug for full records.

Project setup, indexing, link checking, watch & MCP server:
  Run "markdown-chroma --setup-help" (index, check, diagnostics, watch, mcp, .chromaignore, chroma.index.yml).
More help: "markdown-chroma <command> --help" | "markdown-chroma --tutorial" | "markdown-chroma --plugin-tutorial"
`;

export const setupHelp = `Markdown Chroma — Project Setup, Indexing, Validation & Server

Commands for configuring and maintaining a repository index:
  index [--rebuild]         Create/update the disk index (see "markdown-chroma index --help" for config)
  check [options]           Check broken links, anchors, {ref}/{term}, citations, and opt-in validators
                              [--checks file,anchor,term,citation] [--include <glob>...] [--exclude <glob>...]
                              [--exclude-outgoing <glob>...] [--ignore-anchor <regex>...]
                              [--allow-validators] [--validator <id>...]
  diagnostics [file]        Summarize index warnings and errors [--code <code>]
  watch                     Keep the index updated on file changes (see "markdown-chroma watch --help")
  mcp                       Serve MCP over stdio or HTTP (see "markdown-chroma mcp --help")

Project root config files (optional):
  .chromaignore      Standard .gitignore patterns relative to --root (symlinks and cache are always excluded)
  chroma.index.yml   YAML config (version: 1) for folder glossaries, plugin ignore/term-def options, check rules, and validators

Cache defaults to MARKDOWN_CHROMA_CACHE_DIR or the OS user cache directory (never written inside the project root).
Exit codes: 0 ok (query commands allow unrelated warnings unless --strict), 1 error or --strict issue, 2 invalid arguments.
Requires Node >=20. Source/config/bibliography limit: 2 MiB per file.

${globalFooter}
Details: "markdown-chroma <command> --help" | "markdown-chroma --tutorial" | "markdown-chroma --plugin-tutorial"
`;

const commandHelp: Record<string, string> = {
  index: `Usage: markdown-chroma index [--rebuild] [global options]

Create or update the disk index for saved .md/.markdown files under --root.

Options:
  --rebuild   Reparse all documents instead of reusing unchanged cached records

Root config files (optional):
  .chromaignore — uses standard .gitignore syntax relative to the root (no paths
    are excluded by default except symlinks and cache; e.g. .git/, node_modules/, _build/).

  chroma.index.yml — YAML index config (version: 1; glossaries and plugins are optional):
    version: 1
    glossaries:
      - include: "Glossary/*.md"
        definitionHeading: Definition
    plugins:
      roles: { cite: ignore }
      directives:
        badge: ignore
        term-def:
          allowOptions: ["status", "rules"]
          allowUnknownOptions: true
    check:
      checks: ["file", "anchor", "term"]
      ignoreAnchors: ["^fb-"]
      excludeOutgoing: ["docs/archive/**"]
      validators:
        - id: evidence-pins
          path: ./validators/evidence-pins.mjs
          include: ["*.md"]
          exclude: ["evidence/**"]
    frontmatter:
      lenient: true

Default cache directory: MARKDOWN_CHROMA_CACHE_DIR, or OS user cache (~/Library/Caches/markdown-chroma,
%LOCALAPPDATA%\\markdown-chroma, or ~/.cache/markdown-chroma). Repository roots are kept clean by default.

Find the packaged MyST book glossary guide from the directory that installed Chroma:
  node -p "require.resolve('markdown-chroma/docs/myst-folder-glossary.md')"

${globalFooter}

Examples:
  markdown-chroma index --root ./notes
  markdown-chroma index --rebuild --root ./notes --json
`,

  check: `Usage: markdown-chroma check [--checks <kinds>] [--include <glob>...] [--exclude <glob>...] [--exclude-outgoing <glob>...] [--ignore-anchor <regex>...] [--allow-validators] [--validator <id>...] [global options]

Check Markdown/MyST links, directory links, anchors, {term}/{ref} references, citations,
and optional project validators declared under check.validators in chroma.index.yml.
Exits 0 when no broken references, validator errors, execution failures, or blocking index
errors are found, 1 otherwise.
With --strict, also exits 1 if any checked file has parse diagnostics or validator warnings.

Options:
  --checks <kinds>           Comma-separated check kinds: file,anchor,term,citation (default: all; repeatable)
  --include <glob>           Limit checked files to root-relative glob(s) (repeatable)
  --exclude <glob>           Exclude files from checking (repeatable)
  --exclude-outgoing <glob>  Skip outgoing link checks for matching files while keeping them as valid link targets (repeatable)
  --ignore-anchor <regex>    Ignore missing #anchor fragments matching regex (repeatable)
  --allow-validators         Explicitly authorize executing check.validators modules declared in chroma.index.yml
  --validator <id>           Run only matching declared validator ID(s) (comma-separated or repeatable)

Declared validators are skipped (never loaded or executed) unless --allow-validators is passed.
Requesting --validator without --allow-validators fails with exit 1.
Defaults for checks, ignoreAnchors, excludeOutgoing, and validators can be set under check: in chroma.index.yml.
Use --no-cache in CI/tests to run purely in memory without writing cache files.

${globalFooter}

Examples:
  markdown-chroma check --root . --no-cache --json
  markdown-chroma check --root . --allow-validators --strict --json
  markdown-chroma check --include "send.md" --allow-validators --validator evidence-pins --root . --json
  markdown-chroma check --checks file,anchor --include "docs/**" --root .
  markdown-chroma check --include "docs/**" --exclude-outgoing "docs/archive/**" --ignore-anchor "^fb-" --root .
`,

  diagnostics: `Usage: markdown-chroma diagnostics [file] [--code <code>] [global options]

Summarize index warnings and errors by code and list affected files/lines
without dumping full document records.

Options:
  --code <code>   Filter by diagnostic code (e.g. mystSyntax, pluginContentNotIndexed)

To suppress known project plugin warnings (pluginContentNotIndexed), add them under
plugins.roles / plugins.directives with value "ignore" in root chroma.index.yml
(see "markdown-chroma index --help").

${globalFooter}

Examples:
  markdown-chroma diagnostics --root ./notes
  markdown-chroma diagnostics docs/a.md --json --root ./notes
  markdown-chroma diagnostics --code mystSyntax --root ./notes
`,

  notes: `Usage: markdown-chroma notes [--unresolved] [global options]

List indexed Markdown files and their titles.

Options:
  --unresolved   Show only notes that contain unresolved references

${globalFooter}

Examples:
  markdown-chroma notes --root ./notes
  markdown-chroma notes --unresolved --json --root ./notes
`,

  search: `Usage: markdown-chroma search [--tag <tag>...] [--where <JSON>] [--has-property <name>...] [--exact-tag] [global options]

Filter notes with AND semantics across tags and typed frontmatter properties.
Requires at least one of --tag, --where, or --has-property.

Options:
  --tag <tag>             Require tag (repeatable; includes subtags unless --exact-tag)
  --exact-tag             Match tags exactly without subtags
  --where <JSON>          JSON object of exact property values (string, number, boolean, or null)
  --has-property <name>   Require frontmatter property presence (repeatable)

Files with unrecoverable invalidFrontmatter errors are excluded from property filters and
reported via skippedFrontmatterCount in --json (and stderr in text mode). Unquoted top-level
colons in scalar YAML values are recovered with a non-blocking warning by default.

${globalFooter}

Examples:
  markdown-chroma search --tag project --where '{"status":"draft"}' --root ./notes
  markdown-chroma search --has-property reviewed --json --root ./notes
`,

  'search-text': `Usage: markdown-chroma search-text <pattern> [file] [--regex] [--case-sensitive] [--include-content] [--limit <n>] [--max-chars <n>] [global options]

Search saved Markdown lines for a literal substring or regular expression, grouping matches
by owning heading path. Pass [file] to use the single-file fast path without loading the workspace index.

Options:
  --regex              Treat <pattern> as a JavaScript regular expression
  --case-sensitive     Require exact case match (default: case-insensitive)
  --include-content    Include each matching section's own body (bounded by --max-chars)
  --limit <n>          Maximum matching sections to return (1–500, default: 50)
  --max-chars <n>      Unicode character budget for --include-content (default: 12000)

${globalFooter}

Examples:
  markdown-chroma search-text "Variables inside values" docs/prd/guide.md --include-content --json
  markdown-chroma search-text "before_delegat" --regex --limit 20 --root ./notes
`,

  backlinks: `Usage: markdown-chroma backlinks <file[#anchor]> [--anchor <anchor> | --label <label>] [--term <id-or-name>] [global options]
   or: markdown-chroma backlinks (--term <id-or-name> | --label <label> | --anchor <label>) [global options]

List incoming references to a root-relative document path, heading/label anchor, or term.
When <file> is omitted with --term, --label, or --anchor, the defining document is looked up automatically.

Options:
  --anchor <anchor>      Restrict backlinks to one heading slug, label, or fragment (or pass file#anchor); resolves globally when <file> is omitted
  --label <label>        Restrict backlinks to one MyST (label)= target (section or content block); resolves globally when <file> is omitted
  --term <id-or-name>    Restrict backlinks to one local/global term ID or term name

${globalFooter}

Examples:
  markdown-chroma backlinks docs/guide.md --root ./notes
  markdown-chroma backlinks docs/guide.md#setup --json --root ./notes
  markdown-chroma backlinks --label para-rule --json --root ./notes
  markdown-chroma backlinks --anchor sec-a --json --root ./notes
  markdown-chroma backlinks glossary.md --term term-ast --json --root ./notes
  markdown-chroma backlinks --term AST --json --root ./notes
`,

  sections: `Usage: markdown-chroma sections <file> [global options]

List a document's heading hierarchy. Default output is an indented title outline;
--json returns a nested title tree.

${globalFooter}

Examples:
  markdown-chroma sections guide.md --root ./notes
  markdown-chroma sections guide.md --json --root ./notes
`,

  'read-section': `Usage: markdown-chroma read-section <file> (--title <t> | --heading-path <JSON> | --id <id> | --label <l> | --line <n>) [options]
   or: markdown-chroma read-section --label <label> [options]

Read original saved Markdown for one section. Includes child subsections by default.
Titles match exactly; duplicate titles require --heading-path.
Omit <file> with --label to resolve a MyST heading label project-wide (non-section labels require read-label or read --select with kind "label").

Options:
  --title <title>          Exact section title
  --heading-path <JSON>    JSON array of heading titles from top to target
  --id <section-id>        Section ID (use "preamble" for content before the first heading)
  --label <label>          Explicit MyST label attached to the section (file optional)
  --line <n>               1-based line number observed in grep/rg output
  --no-children            Return only the section's own body without child subsections
  --max-chars <n>          Paginate output at line boundaries within <n> Unicode characters (returns nextStartLine)
  --start-line <n>         1-based starting line inside the section to resume a paginated read
  --source-hash <hash>     Verify saved file hash (from --debug) before reading

${globalFooter}

Examples:
  markdown-chroma read-section guide.md --title 'Setup' --no-children --root ./notes
  markdown-chroma read-section guide.md --heading-path '["Setup","macOS"]' --root ./notes
  markdown-chroma read-section --label sec-a --json --root ./notes
  markdown-chroma read-section guide.md --line 42 --root ./notes
`,

  'read-label': `Usage: markdown-chroma read-label <label> [--file <file>] [--owning-section] [--no-children] [--source-hash <hash>] [global options]
   or: markdown-chroma read-label [file] --label <label> [--owning-section] [--no-children] [--source-hash <hash>] [global options]

Read a MyST (label)= target — either a section or a labeled content block (paragraph, list item,
admonition/directive, table, figure, code block). Omit file for project-wide lookup; pass --file
or a positional file to disambiguate duplicate labels.

Options:
  --label <label>        MyST label identifier (alternative to positional <label>)
  --file <file>          Narrow lookup to one root-relative file
  --owning-section       Return the owning section instead of just the labeled content block
  --no-children          When reading a section (or with --owning-section), return only its own body
  --max-chars <n>        Paginate output at line boundaries within <n> Unicode characters (returns nextStartLine)
  --start-line <n>       1-based starting line inside the target to resume a paginated read
  --source-hash <hash>   Verify saved file hash before reading

${globalFooter}

Examples:
  markdown-chroma read-label para-rule --json --root ./notes
  markdown-chroma read-label para-rule --file a.md --json --root ./notes
  markdown-chroma read-label para-rule --owning-section --no-children --root ./notes
  markdown-chroma read-label sec-a --root ./notes
`,

  'read-lines': `Usage: markdown-chroma read-lines <file> --start <n> [--end <n>] [--source-hash <hash>] [global options]

Read exact saved source lines directly without refreshing or locking the index.
Use grep/rg for literal text search, then read observed line ranges here.

Options:
  --start <n>            1-based starting line number (required)
  --end <n>              1-based ending line number (default: start + 19, clamped at EOF)
  --source-hash <hash>   Verify saved file hash before reading

${globalFooter}

Examples:
  markdown-chroma read-lines guide.md --start 1 --end 40 --root ./notes
`,

  'read-frontmatter': `Usage: markdown-chroma read-frontmatter <file> [--source-hash <hash>] [global options]

Read original YAML frontmatter including its delimiters. Returns empty output when absent.

Options:
  --source-hash <hash>   Verify saved file hash before reading

${globalFooter}

Examples:
  markdown-chroma read-frontmatter guide.md --root ./notes
`,

  'expand-directive': `Usage: markdown-chroma expand-directive <file> --line <n> [options]

Expand one observed directive or Obsidian embed at its opening line into readable Markdown.
Local includes/embeds need no plugin opt-in; registered JavaScript plugins require --allow-project-plugins.

Options:
  --line <n>                1-based opening line of the directive or embed (required)
  --max-depth <1-10>        Maximum nesting depth (default: 1)
  --max-chars <n>           Maximum Unicode characters returned (default: 12000)
  --source-hash <hash>      Verify saved file hash before expanding
  --allow-project-plugins   Explicitly allow executing registered local JavaScript plugins

${globalFooter}

Examples:
  markdown-chroma expand-directive guide.md --line 18 --root ./notes
`,

  tables: `Usage: markdown-chroma tables [file] [--section <section-id>] [global options]

List tables across the root or within one document.

Options:
  --section <section-id>   Limit to one section (requires [file])

${globalFooter}

Examples:
  markdown-chroma tables --root ./notes
  markdown-chroma tables guide.md --section overview --json --root ./notes
`,

  images: `Usage: markdown-chroma images [file] [--section <section-id>] [global options]

List image occurrences across the root or within one document.

Options:
  --section <section-id>   Limit to one section (requires [file])

${globalFooter}

Examples:
  markdown-chroma images --root ./notes
  markdown-chroma images guide.md --json --root ./notes
`,

  glossaries: `Usage: markdown-chroma glossaries [file] [global options]

List MyST glossary directives across the root or within one document.

${globalFooter}

Examples:
  markdown-chroma glossaries --root ./notes
  markdown-chroma glossaries terms.md --json --root ./notes
`,

  terms: `Usage: markdown-chroma terms [file] [--glossary <id>] [--name <name>] [--reviewed true|false] [global options]

List glossary and folder-glossary term definitions. Semicolon-separated term-def titles
register each part as an alias, and :label:/allowOptions/allowUnknownOptions metadata is
exposed under meta in --json output.

Options:
  --glossary <id>         Filter by glossary global ID
  --name <name>           Filter by exact normalized canonical name or alias
  --reviewed true|false   Filter folder-glossary terms by review state

${globalFooter}

Examples:
  markdown-chroma terms --root ./notes
  markdown-chroma terms --reviewed false --root ./notes
`,

  'read-term': `Usage: markdown-chroma read-term <name...> [--file <file>] [--source-hash <hash>] [global options]
   or: markdown-chroma read-term --id <id>... [--source-hash <hash>] [global options]

Read term definitions by canonical/alias/Korean/former name or by global IDs.
Semicolon-separated term-def titles resolve by any part, and --json includes
preserved metadata options (:label: and chroma.index.yml allowOptions/allowUnknownOptions)
under meta.

Options:
  --file <file>          Narrow name-based lookup to one root-relative file
  --id <id>              Global term ID from "terms" (repeatable; mutually exclusive with names)
  --source-hash <hash>   Verify saved file hash before reading

${globalFooter}

Examples:
  markdown-chroma read-term 'AST' 'MyST Markdown' --root ./notes
  markdown-chroma read-term --id 'glossary.md#term-ast' --root ./notes
`,

  'read-glossary': `Usage: markdown-chroma read-glossary <file> (--title <title> | --heading-path <JSON>) [global options]
   or: markdown-chroma read-glossary --id <id>... [global options]

Read whole glossary directives by owning section heading or by global IDs.

Options:
  --title <title>         Exact owning section title
  --heading-path <JSON>   JSON array of owning heading titles
  --id <id>               Global glossary ID from "glossaries" (repeatable)

${globalFooter}

Examples:
  markdown-chroma read-glossary terms.md --title 'Authoring terms' --root ./notes
  markdown-chroma read-glossary --id 'terms.md#glossary-1' --root ./notes
`,

  read: `Usage: markdown-chroma read --select <JSON> [--max-chars <n>] [global options]
   or: markdown-chroma read --id <id>... [global options]

Batch-read sections, MyST labels (sections or labeled content blocks), terms, or glossaries in
request order. Overlapping saved source ranges are merged and returned once. Sections return their
own body unless "includeChildren": true is set in the selection object.

Options:
  --select <JSON>    JSON array of 1–100 selection objects (section, label, or term)
  --max-chars <n>    Unicode character budget (default: 12000); oversized groups are omitted
  --id <id>          Global term/glossary ID (repeatable; mutually exclusive with --select)

${globalFooter}

Examples:
  markdown-chroma read --select '[{"kind":"section","label":"sec-a"},{"kind":"label","label":"para-rule"},{"kind":"term","name":"AST"}]' --root ./notes
  markdown-chroma read --select '[{"kind":"section","file":"guide.md","title":"Setup"},{"kind":"term","name":"AST"}]' --root ./notes
  markdown-chroma read --id 'a.md#term-ast' --id 'b.md#glossary-1' --root ./notes
`,
};

export function formatHelp(command?: string): string {
  return (command && commandHelp[command]) || rootHelp;
}

export const tutorialText = `Markdown Chroma — Agent Workflow Tutorial

Use Markdown Chroma to inspect Obsidian and MyST Markdown structure,
backlinks, glossaries, and broken references on saved files without VS Code.
Pass --root <dir> if the target folder is not the current working directory.

1. Search + structural reads (avoid loading whole files)
   - Combined text search + section lookup (single tool call):
       markdown-chroma search-text "before delegating" --include-content --json
       markdown-chroma search-text "Variables" docs/guide.md --include-content --json
   - Literal text search with rg/grep + targeted read:
       rg -n "before delegating" docs/
       markdown-chroma read-section docs/guide.md --line 42
       markdown-chroma read-lines docs/guide.md --start 40 --end 60
   - Browse headings first (single-file fast path), then read by exact title or heading path:
       markdown-chroma sections docs/guide.md --json
       markdown-chroma read-section docs/guide.md --title "Setup" --no-children
       markdown-chroma read-section docs/guide.md --heading-path '["Setup","macOS"]'
   - Read MyST (label)= sections or labeled content blocks without knowing the file:
       markdown-chroma read-section --label sec-a --json
       markdown-chroma read-label para-rule --json
       markdown-chroma read-label para-rule --owning-section --no-children --json
   - Batch-read multiple sections, labels, and terms (merges overlaps, enforces --max-chars):
       markdown-chroma read --select '[{"kind":"section","label":"sec-a"},{"kind":"label","label":"para-rule"},{"kind":"term","name":"AST"}]'

2. Backlinks and glossary terms
   - Document, heading/anchor, or MyST label backlinks (file is optional for --label/--anchor):
       markdown-chroma backlinks docs/guide.md --json
       markdown-chroma backlinks docs/guide.md#setup --json
       markdown-chroma backlinks --label para-rule --json
       markdown-chroma backlinks --anchor sec-a --json
   - Term backlinks (file is optional; resolves local/global ID or term name):
       markdown-chroma backlinks --term term-ast --json
       markdown-chroma backlinks --term "Worker session" --json
   - List and read term definitions (including ; multi-term titles and meta options):
       markdown-chroma terms --json
       markdown-chroma read-term "Starter" --json

3. Verify links and inspect diagnostics
   - Check selected link categories in CI without writing cache files:
       markdown-chroma check --no-cache --include "docs/**" --checks file,anchor --json
   - Run opt-in project validators declared in chroma.index.yml (check.validators):
       markdown-chroma check --allow-validators --strict --json
   - Available --checks values: file, anchor, term, citation (default: all four).
   - Summarize index warnings/errors without dumping records:
       markdown-chroma diagnostics --code mystSyntax --json
   - Numeric tokens like @2.6 are ignored as citations; files with invalid YAML
     frontmatter still index headings, anchors, links, and {term} references.

4. Project configuration (.chromaignore and chroma.index.yml at --root)
   - .chromaignore: standard .gitignore patterns (e.g. .git/, node_modules/, _build/).
   - chroma.index.yml (version: 1):
       version: 1
       plugins:
         roles: { cite: ignore }
         directives:
           badge: ignore
           term-def:
             allowOptions: ["status", "rules"]
             allowUnknownOptions: true
       check:
         checks: ["file", "anchor", "term"]
         ignoreAnchors: ["^fb-"]
         excludeOutgoing: ["docs/archive/**"]
         validators:
           - id: evidence-pins
             path: ./validators/evidence-pins.mjs
   - Allowed/unknown term-def options suppress unexpected-option warnings and appear
     under "meta" in terms --json and read-term --json.
   - Cache defaults to MARKDOWN_CHROMA_CACHE_DIR or your OS user cache directory, so
     normal queries stay fast without writing files into the repository root.

5. Output formats and exit codes
   - Default output: readable text; --json: concise agent JSON; --debug: full records.
   - Non-blocking warnings (e.g. unexpected directive options or recovered YAML colons)
     report warningsCount in --json while preserving complete: true and exit 0.
   - Partial errors (e.g. unrecoverable YAML or unknown roles) set complete: false
     with errorsCount and diagnosticsCount; query commands still exit 0 unless --strict.
   - Pass --strict to treat any warning or error as exit 1.
   - Exit codes: 0 ok, 1 error / check failure / --strict issue, 2 invalid arguments.

Run "markdown-chroma --plugin-tutorial" for authoring and using MyST plugins.
`;

export const pluginTutorialText = `Markdown Chroma — Plugin Authoring & Usage Tutorial

Chroma supports local MyST JavaScript (ESM) and declarative term plugins
without executing untrusted code during indexing.

1. Create and register a local ESM plugin (myst.yml -> project.plugins)
   - myst.yml (at project root or folder):
       version: 1
       project:
         plugins:
           - ./plugins/custom.mjs
   - plugins/custom.mjs:
       import { u } from 'unist-builder';
       export default {
         directives: [{
           name: 'greeting',
           arg: { type: String, required: true },
           run(data) {
             return [u('paragraph', [u('text', \`Hello, \${data.arg}!\`)])];
           },
         }],
         roles: [{
           name: 'badge',
           body: { type: String, required: true },
           run(data) {
             return [u('strong', [u('text', data.body)])];
           },
         }],
       };

2. Indexing behavior and chroma.index.yml
   - Indexing inspects JavaScript default exports and literal Python plugin
     dictionaries statically; plugin code is never executed while indexing.
   - Confirmed names do not emit unknown directive/role warnings, while
     structural lists/backlinks report pluginContentNotIndexed.
   - Suppress expected plugin warnings or allow extra directive options in
     chroma.index.yml at --root:
       version: 1
       plugins:
         roles: { badge: ignore }
         directives:
           greeting: ignore
           term-def:
             allowOptions: ["status", "rules"]
             allowUnknownOptions: true

3. Expand or preview plugins on demand
   - CLI explicit expansion at an observed opening line:
       markdown-chroma expand-directive docs/guide.md --line 42 --allow-project-plugins
   - MCP expansion: enable "markdownChroma.mcp.projectPlugins": true in a
     trusted VS Code workspace (and restart the MCP server).
   - VS Code Preview: enable "markdownChroma.preview.projectPlugins": true in a
     trusted workspace.

4. Declarative custom term directives (no code execution)
   - Map custom term directive names and option spellings in myst.yml under
     project.settings.markdown_chroma.term_directives:
       version: 1
       project:
         settings:
           markdown_chroma:
             term_directives:
               kb-term:
                 aliases: names
                 formerly: previous
   - Pair with plugins.directives.kb-term.allowOptions in chroma.index.yml
     if the directive carries extra metadata options.

5. Opt-in project check validators (chroma.index.yml -> check.validators)
   - Declare local ESM validators under check.validators in chroma.index.yml
     to validate saved documents and cross-document links during "check".
   - Authorize explicitly on the CLI with --allow-validators (indexing and
     --allow-project-plugins never authorize validators):
       markdown-chroma check --root . --allow-validators --strict --json
   - Default-export { validateDocument(document, context) } returning
     findings with ruleId, severity ("error" | "warning"), line, message,
     and optional related locations. See docs/VALIDATORS.md.
`;
