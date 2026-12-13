import * as fs from 'node:fs';
import { register } from 'node:module';
import * as path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { parseFrontmatter } from '../frontmatter';
import { isWithin } from '../vault';
import { extract, hash } from './parser';
import { enrichResolution, parseLinkInput, ReferenceResolver } from './resolve';
import type { DocumentIndex } from './types';
import type {
  RunnableValidatorSpec,
  ValidatorContext,
  ValidatorDocument,
  ValidatorDocumentSummary,
  ValidatorExecutionError,
  ValidatorFinding,
  ValidatorLink,
  ValidatorRelatedLocation,
  ValidatorResolveLinkOptions,
  ValidatorRunStatus,
} from './validators';

const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_FINDINGS_PER_VALIDATOR = 10_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

interface WorkerInput {
  root: string;
  frontmatterLenient: boolean;
  documents: DocumentIndex[];
  files: string[];
  directories: string[];
  selectedPaths: string[];
  validators: RunnableValidatorSpec[];
}

class InvalidOutputError extends Error {}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function locateLoaderFile(): string {
  const adjacent = path.join(__dirname, 'preview-plugin-loader.cjs');
  if (fs.existsSync(adjacent)) return adjacent;
  return path.join(__dirname, '..', 'preview-plugin-loader.cjs');
}

if (typeof register !== 'function') {
  throw new Error('Project validators require Node.js 20.6 or later.');
}
register(pathToFileURL(locateLoaderFile()), { data: { root: (workerData as WorkerInput).root, bridges: {} } });

function normalizeRelativeInput(raw: string): string | undefined {
  if (typeof raw !== 'string' || !raw || path.isAbsolute(raw) || /[\0\\]/.test(raw)) return undefined;
  const normalized = path.posix.normalize(raw);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return undefined;
  return normalized;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value && typeof value === 'object') {
    if (seen.has(value)) return value;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) deepFreeze(item, seen);
    } else {
      for (const prop of Object.values(value)) deepFreeze(prop, seen);
    }
    Object.freeze(value);
  }
  return value;
}

function splitDocumentLines(source: string): string[] {
  if (!source) return [];
  const raw = source.split('\n');
  const trimmed = source.endsWith('\n') ? raw.slice(0, -1) : raw;
  return trimmed.map(line => line.replace(/\r$/, ''));
}

function readSavedFile(root: string, relativePath: string): string {
  const absolute = path.resolve(root, relativePath);
  if (!isWithin(root, absolute)) throw new Error(`File is outside the root: ${relativePath}`);
  let handle: number | undefined;
  try {
    if (fs.realpathSync(absolute) !== absolute) throw new Error(`Symlink paths are excluded: ${relativePath}`);
    handle = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = fs.fstatSync(handle);
    if (!before.isFile()) throw new Error(`Not a regular file: ${relativePath}`);
    if (before.size > MAX_DOCUMENT_BYTES) throw new Error(`File exceeds the 2 MiB limit: ${relativePath}`);
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    let bytes = 0;
    while (size < buffer.length && (bytes = fs.readSync(handle, buffer, size, buffer.length - size, null)) > 0) {
      size += bytes;
    }
    const after = fs.fstatSync(handle);
    if (size > MAX_DOCUMENT_BYTES) throw new Error(`File exceeds the 2 MiB limit: ${relativePath}`);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || size !== after.size) {
      throw new Error(`File changed while reading: ${relativePath}`);
    }
    const content = buffer.subarray(0, size);
    if (!isUtf8(content)) throw new Error(`File is not valid UTF-8: ${relativePath}`);
    return content.toString('utf8');
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function validateRelated(raw: unknown): ValidatorRelatedLocation[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new InvalidOutputError('Finding related must be an array.');
  if (raw.length > 32) throw new InvalidOutputError('Finding related cannot exceed 32 items.');
  const related: ValidatorRelatedLocation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new InvalidOutputError('Finding related entries must be plain objects.');
    }
    const entry = item as Record<string, unknown>;
    const relPath = typeof entry.path === 'string' ? normalizeRelativeInput(entry.path) : undefined;
    if (!relPath) throw new InvalidOutputError('Finding related.path must be a valid root-relative path.');
    let line: number | undefined;
    if (entry.line !== undefined) {
      if (!Number.isInteger(entry.line) || (entry.line as number) < 1) {
        throw new InvalidOutputError('Finding related.line must be a positive integer.');
      }
      line = entry.line as number;
    }
    let anchor: string | undefined;
    if (entry.anchor !== undefined) {
      if (typeof entry.anchor !== 'string' || !entry.anchor.trim() || entry.anchor.length > 512) {
        throw new InvalidOutputError('Finding related.anchor must be a non-empty string.');
      }
      anchor = entry.anchor;
    }
    let relMessage: string | undefined;
    if (entry.message !== undefined) {
      if (typeof entry.message !== 'string' || !entry.message.trim() || entry.message.length > 1024) {
        throw new InvalidOutputError('Finding related.message must be a non-empty string.');
      }
      relMessage = entry.message;
    }
    related.push({
      path: relPath,
      ...(line !== undefined ? { line } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      ...(relMessage !== undefined ? { message: relMessage } : {}),
    });
  }
  return related.length ? related : undefined;
}

