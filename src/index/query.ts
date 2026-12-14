import * as z from 'zod/v4';
import { Minimatch } from 'minimatch';
import { CHECK_KINDS, type CheckKind } from '../folder-glossary';
import { matchesTermName } from './terms';
import { MarkdownIndex, unresolved } from './project';
import { readBatch } from './batch';
import { expandDirective, type ExpansionOptions } from './expansion';
import { extract } from './parser';
import { runProjectValidators } from './validators';
import { IndexError, errorRecord, isPartialDiagnostic, SCHEMA_VERSION, normalizeTag, type Diagnostic, type DocumentIndex, type Glossary, type Term } from './types';
export { errorRecord } from './types';

export interface IndexServiceOptions extends ExpansionOptions {
  noCache?: boolean;
  allowProjectValidators?: boolean;
  validatorWorkerFile?: string;
  validatorTimeoutMs?: number;
}

const text = z.string().min(1);
const file = text.describe('Root-relative Markdown file path; use paths returned by list_notes.');
const ids = z.array(text).min(1).describe('Global IDs from list_terms or list_glossaries, in desired output order.');
const scope = { file: file.optional() };
const sectionScope = z.strictObject({ ...scope, section: text.optional() }).refine(value => !value.section || !!value.file, 'section requires file');
const sectionFields = { file: file.optional(), title: text.optional(), headingPath: z.array(text).min(1).optional(), id: text.optional(),
  label: text.optional(), line: z.number().int().min(1).max(1000000).optional(), includeChildren: z.boolean().optional(), sourceHash: text.optional() };
const paginationFields = {
  startLine: z.number().int().min(1).max(1000000).optional(),
  maxChars: z.number().int().min(1).max(200000).optional(),
};
const oneSection = (v: { title?: string; headingPath?: string[]; id?: string; label?: string; line?: number }) =>
  [v.title, v.headingPath, v.id, v.label, v.line].filter(value => value !== undefined).length === 1;
const fileOrLabel = (v: { file?: string; label?: string }) => !!v.file || v.label !== undefined;
const selection = z.union([
  z.strictObject({ kind: z.literal('section'), ...sectionFields }).refine(oneSection, 'Specify exactly one title, headingPath, id, label or line').refine(fileOrLabel, 'file is required unless selecting by label'),
  z.strictObject({ kind: z.literal('label'), label: text, ...scope, owningSection: z.boolean().optional(), includeChildren: z.boolean().optional(), sourceHash: text.optional() }),
  z.strictObject({ kind: z.literal('term'), name: text, ...scope, sourceHash: text.optional() }),
]);
export const querySchemas = {
  'expand-directive': z.strictObject({ file, line: z.number().int().min(1).max(1000000), maxChars: z.number().int().min(1).max(200000).optional(), maxDepth: z.number().int().min(1).max(10).optional(), sourceHash: text.optional() }),
  index: z.strictObject({ rebuild: z.boolean().optional() }),
  check: z.strictObject({
    include: z.array(text).min(1).optional(),
    exclude: z.array(text).min(1).optional(),
    excludeOutgoing: z.array(text).min(1).optional(),
    ignoreAnchors: z.array(text).min(1).optional(),
    checks: z.array(z.enum(CHECK_KINDS)).min(1).optional(),
    validators: z.array(text).min(1).optional(),
  }),
  diagnostics: z.strictObject({ ...scope, code: text.optional() }),
  notes: z.strictObject({ unresolved: z.boolean().optional() }),
  'search-text': z.strictObject({
    pattern: text,
    file: file.optional(),
    regex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    includeContent: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    maxChars: z.number().int().min(1).max(200000).optional(),
  }),
  search: z.strictObject({ tags: z.array(text).min(1).optional(), exactTag: z.boolean().optional(),
    where: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    hasProperty: z.array(text).min(1).optional(),
  }).refine(value => !!(value.tags?.length || value.hasProperty?.length || value.where !== undefined), 'At least one tag or property filter is required'),
  backlinks: z.strictObject({ file: file.optional(), term: text.optional(), anchor: text.optional(), label: text.optional() })
    .refine(value => !!value.file || !!value.term || !!value.anchor || !!value.label, 'Specify a file, --term, --label, or --anchor')
    .refine(value => !(value.anchor && value.label), 'Specify at most one of --anchor or --label')
    .refine(value => !!value.file || !(value.term && (value.anchor || value.label)), 'Specify either --term or --label/--anchor when file is omitted'),
  sections: z.strictObject({ file }),
  'read-section': z.strictObject({ ...sectionFields, ...paginationFields }).refine(oneSection, 'Specify exactly one title, headingPath, id, label or line').refine(fileOrLabel, 'file is required unless selecting by label'),
  'read-label': z.strictObject({ label: text, ...scope, owningSection: z.boolean().optional(), includeChildren: z.boolean().optional(), ...paginationFields, sourceHash: text.optional() }),
  'read-lines': z.strictObject({ file, startLine: z.number().int().min(1).max(1000000), endLine: z.number().int().min(1).max(1000000).optional(), sourceHash: text.optional() })
    .refine(value => value.endLine === undefined || value.endLine >= value.startLine, 'endLine must be at or after startLine'),
  'read-frontmatter': z.strictObject({ file, sourceHash: text.optional() }),
  tables: sectionScope,
  images: sectionScope,
  glossaries: z.strictObject(scope),
  terms: z.strictObject({ ...scope, glossary: text.optional(), name: text.optional(), reviewed: z.boolean().optional() }),
  'read-term': z.strictObject({ ids: ids.optional(), names: z.array(text).min(1).optional(), ...scope, sourceHash: text.optional() })
    .refine(value => !!value.ids !== !!value.names && !(value.ids && value.file), 'Specify names or ids; file only applies to names'),
  'read-glossary': z.strictObject({ ids: ids.optional(), ...scope, title: text.optional(), headingPath: z.array(text).min(1).optional() })
    .refine(value => value.ids ? !value.file && !value.title && !value.headingPath
      : !!value.file && Number(value.title !== undefined) + Number(value.headingPath !== undefined) === 1,
    'Specify ids OR a file with exactly one title or headingPath'),
  read: z.strictObject({ ids: ids.optional(), selections: z.array(selection).min(1).max(100).optional()
    .describe('Ordered section/term selections. Sections return their own body unless includeChildren is true. Overlapping source is returned once.'),
    maxChars: z.number().int().min(1).max(200000).optional()
      .describe('Returned-source Unicode character budget, default 12000. Whole merged groups that do not fit are omitted; later groups may fit. Not a model token count.') })
    .refine(v => v.ids ? !v.selections && v.maxChars === undefined : !!v.selections, 'Specify ids OR selections; maxChars applies to selections'),
};
export type QueryCommand = keyof typeof querySchemas;
export type QueryArguments<C extends QueryCommand> = z.infer<(typeof querySchemas)[C]>;
export type IndexQuery = { [C in QueryCommand]: { command: C; arguments: QueryArguments<C> } }[QueryCommand];
export type ReadItem = ((Term | Glossary) & { kind: 'term' | 'glossary'; status: 'ok'; content: string })
  | { selector: string; status: 'error'; error: ReturnType<typeof errorRecord> };
