import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { IndexService } from '../index/query';
import { createMarkdownMcpServer, type McpServerOptions } from './server';

export function startStdio(service: IndexService, report: (error: unknown) => void, options: McpServerOptions = {}) {
  return serveStdio(() => createMarkdownMcpServer(service, options), { onerror: report });
}
