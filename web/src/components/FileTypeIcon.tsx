import { isImageFile } from '../utils/file';
import './FileTypeIcon.css';

function fileKind(name: string) {
  if (isImageFile(name)) return 'image';
  if (/\.(?:csv|tsv|xlsx?|ods|json|ya?ml|toml|sql)$/i.test(name)) return 'data';
  if (/\.(?:pdf|md|mdx|txt|rtf|docx?|odt|pptx?)$/i.test(name)) return 'document';
  if (/^(?:makefile|dockerfile)$/i.test(name)
    || /\.(?:tsx?|jsx?|mjs|cjs|html?|s?css|go|py|rs|java|kt|swift|[ch]pp|[ch]|cs|rb|php|sh|bash|zsh|vue|svelte|xml)$/i.test(name)) return 'code';
  return 'file';
}

const detail: Record<ReturnType<typeof fileKind>, string> = {
  image: 'm5 11.5 1.7-2 1.3 1.3 1.2-1.3 1.8 2',
  data: 'M5 8h6v4H5zM8 8v4M5 10h6',
  document: 'M5 8.5h6M5 11.5h4',
  code: 'm6.5 8-2 2 2 2m3-4 2 2-2 2',
  file: '',
};

export function FileTypeIcon({ name, boxed = false }: { name: string; boxed?: boolean }) {
  const kind = fileKind(name);
  return (
    <span className={`file-type-icon${boxed ? ' boxed' : ''}`} data-kind={kind} aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4.2 1.5h5L13 5.3v7.8a1.4 1.4 0 0 1-1.4 1.4H4.2a1.4 1.4 0 0 1-1.4-1.4V2.9a1.4 1.4 0 0 1 1.4-1.4ZM9 1.7v3.6h3.7" />
        {detail[kind] && <path d={detail[kind]} />}
        {kind === 'image' && <circle cx="6.4" cy="7.6" r=".6" fill="currentColor" stroke="none" />}
      </svg>
    </span>
  );
}
