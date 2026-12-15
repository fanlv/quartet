import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import './FileBrowser.css';
import { useIsMobile } from '../hooks/useIsMobile';
import { useFileViewer } from '../hooks/useFileViewer';
import { copyToClipboard } from '../utils/clipboard';
import { downloadAgentFile, formatFileSize } from '../utils/file';
import { isImeComposing } from '../utils/keyboard';
import { showToast } from '../utils/toast';
import { FileViewer } from './FileViewer/FileViewer';
import { PanelDialog } from './PanelDialog';

interface FileEntry {
  name: string;
  size: number;
  modTime: string;
}

interface DirNode {
  name: string;
  path: string;
  parent?: string;
  dirs: DirNode[];
  files: FileEntry[];
  loaded: boolean;
  expanded: boolean;
}

interface DirContents {
  dirs: string[];
  files: FileEntry[];
  current: string;
  parent?: string;
}

function directoryNode(path: string, contents?: DirContents): DirNode {
  return {
    name: path.split('/').filter(Boolean).pop() || '/',
    path,
    parent: contents?.parent,
    dirs: (contents?.dirs || []).map((name) => directoryNode(path === '/' ? '/' + name : path + '/' + name)),
    files: contents?.files || [],
    loaded: !!contents,
    expanded: !!contents,
  };
}