function normalizeFindings(raw: unknown, validatorId: string, defaultPath: string): ValidatorFinding[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InvalidOutputError('validateDocument() must return an array of findings or void.');
  if (raw.length > MAX_FINDINGS_PER_VALIDATOR) {
    throw new InvalidOutputError(`validateDocument() returned more than ${MAX_FINDINGS_PER_VALIDATOR} findings.`);
  }
  const findings: ValidatorFinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new InvalidOutputError('Each finding must be a plain object.');
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.ruleId !== 'string' || !entry.ruleId.trim() || entry.ruleId.length > 256) {
      throw new InvalidOutputError('Finding ruleId must be a non-empty string (<= 256 chars).');
    }
    if (entry.severity !== 'error' && entry.severity !== 'warning') {
      throw new InvalidOutputError('Finding severity must be "error" or "warning".');
    }
    if (typeof entry.message !== 'string' || !entry.message.trim() || entry.message.length > 4096) {
      throw new InvalidOutputError('Finding message must be a non-empty string (<= 4096 chars).');
    }
    if (!Number.isInteger(entry.line) || (entry.line as number) < 1) {
      throw new InvalidOutputError('Finding line must be a positive integer.');
    }
    let column: number | undefined;
    if (entry.column !== undefined) {
      if (!Number.isInteger(entry.column) || (entry.column as number) < 1) {
        throw new InvalidOutputError('Finding column must be a positive integer.');
      }
      column = entry.column as number;
    }
    let targetPath = defaultPath;
    if (entry.path !== undefined) {
      const normalized = typeof entry.path === 'string' ? normalizeRelativeInput(entry.path) : undefined;
      if (!normalized) throw new InvalidOutputError('Finding path must be a valid root-relative path.');
      targetPath = normalized;
    }
    const related = validateRelated(entry.related);
    findings.push({
      ruleId: entry.ruleId.trim(),
      validator: validatorId,
      path: targetPath,
      line: entry.line as number,
      ...(column !== undefined ? { column } : {}),
      severity: entry.severity,
      message: entry.message,
      ...(related ? { related } : {}),
    });
  }
  return findings;
}