export type QueryResult =
  | Awaited<ReturnType<typeof executeQuery>>
  | Awaited<ReturnType<typeof executeCheck>>
  | Awaited<ReturnType<typeof expandDirective>>;

/** A root-bound service. Requests serialize so each reads one coherent, refreshed snapshot. */
export class IndexService {
  private readonly index: MarkdownIndex;
  private pending: Promise<unknown> = Promise.resolve();
  private watchActive = false;
  private watchHealthy = false;
  private watchDirty = false;
  private watchMutationSeq = 0;
  constructor(root?: string, cacheDirectory?: string, private readonly serviceOptions: IndexServiceOptions = {}) {
    this.index = new MarkdownIndex(root, cacheDirectory, { noCache: serviceOptions.noCache });
  }
  get root() { return this.index.root; }
  get cacheFile() { return this.index.cacheFile; }
  setWatchActive(active: boolean) {
    this.watchActive = active;
    if (!active) { this.watchHealthy = false; this.watchDirty = false; }
  }
  setWatchHealthy(healthy: boolean) { this.watchHealthy = healthy; }
  markWatchDirty() { this.watchDirty = true; this.watchMutationSeq++; }
  execute(query: IndexQuery, options: { signal?: AbortSignal } = {}): Promise<QueryResult> {
    const schema = querySchemas[query.command];
    if (!schema) return Promise.reject(new IndexError('invalidArguments', 'Unknown query command.'));
    const parsed = schema.safeParse(query.arguments);
    if (!parsed.success) return Promise.reject(new IndexError('invalidArguments', parsed.error.message));
    const validated = { command: query.command, arguments: parsed.data } as IndexQuery;
    const operation = this.pending.then(async () => {
      options.signal?.throwIfAborted();
      if (validated.command === 'read-lines') return executeQuery(this.index, validated);
      const singleFile = singleFileTarget(validated);
      if (singleFile !== undefined) {
        const fast = this.executeSingleFile(validated, singleFile);
        if (fast !== undefined) return fast;
      }
      const canUseWatchMemory = validated.command !== 'index'
        && this.watchActive
        && this.watchHealthy
        && !this.watchDirty
        && this.index.hasFreshInMemorySnapshot();
      if (!canUseWatchMemory) {
        const seq = this.watchMutationSeq;
        await this.index.refresh(validated.command === 'index' && !!validated.arguments.rebuild, options.signal);
        if (this.watchActive && this.watchHealthy && this.watchMutationSeq === seq) this.watchDirty = false;
      }
      options.signal?.throwIfAborted();
      if (validated.command === 'expand-directive') return expandDirective(this.index, validated.arguments, this.serviceOptions, options.signal);
      if (validated.command === 'check') return executeCheck(this.index, validated.arguments, this.serviceOptions, options.signal);
      return executeQuery(this.index, validated);
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  private executeSingleFile(query: IndexQuery, rawFile: string): QueryResult | undefined {
    const reuse = this.watchActive && this.watchHealthy && !this.watchDirty ? this.index.canReuseInMemorySingleFile(rawFile) : undefined;
    let document: DocumentIndex;
    let scanDiagnostics: Diagnostic[];
    let singleFileMode = false;
    if (reuse) {
      document = reuse;
      scanDiagnostics = this.index.scanErrors;
    } else {
      const loaded = this.index.loadSingleDocument(rawFile);
      document = loaded.document;
      scanDiagnostics = loaded.scanDiagnostics;
      singleFileMode = true;
      if (query.command === 'images' && !this.index.resolveImagesLocally(document)) return undefined;
    }
    return executeDocumentQuery(this.index, document, [...scanDiagnostics, ...document.diagnostics], query, singleFileMode);
  }
}

function singleFileTarget(query: IndexQuery): string | undefined {
  switch (query.command) {
    case 'sections':
    case 'read-section':
    case 'read-label':
    case 'read-frontmatter':
      return query.arguments.file;
    case 'tables':
    case 'images':
    case 'search-text':
      return query.arguments.file;
    default:
      return undefined;
  }
}

interface SearchTextMatchItem { line: number; text: string }
interface SearchTextResultEntry {
  file: string;
  sectionId: string;
  title: string;
  headingPath: string[];
  startLine: number;
  endLine: number;
  sourceHash: string;
  matches: SearchTextMatchItem[];
  content?: string;
  omitted?: true;
  reason?: 'budget';
  requiredChars?: number;
}

function executeSearchText(
  index: MarkdownIndex,
  documents: DocumentIndex[],
  diagnostics: Diagnostic[],
  args: QueryArguments<'search-text'>,
  singleFileMode = false,
) {
  let matcher: ((line: string) => boolean);
  if (args.regex) {
    let re: RegExp;
    try { re = new RegExp(args.pattern, args.caseSensitive ? '' : 'i'); }
    catch { throw new IndexError('invalidArguments', `Invalid --regex pattern: ${args.pattern}`); }
    matcher = line => re.test(line);
  } else {
    const needle = args.caseSensitive ? args.pattern : args.pattern.toLowerCase();
    matcher = args.caseSensitive ? line => line.includes(needle) : line => line.toLowerCase().includes(needle);
  }
  const limit = args.limit ?? 50;
  const maxChars = args.maxChars ?? 12000;
  const results: SearchTextResultEntry[] = [];
  const docSources = new Map<string, string>();
  let totalMatches = 0;
  let truncated = false;
  for (const doc of documents) {
    if (!doc.sourceHash) continue;
    let source: string;
    try { source = index.readSourceText(doc.file, singleFileMode); }
    catch { continue; }
    const rawLines = source.split('\n');
    const lineCount = rawLines.length - Number(source.endsWith('\n'));
    const bySection = new Map<string, SearchTextResultEntry>();
    for (let i = 0; i < lineCount; i++) {
      const rawLine = rawLines[i].replace(/\r$/, '');
      if (!matcher(rawLine)) continue;
      totalMatches++;
      const lineNo = i + 1;
      const section = doc.sections.find(s => s.startLine <= lineNo && s.ownEndLine >= lineNo);
      const sectionId = section?.id ?? 'frontmatter';
      const existing = bySection.get(sectionId);
      if (existing) {
        if (existing.matches.length < 5) existing.matches.push({ line: lineNo, text: rawLine.slice(0, 200) });
        continue;
      }
      if (results.length >= limit) {
        truncated = true;
        continue;
      }
      const startLine = section?.startLine ?? 1;
      const endLine = section?.ownEndLine ?? Math.max(1, (doc.sections[0]?.startLine ?? lineCount + 1) - 1);
      const entry: SearchTextResultEntry = {
        file: doc.file,
        sectionId,
        title: section ? (section.id === 'preamble' ? '[preamble]' : section.title) : '[frontmatter]',
        headingPath: section?.headingPath ?? [],
        startLine,
        endLine,
        sourceHash: doc.sourceHash,
        matches: [{ line: lineNo, text: rawLine.slice(0, 200) }],
      };
      bySection.set(sectionId, entry);
      results.push(entry);
      docSources.set(doc.file, source);
    }
  }
  let usedChars = 0;
  let hasOmission = false;
  if (args.includeContent) {
    for (const entry of results) {
      const source = docSources.get(entry.file)!;
      const content = extract(source, entry.startLine, entry.endLine);
      let requiredChars = 0;
      for (const _ch of content) requiredChars++;
      if (usedChars + requiredChars > maxChars) {
        entry.omitted = true;
        entry.reason = 'budget';
        entry.requiredChars = requiredChars;
        hasOmission = true;
      } else {
        usedChars += requiredChars;
        entry.content = content;
      }
    }
  }
  const complete = !diagnostics.some(isPartialDiagnostic) && !hasOmission;
  return {
    schemaVersion: SCHEMA_VERSION,
    complete,
    ...(diagnostics.length ? { diagnostics } : {}),
    totalMatches,
    ...(truncated ? { truncated: true } : {}),
    results,
    ...(args.includeContent ? { charBudget: { maxChars, usedChars } } : {}),
  };
}

function executeDocumentQuery(index: MarkdownIndex, document: DocumentIndex, diagnostics: Diagnostic[], query: IndexQuery, singleFileMode: boolean) {
  const envelope = <T extends object>(result: T, complete = !diagnostics.some(isPartialDiagnostic)): T & { schemaVersion: number; complete: boolean; diagnostics?: Diagnostic[] } =>
    ({ schemaVersion: SCHEMA_VERSION, complete, ...result, ...(diagnostics.length ? { diagnostics } : {}) });
  switch (query.command) {
    case 'sections': return envelope({ file: document.file, sourceHash: document.sourceHash, sections: document.sections });
    case 'read-frontmatter': return envelope({ file: document.file, sourceHash: document.sourceHash, ...index.readFrontmatter(document, query.arguments.sourceHash, singleFileMode) });
    case 'read-section': {
      const args = query.arguments;
      const section = args.line === undefined
        ? index.section(document, args.id, args.label, args.title, args.headingPath) : index.sectionAtLine(document, args.line);
      const includeChildren = args.includeChildren !== false;
      const fullEndLine = includeChildren ? section.endLine : section.ownEndLine;
      const page = index.readPaginated({ ...section, file: document.file, sourceHash: document.sourceHash }, {
        sourceHash: args.sourceHash, endLine: fullEndLine, singleFile: singleFileMode, startLine: args.startLine, maxChars: args.maxChars,
      });
      return envelope({
        file: document.file, section, targetKind: 'section' as const, headingPath: section.headingPath,
        sourceHash: document.sourceHash, startLine: page.startLine, endLine: page.endLine,
        ...(page.truncated ? { truncated: true, nextStartLine: page.nextStartLine, totalEndLine: page.totalEndLine } : {}),
        includeChildren, content: page.content,
      });
    }
    case 'read-label': {
      const args = query.arguments;
      const resolved = index.resolveLabel(args.label, document);
      return buildLabelReadResult(index, resolved, args, envelope, singleFileMode);
    }
    case 'tables':
    case 'images': {
      const section = query.arguments.section ? index.section(document, query.arguments.section) : undefined;
      const inSection = (item: { startLine: number }) => !section || (item.startLine >= section.startLine && item.startLine <= section.endLine);
      return query.command === 'tables' ? envelope({ tables: document.tables.filter(inSection) }) : envelope({ images: document.images.filter(inSection) });
    }
    case 'search-text': return executeSearchText(index, [document], diagnostics, query.arguments, singleFileMode);
    default: throw new IndexError('internalError', 'Unsupported single-file query.');
  }
}

async function executeCheck(
  index: MarkdownIndex,
  args: QueryArguments<'check'>,
  options: IndexServiceOptions,
  signal?: AbortSignal,
) {
  const documents = index.data.documents;
  const glob = (pattern: string) => new Minimatch(pattern.replace(/^\.\//, ''), { platform: 'linux', dot: true, nonegate: true, nocomment: true, nobrace: true, noext: true });
  const includes = args.include?.map(glob);
  const excludes = args.exclude?.map(glob) ?? [];
  const excludeOutgoing = [...index.checkConfig.excludeOutgoing, ...(args.excludeOutgoing ?? [])].map(glob);
  const ignoreAnchors = [...index.checkConfig.ignoreAnchors, ...(args.ignoreAnchors ?? [])].map(pattern => {
    try { return new RegExp(pattern); }
    catch { throw new IndexError('invalidArguments', `Invalid --ignore-anchor regular expression: ${pattern}`); }
  });
  const inScope = (file: string) => (!includes || includes.some(m => m.match(file))) && !excludes.some(m => m.match(file));
  const activeChecks = new Set<CheckKind>(args.checks ?? index.checkConfig.checks ?? CHECK_KINDS);
  const checked = documents.filter(document => inScope(document.file) && !excludeOutgoing.some(m => m.match(document.file)));
  const broken: { file: string; line: number; column: number; target: string; fragment?: string; kind: string; status: string; raw: string; message: string }[] = [];
  for (const document of checked) {
    for (const ref of document.outgoing) {
      if (!unresolved(ref)) continue;
      const status = ref.resolution?.status ?? 'missing';
      const fragmentStatus = ref.resolution?.fragmentStatus;
      if (status === 'found' && ref.fragment !== null && fragmentStatus === 'missing') {
        const decoded = (() => { try { return decodeURIComponent(ref.fragment!); } catch { return ref.fragment!; } })();
        if (ignoreAnchors.some(pattern => pattern.test(decoded))) continue;
      }
      const isAnchor = status === 'found' && !!fragmentStatus;
      const category: CheckKind = isAnchor || ref.kind === 'ref' ? 'anchor'
        : ref.kind === 'term' ? 'term'
        : ref.kind === 'citation' ? 'citation'
        : 'file';
      if (!activeChecks.has(category)) continue;
      const kind = isAnchor ? 'anchor' : ref.kind === 'link' ? 'file' : ref.kind;
      const reason = isAnchor ? `Target anchor #${ref.fragment} is ${fragmentStatus}`
        : `Target ${ref.target || ref.raw} is ${status}`;
      broken.push({
        file: document.file, line: ref.startLine, column: ref.column, target: ref.target,
        ...(ref.fragment !== null ? { fragment: ref.fragment } : {}),
        kind, status: isAnchor ? fragmentStatus! : status, raw: ref.raw, message: reason,
      });
    }
  }
  const checkedFileNames = checked.map(d => d.file);
  const checkedBaseDiagnostics = [...index.data.diagnostics, ...checked.flatMap(d => d.diagnostics)];
  const nonBlockingCheckCodes = new Set([
    'invalidFrontmatter',
    'mystSyntax',
    'pluginContentNotIndexed',
    'pluginDefinitionsUnavailable',
    'folderGlossary',
    'bibliographyUnavailable',
    'invalidBibliography',
  ]);
  const baseBlockingDiagnostics = index.data.diagnostics.length > 0
    || checked.some(d => d.diagnostics.some(diag => !nonBlockingCheckCodes.has(diag.code)));

  const validatorRun = await runProjectValidators(index, checked, args.validators, options, signal);
  if (!validatorRun) {
    return {
      schemaVersion: SCHEMA_VERSION,
      complete: !broken.length && !checkedBaseDiagnostics.some(isPartialDiagnostic),
      checkedFiles: checked.length,
      brokenCount: broken.length,
      broken,
      checks: [...activeChecks],
      hasBlockingDiagnostics: baseBlockingDiagnostics,
      checkedFileNames,
      ...(index.diagnostics.length ? { diagnostics: index.diagnostics } : {}),
    };
  }

  const validatorErrorCount = validatorRun.findings.filter(item => item.severity === 'error').length;
  const validatorWarningCount = validatorRun.findings.filter(item => item.severity === 'warning').length;
  const validatorFindingCount = validatorRun.findings.length;
  const allDiagnostics = [...index.diagnostics, ...validatorRun.diagnostics];
  const checkedDiagnostics = [...checkedBaseDiagnostics, ...validatorRun.diagnostics];
  const complete = !broken.length
    && validatorErrorCount === 0
    && validatorRun.validatorErrors.length === 0
    && !checkedDiagnostics.some(isPartialDiagnostic);
  return {
    schemaVersion: SCHEMA_VERSION,
    complete,
    checkedFiles: checked.length,
    brokenCount: broken.length,
    broken,
    checks: [...activeChecks],
    hasBlockingDiagnostics: baseBlockingDiagnostics || validatorRun.validatorErrors.length > 0,
    checkedFileNames,
    validatorFindingCount,
    validatorErrorCount,
    validatorWarningCount,
    findings: validatorRun.findings,
    validators: validatorRun.validators,
    ...(validatorRun.validatorErrors.length ? { validatorErrors: validatorRun.validatorErrors } : {}),
    ...(validatorRun.logs ? { validatorLogs: validatorRun.logs } : {}),
    ...(allDiagnostics.length ? { diagnostics: allDiagnostics } : {}),
  };
}

function executeQuery(index: MarkdownIndex, query: IndexQuery) {
  if (query.command === 'expand-directive' || query.command === 'check') {
    throw new IndexError('internalError', 'Check and expansion must use the asynchronous service.');
  }
  if (query.command === 'read-lines') return { schemaVersion: SCHEMA_VERSION, complete: true, diagnostics: [] as Diagnostic[], ...index.readLines(query.arguments) };
  const envelope = <T extends object>(result: T, complete = index.complete): T & { schemaVersion: number; complete: boolean; diagnostics?: Diagnostic[] } =>
    ({ schemaVersion: SCHEMA_VERSION, complete, ...result, ...(index.diagnostics.length ? { diagnostics: index.diagnostics } : {}) });
  const documents = index.data.documents;
  if (query.command === 'read' && query.arguments.selections) {
    const batch = readBatch(index, query.arguments.selections, query.arguments.maxChars);
    return envelope(batch, index.complete && batch.items.every(item => item.status === 'ok'));
  }
  switch (query.command) {
    case 'index': return envelope({ root: index.root, cacheFile: index.cacheFile, generation: index.data.generation, documentCount: documents.length, ...index.stats });
    case 'diagnostics': {
      const fileFilter = query.arguments.file ? index.document(query.arguments.file).file : undefined;
      const entries = index.diagnostics.filter(d => (!fileFilter || d.file === fileFilter) && (!query.arguments.code || d.code === query.arguments.code));
      const counts = new Map<string, { code: string; severity: Diagnostic['severity']; count: number; files: Set<string> }>();
      for (const item of entries) {
        const key = `${item.code}:${item.severity}`;
        const entry = counts.get(key) ?? { code: item.code, severity: item.severity, count: 0, files: new Set<string>() };
        entry.count++;
        if (item.file) entry.files.add(item.file);
        counts.set(key, entry);
      }
      const summary = [...counts.values()].map(entry => ({ code: entry.code, severity: entry.severity, count: entry.count, files: entry.files.size }));
      return envelope({ ...(fileFilter ? { file: fileFilter } : {}), summary, entries }, !entries.length);
    }
    case 'notes':
    case 'search': {
      const args = query.command === 'search' ? query.arguments : {};
      const onlyUnresolved = query.command === 'notes' && query.arguments.unresolved;
      const tags = args.tags?.map(normalizeTag) ?? [];
      const notes = documents.filter(document => {
        if (onlyUnresolved && !document.outgoing.some(unresolved)) return false;
        if (!tags.every(tag => document.tags.some(t => t.normalized === tag || (!args.exactTag && t.normalized.startsWith(tag + '/'))))) return false;
        if (!(args.hasProperty ?? []).every(property => Object.hasOwn(document.properties, property))) return false;
        return Object.entries(args.where ?? {}).every(([property, wanted]) => Object.hasOwn(document.properties, property) && (Array.isArray(document.properties[property]) ? (document.properties[property] as unknown[]).some(v => v === wanted) : document.properties[property] === wanted));
      }).map(document => ({ file: document.file,
        title: typeof document.properties.title === 'string' ? document.properties.title : document.sections.find(section => section.title)?.title ?? document.file.replace(/\.(?:md|markdown)$/i, ''),
        sourceHash: document.sourceHash, properties: document.properties, tags: document.tags, aliases: document.aliases,
        sectionCount: document.sections.length, tableCount: document.tables.length, imageCount: document.images.length, glossaryCount: document.glossaries.length, termCount: document.terms.length,
        outgoing: document.outgoing, diagnostics: document.diagnostics }));
      const skippedFrontmatterCount = query.command === 'search'
        ? documents.filter(d => d.diagnostics.some(diag => diag.code === 'invalidFrontmatter' && diag.severity === 'error')).length
        : 0;
      return envelope({ root: index.root, ...(skippedFrontmatterCount > 0 ? { skippedFrontmatterCount } : {}), notes });
    }
    case 'search-text': {
      const scoped = query.arguments.file ? [index.document(query.arguments.file)] : documents;
      return executeSearchText(index, scoped, index.diagnostics, query.arguments);
    }
    case 'sections':
    case 'read-frontmatter': {
      const document = index.document(query.arguments.file);
      return executeDocumentQuery(index, document, index.diagnostics, query, false);
    }
    case 'read-section': {
      if (query.arguments.file) {
        const document = index.document(query.arguments.file);
        return executeDocumentQuery(index, document, index.diagnostics, query, false);
      }
      const args = query.arguments;
      let resolved: ReturnType<MarkdownIndex['resolveLabel']>;
      try { resolved = index.resolveLabel(args.label!); }
      catch (error) {
        if (error instanceof IndexError && error.code === 'labelNotFound') {
          throw new IndexError('sectionNotFound', error.message);
        }
        throw error;
      }
      if (resolved.target.kind !== 'section' || !resolved.section) {
        throw new IndexError('notASection', 'This label selects a content block. Use read-label or read --select with kind "label" to read it.', [{
          file: resolved.document.file, label: resolved.target.label, kind: resolved.target.kind, line: resolved.target.startLine,
          ...(resolved.section?.headingPath.length ? { headingPath: resolved.section.headingPath } : {}),
        }]);
      }
      const section = resolved.section;
      const includeChildren = args.includeChildren !== false;
      const fullEndLine = includeChildren ? section.endLine : section.ownEndLine;
      const page = index.readPaginated({ ...section, file: resolved.document.file, sourceHash: resolved.document.sourceHash }, {
        sourceHash: args.sourceHash, endLine: fullEndLine, singleFile: false, startLine: args.startLine, maxChars: args.maxChars,
      });
      return envelope({
        file: resolved.document.file, label: resolved.target.label, targetKind: 'section' as const, headingPath: section.headingPath,
        section, sourceHash: resolved.document.sourceHash, startLine: page.startLine, endLine: page.endLine,
        ...(page.truncated ? { truncated: true, nextStartLine: page.nextStartLine, totalEndLine: page.totalEndLine } : {}),
        includeChildren, content: page.content,
      });
    }
    case 'read-label': {
      const args = query.arguments;
      const document = args.file ? index.document(args.file) : undefined;
      const resolved = index.resolveLabel(args.label, document);
      return buildLabelReadResult(index, resolved, args, envelope, false);
    }
    case 'backlinks': {
      if (!query.arguments.file) {
        if (query.arguments.term) {
          const selector = query.arguments.term;
          const allTerms = documents.flatMap(d => d.terms);
          const exact = allTerms.filter(t => t.id === selector || t.localId === selector || t.identifier === selector);
          const matches = exact.length ? exact : allTerms.filter(t => matchesTermName(t, selector));
          if (!matches.length) throw new IndexError('termNotFound', `Term was not found: ${selector}`);
          if (matches.length > 1) throw new IndexError('ambiguousTerm', `Multiple definitions match: ${selector}`, matches);
          const document = index.document(matches[0].file);
          return envelope({ file: document.file, backlinks: index.backlinks(document, matches[0].id) });
        }
        const label = (query.arguments.label ?? query.arguments.anchor)!;
        const resolved = index.resolveLabel(label);
        return envelope({ file: resolved.document.file, anchor: resolved.target.label, targetKind: resolved.target.kind, backlinks: index.backlinks(resolved.document, undefined, resolved.target.label) });
      }
      let targetFile = query.arguments.file;
      let anchor = query.arguments.anchor ?? query.arguments.label;
      if (anchor === undefined && targetFile.includes('#') && !documents.some(d => d.file === targetFile)) {
        const hashIndex = targetFile.indexOf('#');
        anchor = targetFile.slice(hashIndex + 1);
        targetFile = targetFile.slice(0, hashIndex);
      }
      const document = index.document(targetFile);
      return envelope({ file: document.file, ...(anchor !== undefined ? { anchor } : {}), backlinks: index.backlinks(document, query.arguments.term, anchor) });
    }
    case 'tables':
    case 'images': {
      const { file, section: sectionId } = query.arguments;
      const scope = file ? [index.document(file)] : documents;
      const section = sectionId ? index.section(scope[0], sectionId) : undefined;
      const inSection = (item: { startLine: number }) => !section || (item.startLine >= section.startLine && item.startLine <= section.endLine);
      return query.command === 'tables' ? envelope({ tables: scope.flatMap(d => d.tables).filter(inSection) }) : envelope({ images: scope.flatMap(d => d.images).filter(inSection) });
    }
    case 'glossaries': return envelope({ glossaries: (query.arguments.file ? [index.document(query.arguments.file)] : documents).flatMap(d => d.glossaries) });
    case 'terms': {
      const args = query.arguments, scope = args.file ? [index.document(args.file)] : documents;
      let glossaryId = args.glossary;
      if (glossaryId) {
        const matches = scope.flatMap(d => d.glossaries).filter(g => g.id === glossaryId || (args.file && g.localId === glossaryId));
        if (matches.length !== 1) throw new IndexError('glossaryNotFound', 'Use a glossary ID from the glossaries list.');
        glossaryId = matches[0].id;
      }
      return envelope({ terms: scope.flatMap(d => d.terms).filter(term => (!glossaryId || term.glossaryId === glossaryId)
        && (!args.name || matchesTermName(term, args.name)) && (args.reviewed === undefined || term.reviewed === args.reviewed)) });
    }
    case 'read-term':
    case 'read-glossary':
    case 'read': {
      const args = query.arguments, termArgs = query.command === 'read-term' ? query.arguments : undefined;
      const terms = documents.flatMap(d => d.terms), glossaries = documents.flatMap(d => d.glossaries);
      const file = termArgs?.file ? index.document(termArgs.file).file : undefined;
      let glossaryIds: string[] | undefined;
      if (query.command === 'read-glossary' && !query.arguments.ids) {
        const { title, headingPath } = query.arguments, document = index.document(query.arguments.file!);
        const matches = document.glossaries.filter(glossary => title !== undefined
          ? glossary.headingPath.at(-1) === title : JSON.stringify(glossary.headingPath) === JSON.stringify(headingPath));
        if (!matches.length) throw new IndexError('glossaryNotFound', 'No glossary belongs to that section. List glossaries again.');
        if (matches.length > 1) {
          const paths = new Map<string, number>();
          for (const glossary of matches) { const key = JSON.stringify(glossary.headingPath); paths.set(key, (paths.get(key) ?? 0) + 1); }
          throw new IndexError('ambiguousGlossary', 'Multiple glossaries match. Select a headingPath, or an id when paths are identical.', matches.map(glossary => ({
            file: glossary.file, title: glossary.headingPath.at(-1), headingPath: glossary.headingPath,
            ...(paths.get(JSON.stringify(glossary.headingPath))! > 1 ? { id: glossary.id } : {}),
          })));
        }
        glossaryIds = [matches[0].id];
      }
      const selectionIds = args.ids ?? glossaryIds;
      const selectors = selectionIds ?? termArgs!.names!;
      const candidates = (selector: string) => terms.filter(t => matchesTermName(t, selector) && (!file || t.file === file));
      const pool = query.command === 'read-term' ? terms : query.command === 'read-glossary' ? glossaries : [...terms, ...glossaries];
      const selected = selectors.map(selector => {
        if (selectionIds) return pool.find(item => item.id === selector);
        const matches = candidates(selector); return matches.length === 1 ? matches[0] : undefined;
      });
      if (termArgs?.sourceHash && new Set(selected.filter(Boolean).map(item => item!.file)).size > 1) throw new IndexError('invalidArguments', '--source-hash requires selections in one document.');
      const seen = new Set<string>(), items: ReadItem[] = [];
      for (let i = 0; i < selectors.length; i++) {
        const selector = selectors[i], item = selected[i], identity = item?.id ?? selector;
        if (seen.has(identity)) continue; seen.add(identity);
        try {
          if (!item) {
            const matches = selectionIds ? [] : candidates(selector);
            throw new IndexError(matches.length ? 'ambiguousTerm' : query.command === 'read-glossary' ? 'glossaryNotFound' : query.command === 'read' ? 'itemNotFound' : 'termNotFound', matches.length ? `Multiple definitions match: ${selector}` : `Item was not found: ${selector}`, matches.length ? matches : undefined);
          }
          items.push({ kind: 'glossaryId' in item ? 'term' : 'glossary', ...item, status: 'ok', content: index.read(item, termArgs?.sourceHash) });
        } catch (error) { items.push({ selector, status: 'error', error: errorRecord(error) }); }
      }
      return envelope({ items }, index.complete && items.every(item => item.status === 'ok'));
    }
  }
}

function buildLabelReadResult<E extends <T extends object>(result: T, complete?: boolean) => T & { schemaVersion: number; complete: boolean; diagnostics?: Diagnostic[] }>(
  index: MarkdownIndex,
  resolved: ReturnType<MarkdownIndex['resolveLabel']>,
  args: QueryArguments<'read-label'>,
  envelope: E,
  singleFileMode: boolean,
) {
  const { document, target, section } = resolved;
  const useSection = target.kind === 'section' || !!args.owningSection;
  const includeChildren = args.includeChildren !== false;
  const startLine = useSection && section ? section.startLine : target.startLine;
  const fullEndLine = useSection && section ? (includeChildren ? section.endLine : section.ownEndLine) : target.endLine;
  const page = index.readPaginated({ file: document.file, sourceHash: document.sourceHash, startLine, endLine: fullEndLine }, {
    sourceHash: args.sourceHash, endLine: fullEndLine, singleFile: singleFileMode, startLine: args.startLine, maxChars: args.maxChars,
  });
  return envelope({
    file: document.file,
    label: target.label,
    targetKind: target.kind,
    startLine: page.startLine,
    endLine: page.endLine,
    ...(page.truncated ? { truncated: true, nextStartLine: page.nextStartLine, totalEndLine: page.totalEndLine } : {}),
    headingPath: section?.headingPath ?? [],
    sectionId: section?.id ?? null,
    ...(target.kind === 'section' && section ? { title: section.title } : {}),
    ...(args.owningSection ? { owningSection: true } : {}),
    ...(useSection ? { includeChildren } : {}),
    sourceHash: document.sourceHash,
    content: page.content,
  });
}
