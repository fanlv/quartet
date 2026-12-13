import { useLayoutEffect, type RefObject } from 'react';

export function useMessageListScrollbarGutter(listRef: RefObject<HTMLDivElement | null>, enabled = true) {
  useLayoutEffect(() => {
    if (!enabled) return;
    const list = listRef.current;
    const layout = list?.closest<HTMLElement>('.chatbot-main');
    if (!list || !layout) return;

    // Keep the composer aligned with the timeline across browser scrollbar styles.
    const sync = () => {
      const value = `${list.offsetWidth - list.clientWidth}px`;
      if (layout.style.getPropertyValue('--message-list-scrollbar-gutter') !== value) {
        layout.style.setProperty('--message-list-scrollbar-gutter', value);
      }
    };
    sync();

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    observer?.observe(list);
    window.addEventListener('resize', sync);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', sync);
      layout.style.removeProperty('--message-list-scrollbar-gutter');
    };
  }, [listRef, enabled]);
}
