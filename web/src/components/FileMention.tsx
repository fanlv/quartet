import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileTypeIcon } from './FileTypeIcon';
import './FileMention.css';

export interface FileResult {
  path: string;
  name: string;
  dir: string;
}

interface FileMentionProps {
  listId?: string;
  keyword: string;
  workdir: string;
  onSelect: (file: FileResult) => void;
  onClose: () => void;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
}

async function searchFiles(keyword: string, workdir: string, signal: AbortSignal): Promise<FileResult[]> {
  const params = new URLSearchParams({ keyword, dir: workdir });
  const endpoint = `/api/v1/search-files?${params}`;
  const response = await fetch(endpoint, { signal });
  const body = await response.text();
  if (!response.ok) throw new Error(`GET ${endpoint} returned HTTP ${response.status} ${response.statusText}\n${body}`);
  let data: { code: number; files?: FileResult[] };
  try {
    data = JSON.parse(body);
  } catch (cause) {
    throw new Error(`GET ${endpoint} returned invalid JSON\n${body}`, { cause });
  }
  if (data?.code !== 0) throw new Error(`GET ${endpoint} returned code ${data?.code}\n${body}`);
  return data.files ?? [];
}

interface SearchResult {
  keyword: string;
  workdir: string;
  files: FileResult[];
  error?: string;
}

const noFiles: FileResult[] = [];

export function FileMention({ listId, keyword, workdir, onSelect, onClose, activeIndex, onActiveIndexChange }: FileMentionProps) {
  const { t } = useTranslation();
  const fallbackId = useId();
  const id = listId ?? fallbackId;
  const [result, setResult] = useState<SearchResult | null>(null);
  const current = result?.keyword === keyword && result.workdir === workdir ? result : null;
  const files = current?.files ?? noFiles;
  const selectedIndex = files.length ? Math.min(Math.max(activeIndex, 0), files.length - 1) : -1;
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const request = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const files = await searchFiles(keyword, workdir, request.signal);
        if (!request.signal.aborted) setResult({ keyword, workdir, files });
      } catch (error) {
        if (!request.signal.aborted) setResult({ keyword, workdir, files: noFiles, error: String(error) });
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      request.abort();
    };
  }, [keyword, workdir]);

  useEffect(() => {
    if (activeIndex !== selectedIndex) onActiveIndexChange(selectedIndex);
  }, [activeIndex, selectedIndex, onActiveIndexChange]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (!popupRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [onClose]);

  useEffect(() => {
    const list = listRef.current;
    const item = list?.children[selectedIndex];
    if (!list || !item) return;
    const row = item.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (row.top < viewport.top || row.bottom > viewport.bottom) {
      list.scrollTop += row.top < viewport.top ? row.top - viewport.top : row.bottom - viewport.bottom;
    }
  }, [files, selectedIndex]);

  return (
    <div className="file-mention-popup" ref={popupRef}>
      <div className="file-mention-header" id={`${id}-title`}>
        <span className="file-mention-at" aria-hidden="true">@</span>
        {t('chat.fileMention.title')}
      </div>
      <div className="file-mention-body">
        <div id={id} ref={listRef} role="listbox" aria-labelledby={`${id}-title`} aria-busy={!current}>
          {files.map((file, index) => (
            <button
              key={file.path}
              id={`${id}-option-${index}`}
              type="button"
              tabIndex={-1}
              role="option"
              aria-selected={index === selectedIndex}
              className="file-mention-item"
              title={file.path}
              onMouseEnter={() => onActiveIndexChange(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(file)}
            >
              <FileTypeIcon name={file.name} boxed />
              <span className="file-mention-info">
                <span className="file-mention-name">{file.name}</span>
                <span className="file-mention-dir">{file.dir || t('chat.fileMention.root')}</span>
              </span>
              <svg className="file-mention-enter" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13 3.5v3.25A2.25 2.25 0 0 1 10.75 9H3.5m3-3-3 3 3 3" />
              </svg>
            </button>
          ))}
        </div>
        {current?.error ? (
          <div className="file-mention-status file-mention-error" role="alert">
            <strong>{t('chat.fileMention.error')}</strong>
            <div>{current.error}</div>
          </div>
        ) : files.length === 0 && (
          <div className="file-mention-status" role="status">
            {current ? t('chat.fileMention.empty') : t('common.searching')}
          </div>
        )}
      </div>
    </div>
  );
}