function DirectoryChevron({ expanded }: { expanded: boolean }) {
  return (
    <svg className={`fb-arrow ${expanded ? 'expanded' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M9 18l6-6-6-6" />
    </svg>
  );
}

// Deep-update a node in the tree by path, returning a new root (immutable
// update). Module-scoped so the recursive self-reference is statically
// resolvable and React hook deps don't churn on every render.
function updateNode(root: DirNode, targetPath: string, updater: (n: DirNode) => DirNode): DirNode {
  if (root.path === targetPath) return updater(root);
  return {
    ...root,
    dirs: root.dirs.map((d) =>
      targetPath.startsWith(d.path + '/') || targetPath === d.path
        ? updateNode(d, targetPath, updater)
        : d
    ),
  };
}

interface FileBrowserProps {
  rootPath: string;
  directoryStorageKey?: string;
  jobId?: string;
  onClose: () => void;
  onFileSelect?: (path: string) => void;
  selectedPath?: string;
}

function storedDirectory(key: string | undefined): string | undefined {
  if (!key) return;
  try {
    const path = localStorage.getItem(key);
    if (path?.startsWith('/')) return path;
  } catch { /* Storage can be unavailable. */ }
}

async function fetchDirContents(path: string, signal: AbortSignal): Promise<DirContents> {
  const params = new URLSearchParams({ showFiles: 'true', includeAncestors: 'true' });
  if (path) params.set('path', path);
  const endpoint = `/api/v1/list-dir?${params}`;
  const res = await fetch(endpoint, { cache: 'no-store', signal });
  const rawBody = await res.text();
  if (!res.ok) {
    throw new Error(`GET ${endpoint} returned HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${rawBody ? `\n${rawBody}` : ''}`);
  }
  let data: { code?: number; dirs?: string[]; files?: FileEntry[]; current: string; parent?: string };
  try {
    data = JSON.parse(rawBody);
  } catch (reason) {
    throw new Error(`GET ${endpoint} returned invalid JSON\n${rawBody}`, { cause: reason });
  }
  if (data.code !== 0) throw new Error(`GET ${endpoint} returned code ${String(data.code)}\n${rawBody}`);
  return { dirs: data.dirs || [], files: data.files || [], current: data.current, parent: data.parent };
}

function errorDetail(reason: unknown): string {
  return reason instanceof Error ? reason.stack || reason.message : String(reason);
}

async function loadDirectoryTree(
  path: string,
  signal: AbortSignal,
  previous: DirNode | null,
  errors: unknown[],
): Promise<DirNode> {
  const data = await fetchDirContents(path, signal);
  const node = directoryNode(previous?.path ?? data.current, data);
  const expanded = new Map(previous?.dirs.filter((dir) => dir.expanded).map((dir) => [dir.path, dir]));
  if (expanded.size === 0) return node;

  node.dirs = await Promise.all(node.dirs.map(async (dir) => {
    const openDir = expanded.get(dir.path);
    if (!openDir) return dir;
    try {
      return await loadDirectoryTree(dir.path, signal, openDir, errors);
    } catch (reason) {
      errors.push(reason);
      return openDir;
    }
  }));
  return node;
}

export function FileBrowser({ rootPath, directoryStorageKey, jobId, onClose, onFileSelect, selectedPath }: FileBrowserProps) {
  const { t } = useTranslation();
  const [root, setRoot] = useState<DirNode | null>(null);
  const [loadingTree, setLoadingTree] = useState(true);
  const [error, setError] = useState('');
  const [locatingPath, setLocatingPath] = useState(selectedPath);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const directoryRequests = useRef<AbortController | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const selectedFileRef = useRef<HTMLDivElement>(null);
  const { file: viewingFile, open: openViewer, close: closeViewer } = useFileViewer(jobId);
  const [downloadingPath, setDownloadingPath] = useState('');
  const isMobile = useIsMobile();

  const loadTree = useCallback(async (path: string, previous: DirNode | null, fallbackPath?: string) => {
    directoryRequests.current?.abort();
    const controller = new AbortController();
    directoryRequests.current = controller;
    const { signal } = controller;
    setLoadingTree(true);
    setError('');
    const errors: unknown[] = [];
    try {
      let tree: DirNode;
      try {
        tree = await loadDirectoryTree(path, signal, previous, errors);
      } catch (reason) {
        if (signal.aborted || fallbackPath === undefined) throw reason;
        errors.push(reason);
        tree = await loadDirectoryTree(fallbackPath, signal, null, errors);
      }
      if (signal.aborted) return;
      setRoot(tree);
      if (errors.length > 0) setError(errors.map(errorDetail).join('\n\n'));
      return tree;
    } catch (reason) {
      if (!signal.aborted) setError([...errors, reason].map(errorDetail).join('\n\n'));
    } finally {
      if (!signal.aborted) setLoadingTree(false);
    }
  }, []);

  useEffect(() => {
    setRoot(null);
    setPathDraft(null);
    const remembered = storedDirectory(directoryStorageKey);
    void loadTree(remembered ?? rootPath, null, remembered && remembered !== rootPath ? rootPath : undefined);
    return () => directoryRequests.current?.abort();
  }, [rootPath, directoryStorageKey, loadTree]);

  // Locate once per selection or root load, so manually collapsing a folder
  // after locating the file does not immediately reopen it.
  useEffect(() => {
    setLocatingPath(selectedPath);
  }, [selectedPath, rootPath]);

  useEffect(() => {
    const signal = directoryRequests.current?.signal;
    if (loadingTree || !signal || signal.aborted || !root || !locatingPath || locatingPath !== selectedPath) return;
    const prefix = root.path === '/' ? '/' : root.path.replace(/\/+$/, '') + '/';
    if (!locatingPath.startsWith(prefix)) {
      setLocatingPath(undefined);
      return;
    }

    let node = root;
    const parents = locatingPath.slice(prefix.length).split('/').slice(0, -1);
    for (const name of parents) {
      const dir = node.dirs.find((child) => child.name === name);
      if (!dir) {
        setLocatingPath(undefined);
        return;
      }
      if (!dir.loaded) {
        const controller = new AbortController();
        void fetchDirContents(dir.path, controller.signal).then((data) => {
          if (controller.signal.aborted || signal.aborted) return;
          setRoot((current) => current ? updateNode(current, dir.path, (child) => (
            child.loaded ? { ...child, expanded: true } : directoryNode(dir.path, data)
          )) : current);
        }).catch((reason: unknown) => {
          if (controller.signal.aborted || signal.aborted) return;
          setError(errorDetail(reason));
          setLocatingPath(undefined);
        });
        return () => controller.abort();
      }
      if (!dir.expanded) {
        setRoot((current) => current ? updateNode(current, dir.path, (child) => ({ ...child, expanded: true })) : current);
        return;
      }
      node = dir;
    }

    selectedFileRef.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
    setLocatingPath(undefined);
  }, [root, locatingPath, selectedPath, loadingTree]);

  const toggleDir = useCallback(async (node: DirNode) => {
    const signal = directoryRequests.current?.signal;
    if (loadingTree || !signal || signal.aborted) return;
    if (node.expanded) {
      setRoot((r) => r ? updateNode(r, node.path, (n) => ({ ...n, expanded: false })) : r);
      return;
    }

    if (!node.loaded) {
      setError('');
      try {
        const data = await fetchDirContents(node.path, signal);
        if (signal.aborted) return;
        setRoot((r) => r ? updateNode(r, node.path, (n) => (
          n.loaded ? { ...n, expanded: true } : directoryNode(node.path, data)
        )) : r);
        return;
      } catch (reason) {
        if (!signal.aborted) setError(errorDetail(reason));
        return;
      }
    }
    setRoot((r) => r ? updateNode(r, node.path, (n) => ({ ...n, expanded: true })) : r);
  }, [loadingTree]);

  // Images vs text, stale-response guarding and blob lifecycle all live in
  // useFileViewer, shared with the chat message viewer.
  const openFile = useCallback((dirPath: string, file: FileEntry) => {
    const fullPath = dirPath === '/' ? '/' + file.name : dirPath + '/' + file.name;
    if (onFileSelect) {
      onFileSelect(fullPath);
      return;
    }
    void openViewer(fullPath, { name: file.name, size: file.size });
  }, [onFileSelect, openViewer]);

  const handleCopyAbsolutePath = (e: React.MouseEvent, absPath: string) => {
    e.stopPropagation();
    copyToClipboard(absPath).then(() => {
      showToast(t('fileBrowser.copiedAbsolutePath'));
    }).catch((reason: unknown) => {
      setError(errorDetail(reason));
    });
  };

  const handleDownload = (e: React.MouseEvent, filePath: string, fileName: string) => {
    e.stopPropagation();
    if (downloadingPath) return;
    setDownloadingPath(filePath);
    setError('');
    void downloadAgentFile(filePath, fileName).catch((reason: unknown) => {
      setError(errorDetail(reason));
    }).finally(() => {
      setDownloadingPath((current) => (current === filePath ? '' : current));
    });
  };

  const navigate = async (path: string) => {
    setLocatingPath(undefined);
    const tree = await loadTree(path, null);
    if (!tree) return;
    setPathDraft((current) => current === pathDraft ? null : current);
    if (treeRef.current) treeRef.current.scrollTop = 0;
    if (directoryStorageKey) {
      try {
        localStorage.setItem(directoryStorageKey, tree.path);
      } catch { /* Keep browsing if storage is unavailable. */ }
    }
  };

  const renderTree = (node: DirNode, depth: number) => {
    const indent = depth * 16;
    return (
      <div key={node.path}>
        {/* Directories */}
        {node.dirs.map((dir) => (
          <div key={dir.path}>
            <div className="fb-tree-item" style={{ paddingLeft: indent + 10 }}>
              {directoryStorageKey && (
                <button
                  type="button"
                  className="fb-directory-toggle"
                  aria-label={t('fileBrowser.toggleDirectory', { name: dir.name })}
                  aria-expanded={dir.expanded}
                  disabled={loadingTree}
                  onClick={() => void toggleDir(dir)}
                >
                  <DirectoryChevron expanded={dir.expanded} />
                </button>
              )}
              <button
                type="button"
                className="fb-row-label"
                aria-expanded={directoryStorageKey ? undefined : dir.expanded}
                disabled={loadingTree}
                onClick={() => directoryStorageKey ? void navigate(dir.path) : void toggleDir(dir)}
              >
                {!directoryStorageKey && <DirectoryChevron expanded={dir.expanded} />}
                <svg className="fb-icon" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" strokeWidth="2">
                  <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
                </svg>
                <span className="fb-name" title={dir.path}>{dir.name}</span>
              </button>
              <span className="fb-row-actions">
                <button
                  type="button"
                  className="fb-row-action is-hover-only"
                  title={t('fileBrowser.copyAbsolutePath')}
                  aria-label={t('fileBrowser.copyAbsolutePath')}
                  onClick={(e) => handleCopyAbsolutePath(e, dir.path)}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
                  </svg>
                </button>
              </span>
            </div>
            {dir.expanded && dir.loaded && renderTree(dir, depth + 1)}
            {dir.expanded && !dir.loaded && (
              <div className="fb-tree-loading" style={{ paddingLeft: indent + 40 }}>{t('common.loading')}</div>
            )}
          </div>
        ))}
        {/* Files */}
        {node.files.map((file) => {
          const filePath = node.path === '/' ? '/' + file.name : node.path + '/' + file.name;
          return (
            <div
              key={filePath}
              ref={selectedPath === filePath ? selectedFileRef : undefined}
              className={`fb-tree-item ${(selectedPath ?? viewingFile?.path) === filePath ? 'active' : ''}`}
              style={{ paddingLeft: indent + 10 }}
            >
              <button type="button" className="fb-row-label" onClick={() => openFile(node.path, file)}>
                <svg className="fb-arrow placeholder" viewBox="0 0 24 24"><path /></svg>
                <svg className="fb-icon" viewBox="0 0 24 24" fill="none" stroke="#6b7280" strokeWidth="2">
                  <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                </svg>
                <span className="fb-name" title={filePath}>{file.name}</span>
              </button>
              <span className={`fb-row-actions${downloadingPath === filePath ? ' is-active' : ''}`}>
                <button
                  type="button"
                  className="fb-row-action is-hover-only"
                  title={t('fileBrowser.copyAbsolutePath')}
                  aria-label={t('fileBrowser.copyAbsolutePath')}
                  onClick={(e) => handleCopyAbsolutePath(e, filePath)}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="fb-row-action"
                  title={downloadingPath === filePath ? t('fileBrowser.downloading') : t('fileBrowser.download')}
                  aria-label={downloadingPath === filePath ? t('fileBrowser.downloading') : t('fileBrowser.download')}
                  aria-busy={downloadingPath === filePath}
                  disabled={downloadingPath !== ''}
                  onClick={(e) => handleDownload(e, filePath, file.name)}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                    <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
              </span>
              <span className="fb-size">{formatFileSize(file.size)}</span>
            </div>
          );
        })}
      </div>
    );
  };

  const directoryPath = root?.path || rootPath;
  const pathInput = pathDraft ?? directoryPath;
  const parentPath = root?.parent;

  return (
    <PanelDialog
      title={t('chat.headerActions.files')}
      onClose={onClose}
      onEscape={viewingFile ? closeViewer : onClose}
      headerActions={
        <button
          type="button"
          className="panel-dialog-action fb-refresh-button"
          title={t('fileBrowser.refresh')}
          aria-label={t('fileBrowser.refresh')}
          aria-busy={loadingTree}
          aria-disabled={loadingTree}
          onClick={() => {
            if (!loadingTree) void loadTree(directoryPath, root);
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.5-1L20 9M4 15l2.4 3A7 7 0 0 0 17.9 17" />
          </svg>
        </button>
      }
    >
      {!(isMobile && viewingFile) && (
        <form
          className="filebrowser-path"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pathInput.trim()) return;
            const path = pathInput.startsWith('/') || !directoryPath
              ? pathInput
              : `${directoryPath === '/' ? '' : directoryPath}/${pathInput}`;
            void navigate(path);
          }}
        >
          <input
            aria-label={t('fileBrowser.directoryPath')}
            placeholder={t('fileBrowser.directoryPath')}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="go"
            value={pathInput}
            onChange={(event) => setPathDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault();
            }}
          />
          <button type="submit" disabled={!pathInput.trim()}>{t('fileBrowser.goToPath')}</button>
        </form>
      )}
      <div className={`filebrowser-content ${isMobile && viewingFile ? 'mobile-viewing' : ''}`}>
        <div className="filebrowser-tree" ref={treeRef} aria-busy={loadingTree}>
          {error && <pre className="fb-tree-error" role="alert">{error}</pre>}
          {!root && !error && <div className="fb-tree-loading">{t('common.loading')}</div>}
          {parentPath && parentPath !== directoryPath && (
            <div className="fb-tree-item fb-parent-item">
              <button
                type="button"
                className="fb-row-label"
                aria-label={t('fileBrowser.goToParent')}
                aria-disabled={loadingTree}
                onClick={() => { if (!loadingTree) void navigate(parentPath); }}
              >
                <span className="fb-arrow placeholder" aria-hidden="true" />
                <svg className="fb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2zM10 14h.01M14 14h.01" />
                </svg>
                <span className="fb-name" title={parentPath}>..</span>
              </button>
            </div>
          )}
          {root && renderTree(root, 0)}
        </div>

        {/* Mobile: inline viewer */}
        {isMobile && viewingFile && (
          <FileViewer
            file={viewingFile}
            jobId={jobId}
            className="fb-viewer-modal-inline"
            onBack={closeViewer}
            onClose={closeViewer}
          />
        )}
      </div>

      {/* Desktop: centered modal viewer */}
      {!isMobile && viewingFile && (
        <>
          <div className="fb-modal-overlay" onClick={closeViewer} />
          <FileViewer
            file={viewingFile}
            jobId={jobId}
            className="fb-modal file-viewer-modal"
            onClose={closeViewer}
          />
        </>
      )}
    </PanelDialog>
  );
}
