import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileTypeIcon } from './FileTypeIcon';
import { MentionPicker, type MentionPickerControls } from './MentionPicker';

export interface FileResult {
  path: string;
  name: string;
  dir: string;
}

interface FileMentionProps extends MentionPickerControls {
  keyword: string;
  workdir: string;
  onSelect: (file: FileResult) => void;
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

export function FileMention({ keyword, workdir, onSelect, ...controls }: FileMentionProps) {
  const { t } = useTranslation();
  const [result, setResult] = useState<SearchResult | null>(null);
  const current = result?.keyword === keyword && result.workdir === workdir ? result : null;
  const files = current?.files ?? noFiles;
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

  return (
    <MentionPicker {...controls} trigger="#" title={t('chat.fileMention.title')} busy={!current}
      options={files.map(file => ({
        id: file.path,
        name: file.name,
        description: file.dir || t('chat.fileMention.root'),
        title: file.path,
        icon: <FileTypeIcon name={file.name} boxed />,
        onSelect: () => onSelect(file),
      }))}
      status={current ? t('chat.fileMention.empty') : t('common.searching')}
      error={current?.error ? { title: t('chat.fileMention.error'), detail: current.error } : undefined}
    />
  );
}
