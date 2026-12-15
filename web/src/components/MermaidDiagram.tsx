import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReaderAppearance } from '../hooks/useReaderPreferences';
import './MermaidDiagram.css';

type MermaidAPI = typeof import('mermaid')['default'];

let mermaidPromise: Promise<MermaidAPI> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
const minZoom = 0.25;
const maxZoom = 2;
const zoomStep = 0.25;
const dragThreshold = 4;

type DragState = {
  pointerId: number;
  startX: number;
  startScrollLeft: number;
};

const lightTheme = {
  background: '#ffffff',
  primaryColor: '#edf9f0', primaryTextColor: '#142019', primaryBorderColor: '#72bd87',
  secondaryColor: '#f3f7f4', secondaryTextColor: '#29362d', secondaryBorderColor: '#a8b6ac',
  tertiaryColor: '#f8fbf8', tertiaryTextColor: '#29362d', tertiaryBorderColor: '#cdd9d0',
  lineColor: '#5d6c62', edgeLabelBackground: '#ffffff', clusterBkg: '#f8fbf8', clusterBorder: '#cdd9d0',
  noteBkgColor: '#fff7e7', noteBorderColor: '#e5bd73', noteTextColor: '#4a3a1f',
};

const readerThemes = {
  light: lightTheme,
  paper: {
    background: '#fbf6e9',
    primaryColor: '#f1e3ca', primaryTextColor: '#342e25', primaryBorderColor: '#b69668',
    secondaryColor: '#eee5d5', secondaryTextColor: '#473e30', secondaryBorderColor: '#c7b89e',
    tertiaryColor: '#f8f0e3', tertiaryTextColor: '#473e30', tertiaryBorderColor: '#d9cbb7',
    lineColor: '#796b57', edgeLabelBackground: '#fbf6e9', clusterBkg: '#f4eddf', clusterBorder: '#d9cbb7',
    noteBkgColor: '#f6ead0', noteBorderColor: '#c7a26b', noteTextColor: '#473e30',
  },
  dark: {
    darkMode: true, background: '#1a1e25',
    primaryColor: '#233b32', primaryTextColor: '#f0f3f9', primaryBorderColor: '#67ac89',
    secondaryColor: '#29333e', secondaryTextColor: '#d2d8e1', secondaryBorderColor: '#586578',
    tertiaryColor: '#242a33', tertiaryTextColor: '#d2d8e1', tertiaryBorderColor: '#414b5b',
    lineColor: '#a2adbf', edgeLabelBackground: '#242a33', clusterBkg: '#20262f', clusterBorder: '#414b5b',
    noteBkgColor: '#39312a', noteBorderColor: '#a98f63', noteTextColor: '#f0e2c8',
  },
};

function renderDiagram(id: string, source: string, appearance?: ReaderAppearance) {
  // Mermaid configuration is shared by all renders, including chat and file previews.
  const result = renderQueue.then(async () => {
    mermaidPromise ??= import('mermaid').then(module => module.default).catch((error: unknown) => {
      mermaidPromise = null;
      throw error;
    });
    const mermaid = await mermaidPromise;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      look: 'classic',
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans SC', sans-serif",
      themeVariables: readerThemes[appearance ?? 'light'],
      flowchart: { curve: 'basis', htmlLabels: false, useMaxWidth: false },
      ...(appearance && {
        darkMode: appearance === 'dark',
        htmlLabels: false,
        secure: ['secure', 'securityLevel', 'startOnLoad', 'suppressErrorRendering', 'maxTextSize', 'maxEdges', 'dompurifyConfig', 'htmlLabels'],
        dompurifyConfig: { FORBID_TAGS: ['img', 'image', 'iframe', 'object', 'embed', 'audio', 'video', 'source', 'link', 'script'] },
      }),
    });
    return mermaid.render(id, source);
  });
  renderQueue = result.catch(() => {});
  return result;
}

function fullErrorDetail(error: unknown): string {
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`;
  return String(error);
}

function computeFitZoom(container: HTMLDivElement, naturalWidth: number): number {
  if (naturalWidth <= 0) return 1;
  const style = window.getComputedStyle(container);
  const horizontalPadding = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
  const available = container.clientWidth - horizontalPadding;
  if (!Number.isFinite(available) || available <= 0) return 1;
  return Math.min(1, available / naturalWidth);
}

function includeDiagramBounds(svg: SVGSVGElement) {
  // The SVG can be laid out with different font metrics once it is inside the reader.
  const frame = svg.viewBox.baseVal;
  const bounds = svg.getBBox();
  if (bounds.width <= 0 || bounds.height <= 0) return;
  if (bounds.x >= frame.x && bounds.y >= frame.y
    && bounds.x + bounds.width <= frame.x + frame.width && bounds.y + bounds.height <= frame.y + frame.height) return;
  const padding = 12;
  const width = bounds.width + 2 * padding;
  const height = bounds.height + 2 * padding;
  svg.setAttribute('viewBox', `${bounds.x - padding} ${bounds.y - padding} ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
}

