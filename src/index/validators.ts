import * as fs from 'node:fs';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { Minimatch } from 'minimatch';
import type { CheckValidatorConfig } from '../folder-glossary';
import type { MarkdownIndex } from './project';
import type { ValidatorResolveLinkKind, ValidatorResolvedLink } from './resolve';
import type { Diagnostic, DocumentIndex, Reference } from './types';

export type { ValidatorResolveLinkKind, ValidatorResolvedLink } from './resolve';

export interface ValidatorSection {
  id: string;
  title: string;
  level: number;
  headingPath: readonly string[];
  labels: readonly string[];
  startLine: number;
  endLine: number;
  ownEndLine: number;
}

export interface ValidatorTarget {
  label: string;
  kind: string;
  id: string | null;
  startLine: number;
  endLine: number;
  nodeStartLine: number;
  implicit?: boolean;
}

export interface ValidatorLink {
  line: number;
  endLine: number;
  column: number;
  kind: Reference['kind'];
  syntax: Reference['syntax'];
  target: string;
  fragment: string | null;
  raw: string;
  sectionId: string | null;
  headingPath: readonly string[];
  resolution: ValidatorResolvedLink;
}

export interface ValidatorDocumentSummary {
  path: string;
  title: string;
  sourceHash: string;
  frontmatter: Readonly<Record<string, unknown>>;
  aliases: readonly string[];
  tags: readonly { name: string; normalized: string }[];
  sections: readonly ValidatorSection[];
  targets: readonly ValidatorTarget[];
  links: readonly ValidatorLink[];
}

export interface ValidatorDocument extends ValidatorDocumentSummary {
  text: string;
  lines: readonly string[];
  frontmatterRange: { startLine: number; endLine: number } | null;
  frontmatterRaw: string;
  frontmatterLines: Readonly<Record<string, number>>;
  frontmatterError?: string;
  frontmatterWarning?: string;
  sliceLines(startLine: number, endLine?: number): string;
}

export interface ValidatorResolveLinkOptions {
  from?: string;
  kind?: ValidatorResolveLinkKind;
}

export interface ValidatorContext {
  readonly validatorId: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly selectedPaths: readonly string[];
  listDocuments(): readonly ValidatorDocumentSummary[];
  getDocument(relativePath: string): ValidatorDocument | null;
  resolveLink(target: string, options?: ValidatorResolveLinkOptions): ValidatorResolvedLink;
}

export interface ValidatorRelatedLocation {
  path: string;
  line?: number;
  anchor?: string;
  message?: string;
}

export interface ValidatorFindingInput {
  ruleId: string;
  severity: 'error' | 'warning';
  message: string;
  line: number;
  column?: number;
  path?: string;
  related?: ValidatorRelatedLocation[];
}

export interface ValidatorFinding {
  ruleId: string;
  validator: string;
  path: string;
  line: number;
  column?: number;
  severity: 'error' | 'warning';
  message: string;
  related?: ValidatorRelatedLocation[];
}

export interface ProjectValidator {
  description?: string;
  validateDocument(
    document: ValidatorDocument,
    context: ValidatorContext,
  ): ValidatorFindingInput[] | void | Promise<ValidatorFindingInput[] | void>;
}

export interface ValidatorRunStatus {
  id: string;
  status: 'ran' | 'skipped' | 'error';
  checkedFiles?: number;
  findingCount?: number;
  errorCount?: number;
  warningCount?: number;
  reason?: 'unauthorized';
  code?: string;
  message?: string;
}

export interface ValidatorExecutionError {
  validator: string;
  code: string;
  message: string;
  path?: string;
}

export interface ValidatorRunResult {
  findings: ValidatorFinding[];
  validatorErrors: ValidatorExecutionError[];
  validators: ValidatorRunStatus[];
  diagnostics: Diagnostic[];
  logs: string;
}

export interface ValidatorRunnerOptions {
  allowProjectValidators?: boolean;
  validatorWorkerFile?: string;
  validatorTimeoutMs?: number;
}

