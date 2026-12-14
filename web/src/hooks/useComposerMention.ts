import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, KeyboardEvent, RefObject, SyntheticEvent } from 'react';
import type { FileResult } from '../components/FileMention';
import { applyComposerEdit, createFileMention, projectComposerMentions, sliceComposerText } from '../utils/fileMentions';

interface MentionSearch {
  kind: 'agent' | 'file';
  keyword: string;
  start: number;
  end: number;
  source: string;
  workdir: string;
}

interface ComposerEdit {
  text: string;
  source: string;
}

const composerEditLimit = 32;

export function useComposerMention({
  source, setSource, textareaRef, workdir = '', includeAgents = false, allowAgentSearch = includeAgents,
}: {
  source: string;
  setSource: (text: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  workdir?: string;
  includeAgents?: boolean;
  allowAgentSearch?: boolean;
}) {
  const projection = useMemo(() => projectComposerMentions(source, includeAgents), [source, includeAgents]);
  const listId = useId();
  const [search, setSearch] = useState<MentionSearch | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const pendingCaret = useRef<number | null>(null);
  const editHistory = useRef<{ entries: ComposerEdit[]; index: number } | null>(null);
  const open = search?.source === source && search.workdir === workdir &&
    (search.kind === 'file' || allowAgentSearch) ? search : null;

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    const caret = pendingCaret.current;
    pendingCaret.current = null;
    textareaRef.current?.setSelectionRange(caret, caret);
  });

  const close = useCallback(() => setSearch(null), []);
  useEffect(() => {
    editHistory.current = null;
    close();
  }, [workdir, close]);

  const searchAt = (nextSource: string, next: typeof projection, caret: number, inputType?: string) => {
    const match = /(?:^|\s)(#[^\s#]*|@[^\s@]*)$/.exec(next.text.slice(0, caret));
    const start = match ? caret - match[1].length : -1;
    const kind = match?.[1].startsWith('@') ? 'agent' : 'file';
    if (!match || (kind === 'file' ? !workdir : !allowAgentSearch || inputType === 'insertFromPaste') ||
      next.mentions.some((mention) => start >= mention.start && start < mention.end)) {
      close();
      return false;
    }
    setSearch({ kind, keyword: match[1].slice(1), start, end: caret, source: nextSource, workdir });
    setActiveIndex(-1);
    return true;
  };

  const update = (value: string, caret: number, inputType?: string) => {
    const recorded = editHistory.current;
    const history = recorded?.entries[recorded.index].source === source ? recorded : null;
    // The browser decides how typing is grouped for Undo and Redo. Recover
    // the paths for the matching visible text on that side of the history.
    let restoredIndex = -1;
    const direction = inputType === 'historyUndo' ? -1 : inputType === 'historyRedo' ? 1 : 0;
    if (history && direction) {
      for (let index = history.index + direction; index >= 0 && index < history.entries.length; index += direction) {
        if (history.entries[index].text === value) {
          restoredIndex = index;
          break;
        }
      }
    }
    const nextSource = history?.entries[restoredIndex]?.source ?? applyComposerEdit(source, projection, value, caret);
    const next = projectComposerMentions(nextSource, includeAgents);
    if (history && restoredIndex >= 0) {
      history.index = restoredIndex;
    } else if (history || projection.mentions.length || next.mentions.length) {
      const entries = history?.entries.slice(Math.max(0, history.index + 2 - composerEditLimit), history.index + 1)
        ?? [{ source, text: projection.text }];
      entries.push({ source: nextSource, text: next.text });
      editHistory.current = { entries, index: entries.length - 1 };
    } else {
      editHistory.current = null;
    }
    const nextCaret = Math.max(0, next.text.length - (value.length - caret));
    if (nextCaret !== caret) pendingCaret.current = nextCaret;
    setSource(nextSource);

    return searchAt(nextSource, next, nextCaret, inputType);
  };

  const replace = (start: number, end: number, replacement: string, search = false) => {
    const prefix = sliceComposerText(source, projection, 0, start);
    const suffix = sliceComposerText(source, projection, end, projection.text.length);
    const inserted = prefix + replacement;
    const nextSource = inserted + suffix;
    editHistory.current = null;
    pendingCaret.current = projectComposerMentions(inserted, includeAgents).text.length;
    setSource(nextSource);
    if (search) searchAt(nextSource, projectComposerMentions(nextSource, includeAgents), pendingCaret.current);
    else close();
  };

  const selectMention = (reference: string) => {
    const input = textareaRef.current;
    if (!open || !input || input.selectionStart !== open.end || input.selectionEnd !== open.end) return;
    input.focus({ preventScroll: true });
    replace(open.start, open.end, reference + ' ');
  };

  const select = (file: FileResult) => selectMention(createFileMention(file.path));

  const startAgentMention = () => {
    const input = textareaRef.current;
    if (!input || !allowAgentSearch) return;
    input.focus({ preventScroll: true });
    let { selectionStart: start, selectionEnd: end } = input;
    if (start === end) {
      const existing = projection.mentions.find(mention => start > mention.start && start <= mention.end);
      if (existing) start = end = existing.end;
      else if (/(?:^|\s)@[^\s@]*$/.test(projection.text.slice(0, start)) && searchAt(source, projection, start)) return;
    }
    const separator = start && !/\s/.test(projection.text[start - 1]) ? ' ' : '';
    replace(start, end, separator + '@', true);
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const { key, shiftKey, altKey, metaKey, ctrlKey } = event;
    if (!open) return false;
    if (key === 'Escape') {
      event.preventDefault();
      close();
      return true;
    }
    if (key === 'Tab' && shiftKey) close();
    if (shiftKey || altKey || metaKey || ctrlKey) return false;
    const option = document.getElementById(listId)?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (!option) return false;
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, Math.max(0, index) + (key === 'ArrowDown' ? 1 : -1)));
      return true;
    }
    if (key === 'Enter' || key === 'Tab') {
      if (!option && key === 'Tab') {
        close();
        return false;
      }
      event.preventDefault();
      option?.click();
      return true;
    }
    return false;
  };

  const onSelect = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const { selectionStart, selectionEnd } = event.currentTarget;
    if (open && (selectionStart !== open.end || selectionEnd !== open.end)) close();
  };

  const copySelection = (event: ClipboardEvent<HTMLTextAreaElement>, cut = false) => {
    const { selectionStart, selectionEnd } = event.currentTarget;
    const selected = sliceComposerText(source, projection, selectionStart, selectionEnd, true);
    if (selected === projection.text.slice(selectionStart, selectionEnd)) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', selected);
    if (cut) replace(selectionStart, selectionEnd, '');
  };

  return {
    ...projection, open, listId, activeIndex, setActiveIndex, update, replace, select, selectMention, startAgentMention, keyDown, close,
    textareaProps: {
      'aria-autocomplete': workdir || allowAgentSearch ? 'list' as const : undefined,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': open && activeIndex >= 0 ? `${listId}-option-${activeIndex}` : undefined,
      onSelect,
      onCopy: copySelection,
      onCut: (event: ClipboardEvent<HTMLTextAreaElement>) => copySelection(event, true),
    },
  };
}
