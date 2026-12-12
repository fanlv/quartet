import { type ToolMessage } from '../types';
import { fileNameFromPath } from './file';

export type ToolActivityKind = 'read' | 'edit' | 'search' | 'webSearch' | 'webFetch' | 'command' | 'other';

const toolKinds = new Map<string, ToolActivityKind>([
  ['read', 'read'], ['readfile', 'read'], ['fileread', 'read'],
  ['edit', 'edit'], ['editfile', 'edit'], ['write', 'edit'], ['writefile', 'edit'], ['applypatch', 'edit'],
  ['grep', 'search'], ['glob', 'search'], ['search', 'search'], ['searchfiles', 'search'],
  ['websearch', 'webSearch'], ['searchweb', 'webSearch'],
  ['webfetch', 'webFetch'], ['readurlcontent', 'webFetch'], ['browsernavigate', 'webFetch'],
  ['bash', 'command'], ['terminal', 'command'], ['execcommand', 'command'], ['runcommand', 'command'],
  ['shell', 'command'], ['runterminalcmd', 'command'],
]);

const targetFields: Record<ToolActivityKind, string[]> = {
  read: ['file_path', 'filePath', 'path', 'filename', 'file'],
  edit: ['file_path', 'filePath', 'path', 'target_file', 'filename', 'file'],
  search: ['pattern', 'query', 'regex', 'path'],
  webSearch: ['query', 'search_query', 'q'],
  webFetch: ['url'],
  command: ['cmd', 'command', 'script'],
  other: ['title', 'description', 'query', 'path', 'url'],
};

export function toolActivityName(message: ToolMessage): string {
  const name = message.toolCallName?.trim() ?? '';
  return name === 'undefined' || name === 'null' ? '' : name;
}

export function toolActivityKind(message: ToolMessage): ToolActivityKind {
  const name = toolActivityName(message).split('__').at(-1) ?? '';
  return toolKinds.get(name.toLowerCase().replace(/[^a-z]/g, '')) ?? 'other';
}

function toolJSON(text: string): Record<string, unknown> | undefined {
  // Activity rows only need a short preview. The detail view owns large payloads.
  if (!text || text.length > 8_192 || !text.trimEnd().endsWith('}')) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

export function toolActivityTarget(message: ToolMessage, kind: ToolActivityKind): string {
  const input = toolJSON(message.toolCallArgs);
  for (const field of targetFields[kind]) {
    const value = input?.[field];
    if (typeof value !== 'string' || !value.trim()) continue;
    const target = kind === 'read' || kind === 'edit' ? fileNameFromPath(value) : value;
    return target.trim().replace(/\s+/g, ' ').slice(0, 240);
  }
  return '';
}

export function toolActivityExitCode(message: ToolMessage): number | undefined {
  const output = toolJSON(message.content);
  const value = output?.exitCode ?? output?.exit_code;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}