export interface RunnableValidatorSpec {
  id: string;
  path: string;
  absolutePath: string;
  selectedPaths: string[];
  options: Record<string, unknown>;
}

interface WorkerValidatorResponse {
  findings: ValidatorFinding[];
  validatorErrors: ValidatorExecutionError[];
  validators: ValidatorRunStatus[];
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const glob = (pattern: string) => new Minimatch(pattern.replace(/^\.\//, ''), {
  platform: 'linux',
  dot: true,
  nonegate: true,
  nocomment: true,
  nobrace: true,
  noext: true,
});

function filterSelectedPaths(checked: readonly DocumentIndex[], config: CheckValidatorConfig): string[] {
  const includes = config.include?.map(glob);
  const excludes = config.exclude?.map(glob) ?? [];
  return checked
    .map(doc => doc.file)
    .filter(file => (!includes || includes.some(m => m.match(file))) && !excludes.some(m => m.match(file)));
}

function locateWorkerFile(explicit?: string): string {
  if (explicit) return explicit;
  const adjacent = path.join(__dirname, 'validator-worker.cjs');
  if (fs.existsSync(adjacent)) return adjacent;
  return path.join(__dirname, '..', 'validator-worker.cjs');
}

async function runValidatorWorker(
  index: MarkdownIndex,
  checked: readonly DocumentIndex[],
  validators: readonly RunnableValidatorSpec[],
  options: ValidatorRunnerOptions,
  signal?: AbortSignal,
): Promise<{ result?: WorkerValidatorResponse; error?: { code: string; message: string }; logs: string }> {
  signal?.throwIfAborted();
  const workerFile = locateWorkerFile(options.validatorWorkerFile);
  const worker = new Worker(workerFile, {
    workerData: {
      root: index.root,
      frontmatterLenient: index.frontmatterLenient,
      documents: index.data.documents,
      files: [...index.indexedFiles],
      directories: [...index.indexedDirectories],
      selectedPaths: checked.map(doc => doc.file),
      validators,
    },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
    stdout: true,
    stderr: true,
  });

  let logs = '';
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.on('data', chunk => {
      logs = (logs + chunk.toString()).slice(-32768);
    });
  }

