export interface MarkdownOutlineItem {
  id: string;
  label: string;
  depth: number;
}

function headingSlug(label: string): string {
  return label
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{Letter}\p{Number}\p{Mark}_\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section';
}

export function assignMarkdownHeadingIds(article: HTMLElement): MarkdownOutlineItem[] {
  const usedIds = new Set<string>();
  const headings = Array.from(article.querySelectorAll<HTMLHeadingElement>('h1, h2, h3, h4, h5, h6'))
    .filter((heading) => heading.textContent?.trim());
  const minimumLevel = headings.reduce((minimum, heading) => (
    Math.min(minimum, Number(heading.tagName.slice(1)))
  ), 6);

  return headings.map((heading) => {
    const label = heading.textContent?.trim() || '';
    const level = Number(heading.tagName.slice(1));
    const baseId = heading.id.trim() || headingSlug(label);
    let id = baseId;
    let duplicateIndex = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${duplicateIndex}`;
      duplicateIndex += 1;
    }
    usedIds.add(id);
    heading.id = id;

    return { id, label, depth: Math.min(4, Math.max(0, level - minimumLevel)) };
  });
}

export function observeMarkdownReadingPosition(
  scroll: HTMLElement,
  article: HTMLElement,
  items: MarkdownOutlineItem[],
  onUpdate: (activeId: string | undefined, progress: number) => void,
): () => void {
  const headings = items.flatMap(({ id }) => {
    const heading = article.querySelector<HTMLElement>('#' + CSS.escape(id));
    return heading ? [heading] : [];
  });
  let frame = 0;
  const update = () => {
    frame = 0;
    const offset = scroll.scrollTop;
    const max = scroll.scrollHeight - scroll.clientHeight;
    const progress = max > 0 ? Math.max(0, Math.min(100, Math.round(100 * offset / max))) : 100;
    const visibleTop = scroll.getBoundingClientRect().top + 32;
    let activeId = headings[0]?.id;
    for (const heading of headings) {
      if (heading.getBoundingClientRect().top > visibleTop) break;
      activeId = heading.id;
    }
    onUpdate(max > 0 && offset >= max - 2 ? headings.at(-1)?.id : activeId, progress);
  };
  const scheduleUpdate = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  const resize = new ResizeObserver(scheduleUpdate);
  resize.observe(scroll);
  resize.observe(article);
  scroll.addEventListener('scroll', scheduleUpdate, { passive: true });
  update();
  return () => {
    resize.disconnect();
    scroll.removeEventListener('scroll', scheduleUpdate);
    cancelAnimationFrame(frame);
  };
}
