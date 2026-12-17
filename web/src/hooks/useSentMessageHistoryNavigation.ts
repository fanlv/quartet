import { useCallback, useRef, useSyncExternalStore, type KeyboardEvent } from 'react';
import { readLocalSentMessages, subscribeToLocalSentMessages, type SentMessageHistoryItem } from '../utils/sentMessageHistory';

export function useSentMessageHistoryNavigation({
  hasDraft, onRecall, onRestore,
}: {
  hasDraft: boolean;
  onRecall: (item: SentMessageHistoryItem) => void;
  onRestore: () => void;
}) {
  const items = useSyncExternalStore(subscribeToLocalSentMessages, readLocalSentMessages);
  const recalledId = useRef<string | undefined>(undefined);
  const reset = useCallback(() => {
    recalledId.current = undefined;
  }, []);

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const { key, altKey, ctrlKey, metaKey, shiftKey } = event;
    if (items.length === 0 || (key !== 'ArrowUp' && key !== 'ArrowDown') ||
      altKey || ctrlKey || metaKey || shiftKey) return false;

    const index = items.findIndex((item) => item.id === recalledId.current);
    const { selectionStart, selectionEnd } = event.currentTarget;
    if (index < 0 && (key !== 'ArrowUp' || hasDraft || selectionStart !== 0 || selectionEnd !== 0)) return false;

    event.preventDefault();
    const nextIndex = key === 'ArrowUp' ? Math.min(index + 1, items.length - 1) : index - 1;
    recalledId.current = items[nextIndex]?.id;
    if (nextIndex < 0) onRestore();
    else onRecall(items[nextIndex]);
    return true;
  }

  return { items, keyDown, reset };
}
