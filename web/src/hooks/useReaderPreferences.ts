import { useState, useSyncExternalStore, type CSSProperties } from 'react';

export type ReaderAppearance = 'light' | 'paper' | 'dark';
export type ReaderFont = 'sans' | 'serif' | 'mono';

export interface ReaderPreferences {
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

export const defaultReaderPreferences: ReaderPreferences = {
  appearance: 'system',
  font: 'sans',
  size: 17,
  line: 1.9,
  width: 748,
};

const darkModeQuery = '(prefers-color-scheme: dark)';

function systemAppearance(): ReaderAppearance {
  const applicationTheme = document.documentElement.dataset.theme;
  if (applicationTheme === 'light' || applicationTheme === 'dark') return applicationTheme;
  return window.matchMedia?.(darkModeQuery).matches ? 'dark' : 'light';
}

function watchSystemAppearance(onChange: () => void) {
  const media = window.matchMedia?.(darkModeQuery);
  media?.addEventListener('change', onChange);
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => {
    media?.removeEventListener('change', onChange);
    observer.disconnect();
  };
}

function loadReaderPreferences(storageKey: string, defaults: ReaderPreferences): ReaderPreferences | undefined {
  try {
    const saved: Partial<ReaderPreferences> | null = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (!saved) return undefined;
    const { appearance, font, size, line, width } = saved;
    return {
      appearance: appearance === 'light' || appearance === 'paper' || appearance === 'dark' ? appearance : 'system',
      font: font === 'sans' || font === 'serif' || font === 'mono' ? font : defaults.font,
      size: typeof size === 'number' && Number.isInteger(size) && size >= readerMinSize && size <= readerMaxSize
        ? size : defaults.size,
      line: readerLineHeights.find(value => value === line) ?? defaults.line,
      width: readerWidths.find(value => value === width) ?? defaults.width,
    };
  } catch {
    return undefined;
  }
}

export function useReaderPreferences(storageKey: string, defaults = defaultReaderPreferences) {
  const [saved, setSaved] = useState(() => loadReaderPreferences(storageKey, defaults));
  const preferences = saved ?? defaults;
  const systemTheme = useSyncExternalStore(watchSystemAppearance, systemAppearance);
  const appearance = preferences.appearance === 'system' ? systemTheme : preferences.appearance;
  const style = {
    '--reader-size': `${preferences.size / 16}rem`,
    '--reader-leading': preferences.line,
    '--reader-measure': `${preferences.width / 16}rem`,
  } as CSSProperties;

  function setPreferences(next?: ReaderPreferences) {
    setSaved(next);
    try {
      if (next) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
    } catch {
      // Retain settings in memory when browser storage is unavailable.
    }
  }

  return { preferences, appearance, style, setPreferences };
}
