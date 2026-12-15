import { Children, isValidElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { copyToClipboard } from '../utils/clipboard';
import { buildFilePreviewUrl, buildServeFileUrl, decodePathTarget, fileNameFromPath, formatFileSize, isImageFile, isPdfFile, maxEditableFileSize, maxEmbeddedFileSize, readFile, writeFile, type FileContent } from '../utils/file';
import { detectLanguage, getLanguageLabel } from '../utils/syntaxHighlight';
import { useAuthPrincipal } from '../auth';
import type { AgentSummary } from '../types';
import { findMainAgent, getLastUsedAgentId } from '../utils/agent';
import { FileBrowser } from './FileBrowser';
import { MermaidDiagram } from './MermaidDiagram';
import { SourceCode } from './FileViewer/SourceCode';
import { assignMarkdownHeadingIds, type MarkdownOutlineItem } from '../utils/markdownOutline';
import './FilePreviewPage.css';

const markdownExtensions = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mkdn', '.mdx']);
const htmlExtensions = new Set(['.html', '.htm']);
const externalUrlPattern = /^(?:https?:|mailto:|tel:|data:)/i;
const externalResourceUrlPattern = /^(?:https?:|data:|blob:)/i;
const markdownSanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    p: [...(defaultSchema.attributes?.p || []), ['align', 'center', 'left', 'right']],
  },
};
function extensionFromPath(path: string): string {
  const name = fileNameFromPath(path);
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function isMarkdownPath(path: string): boolean {
  return markdownExtensions.has(extensionFromPath(path));
}

function isHtmlPath(path: string): boolean {
  return htmlExtensions.has(extensionFromPath(path));
}

function parseLineNumber(value: string | null): number | undefined {
  const line = Number(value);
  return Number.isSafeInteger(line) && line > 0 ? line : undefined;
}

function filePreviewLines() {
  const params = new URLSearchParams(window.location.search);
  return { line: parseLineNumber(params.get('line')), endLine: parseLineNumber(params.get('endLine')) };
}

function defaultSourceView(path: string, line?: number): boolean {
  if (isImageFile(path)) return line !== undefined && extensionFromPath(path) === '.svg';
  return line !== undefined || (!isMarkdownPath(path) && !isHtmlPath(path));
}

function decodeLocalTarget(target: string): string {
  return decodePathTarget(target.split(/[?#]/, 1)[0]);
}

function normalizeLocalPath(baseFilePath: string, target: string): string {
  const decodedTarget = decodeLocalTarget(target);
  if (decodedTarget.startsWith('/')) return decodedTarget;

  const baseParts = baseFilePath.split('/').slice(0, -1);
  for (const part of decodedTarget.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (baseParts.length > 1) baseParts.pop();
      continue;
    }
    baseParts.push(part);
  }
  return baseParts.join('/') || '/';
}

function normalizeAbsoluteFilePath(path: string): string {
  if (!path.startsWith('/')) return '';
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return '/' + parts.join('/');
}

function buildReturnUrl(): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('view');
  url.searchParams.delete('path');
  url.searchParams.delete('fileShareToken');
  url.searchParams.delete('line');
  url.searchParams.delete('endLine');
  return url.toString();
}

function buildFileShareUrl(fileShareToken: string): string {
  const url = new URL(window.location.href);
  const params = new URLSearchParams({ view: 'file-preview', fileShareToken });
  const { line, endLine } = filePreviewLines();
  if (line !== undefined) {
    params.set('line', String(line));
    if (endLine !== undefined) params.set('endLine', String(endLine));
  }
  url.search = params.toString();
  return url.toString();
}

function buildSharedFileServeUrl(fileShareToken: string, asset?: string): string {
  const params = new URLSearchParams({ fileShareToken });
  if (asset) params.set('asset', asset);
  return `/api/v1/public/file-preview/serve-file?${params}`;
}

function filePreviewTarget() {
  const params = new URLSearchParams(window.location.search);
  const fileShareToken = params.get('fileShareToken') || '';
  return { fileShareToken, requestedPath: fileShareToken ? '' : params.get('path')?.trim() || '' };
}

async function readPreviewContext<T>(endpoint: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(endpoint, { signal });
  const rawBody = await response.text();
  if (!response.ok) {
    const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    throw new Error(`GET ${endpoint} returned HTTP ${status}${rawBody ? `\n${rawBody}` : ''}`);
  }
  try {
    return JSON.parse(rawBody);
  } catch (reason) {
    throw new Error(`GET ${endpoint} returned invalid JSON\n${rawBody}`, { cause: reason });
  }
}

type PreviewContent = FileContent & { name?: string };

async function readSharedPreviewFile(fileShareToken: string, signal: AbortSignal): Promise<PreviewContent> {
  const endpoint = `/api/v1/public/file-preview/read-file?fileShareToken=${encodeURIComponent(fileShareToken)}`;
  const data = await readPreviewContext<Partial<PreviewContent> & { code?: number }>(endpoint, signal);
  if (data.code !== 0) {
    throw new Error(`GET ${endpoint} returned code ${String(data.code)}\n${JSON.stringify(data)}`);
  }
  return {
    name: data.name ?? '',
    content: data.content ?? '',
    size: data.size ?? 0,
    truncated: !!data.truncated,
    binary: !!data.binary,
  };
}

function PreviewIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6.75 2.75h7.1L18.75 7.7v13.55H6.75z" />
      <path d="M13.75 2.75v5h5" />
      <path d="M9.5 12h6M9.5 15.5h6" />
    </svg>
  );
}