async function main() {
  const input = workerData as WorkerInput;
  const docsByPath = new Map<string, DocumentIndex>(input.documents.map(doc => [doc.file, doc]));
  const resolver = new ReferenceResolver(input.documents, new Set(input.files), new Set(input.directories));

  const summaryCache = new Map<string, ValidatorDocumentSummary>();
  const documentCache = new Map<string, ValidatorDocument>();

  const buildSummary = (doc: DocumentIndex): ValidatorDocumentSummary => {
    const cached = summaryCache.get(doc.file);
    if (cached) return cached;
    const title = typeof doc.properties.title === 'string'
      ? doc.properties.title
      : doc.sections.find(section => section.title)?.title ?? doc.file.replace(/\.(?:md|markdown)$/i, '');
    const links: ValidatorLink[] = doc.outgoing.map(ref => ({
      line: ref.startLine,
      endLine: ref.endLine,
      column: ref.column,
      kind: ref.kind,
      syntax: ref.syntax,
      target: ref.target,
      fragment: ref.fragment,
      raw: ref.raw,
      sectionId: ref.sectionId,
      headingPath: [...ref.headingPath],
      resolution: enrichResolution(ref.resolution ?? { status: 'missing' }, docsByPath, ref.fragment, ref.target),
    }));
    const summary: ValidatorDocumentSummary = deepFreeze({
      path: doc.file,
      title,
      sourceHash: doc.sourceHash,
      frontmatter: structuredClone(doc.properties),
      aliases: [...doc.aliases],
      tags: doc.tags.map(tag => ({ ...tag })),
      sections: doc.sections.map(section => ({
        id: section.id,
        title: section.title,
        level: section.level,
        headingPath: [...section.headingPath],
        labels: [...section.labels],
        startLine: section.startLine,
        endLine: section.endLine,
        ownEndLine: section.ownEndLine,
      })),
      targets: doc.targets.map(target => ({
        label: target.label,
        kind: target.kind,
        id: target.id,
        startLine: target.startLine,
        endLine: target.endLine,
        nodeStartLine: target.nodeStartLine,
        ...(target.implicit !== undefined ? { implicit: target.implicit } : {}),
      })),
      links,
    });
    summaryCache.set(doc.file, summary);
    return summary;
  };

  const getDocument = (relativePath: string): ValidatorDocument | null => {
    const normalized = normalizeRelativeInput(relativePath);
    if (!normalized) return null;
    const cached = documentCache.get(normalized);
    if (cached) return cached;
    const doc = docsByPath.get(normalized);
    if (!doc || !doc.sourceHash) return null;
    const text = readSavedFile(input.root, normalized);
    if (hash(text) !== doc.sourceHash) {
      throw new Error(`Document changed during validation: ${normalized}`);
    }
    const fm = parseFrontmatter(text, { lenient: input.frontmatterLenient });
    const summary = buildSummary(doc);
    const lines = deepFreeze(splitDocumentLines(text));
    const frontmatterRange = fm ? deepFreeze({ startLine: 1, endLine: fm.endLine }) : null;
    const frontmatterRaw = fm ? extract(text, 1, fm.endLine) : '';
    const frontmatterLines = deepFreeze({ ...(fm?.keyLines ?? {}) });
    const fullDoc: ValidatorDocument = Object.freeze({
      ...summary,
      text,
      lines,
      frontmatterRange,
      frontmatterRaw,
      frontmatterLines,
      ...(fm?.error ? { frontmatterError: fm.error } : {}),
      ...(fm?.warning ? { frontmatterWarning: fm.warning } : {}),
      sliceLines(startLine: number, endLine = startLine): string {
        if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
          throw new Error('sliceLines requires integer 1-based line numbers with endLine >= startLine.');
        }
        return extract(text, startLine, endLine);
      },
    });
    documentCache.set(normalized, fullDoc);
    return fullDoc;
  };

  const resolveLink = (rawTarget: string, defaultFrom: string, opts?: ValidatorResolveLinkOptions) => {
    const from = opts?.from !== undefined ? normalizeRelativeInput(opts.from) : defaultFrom;
    if (!from) return deepFreeze({ status: 'outside' as const });
    const kind = opts?.kind ?? 'link';
    const parsed = parseLinkInput(rawTarget, kind);
    const sourceDoc = docsByPath.get(from);
    const resolution = resolver.resolveReference(parsed, from, sourceDoc?.bibliographyKeys ?? []);
    return deepFreeze(enrichResolution(resolution, docsByPath, parsed.fragment, parsed.target));
  };

  const allSummaries = deepFreeze(input.documents.map(buildSummary));
  const findings: ValidatorFinding[] = [];
  const validatorErrors: ValidatorExecutionError[] = [];
  const validators: ValidatorRunStatus[] = [];

  for (const spec of input.validators) {
    let validateDocument: ((doc: ValidatorDocument, context: ValidatorContext) => unknown) | undefined;
    try {
      const imported = await import(pathToFileURL(spec.absolutePath).href);
      const plugin = imported?.default;
      if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin) || typeof plugin.validateDocument !== 'function') {
        throw new Error('Validator module must default-export an object with a validateDocument(document, context) function.');
      }
      validateDocument = plugin.validateDocument.bind(plugin);
    } catch (error) {
      const reason = `Failed to load validator "${spec.id}" (${spec.path}): ${message(error)}`;
      validatorErrors.push({ validator: spec.id, code: 'validatorLoadFailed', message: reason, path: spec.path });
      validators.push({ id: spec.id, status: 'error', code: 'validatorLoadFailed', message: reason });
      continue;
    }

    const validatorOptions = deepFreeze(structuredClone(spec.options));
    const selectedPaths = deepFreeze([...spec.selectedPaths]);
    let checkedFiles = 0;
    let findingCount = 0;
    let errorCount = 0;
    let warningCount = 0;
    let firstFailure: { code: string; message: string } | undefined;

    for (const docPath of spec.selectedPaths) {
      const docRecord = docsByPath.get(docPath);
      if (!docRecord || !docRecord.sourceHash) continue;
      checkedFiles++;
      try {
        const doc = getDocument(docPath);
        if (!doc) continue;
        const context: ValidatorContext = Object.freeze({
          validatorId: spec.id,
          options: validatorOptions,
          selectedPaths,
          listDocuments: () => allSummaries,
          getDocument,
          resolveLink: (target: string, opts?: ValidatorResolveLinkOptions) => resolveLink(target, docPath, opts),
        });
        const raw = await validateDocument!(doc, context);
        const normalized = normalizeFindings(raw, spec.id, docPath);
        if (findings.length + normalized.length > 50_000) {
          throw new InvalidOutputError('Total findings across validators exceeded limit.');
        }
        for (const finding of normalized) {
          findings.push(finding);
          findingCount++;
          if (finding.severity === 'error') errorCount++;
          else warningCount++;
        }
      } catch (error) {
        const code = error instanceof InvalidOutputError ? 'validatorInvalidOutput' : 'validatorExecutionFailed';
        const reason = `Validator "${spec.id}" failed on ${docPath}: ${message(error)}`;
        validatorErrors.push({ validator: spec.id, code, message: reason, path: docPath });
        if (!firstFailure) firstFailure = { code, message: reason };
      }
    }

    if (firstFailure) {
      validators.push({
        id: spec.id,
        status: 'error',
        checkedFiles,
        findingCount,
        errorCount,
        warningCount,
        code: firstFailure.code,
        message: firstFailure.message,
      });
    } else {
      validators.push({
        id: spec.id,
        status: 'ran',
        checkedFiles,
        findingCount,
        errorCount,
        warningCount,
      });
    }
  }

  const payload = { findings, validatorErrors, validators };
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_RESPONSE_BYTES) {
    throw new Error('Validator output exceeds the 8 MiB limit.');
  }
  parentPort!.postMessage({ result: payload });
}

void main().catch(error => {
  parentPort!.postMessage({ failed: message(error), code: 'validatorExecutionFailed' });
});