export function MermaidDiagram({ source, appearance }: { source: string; appearance?: ReaderAppearance }) {
  const { t } = useTranslation();
  const reactId = useId();
  const renderId = useMemo(() => `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const containerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const draggedRef = useRef(false);
  const autoFit = useRef(true);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [naturalWidth, setNaturalWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [dragging, setDragging] = useState(false);
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    setStatus('loading');
    setError('');
    setNaturalWidth(0);
    setZoom(1);
    autoFit.current = true;
    container?.replaceChildren();

    void renderDiagram(renderId, source, appearance)
      .then(({ svg, bindFunctions }) => {
        if (cancelled || !container) return;
        container.innerHTML = svg;
        const svgElement = container.querySelector('svg');
        if (svgElement && appearance) includeDiagramBounds(svgElement);
        const width = svgElement?.viewBox.baseVal.width;
        if (svgElement && width && Number.isFinite(width)) {
          svgElement.style.width = `${Math.ceil(width)}px`;
          svgElement.style.maxWidth = 'none';
          svgElement.style.height = 'auto';
          const natural = Math.ceil(width);
          setNaturalWidth(natural);
          setZoom(computeFitZoom(container, natural));
        }
        if (!appearance) bindFunctions?.(container);
        setStatus('ready');
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        console.error('[MermaidDiagram] Mermaid render failed', reason);
        setError(fullErrorDetail(reason));
        setStatus('error');
      });

    return () => {
      cancelled = true;
      container?.replaceChildren();
    };
  }, [renderId, source, appearance]);

  useEffect(() => {
    const container = containerRef.current;
    if (!appearance || !container || !naturalWidth || showSource) return;
    const resize = new ResizeObserver(() => {
      if (autoFit.current) setZoom(computeFitZoom(container, naturalWidth));
    });
    resize.observe(container);
    return () => resize.disconnect();
  }, [appearance, naturalWidth, showSource]);

  useEffect(() => {
    const svgElement = containerRef.current?.querySelector('svg');
    if (!svgElement || !naturalWidth) return;
    svgElement.style.width = `${Math.round(naturalWidth * zoom)}px`;
  }, [naturalWidth, zoom]);

  const updateZoom = useCallback((nextZoom: number) => {
    autoFit.current = false;
    setZoom(Math.min(maxZoom, Math.max(minZoom, nextZoom)));
  }, []);

  const fitToWidth = useCallback(() => {
    const container = containerRef.current;
    if (!container || !naturalWidth) return;
    autoFit.current = true;
    setZoom(computeFitZoom(container, naturalWidth));
    container.scrollLeft = 0;
  }, [naturalWidth]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const container = event.currentTarget;
    if (event.pointerType !== 'mouse' || event.button !== 0 || container.scrollWidth <= container.clientWidth) return;

    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScrollLeft: container.scrollLeft,
    };
    draggedRef.current = false;
  }, []);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    const deltaX = event.clientX - drag.startX;
    if (!draggedRef.current && Math.abs(deltaX) >= dragThreshold) {
      draggedRef.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    if (!draggedRef.current) return;
    event.currentTarget.scrollLeft = drag.startScrollLeft - deltaX;
    event.preventDefault();
  }, []);

  const handlePointerEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
    if (event.type === 'pointercancel') draggedRef.current = false;
  }, []);

  return (
    <figure className={`mermaid-diagram ${status === 'loading' ? 'is-loading' : ''}`} data-appearance={appearance}>
      {status === 'loading' && (
        <div className="mermaid-diagram-loading" role="status">
          <span className="mermaid-diagram-spinner" />
          <span>{t('mermaid.loading')}</span>
        </div>
      )}
      {status === 'error' && (
        <div className="mermaid-diagram-error" role="alert">
          <strong>{t('mermaid.failed')}</strong>
          <pre>{error}</pre>
          <details>
            <summary>{t('mermaid.viewSource')}</summary>
            <pre>{source}</pre>
          </details>
        </div>
      )}
      {status === 'ready' && (
        <figcaption className="mermaid-diagram-toolbar">
          <span>Mermaid</span>
          <div className="mermaid-diagram-zoom" role="group" aria-label={t('mermaid.zoom')}>
            {!showSource && <>
            <button type="button" title={t('mermaid.zoomOut')} aria-label={t('mermaid.zoomOut')} disabled={zoom <= minZoom} onClick={() => updateZoom(zoom - zoomStep)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14" /></svg>
            </button>
            <button type="button" className="mermaid-diagram-percent" title={t('mermaid.resetZoom')} aria-label={t('mermaid.resetZoom')} onClick={() => updateZoom(1)}>
              {Math.round(zoom * 100)}%
            </button>
            <button type="button" title={t('mermaid.zoomIn')} aria-label={t('mermaid.zoomIn')} disabled={zoom >= maxZoom} onClick={() => updateZoom(zoom + zoomStep)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
            </button>
            <button type="button" title={t('mermaid.fit')} aria-label={t('mermaid.fit')} onClick={fitToWidth}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 3-5 5 5 5M3 8h7M16 3l5 5-5 5M21 8h-7M8 21l-5-5 5-5M3 16h7M16 21l5-5-5-5M21 16h-7" /></svg>
            </button>
            </>}
            {appearance && (
              <button type="button" title={t(showSource ? 'mermaid.showDiagram' : 'mermaid.viewSource')}
                aria-label={t(showSource ? 'mermaid.showDiagram' : 'mermaid.viewSource')} aria-pressed={showSource} onClick={() => setShowSource(show => !show)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 6-6 6 6 6m8-12 6 6-6 6" /></svg>
              </button>
            )}
          </div>
        </figcaption>
      )}
      {status === 'ready' && showSource && <pre className="mermaid-diagram-source">{source}</pre>}
      <div
        ref={containerRef}
        className={`mermaid-diagram-canvas${dragging ? ' is-dragging' : ''}`}
        hidden={status === 'error' || (status === 'ready' && showSource)}
        role="img"
        aria-label={t('mermaid.diagram')}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onClickCapture={(event) => {
          if (!draggedRef.current) return;
          event.preventDefault();
          event.stopPropagation();
          draggedRef.current = false;
        }}
      />
    </figure>
  );
}