function nodeText(node: ReactNode): string {
  return Children.toArray(node).map((child) => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (isValidElement<{ children?: ReactNode }>(child)) return nodeText(child.props.children);
    return '';
  }).join('');
}

const headingScrollKeys = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' ']);

function headingAlignmentDelta(stage: HTMLElement, heading: HTMLElement): number {
  const margin = Number.parseFloat(getComputedStyle(heading).scrollMarginTop) || 0;
  return heading.getBoundingClientRect().top - stage.getBoundingClientRect().top - margin;
}

// Images and diagrams above a heading often have no height until their bytes
// arrive. A one-shot smooth scroll records the destination before that growth
// and then stops, leaving the viewport a few sections short of the heading.
function layoutPendingAbove(article: HTMLElement, heading: HTMLElement): boolean {
  const limit = heading.getBoundingClientRect().top + 4;
  const pending = article.querySelectorAll<HTMLElement>('img, .file-preview-image-loading, .mermaid-diagram.is-loading');
  for (const node of pending) {
    if (node.getBoundingClientRect().top > limit) continue;
    if (node instanceof HTMLImageElement && node.complete) continue;
    return true;
  }
  return false;
}

function scrollStageToHeading(
  stage: HTMLElement,
  article: HTMLElement,
  headingId: string,
  behavior: ScrollBehavior,
): () => void {
  const findHeading = () => article.querySelector<HTMLElement>(`#${CSS.escape(headingId)}`);
  const initial = findHeading();
  if (!initial) return () => {};

  const deadline = performance.now() + 8000;
  const previousAnchor = stage.style.overflowAnchor;
  let stopped = false;
  let raf = 0;
  let settleTimer = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (raf) window.cancelAnimationFrame(raf);
    window.clearTimeout(settleTimer);
    observer.disconnect();
    article.removeEventListener('load', wake, true);
    article.removeEventListener('error', wake, true);
    stage.removeEventListener('wheel', onUser);
    stage.removeEventListener('touchmove', onUser);
    stage.removeEventListener('pointerdown', onUser);
    window.removeEventListener('keydown', onKey);
    stage.style.overflowAnchor = previousAnchor;
  };

  const wake = () => {
    if (stopped || raf !== 0) return;
    window.clearTimeout(settleTimer);
    settleTimer = 0;
    raf = window.requestAnimationFrame(tick);
  };

  const onUser = () => stop();
  const onKey = (event: KeyboardEvent) => {
    if (headingScrollKeys.has(event.key)) stop();
  };

  const observer = new ResizeObserver(wake);
  stage.style.overflowAnchor = 'none';
  observer.observe(article);
  article.addEventListener('load', wake, true);
  article.addEventListener('error', wake, true);
  stage.addEventListener('wheel', onUser, { passive: true });
  stage.addEventListener('touchmove', onUser, { passive: true });
  stage.addEventListener('pointerdown', onUser);
  window.addEventListener('keydown', onKey);

  const tick = () => {
    raf = 0;
    if (stopped) return;
    const heading = findHeading();
    if (!heading) {
      stop();
      return;
    }

    const delta = headingAlignmentDelta(stage, heading);
    const pending = layoutPendingAbove(article, heading);
    const timedOut = performance.now() > deadline;

    if (Math.abs(delta) > 2) {
      const distance = Math.abs(delta);
      // Keep chasing the heading's live position. A fixed ease toward the
      // distance measured at click time ends early once diagrams above it load.
      const cap = behavior === 'smooth' ? Math.max(distance * 0.2, 72) : distance;
      const before = stage.scrollTop;
      stage.scrollTop += Math.sign(delta) * Math.min(distance, cap);
      if (stage.scrollTop !== before) {
        raf = window.requestAnimationFrame(tick);
        return;
      }
      if (!pending || timedOut) {
        stop();
        return;
      }
    }

    if ((pending && !timedOut) || Math.abs(delta) > 2) {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(wake, 120);
      return;
    }

    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = 0;
      if (stopped) return;
      const node = findHeading();
      if (!node) {
        stop();
        return;
      }
      const stillOff = Math.abs(headingAlignmentDelta(stage, node)) > 2;
      const stillPending = layoutPendingAbove(article, node) && performance.now() <= deadline;
      if (stillOff || stillPending) {
        wake();
        return;
      }
      stop();
    }, 200);
  };

  raf = window.requestAnimationFrame(tick);
  return stop;
}

