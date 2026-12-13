import { decodePathTarget, fileNameFromPath } from './file';

const mentionLink = /\[([#@](?:\\.|[^[\]\\\n])*)\]\(file:\/\/(\/[^\s()]+)\)/g;
const bareMentionPath = /^\/(?:[\p{L}\p{M}\p{N}._+-]+\/)*[\p{L}\p{M}\p{N}._+-]+\.[a-zA-Z]\w*$/u;

export interface FileMentionRange {
  start: number;
  end: number;
  sourceStart: number;
  sourceEnd: number;
  path: string;
}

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

/** Display a short token in the native textarea and keep the link in the draft. */
export function projectFileMentions(source: string) {
  const mentions: FileMentionRange[] = [];
  let text = '';
  let offset = 0;
  for (const match of source.matchAll(mentionLink)) {
    const path = decodePathTarget(match[2]);
    const label = fileMentionLabel(path);
    const expected = escapeMentionLabel(label);
    if (path.startsWith('//') || (match[1] !== expected && match[1] !== '@' + expected.slice(1))) continue;
    const sourceStart = match.index;
    const sourceEnd = sourceStart + match[0].length;
    text += source.slice(offset, sourceStart);
    const start = text.length;
    text += label;
    mentions.push({ start, end: text.length, sourceStart, sourceEnd, path });
    offset = sourceEnd;
  }
  return { text: text + source.slice(offset), mentions };
}

type Projection = ReturnType<typeof projectFileMentions>;

/** Keep whole references within the range. A partial label is ordinary text. */
export function sliceComposerText(source: string, projection: Projection, start: number, end: number): string {
  let result = '';
  let offset = start;
  for (const mention of projection.mentions) {
    if (mention.start < start || mention.end > end) continue;
    result += projection.text.slice(offset, mention.start) + source.slice(mention.sourceStart, mention.sourceEnd);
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
export function fileMentionPrompt(source: string, mentions: FileMentionRange[]): string {
  let result = '';
  let offset = 0;
  for (const { path, sourceStart, sourceEnd } of mentions) {
    if (!source.startsWith('[@', sourceStart)) continue;
    const after = source[sourceEnd];
    if (after && !/\s/.test(after)) continue;
    if (!bareMentionPath.test(path) || /\/_|_\//.test(path)) continue;
    result += source.slice(offset, sourceStart) + '@' + path;
    offset = sourceEnd;
  }
  return result + source.slice(offset);
}
