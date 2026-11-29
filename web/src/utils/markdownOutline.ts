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
