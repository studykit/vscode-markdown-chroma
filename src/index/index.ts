export { MarkdownIndex, defaultCacheDirectory, MAX_DOCUMENT_BYTES, unresolved } from './project';
export { parseIndex, extract, termIdentifier } from './parser';
export * from './types';
export { IndexService, querySchemas, errorRecord } from './query';
export type { IndexQuery, QueryCommand, QueryArguments, QueryResult, ReadItem, IndexServiceOptions } from './query';
export type { ExpansionArguments, ExpansionOptions, ExpansionResult } from './expansion';
export type { CheckValidatorConfig } from '../folder-glossary';
export type {
  ValidatorResolveLinkKind,
  ValidatorResolvedLink,
  ValidatorSection,
  ValidatorTarget,
  ValidatorLink,
  ValidatorDocumentSummary,
  ValidatorDocument,
  ValidatorResolveLinkOptions,
  ValidatorContext,
  ValidatorRelatedLocation,
  ValidatorFindingInput,
  ValidatorFinding,
  ProjectValidator,
  ValidatorRunStatus,
  ValidatorExecutionError,
  ValidatorRunResult,
  ValidatorRunnerOptions,
} from './validators';
export { startIndexWatch } from './watch';
export type { IndexWatchOptions, IndexRefreshResult } from './watch';
