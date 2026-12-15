export type ReaderAppearance = 'light' | 'paper' | 'dark';
export type ReaderFont = 'sans' | 'serif' | 'mono';

export interface PushReaderPreferences {
  appearance: ReaderAppearance | 'system';
  font: ReaderFont;
  size: number;
  line: number;
  width: number;
}

export const readerWidths = [600, 748, 960] as const;
export const readerLineHeights = [1.6, 1.9, 2.2] as const;
export const readerMinSize = 13;
export const readerMaxSize = 26;

const storageKey = 'quartet-push-reader';

export const defaultReaderPreferences: PushReaderPreferences = {
  appearance: 'system',
  font: 'sans',
  size: 17,
  line: 1.9,
  width: 748,
};

export function loadReaderPreferences(): PushReaderPreferences {
  try {
    const saved: Partial<PushReaderPreferences> | null = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (!saved) return defaultReaderPreferences;
    const { appearance, font, size, line, width } = saved;
    return {
      appearance: appearance === 'light' || appearance === 'paper' || appearance === 'dark' ? appearance : 'system',
      font: font === 'serif' || font === 'mono' ? font : 'sans',
      size: typeof size === 'number' && Number.isInteger(size) && size >= readerMinSize && size <= readerMaxSize
        ? size : defaultReaderPreferences.size,
      line: readerLineHeights.find(value => value === line) ?? defaultReaderPreferences.line,
      width: readerWidths.find(value => value === width) ?? defaultReaderPreferences.width,
    };
  } catch {
    return defaultReaderPreferences;
  }
}

export function saveReaderPreferences(preferences: PushReaderPreferences) {
  try { localStorage.setItem(storageKey, JSON.stringify(preferences)); } catch { /* Retain settings in memory. */ }
}

export function pushMessageFileName(title: string) {
  return /\.(?:md|markdown)$/i.test(title) ? title : `${title}.md`;
}
