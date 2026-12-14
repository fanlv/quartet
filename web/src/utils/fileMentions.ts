import { decodePathTarget, fileNameFromPath } from './file';

const mentionLink = /\[([#@](?:\\.|[^[\]\\\n])*)\]\((file:\/\/\/[^\s()]+|quartet-agent:[^\s()]+)\)/g;
const bareMentionPath = /^\/(?:[\p{L}\p{M}\p{N}._+-]+\/)*[\p{L}\p{M}\p{N}._+-]+\.[a-zA-Z]\w*$/u;

interface MentionRange {
  start: number;
  end: number;
  sourceStart: number;
  sourceEnd: number;
}

type FileMentionRange = MentionRange & { kind: 'file'; path: string };
type AgentMentionRange = MentionRange & { kind: 'agent'; agentId: string };
export type ComposerMentionRange = FileMentionRange | AgentMentionRange;

export function fileMentionLabel(path: string): string {
  return '#' + fileNameFromPath(path).replace(/[\r\n\t]/g, ' ');
}

function escapeMentionLabel(label: string): string {
  return label.replace(/[\\`*_[\]<>~&]/g, '\\$&');
}

export function createFileMention(path: string): string {
  const label = escapeMentionLabel(fileMentionLabel(path));
  const target = path.split('/').map((part) => encodeURIComponent(part)).join('/')
    .replace(/[()]/g, (char) => char === '(' ? '%28' : '%29');
  return `[${label}](file://${target})`;
}

export function createAgentMention(agentId: string, name: string): string {
  const label = escapeMentionLabel('@' + name.replace(/[\r\n\t]/g, ' '));
  const target = encodeURIComponent(agentId).replace(/[()]/g, (char) => char === '(' ? '%28' : '%29');
  return '[' + label + '](quartet-agent:' + target + ')';
}

/** Display short labels in the textarea and keep their references in the draft. */
export function projectComposerMentions(source: string, includeAgents = false) {
  const mentions: ComposerMentionRange[] = [];
  let text = '';
  let offset = 0;
  for (const match of source.matchAll(mentionLink)) {
    const [, rawLabel, target] = match;
    const sourceStart = match.index;
    const sourceEnd = sourceStart + match[0].length;
    const start = text.length + sourceStart - offset;
    let label: string;
    if (target.startsWith('file://')) {
      const path = decodePathTarget(target.slice('file://'.length));
      label = fileMentionLabel(path);
      const expected = escapeMentionLabel(label);
      if (path.startsWith('//') || (rawLabel !== expected && rawLabel !== '@' + expected.slice(1))) continue;
      mentions.push({ kind: 'file', start, end: start + label.length, sourceStart, sourceEnd, path });
    } else {
      if (!includeAgents || !rawLabel.startsWith('@') || rawLabel.length < 2) continue;
      const agentId = decodePathTarget(target.slice('quartet-agent:'.length));
      label = rawLabel.replace(/\\(.)/g, '$1');
      mentions.push({ kind: 'agent', start, end: start + label.length, sourceStart, sourceEnd, agentId });
    }
    text += source.slice(offset, sourceStart) + label;
    offset = sourceEnd;
  }
  return { text: text + source.slice(offset), mentions };
}

export function projectFileMentions(source: string) {
  return projectComposerMentions(source);
}

type Projection = ReturnType<typeof projectComposerMentions>;

export function removeAgentMentions(source: string, projection: Projection): string {
  let result = '';
  let offset = 0;
  for (const { kind, sourceStart, sourceEnd } of projection.mentions) {
    if (kind !== 'agent') continue;
    result += source.slice(offset, sourceStart);
    offset = sourceEnd;
    if ((!result || /\s$/.test(result)) && source[offset] === ' ') offset += 1;
  }
  return result + source.slice(offset);
}

/** Keep whole references within the range. A partial label is ordinary text. */
export function sliceComposerText(source: string, projection: Projection, start: number, end: number, plainAgents = false): string {
  let result = '';
  let offset = start;
  for (const mention of projection.mentions) {
    if (mention.start < start || mention.end > end) continue;
    const reference = plainAgents && mention.kind === 'agent'
      ? projection.text.slice(mention.start, mention.end)
      : source.slice(mention.sourceStart, mention.sourceEnd);
    result += projection.text.slice(offset, mention.start) + reference;
    offset = mention.end;
  }
  return result + projection.text.slice(offset, end);
}

export function applyComposerEdit(source: string, projection: Projection, next: string, caret: number): string {
  if (projection.mentions.length === 0) return next;
  const previous = projection.text;
  if (previous === next) return source;
  // Anchor the unchanged suffix after the caret, so identical labels on
  // either side of an edit keep their own file paths.
  let previousEnd = previous.length;
  let nextEnd = next.length;
  while (nextEnd > caret && previousEnd > 0 && previous[previousEnd - 1] === next[nextEnd - 1]) {
    previousEnd -= 1;
    nextEnd -= 1;
  }
  let start = 0;
  while (start < previousEnd && start < nextEnd && previous[start] === next[start]) {
    start += 1;
  }
  return sliceComposerText(source, projection, 0, start) + next.slice(start, nextEnd)
    + sliceComposerText(source, projection, previousEnd, previous.length);
}

/** Retain the existing @/path form where it can be read as a bare path. */
export function fileMentionPrompt(source: string, mentions: ComposerMentionRange[]): string {
  let result = '';
  let offset = 0;
  for (const mention of mentions) {
    if (mention.kind !== 'file') continue;
    const { path, sourceStart, sourceEnd } = mention;
    if (!source.startsWith('[@', sourceStart)) continue;
    const after = source[sourceEnd];
    if (after && !/\s/.test(after)) continue;
    if (!bareMentionPath.test(path) || /\/_|_\//.test(path)) continue;
    result += source.slice(offset, sourceStart) + '@' + path;
    offset = sourceEnd;
  }
  return result + source.slice(offset);
}