  try {
    const result = await new Promise<WorkerValidatorResponse>((resolve, reject) => {
      let settled = false;
      const finish = (value?: WorkerValidatorResponse, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error !== undefined) reject(error);
        else resolve(value!);
      };
      const timer = setTimeout(() => {
        finish(undefined, { code: 'validatorTimeout', message: 'Project validator execution exceeded its runtime limit.' });
      }, options.validatorTimeoutMs ?? 15_000);
      const onAbort = () => finish(undefined, signal!.reason ?? new Error('Aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.on('error', error => finish(undefined, { code: 'validatorExecutionFailed', message: error.message }));
      worker.on('exit', code => finish(undefined, { code: 'validatorExecutionFailed', message: `Validator worker stopped before returning a result (${code}).` }));
      worker.on('message', message => {
        if (message?.result) finish(message.result as WorkerValidatorResponse);
        else if (message?.failed || message?.error) {
          finish(undefined, { code: message.code ?? 'validatorExecutionFailed', message: String(message.failed ?? message.error) });
        }
      });
      if (signal?.aborted) onAbort();
    });
    return { result, logs };
  } catch (error) {
    if (signal?.aborted) throw error;
    const workerError = error && typeof error === 'object' && 'code' in error && 'message' in error
      ? { code: String((error as { code: unknown }).code), message: String((error as { message: unknown }).message) }
      : { code: 'validatorExecutionFailed', message: errorMessage(error) };
    return { error: workerError, logs };
  } finally {
    await worker.terminate();
  }
}

export async function runProjectValidators(
  index: MarkdownIndex,
  checked: readonly DocumentIndex[],
  requestedValidatorIds: readonly string[] | undefined,
  options: ValidatorRunnerOptions = {},
  signal?: AbortSignal,
): Promise<ValidatorRunResult | undefined> {
  const declared = index.checkConfig.validators;
  const requested = requestedValidatorIds ?? [];
  if (declared.length === 0 && requested.length === 0) return undefined;

  const declaredById = new Map(declared.map(v => [v.id, v]));
  const statusByKey = new Map<string, ValidatorRunStatus>();
  const orderedKeys: string[] = [];
  const validatorErrors: ValidatorExecutionError[] = [];
  const diagnostics: Diagnostic[] = [];
  const toRun: CheckValidatorConfig[] = [];

  const recordError = (id: string, code: string, message: string, filePath?: string) => {
    validatorErrors.push({ validator: id, code, message, ...(filePath ? { path: filePath } : {}) });
    diagnostics.push({ code, severity: 'error', ...(filePath ? { file: filePath } : {}), message });
    statusByKey.set(id, { id, status: 'error', code, message });
    orderedKeys.push(id);
  };

  if (requested.length > 0) {
    for (const id of requested) {
      const config = declaredById.get(id);
      if (!config) {
        recordError(id, 'validatorNotFound', `Validator "${id}" is not declared in check.validators.`);
      } else if (!options.allowProjectValidators) {
        recordError(
          id,
          'validatorUnauthorized',
          `Validator "${id}" was explicitly requested, but project validators are not authorized. Pass --allow-validators to run it.`,
        );
      } else {
        orderedKeys.push(id);
        toRun.push(config);
      }
    }
  } else if (!options.allowProjectValidators) {
    const validators: ValidatorRunStatus[] = declared.map(config => ({
      id: config.id,
      status: 'skipped',
      reason: 'unauthorized',
      message: `Validator "${config.id}" was skipped because project validators are not authorized. Pass --allow-validators to run it.`,
    }));
    return { findings: [], validatorErrors: [], validators, diagnostics: [], logs: '' };
  } else {
    for (const config of declared) {
      orderedKeys.push(config.id);
      toRun.push(config);
    }
  }

  const runnable: RunnableValidatorSpec[] = [];
  for (const config of toRun) {
    try {
      index.validateValidatorModule(config.path);
    } catch (error) {
      const message = `Failed to load validator "${config.id}" (${config.path}): ${errorMessage(error)}`;
      validatorErrors.push({ validator: config.id, code: 'validatorLoadFailed', message, path: config.path });
      diagnostics.push({ code: 'validatorLoadFailed', severity: 'error', file: config.path, message });
      statusByKey.set(config.id, { id: config.id, status: 'error', code: 'validatorLoadFailed', message });
      continue;
    }
    runnable.push({
      id: config.id,
      path: config.path,
      absolutePath: path.join(index.root, config.path),
      selectedPaths: filterSelectedPaths(checked, config),
      options: config.options ?? {},
    });
  }

  const findings: ValidatorFinding[] = [];
  let logs = '';
  if (runnable.length > 0) {
    const workerOutcome = await runValidatorWorker(index, checked, runnable, options, signal);
    logs = workerOutcome.logs;
    if (workerOutcome.result) {
      findings.push(...workerOutcome.result.findings);
      for (const err of workerOutcome.result.validatorErrors) {
        validatorErrors.push(err);
        diagnostics.push({
          code: err.code,
          severity: 'error',
          ...(err.path ? { file: err.path } : {}),
          message: err.message,
        });
      }
      for (const status of workerOutcome.result.validators) {
        statusByKey.set(status.id, status);
      }
    } else if (workerOutcome.error) {
      for (const spec of runnable) {
        const message = `Validator "${spec.id}" failed: ${workerOutcome.error.message}`;
        validatorErrors.push({ validator: spec.id, code: workerOutcome.error.code, message, path: spec.path });
        diagnostics.push({ code: workerOutcome.error.code, severity: 'error', file: spec.path, message });
        statusByKey.set(spec.id, { id: spec.id, status: 'error', code: workerOutcome.error.code, message });
      }
    }
  }

  const validators = orderedKeys
    .map(id => statusByKey.get(id))
    .filter((item): item is ValidatorRunStatus => !!item);

  return { findings, validatorErrors, validators, diagnostics, logs };
}
