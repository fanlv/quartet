import { useEffect, useRef, useState, type KeyboardEvent } from 'react';

interface TrendPeriod {
  key: string | number;
  label: string;
  ariaLabel: string;
}

interface TrendSeries {
  id: string;
  color: string;
  values: (number | null)[];
}

interface PlotPoint {
  x: number;
  y: number;
}

interface UsageTrendChartProps {
  periods: TrendPeriod[];
  series: TrendSeries[];
  label: string;
  selectedIndex?: number;
  allowNoSelection?: boolean;
  onSelect: (index: number) => void;
  formatAxis: (value: number) => string;
  axisWidth?: number;
  minimumStep?: number;
  axisMaximum?: number;
  showArea?: boolean;
}

function smoothLine(points: PlotPoint[]) {
  const slopes = points.slice(1).map((point, index) => {
    const previous = points[index];
    return (point.y - previous.y) / (point.x - previous.x);
  });
  // Preserve the slope through neighbouring samples and flatten at extrema.
  const tangents = points.map((_, index) => {
    const before = slopes[index - 1];
    const after = slopes[index];
    if (before === undefined) return after;
    if (after === undefined) return before;
    return before * after > 0 ? (2 * before * after) / (before + after) : 0;
  });

  return points.map(({ x, y }, index) => {
    if (index === 0) return `M${x},${y}`;
    const previous = points[index - 1];
    const handle = (x - previous.x) / 3;
    return `C${previous.x + handle},${previous.y + handle * tangents[index - 1]} ${x - handle},${y - handle * tangents[index]} ${x},${y}`;
  }).join(' ');
}

export function UsageTrendChart({
  periods, series, label, selectedIndex, allowNoSelection = false, onSelect, formatAxis,
  axisWidth = 54, minimumStep = 1, axisMaximum, showArea = true,
}: UsageTrendChartProps) {
  const chartRef = useRef<HTMLDivElement>(null);
  const hitboxes = useRef<Array<SVGRectElement | null>>([]);
  const [width, setWidth] = useState(640);

  useEffect(() => {
    const element = chartRef.current;
    if (!element) return;
    const updateWidth = (nextWidth: number) => {
      if (nextWidth > 0) setWidth(Math.floor(nextWidth));
    };
    updateWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => updateWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const height = 244;
  const right = Math.max(axisWidth + 1, width - 8);
  const baseline = height - 30;
  const top = 14;
  const maxValue = series.reduce((max, entry) => (
    entry.values.reduce<number>((high, value) => Math.max(high, value ?? 0), max)
  ), 0);
  const intervals = axisMaximum === undefined ? 3 : 4;
  const targetStep = maxValue / intervals;
  const unit = 10 ** Math.floor(Math.log10(targetStep || minimumStep));
  const step = axisMaximum === undefined
    ? Math.max(minimumStep, Math.ceil(targetStep / unit) * unit)
    : axisMaximum / intervals;
  const dx = (right - axisWidth) / Math.max(1, periods.length - 1);
  const xAt = (index: number) => periods.length === 1 ? (axisWidth + right) / 2 : axisWidth + dx * index;
  const yAt = (value: number) => baseline - value / (intervals * step) * (baseline - top);
  const active = selectedIndex ?? periods.length - 1;
  const pressed = allowNoSelection ? selectedIndex : active;
  const ticks = [...new Set([0, Math.floor(periods.length / 2), periods.length - 1])];
  const selectOnKey = (event: KeyboardEvent<SVGRectElement>, index: number) => {
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: periods.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    hitboxes.current[Math.max(0, Math.min(next, periods.length - 1))]?.focus();
  };

  return (
    <div ref={chartRef} className="usage-chart-plot">
      <svg width={width} height={height} role="group" aria-label={label}>
        {Array.from({ length: intervals + 1 }, (_, level) => {
          const y = yAt(level * step);
          return <g key={level} className="usage-axis">
            <line x1={axisWidth} x2={right} y1={y} y2={y} />
            <text x={axisWidth - 9} y={y + 4} textAnchor="end">{formatAxis(level * step)}</text>
          </g>;
        })}
        {series.map((entry) => {
          const paths: PlotPoint[][] = [[]];
          entry.values.forEach((value, index) => {
            if (value === null) {
              if (paths[paths.length - 1].length) paths.push([]);
            } else {
              paths[paths.length - 1].push({ x: xAt(index), y: yAt(value) });
            }
          });
          return <g key={entry.id} aria-hidden="true">
            {paths.filter((path) => path.length > 0).map((path) => {
              const first = path[0];
              const last = path[path.length - 1];
              if (path.length === 1) return <circle key={first.x} cx={first.x} cy={first.y} r={3} fill={entry.color} />;
              const line = smoothLine(path);
              return <g key={first.x}>
                {showArea && <path fill={entry.color} fillOpacity="0.12" d={`${line} L${last.x},${baseline} L${first.x},${baseline} Z`} />}
                <path fill="none" stroke={entry.color} strokeWidth="2" d={line} />
              </g>;
            })}
          </g>;
        })}
        {selectedIndex !== undefined && (
          <line className="usage-chart-guide" x1={xAt(selectedIndex)} x2={xAt(selectedIndex)} y1={top} y2={baseline} />
        )}
        {ticks.map((index) => <text key={index} className="usage-axis" x={xAt(index)} y={height - 9}
          textAnchor={ticks.length === 1 ? 'middle' : index === 0 ? 'start' : index === periods.length - 1 ? 'end' : 'middle'}>
          {periods[index].label}
        </text>)}
        {periods.map((period, index) => {
          const start = index === 0 ? axisWidth : xAt(index) - dx / 2;
          const end = index === periods.length - 1 ? right : xAt(index) + dx / 2;
          return <rect key={period.key} ref={(node) => { hitboxes.current[index] = node; }}
            x={start} y={top} width={end - start} height={baseline - top}
            className="usage-chart-hitbox" fill="transparent" role="button" tabIndex={active === index ? 0 : -1}
            aria-pressed={pressed === index} aria-label={period.ariaLabel}
            onClick={() => onSelect(index)} onFocus={() => onSelect(index)}
            onKeyDown={(event) => selectOnKey(event, index)}
          />;
        })}
      </svg>
    </div>
  );
}