function HtmlPreviewDocument({ content, title }: { content: string; title: string }) {
  return (
    <iframe
      className="file-preview-html-frame"
      title={`${title} HTML 预览`}
      srcDoc={content}
      sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
      referrerPolicy="no-referrer"
    />
  );
}

function MarkdownPre({ children }: { children?: ReactNode }) {
  const child = Children.toArray(children)[0];
  if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
    const className = child.props.className || '';
    if (/\blanguage-mermaid\b/i.test(className)) {
      return <MermaidDiagram source={nodeText(child.props.children).replace(/\n$/, '')} />;
    }
  }
  return <pre>{children}</pre>;
}

function MarkdownPreviewImage({ basePath, src, alt, fileShareToken }: { basePath: string; src: string; alt: string; fileShareToken: string }) {
  const external = externalResourceUrlPattern.test(src);
  const [blobUrl, setBlobUrl] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setBlobUrl('');
    setFailed(false);
    if (!src || external) return;

    const controller = new AbortController();
    let objectUrl = '';
    const serveUrl = fileShareToken
      ? buildSharedFileServeUrl(fileShareToken, decodeLocalTarget(src))
      : buildServeFileUrl(normalizeLocalPath(basePath, src));
    void fetch(serveUrl, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const detail = await response.text();
          throw new Error(`GET ${serveUrl} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${detail ? `\n${detail}` : ''}`);
        }
        return response.blob();
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === 'AbortError') return;
        console.error('[FilePreview] failed to load image', reason);
        setFailed(true);
      });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [basePath, external, fileShareToken, src]);

  if (!src) return null;
  if (failed) return <span className="file-preview-image-error">图片加载失败：{alt || (fileShareToken && !external ? fileNameFromPath(src) : src)}</span>;
  if (!external && !blobUrl) return <span className="file-preview-image-loading">正在加载图片…</span>;

  return (
    <img
      src={external ? src : blobUrl}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function FilePreviewImage({ name, src }: { name: string; src: string }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [detail, setDetail] = useState('');

  useEffect(() => {
    if (status !== 'failed') return;
    const controller = new AbortController();
    // The image's error event has no HTTP details. Fetch them on failure.
    void fetch(src, { signal: controller.signal, referrerPolicy: 'no-referrer' })
      .then(async (response) => {
        const httpStatus = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
        const body = response.ok ? response.headers.get('Content-Type') : await response.text();
        if (response.ok) await response.body?.cancel();
        return `GET ${src} returned HTTP ${httpStatus}${body ? `\n${body}` : ''}`;
      })
      .catch((error: unknown) => `GET ${src}\n${error instanceof Error ? error.stack || error.message : String(error)}`)
      .then((message) => { if (!controller.signal.aborted) setDetail(message); });
    return () => controller.abort();
  }, [src, status]);

  if (status === 'failed') {
    return (
      <div className="file-preview-error" role="alert">
        <span>{t('filePreview.imageLoadFailed')}</span>
        <h1>{name}</h1>
        {detail && <pre>{detail}</pre>}
      </div>
    );
  }

  return (
    <div className="file-preview-image">
      {status === 'loading' && <span className="file-preview-image-loading" role="status">{t('filePreview.imageLoading')}</span>}
      <img
        src={src}
        alt={name}
        hidden={status !== 'loaded'}
        referrerPolicy="no-referrer"
        onLoad={() => setStatus('loaded')}
        onError={() => setStatus('failed')}
      />
    </div>
  );
}

export function FilePreviewPage() {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const [{ jobId, agentId, jobShareToken }] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      jobId: params.get('jobId')?.trim() || '',
      agentId: params.get('agentId')?.trim() || '',
      jobShareToken: params.get('shareToken') || '',
    };
  });
  const [{ requestedPath, fileShareToken }, setTarget] = useState(filePreviewTarget);
  const [resolvedPath, setResolvedPath] = useState('');
  const canReadFiles = principal?.permissions.includes('file.read') ?? false;
  const isPublic = !!fileShareToken && !canReadFiles;
  const path = fileShareToken ? (canReadFiles ? resolvedPath : '') : requestedPath;
  const displayPath = canReadFiles ? path : '';
  const [data, setData] = useState<PreviewContent | null>(null);
  const name = isPublic ? data?.name || '' : path ? fileNameFromPath(path) : '';
  const fileLabel = name || t(fileShareToken ? 'filePreview.preview' : 'filePreview.noFile');
  const isSharedLink = isPublic || !!jobShareToken;
  const canBrowseFiles = !isSharedLink && canReadFiles
    && (principal?.permissions.includes(jobId ? 'job.read' : 'agent.read') ?? false);
  const canShareFiles = canReadFiles && (principal?.permissions.includes('file.share') ?? false);
  const canWriteFiles = canReadFiles && (principal?.permissions.includes('file.write') ?? false);
  const markdown = isMarkdownPath(name);
  const html = isHtmlPath(name);
  const image = isImageFile(name);
  const svg = extensionFromPath(name) === '.svg';
  const pdf = isPdfFile(name);
  const renderedDocument = markdown || html || svg;
  const { line, endLine } = filePreviewLines();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(!!(requestedPath || fileShareToken));
  const [showSource, setShowSource] = useState(() => defaultSourceView(requestedPath, line));
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState(false);
  const savingRef = useRef(false);
  const [wrapText, setWrapText] = useState(true);
  const [copied, setCopied] = useState(false);
  const [pathCopied, setPathCopied] = useState(false);
  const [shareToken, setShareToken] = useState('');
  const [shareLoading, setShareLoading] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false);
  const [browserFallbackPath, setBrowserFallbackPath] = useState('');
  const browserFilePath = normalizeAbsoluteFilePath(path);
  const browserRootPath = browserFilePath
    ? browserFilePath.slice(0, browserFilePath.lastIndexOf('/')) || '/'
    : browserFallbackPath;
  const [browserLoading, setBrowserLoading] = useState(false);
  const [browserError, setBrowserError] = useState('');
  const [markdownOutline, setMarkdownOutline] = useState<MarkdownOutlineItem[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState('');
  const stageRef = useRef<HTMLElement>(null);
  const markdownArticleRef = useRef<HTMLElement>(null);
  const cancelHeadingScrollRef = useRef<(() => void) | null>(null);
  const dirty = editing && draft !== data?.content;
  const previewContent = editing ? draft : data?.content ?? '';
  const hasSource = !!data && !data.binary && !data.truncated && !pdf && (!image || svg);
  const canEdit = canWriteFiles && hasSource && !loading && !error && data.size <= maxEditableFileSize;

  useEffect(() => {
    if (!canBrowseFiles || !fileBrowserOpen || browserRootPath || (fileShareToken && loading)) return;
    const controller = new AbortController();
    setBrowserLoading(true);
    setBrowserError('');
    const loadWorkingDirectory = async () => {
      if (jobId && principal?.permissions.includes('job.read')) {
        const job = await readPreviewContext<{ workdir?: string }>(`/api/v1/job/${encodeURIComponent(jobId)}`, controller.signal);
        if (!job.workdir?.trim()) throw new Error(t('filePreview.jobDirectoryMissing', { id: jobId }));
        if (!controller.signal.aborted) setBrowserFallbackPath(job.workdir);
        return;
      }
      const { agents } = await readPreviewContext<{ agents: AgentSummary[] }>('/api/v1/agent/list', controller.signal);
      const id = agentId || getLastUsedAgentId();
      const selected = agents.find(item => item.id === id);
      if (agentId && !selected) throw new Error(t('filePreview.agentDirectoryMissing', { id: agentId }));
      const agent = selected || findMainAgent(agents);
      if (!agent) throw new Error(t('settings.agent.selectMain'));
      if (!agent.workdir?.trim()) throw new Error(t('filePreview.agentDirectoryMissing', { id: agent.id }));
      if (!controller.signal.aborted) setBrowserFallbackPath(agent.workdir);
    };
    void loadWorkingDirectory().catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      setBrowserError(reason instanceof Error ? reason.stack || reason.message : String(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setBrowserLoading(false);
    });
    return () => controller.abort();
  }, [canBrowseFiles, fileBrowserOpen, browserRootPath, fileShareToken, loading, agentId, jobId, principal, t]);

  const handleFileSelect = useCallback((target: ReturnType<typeof filePreviewTarget>, updateHistory = true): boolean => {
    if (target.requestedPath === requestedPath && target.fileShareToken === fileShareToken) return true;
    if (savingRef.current || shareLoading || (dirty && !window.confirm(t('filePreview.discardChanges')))) return false;
    if (updateHistory) window.history.pushState(window.history.state, '', buildFilePreviewUrl(target.requestedPath));
    setTarget(target);
    setResolvedPath('');
    setData(null);
    setLoading(!!(target.requestedPath || target.fileShareToken));
    setError('');
    setShowSource(defaultSourceView(target.requestedPath, filePreviewLines().line));
    setEditing(false);
    setDraft('');
    setSaveError('');
    setSaved(false);
    setCopied(false);
    setPathCopied(false);
    setShareToken('');
    setShareCopied(false);
    setMarkdownOutline([]);
    setActiveHeadingId('');
    cancelHeadingScrollRef.current?.();
    cancelHeadingScrollRef.current = null;
    stageRef.current?.scrollTo({ top: 0, left: 0 });
    return true;
  }, [requestedPath, fileShareToken, shareLoading, dirty, t]);

  useEffect(() => {
    if (isSharedLink) return;
    const handlePopState = () => {
      if (!handleFileSelect(filePreviewTarget(), false)) {
        const currentUrl = fileShareToken ? buildFileShareUrl(fileShareToken) : buildFilePreviewUrl(path);
        window.history.pushState(window.history.state, '', currentUrl);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [handleFileSelect, isSharedLink, path, fileShareToken]);

  useEffect(() => {
    if (!dirty && !saving) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [dirty, saving]);

  const handleEdit = useCallback(() => {
    if (!canEdit || !data) return;
    setDraft(data.content);
    setSaveError('');
    setSaved(false);
    setShowSource(true);
    setEditing(true);
  }, [canEdit, data]);

  const handleCancelEdit = useCallback(() => {
    if (savingRef.current || (dirty && !window.confirm(t('filePreview.discardChanges')))) return;
    setEditing(false);
    setSaveError('');
  }, [dirty, t]);

  const handleSave = useCallback(async () => {
    if (!canEdit || !editing || !dirty || savingRef.current || !data) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError('');
    setSaved(false);
    try {
      await writeFile(path, draft, jobId);
      // Commit the successful write before refreshing, so a read failure cannot
      // leave the user believing their changes were not saved.
      setData({ content: draft, size: new TextEncoder().encode(draft).length, binary: false, truncated: false });
      setEditing(false);
      setSaved(true);
      try {
        const latest = await readFile(path, jobId, { preview: true });
        setData(latest);
      } catch (reason: unknown) {
        const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
        setSaveError(`${t('filePreview.refreshFailed')}\n${detail}`);
      }
    } catch (reason: unknown) {
      const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
      setSaveError(`${t('filePreview.saveFailed')}\n${detail}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [canEdit, editing, dirty, data, path, draft, jobId, t]);

  useEffect(() => {
    if (!editing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [editing, handleSave]);

  useEffect(() => {
    if (!canShareFiles || !path) return;
    const controller = new AbortController();
    void fetch(`/api/v1/file-share/get?path=${encodeURIComponent(path)}`, { signal: controller.signal })
      .then(async (res) => {
        const data = await res.json() as { shared?: boolean; token?: string };
        if (!res.ok || controller.signal.aborted) return;
        setShareToken(data.shared ? data.token || '' : '');
      })
      .catch(() => {});
    return () => controller.abort();
  }, [canShareFiles, path]);

  useEffect(() => {
    document.title = name ? `${name} · 文件预览` : '文件预览';
  }, [name]);

  useEffect(() => {
    if (!requestedPath && !fileShareToken) {
      setError('缺少文件路径。URL 参数 path 是必填项。');
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError('');
    const loadFile = async () => {
      if (isPublic) {
        const result = await readSharedPreviewFile(fileShareToken, signal);
        if (signal.aborted) return;
        setShowSource(defaultSourceView(result.name || '', filePreviewLines().line));
        setData(result);
        return;
      }

      let filePath = requestedPath;
      if (fileShareToken) {
        const endpoint = `/api/v1/file-share/resolve?fileShareToken=${encodeURIComponent(fileShareToken)}`;
        const resolved = await readPreviewContext<{ path: string }>(endpoint, signal);
        if (signal.aborted) return;
        filePath = resolved.path;
        setResolvedPath(filePath);
        setShowSource(defaultSourceView(filePath, filePreviewLines().line));
      }
      const result = await readFile(filePath, jobId, { preview: true, signal });
      if (!signal.aborted) setData(result);
    };
    void loadFile()
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        setData(null);
        setError(reason instanceof Error ? reason.stack || reason.message : String(reason));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [jobId, requestedPath, fileShareToken, isPublic]);

  useEffect(() => {
    if (!markdown || showSource || !hasSource) {
      setMarkdownOutline([]);
      setActiveHeadingId('');
      return;
    }

    const article = markdownArticleRef.current;
    const stage = stageRef.current;
    if (!article || !stage) return;

    const outline = assignMarkdownHeadingIds(article);
    const headings = Array.from(article.querySelectorAll<HTMLHeadingElement>('h1, h2, h3, h4, h5, h6'))
      .filter((heading) => outline.some((item) => item.id === heading.id));
    setMarkdownOutline(outline);

    if (outline.length === 0) {
      setActiveHeadingId('');
      return;
    }

    let animationFrame = 0;
    const updateActiveHeading = () => {
      animationFrame = 0;
      const stageTop = stage.getBoundingClientRect().top;
      const activationLine = stageTop + 36;
      const isAtBottom = stage.scrollHeight - stage.scrollTop - stage.clientHeight < 2;
      let activeId = outline[0].id;

      if (isAtBottom) {
        activeId = outline[outline.length - 1].id;
      } else {
        for (const heading of headings) {
          if (heading.getBoundingClientRect().top > activationLine) break;
          activeId = heading.id;
        }
      }
      setActiveHeadingId((current) => current === activeId ? current : activeId);
    };
    const scheduleActiveHeadingUpdate = () => {
      if (animationFrame === 0) animationFrame = window.requestAnimationFrame(updateActiveHeading);
    };

    stage.addEventListener('scroll', scheduleActiveHeadingUpdate, { passive: true });
    window.addEventListener('resize', scheduleActiveHeadingUpdate);
    scheduleActiveHeadingUpdate();

    const rawHash = window.location.hash.slice(1);
    let hash = rawHash;
    try {
      hash = decodeURIComponent(rawHash);
    } catch {
      // Keep a malformed hash literal instead of letting it break the preview.
    }
    const hashTarget = headings.find((heading) => heading.id === hash);
    if (hashTarget) {
      cancelHeadingScrollRef.current?.();
      cancelHeadingScrollRef.current = scrollStageToHeading(stage, article, hashTarget.id, 'auto');
    }

    return () => {
      stage.removeEventListener('scroll', scheduleActiveHeadingUpdate);
      window.removeEventListener('resize', scheduleActiveHeadingUpdate);
      if (animationFrame !== 0) window.cancelAnimationFrame(animationFrame);
      cancelHeadingScrollRef.current?.();
      cancelHeadingScrollRef.current = null;
    };
  }, [hasSource, markdown, showSource, previewContent]);

  const sourceLines = useMemo(() => hasSource ? data.content.split('\n') : [], [data, hasSource]);
  const lineCount = sourceLines.length;
  const sourceLanguage = detectLanguage(name);
  const typeLabel = sourceLanguage
    ? getLanguageLabel(name)
    : (extensionFromPath(name).slice(1).toUpperCase() || 'Text');

  const handleCopy = useCallback(() => {
    if (!data) return;
    void copyToClipboard(editing ? draft : data.content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.stack || reason.message : String(reason));
    });
  }, [data, draft, editing]);

  const handleCopyPath = useCallback(() => {
    if (!displayPath) return;
    void copyToClipboard(displayPath).then(() => {
      setPathCopied(true);
      window.setTimeout(() => setPathCopied(false), 1800);
    }).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.stack || reason.message : String(reason));
    });
  }, [displayPath]);

  const handleShare = useCallback(async () => {
    if (!path || !canShareFiles) return;
    setShareLoading(true);
    try {
      const res = await fetch('/api/v1/file-share/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const token = data.token;
      setShareToken(token);
      await copyToClipboard(buildFileShareUrl(token));
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 2000);
    } catch (err) {
      console.error('Failed to share file:', err);
    } finally {
      setShareLoading(false);
    }
  }, [path, canShareFiles]);

  const handleCopyShareLink = useCallback(async () => {
    if (!shareToken) return;
    await copyToClipboard(buildFileShareUrl(shareToken));
    setShareCopied(true);
    setTimeout(() => setShareCopied(false), 2000);
  }, [shareToken]);

  const handleUnshare = useCallback(async () => {
    if (!shareToken || shareLoading) return;
    setShareLoading(true);
    try {
      const res = await fetch('/api/v1/file-share/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: shareToken }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setShareToken('');
      if (fileShareToken === shareToken) {
        const url = new URL(window.location.href);
        url.searchParams.delete('fileShareToken');
        url.searchParams.set('path', path);
        window.history.replaceState(window.history.state, '', url);
        setTarget({ requestedPath: path, fileShareToken: '' });
        setResolvedPath('');
      }
    } catch (err) {
      console.error('Failed to unshare file:', err);
    } finally {
      setShareLoading(false);
    }
  }, [fileShareToken, path, shareToken, shareLoading]);

  const handleOutlineSelect = useCallback((id: string) => {
    const article = markdownArticleRef.current;
    if (!article) return;
    const heading = Array.from(article.querySelectorAll<HTMLHeadingElement>('h1, h2, h3, h4, h5, h6'))
      .find((candidate) => candidate.id === id);
    if (!heading) return;

    const stage = stageRef.current;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (stage) {
      cancelHeadingScrollRef.current?.();
      cancelHeadingScrollRef.current = scrollStageToHeading(stage, article, id, reduceMotion ? 'auto' : 'smooth');
    }
    setActiveHeadingId(id);
    const url = new URL(window.location.href);
    url.hash = id;
    window.history.replaceState(window.history.state, '', url);
  }, []);

  const markdownComponents = useMemo<Components>(() => ({
    a: ({ href, children }) => {
      const target = href || '';
      if (!target || target.startsWith('#')) return <a href={target}>{children}</a>;
      if (externalUrlPattern.test(target)) {
        return <a href={target} target="_blank" rel="noopener noreferrer">{children}</a>;
      }
      if (isPublic) return <>{children}</>;
      const localPath = normalizeLocalPath(path, target);
      return <a href={buildFilePreviewUrl(localPath)} target="_blank" rel="noopener noreferrer">{children}</a>;
    },
    img: ({ src, alt }) => {
      const target = typeof src === 'string' ? src : '';
      return <MarkdownPreviewImage basePath={path} src={target} alt={alt || ''} fileShareToken={isPublic ? fileShareToken : ''} />;
    },
    table: ({ children }) => <div className="file-preview-table-wrap"><table>{children}</table></div>,
    code: ({ className, children }) => <code className={className}>{children}</code>,
    pre: ({ children }) => <MarkdownPre>{children}</MarkdownPre>,
  }), [path, fileShareToken, isPublic]);

  const serveUrl = isPublic ? buildSharedFileServeUrl(fileShareToken) : buildServeFileUrl(path);

  return (
    <div className="file-preview-page">
      <header className="file-preview-toolbar">
        <div className="file-preview-identity">
          <button
            type="button"
            className={`file-preview-icon${fileBrowserOpen ? ' active' : ''}`}
            title={t(isSharedLink ? 'filePreview.browseDisabledOnShare' : 'filePreview.browseDirectory')}
            aria-label={t('filePreview.browseDirectory')}
            aria-expanded={fileBrowserOpen}
            aria-controls="file-preview-browser"
            disabled={!canBrowseFiles}
            onClick={() => setFileBrowserOpen((open) => !open)}
          >
            <PreviewIcon />
          </button>
          <div className="file-preview-title-group">
            <strong aria-describedby={displayPath ? 'file-preview-path-tooltip' : undefined}>{fileLabel}</strong>
            {displayPath && (
              <>
                <span className="file-preview-path" aria-describedby="file-preview-path-tooltip">{displayPath}</span>
                <span id="file-preview-path-tooltip" className="file-preview-path-tooltip" role="tooltip">{displayPath}</span>
              </>
            )}
          </div>
          <span className="file-preview-type">{typeLabel}</span>
          {data && <span className="file-preview-meta">{formatFileSize(data.size)}{hasSource && (!image || showSource) && ` · ${t('filePreview.lines', { count: lineCount })}`}</span>}
        </div>

        <div className="file-preview-actions">
          {renderedDocument && hasSource && (
            <div className="file-preview-segmented" role="group" aria-label={t('filePreview.viewMode')}>
              <button type="button" className={!showSource ? 'active' : ''} aria-pressed={!showSource} disabled={saving} onClick={() => setShowSource(false)}>{t(markdown ? 'filePreview.reading' : 'filePreview.preview')}</button>
              <button type="button" className={showSource ? 'active' : ''} aria-pressed={showSource} disabled={saving} onClick={() => setShowSource(true)}>{t('filePreview.source')}</button>
            </div>
          )}
          {canEdit && showSource && !editing && (
            <button type="button" className="file-preview-button" onClick={handleEdit} disabled={saving}>
              {t('filePreview.edit')}
            </button>
          )}
          {editing && (
            <>
              <span className="file-preview-edit-status" role="status">{t(dirty ? 'filePreview.unsaved' : 'filePreview.editing')}</span>
              <button type="button" className="file-preview-button active" onClick={() => void handleSave()} disabled={!dirty || saving}>
                {t(saving ? 'filePreview.saving' : 'filePreview.save')}
              </button>
              <button type="button" className="file-preview-button" onClick={handleCancelEdit} disabled={saving}>
                {t('filePreview.cancel')}
              </button>
            </>
          )}
          {saved && !saveError && <span className="file-preview-edit-status" role="status">{t('filePreview.saved')}</span>}
          {hasSource && showSource && (
            <button type="button" className={`file-preview-button ${wrapText ? 'active' : ''}`} onClick={() => setWrapText((value) => !value)}>
              {t('filePreview.wrapText')}
            </button>
          )}
          {hasSource && !isSharedLink && (!image || showSource) && (
            <button type="button" className="file-preview-button" onClick={handleCopy}>
              {t(copied ? 'filePreview.copied' : 'filePreview.copyContent')}
            </button>
          )}
          {data && displayPath && !isSharedLink && (
            <button type="button" className="file-preview-button" onClick={handleCopyPath}>
              {t(pathCopied ? 'filePreview.copied' : 'filePreview.copyPath')}
            </button>
          )}
          {data && displayPath && !isSharedLink && (
            <a
              className="file-preview-button"
              href={`${serveUrl}&download=1`}
              download={name}
            >
              {t('filePreview.download')}
            </a>
          )}
          {canShareFiles && data && !shareToken && (
            <button type="button" className="file-preview-button" onClick={handleShare} disabled={shareLoading}>
              {t(shareLoading ? 'filePreview.sharing' : 'filePreview.share')}
            </button>
          )}
          {canShareFiles && shareToken && (
            <>
              <button type="button" className="file-preview-button" onClick={handleCopyShareLink}>
                {t(shareCopied ? 'filePreview.copied' : 'filePreview.copyShareLink')}
              </button>
              <button type="button" className="file-preview-button" onClick={handleUnshare} disabled={shareLoading}>
                {t('filePreview.stopSharing')}
              </button>
            </>
          )}
          {!isPublic && (
            <a className="file-preview-button file-preview-return" href={buildReturnUrl()}>{t('filePreview.returnToQuartet')}</a>
          )}
        </div>
      </header>

      {saveError && <pre className="file-preview-save-error" role="alert">{saveError}</pre>}
      {browserLoading && fileBrowserOpen && !browserRootPath && <div className="file-preview-notice" role="status">{t('filePreview.loadingDirectory')}</div>}
      {browserError && fileBrowserOpen && !browserRootPath && <pre className="file-preview-save-error" role="alert">{browserError}</pre>}
      {canBrowseFiles && fileBrowserOpen && browserRootPath && (
        <div id="file-preview-browser">
          <FileBrowser
            rootPath={browserRootPath}
            jobId={jobId}
            selectedPath={browserFilePath}
            onFileSelect={(nextPath) => {
              if (nextPath === browserFilePath || handleFileSelect({ requestedPath: nextPath, fileShareToken: '' })) setFileBrowserOpen(false);
            }}
            onClose={() => setFileBrowserOpen(false)}
          />
        </div>
      )}

      {data?.truncated && !pdf && (!image || showSource) && (
        <div className="file-preview-notice" role="status">
          {data.content}
        </div>
      )}

      <main ref={stageRef} className={`file-preview-stage ${pdf ? 'pdf-mode' : showSource ? 'source-mode' : html ? 'html-mode' : 'reading-mode'}`}>
        {loading && (
          <div className="file-preview-state" role="status">
            <span className="file-preview-spinner" />
            <strong>{t('filePreview.loadingFile')}</strong>
            {displayPath && <span>{displayPath}</span>}
          </div>
        )}

        {!loading && error && (
          <div className="file-preview-error" role="alert">
            <span>{t('filePreview.loadFailed')}</span>
            <h1>{fileLabel}</h1>
            <pre>{error}</pre>
          </div>
        )}

        {!loading && data && pdf && (
          data.size > maxEmbeddedFileSize ? (
            <div className="file-preview-state" role="status">
              <strong>{t('filePreview.pdfTooLarge')}</strong>
              {!isSharedLink && <span>{t('filePreview.pdfTooLargeHint')}</span>}
            </div>
          ) : (
            <iframe
              className="file-preview-pdf-frame"
              title={t('filePreview.pdfFrameTitle', { name })}
              src={serveUrl}
              referrerPolicy={isPublic ? 'no-referrer' : undefined}
            />
          )
        )}

        {!loading && data && image && !showSource && (
          data.size > maxEmbeddedFileSize ? (
            <div className="file-preview-state" role="status">
              <strong>{t('filePreview.imageTooLarge')}</strong>
              {!isSharedLink && <span>{t('filePreview.pdfTooLargeHint')}</span>}
            </div>
          ) : <FilePreviewImage key={serveUrl} name={name} src={serveUrl} />
        )}

        {!loading && data?.binary && !pdf && !image && (
          <div className="file-preview-state" role="status">
            <strong>{t('filePreview.binaryFile')}</strong>
            <span>{t('filePreview.supportedFormats')}</span>
          </div>
        )}

        {!loading && hasSource && !showSource && markdown && (
          <div className={`file-preview-reading-layout${markdownOutline.length > 0 ? ' has-outline' : ''}`}>
            {markdownOutline.length > 0 && (
              <aside className="file-preview-outline" aria-label={t('filePreview.outline')}>
                <div className="file-preview-outline-title">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
                  </svg>
                  <span>{t('filePreview.outline')}</span>
                </div>
                <nav className="file-preview-outline-nav">
                  <ol>
                    {markdownOutline.map((item) => (
                      <li key={item.id} className={`file-preview-outline-item depth-${item.depth}`}>
                        <button
                          type="button"
                          className={activeHeadingId === item.id ? 'active' : ''}
                          aria-current={activeHeadingId === item.id ? 'location' : undefined}
                          onClick={() => handleOutlineSelect(item.id)}
                        >
                          {item.label}
                        </button>
                      </li>
                    ))}
                  </ol>
                </nav>
              </aside>
            )}
            <article ref={markdownArticleRef} className="file-preview-document">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[rehypeRaw, [rehypeSanitize, markdownSanitizeSchema]]}
                components={markdownComponents}
              >
                {previewContent}
              </ReactMarkdown>
            </article>
          </div>
        )}

        {!loading && hasSource && !showSource && html && (
          <HtmlPreviewDocument content={previewContent} title={name} />
        )}

        {!loading && hasSource && (showSource || editing) && (
          <section className="file-preview-source" aria-label={t('filePreview.source')} hidden={!showSource}>
            {editing ? (
              <textarea
                className="file-preview-editor"
                aria-label={t('filePreview.editor')}
                value={draft}
                onChange={(event) => {
                  // Browsers normalize textarea newlines to LF. Preserve files
                  // that consistently use CRLF when editing their source.
                  const value = event.target.value;
                  const crlf = data.content.includes('\r\n') && !/(?<!\r)\n/.test(data.content);
                  setDraft(crlf ? value.replace(/\r?\n/g, '\r\n') : value);
                  setSaved(false);
                }}
                readOnly={saving}
                wrap={wrapText ? 'soft' : 'off'}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoFocus
              />
            ) : <SourceCode
              lines={sourceLines}
              path={name}
              classPrefix="file-preview-source"
              scrollClassName="file-preview-source-scroll"
              wrapText={wrapText}
              line={line}
              endLine={endLine}
            />}
          </section>
        )}
      </main>
    </div>
  );
}
