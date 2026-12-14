import { useCallback, useRef, type KeyboardEvent } from 'react';
import type { SentMessageHistoryItem } from '../utils/sentMessageHistory';

export function useSentMessageHistoryNavigation({
  items, hasDraft, onRecall, onRestore,
}: {
  items: SentMessageHistoryItem[];
  hasDraft: boolean;
  onRecall: (item: SentMessageHistoryItem) => void;
  onRestore: () => void;
}) {
  const cursor = useRef(-1);
  const reset = useCallback(() => {
    cursor.current = -1;
  }, []);

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const { key, altKey, ctrlKey, metaKey, shiftKey } = event;
    if (items.length === 0 || (key !== 'ArrowUp' && key !== 'ArrowDown') ||
      altKey || ctrlKey || metaKey || shiftKey) return false;

    const index = Math.min(cursor.current, items.length - 1);
    const { selectionStart, selectionEnd } = event.currentTarget;
    if (index < 0 && (key !== 'ArrowUp' || hasDraft || selectionStart !== 0 || selectionEnd !== 0)) return false;

    event.preventDefault();
    const nextIndex = key === 'ArrowUp' ? Math.min(index + 1, items.length - 1) : index - 1;
    cursor.current = nextIndex;
    if (nextIndex < 0) onRestore();
    else onRecall(items[nextIndex]);
    return true;
  }

  return { keyDown, reset };
}
