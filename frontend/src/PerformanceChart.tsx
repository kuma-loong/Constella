import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { fmtMiBPerSecond, fmtPct } from "./format";
import { formatClock, formatTooltipTime } from "./performance-time";
import type { MetricDefinition } from "./performance-metrics";
import type { PerformanceSeries, Selection } from "./performance";

const COLORS = [
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--chart-6",
  "--chart-7",
  "--chart-8",
];
const CHART_HEIGHT = 300;

export default function PerformanceChart({
  definition,
  series,
  statsSeries,
  collapsed,
  selection,
  onSelection,
  onToggle,
  onGuide,
}: {
  definition: MetricDefinition;
  series: PerformanceSeries[];
  statsSeries: PerformanceSeries[];
  collapsed: boolean;
  selection: Selection | null;
  onSelection: (selection: Selection) => void;
  onToggle: () => void;
  onGuide: (trigger: HTMLButtonElement) => void;
}) {
  const targetRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef(false);
  const chartRef = useRef<uPlot | null>(null);
  const resizeRef = useRef<ResizeObserver | null>(null);
  const [plotVisible, setPlotVisible] = useState(false);
  const hasData = series.some((item) => (item.metrics[definition.id]?.points.length || 0) > 0);
  const aligned = useMemo<ReturnType<typeof alignSeries>>(
    () => collapsed || !plotVisible
      ? { timestamps: [], data: [[]] }
      : alignSeries(series, definition.id),
    [collapsed, plotVisible, definition.id, series],
  );
  const alignedRef = useRef(aligned);
  const seriesRef = useRef(series);
  alignedRef.current = aligned;
  seriesRef.current = series;

  useEffect(() => {
    const target = targetRef.current;
    if (collapsed || !target || !hasData) {
      setPlotVisible(false);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setPlotVisible(entry.isIntersecting), {
      rootMargin: "300px 0px",
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [collapsed, hasData]);

  useEffect(() => {
    if (collapsed || !plotVisible || !targetRef.current || !hasData) {
      return;
    }
    const target = targetRef.current;
    const css = getComputedStyle(document.documentElement);
    const chart = new uPlot(
      {
        width: Math.max(320, target.clientWidth),
        height: CHART_HEIGHT,
        padding: [8, 8, 0, 0],
        scales: { x: { time: true }, y: definition.unit === "percent" ? { range: [0, 100] } : {} },
        axes: [
          {
            stroke: css.getPropertyValue("--chart-axis").trim(),
            grid: { stroke: css.getPropertyValue("--chart-grid").trim() },
            splits: fixedTimeSplits,
            values: (_plot, values) => values.map((value) => formatClock(Number(value))),
          },
          {
            size: performanceYAxisSize(definition),
            gap: 8,
            stroke: css.getPropertyValue("--chart-axis").trim(),
            grid: { stroke: css.getPropertyValue("--chart-grid").trim() },
            splits: definition.unit === "percent" ? [0, 20, 40, 60, 80, 100] : undefined,
            values: (_plot, values) => values.map((value) => formatMetricValue(Number(value), definition)),
          },
        ],
        cursor: {
          y: false,
          drag: { x: true, y: false },
          points: { show: false },
          sync: { key: "constella-performance" },
        },
        hooks: {
          setCursor: [
            (plot) => updatePerformanceTooltip(
              plot,
              tooltipRef.current,
              hoveredRef.current,
              alignedRef.current,
              seriesRef.current,
              definition,
            ),
          ],
          setSelect: [
            (plot) => {
              if (plot.select.width < 4) {
                return;
              }
              const from = plot.posToVal(plot.select.left, "x");
              const to = plot.posToVal(plot.select.left + plot.select.width, "x");
              onSelection({ from: Math.min(from, to), to: Math.max(from, to) });
            },
          ],
        },
        legend: { show: false },
        series: [
          {},
          ...series.map((item, index) => ({
            label: `GPU${item.gpu_index}`,
            stroke: css.getPropertyValue(COLORS[index % COLORS.length]).trim(),
            width: 1.6,
            spanGaps: false,
            points: { show: false },
            value: (_plot: uPlot, value: number | null | undefined) => formatMetricValue(value, definition),
          })),
        ],
      },
      aligned.data,
      target,
    );
    chartRef.current = chart;
    const resize = new ResizeObserver(([entry]) => {
      const width = Math.max(320, Math.floor(entry.contentRect.width));
      if (width !== chart.width) {
        chart.setSize({ width, height: CHART_HEIGHT });
      }
    });
    resize.observe(target);
    resizeRef.current = resize;
    return () => {
      resize.disconnect();
      if (tooltipRef.current) {
        resetPerformanceInspector(tooltipRef.current);
      }
      chart.destroy();
      chartRef.current = null;
    };
  }, [collapsed, plotVisible, definition.id, hasData, series.map((item) => item.gpu_uuid).join(",")]);

  useEffect(() => {
    const chart = chartRef.current;
    if (chart && chart.data !== aligned.data) {
      chart.setData(aligned.data);
    }
  }, [aligned]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) {
      return;
    }
    if (!selection) {
      chart.setSelect({ left: 0, top: 0, width: 0, height: chart.bbox.height }, false);
      return;
    }
    const left = chart.valToPos(selection.from, "x");
    const right = chart.valToPos(selection.to, "x");
    chart.setSelect({ left, top: 0, width: Math.max(0, right - left), height: chart.bbox.height }, false);
  }, [selection, plotVisible, collapsed, hasData]);

  return (
    <article class={`performance-chart ${collapsed ? "is-collapsed" : ""}`}>
      <div class="performance-chart-head">
        <button type="button" class="performance-chart-toggle" onClick={onToggle}>
          <span><strong>{definition.label}</strong><small>{definition.description}</small></span>
          <em>{collapsed ? "Expand" : "Collapse"}</em>
        </button>
        <button
          type="button"
          class="metric-guide-entry"
          aria-label={`Open guide for ${definition.label}`}
          title={`Open guide for ${definition.label}`}
          onClick={(event) => onGuide(event.currentTarget)}
        ><span aria-hidden="true">i</span></button>
      </div>
      {!collapsed ? (
        <>
          {hasData ? (
            <>
              <div class="performance-plot-wrap">
                <div
                  ref={targetRef}
                  class="performance-plot uplot-theme"
                  onPointerEnter={() => { hoveredRef.current = true; }}
                  onPointerLeave={() => {
                    hoveredRef.current = false;
                    if (tooltipRef.current) {
                      resetPerformanceInspector(tooltipRef.current);
                    }
                  }}
                />
              </div>
              <div ref={tooltipRef} class="performance-inspector"><strong>Hover chart to inspect exact samples</strong></div>
            </>
          ) : <div class="performance-no-data">No valid samples in this range</div>}
          <div class="performance-summary">
            {statsSeries.map((item, index) => {
              const summary = item.metrics[definition.id]?.summary;
              return (
                <span key={item.gpu_uuid}>
                  <b style={{ background: `var(${COLORS[index % COLORS.length]})` }} />
                  <strong>GPU{item.gpu_index}</strong>
                  <small>Avg {formatMetricValue(summary?.avg, definition)} / Peak {formatMetricValue(summary?.max, definition)} / P95 {formatMetricValue(summary?.p95, definition)} / Coverage {summary?.coverage ?? 0}%</small>
                </span>
              );
            })}
          </div>
        </>
      ) : null}
    </article>
  );
}

function alignSeries(series: PerformanceSeries[], metric: string) {
  const timestamps = Array.from(
    new Set(series.flatMap((item) => (item.metrics[metric]?.points || []).map((point) => point[0]))),
  ).sort((a, b) => a - b);
  const data: uPlot.AlignedData = [
    timestamps,
    ...series.map((item) => interpolatePoints(item.metrics[metric]?.points || [], timestamps)),
  ];
  return { timestamps, data };
}

function fixedTimeSplits(plot: uPlot, _axisIndex: number, min: number, max: number) {
  const segments = Math.max(2, Math.min(8, Math.floor(plot.width / 180)));
  const step = (max - min) / segments;
  return Array.from({ length: segments - 1 }, (_, index) => min + step * (index + 1));
}

function interpolatePoints(points: [number, number | null][], timestamps: number[]) {
  if (!points.length) {
    return timestamps.map(() => null);
  }
  let pointIndex = 0;
  return timestamps.map((timestamp) => {
    while (pointIndex + 1 < points.length && points[pointIndex + 1][0] <= timestamp) {
      pointIndex += 1;
    }
    const left = points[pointIndex];
    if (left[0] === timestamp) {
      return left[1];
    }
    const right = points[pointIndex + 1];
    if (left[0] > timestamp || !right || left[1] == null || right[1] == null) {
      return null;
    }
    const ratio = (timestamp - left[0]) / (right[0] - left[0]);
    return left[1] + (right[1] - left[1]) * ratio;
  });
}

function updatePerformanceTooltip(
  plot: uPlot,
  tooltip: HTMLDivElement | null,
  hovered: boolean,
  aligned: ReturnType<typeof alignSeries>,
  series: PerformanceSeries[],
  definition: MetricDefinition,
) {
  if (!tooltip || !hovered) {
    return;
  }
  const index = plot.cursor.idx;
  const cursorLeft = plot.cursor.left;
  if (index == null || cursorLeft == null || cursorLeft < 0 || index >= aligned.timestamps.length) {
    resetPerformanceInspector(tooltip);
    return;
  }

  const timestamp = document.createElement("strong");
  timestamp.textContent = formatTooltipTime(aligned.timestamps[index]);
  const rows = series.map((item, seriesIndex) => {
    const row = document.createElement("span");
    const dot = document.createElement("i");
    dot.style.background = `var(${COLORS[seriesIndex % COLORS.length]})`;
    const label = document.createElement("b");
    label.textContent = `GPU${item.gpu_index}`;
    const value = document.createElement("em");
    const point = nearestPointValue(item.metrics[definition.id]?.points || [], aligned.timestamps[index]);
    value.textContent = formatMetricValue(point, definition);
    row.append(dot, label, value);
    return row;
  });
  tooltip.replaceChildren(timestamp, ...rows);
}

function resetPerformanceInspector(inspector: HTMLDivElement) {
  const message = document.createElement("strong");
  message.textContent = "Hover chart to inspect exact samples";
  inspector.replaceChildren(message);
}

function nearestPointValue(points: [number, number | null][], timestamp: number) {
  if (!points.length) {
    return null;
  }
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (points[middle][0] < timestamp) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const before = points[Math.max(0, low - 1)];
  const after = points[Math.min(points.length - 1, low)];
  return timestamp - before[0] <= after[0] - timestamp ? before[1] : after[1];
}

function formatMetricValue(value: number | null | undefined, definition: MetricDefinition) {
  if (value == null) {
    return "n/a";
  }
  return definition.unit === "mib_per_second" ? fmtMiBPerSecond(value) : fmtPct(value);
}

function performanceYAxisSize(definition: MetricDefinition) {
  return definition.unit === "mib_per_second" ? 92 : 58;
}
