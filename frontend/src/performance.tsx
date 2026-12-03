import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { fmtMiBPerSecond, fmtPct } from "./format";
import { fetchJson } from "./requests";
import { lazy, memo, Suspense } from "preact/compat";
import type { GuideLocale } from "./guides/types";
import {
  PERFORMANCE_GROUPS,
  PERFORMANCE_METRIC_IDS,
  DEFAULT_PERFORMANCE_METRIC_IDS,
  type MetricDefinition,
  type PerformanceMetricId,
} from "./performance-metrics";
import type { NodeSnapshot } from "./types";

const GuideDrawer = lazy(() => import("./guides/GuideDrawer").then(({ GuideDrawer }) => ({ default: GuideDrawer })));

const PROFILE = "nvidia.gpm.v1";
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
const COLLAPSE_KEY = "constella.performance.collapsed";
const GUIDE_LOCALE_KEY = "constella.guide.locale";
const CHART_HEIGHT = 300;
const POINTS_PER_SERIES = 1000;
type MetricSummary = {
  avg: number | null;
  min: number | null;
  max: number | null;
  p95: number | null;
  sample_count: number;
  expected_count: number;
  coverage: number;
};

type MetricPayload = {
  points: [number, number | null][];
  summary: MetricSummary;
};

type PerformanceSeries = {
  node_id: string;
  gpu_uuid: string;
  gpu_index: number;
  name: string;
  status: string;
  metrics: Record<string, MetricPayload>;
};

type PerformancePayload = {
  enabled: boolean;
  profile: string;
  since: number;
  until: number;
  metrics: string[];
  series: PerformanceSeries[];
  fullResolution?: boolean;
};

type Selection = { from: number; to: number };

export type PerformanceNode = Pick<NodeSnapshot, "node_id" | "performance_profiles"> & {
  gpus: { index: number; uuid: string; performance?: { supported_metrics?: string[]; metrics?: Record<string, number> } | null }[];
};

export const PerformancePage = memo(function PerformancePage({ initialNodes, visible }: { initialNodes?: PerformanceNode[]; visible: boolean }) {
  const initial = useMemo(() => new URLSearchParams(window.location.search), []);
  const [nodeId, setNodeId] = useState(initial.get("node") || "");
  const [gpuUuids, setGpuUuids] = useState<Set<string>>(() => {
    const gpu = initial.get("gpu");
    return new Set(gpu ? [gpu] : []);
  });
  const [rangeSeconds, setRangeSeconds] = useState(15 * 60);
  const [live, setLive] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const [payload, setPayload] = useState<PerformancePayload | null>(null);
  const [selectionPayload, setSelectionPayload] = useState<PerformancePayload | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(initial.get("guide") === "performance");
  const [guideMetricId, setGuideMetricId] = useState<PerformanceMetricId | null>(() => parseMetricId(initial.get("metric")));
  const [guideLocale, setGuideLocale] = useState<GuideLocale>(() => readGuideLocale(initial));
  const requestRef = useRef(0);
  const guideTriggerRef = useRef<HTMLElement | null>(null);
  const liveCacheRef = useRef<{ key: string; payload: PerformancePayload } | null>(null);

  const nodes = initialNodes ?? [];
  const selectedNode = nodes.find((node) => node.node_id === nodeId) || null;
  const selectedNodeId = selectedNode?.node_id || "";
  const gpuQuery = Array.from(gpuUuids).filter(uuid => selectedNode?.gpus.some(gpu => gpu.uuid === uuid)).join(",");
  const selectedNodeCapable = Boolean(selectedNode?.performance_profiles?.includes(PROFILE));
  const visibleGroups = useMemo(() => {
    const discovered = new Set<string>();
    for (const gpu of selectedNode?.gpus || []) {
      if (gpuUuids.size && !gpuUuids.has(gpu.uuid)) {
        continue;
      }
      for (const metric of gpu.performance?.supported_metrics || Object.keys(gpu.performance?.metrics || {})) {
        discovered.add(metric);
      }
    }
    const supported = discovered.size ? discovered : new Set<string>(DEFAULT_PERFORMANCE_METRIC_IDS);
    return PERFORMANCE_GROUPS
      .map((group) => ({ ...group, metrics: group.metrics.filter((metric) => supported.has(metric.id)) }))
      .filter((group) => group.metrics.length);
  }, [gpuUuids, selectedNode]);
  const requestedMetrics = useMemo(
    () => visibleGroups.flatMap((group) =>
      collapsed.has(`group:${group.id}`)
        ? []
        : group.metrics.filter((metric) => !collapsed.has(`chart:${metric.id}`)).map((metric) => metric.id),
    ),
    [collapsed, visibleGroups],
  );
  const metricQuery = requestedMetrics.join(",");
  const liveRefreshMs = rangeSeconds <= 15 * 60 ? 2000 : rangeSeconds <= 60 * 60 ? 5000 : 10000;

  useEffect(() => {
    if (!nodes.length || nodes.some((node) => node.node_id === nodeId)) {
      return;
    }
    const capable = nodes.find((node) => node.performance_profiles?.includes(PROFILE));
    setNodeId((capable || nodes[0]).node_id);
  }, [nodeId, nodes]);

  useEffect(() => {
    if (!selectedNode) {
      return;
    }
    const available = new Set(selectedNode.gpus.map((gpu) => gpu.uuid));
    setGpuUuids((previous) => {
      const kept = new Set(Array.from(previous).filter((uuid) => available.has(uuid)));
      if (kept.size) {
        return kept;
      }
      const saved = readGpuSelection(selectedNode.node_id).filter((uuid) => available.has(uuid));
      return new Set(saved.length ? saved : selectedNode.gpus.map((gpu) => gpu.uuid));
    });
    setSelection(null);
    setSelectionPayload(null);
  }, [selectedNode?.node_id]);

  useEffect(() => {
    if (!visible || !selectedNode) {
      return;
    }
    window.localStorage.setItem(
      `constella.performance.gpus.${selectedNode.node_id}`,
      JSON.stringify(Array.from(gpuUuids)),
    );
    const params = new URLSearchParams(window.location.search);
    params.set("node", selectedNode.node_id);
    if (gpuUuids.size === 1) {
      params.set("gpu", Array.from(gpuUuids)[0]);
    } else {
      params.delete("gpu");
    }
    window.history.replaceState(window.history.state, "", `/performance?${params.toString()}`);
  }, [visible, gpuUuids, selectedNode?.node_id]);

  useEffect(() => {
    const syncFromLocation = () => {
      const params = new URLSearchParams(window.location.search);
      const nextOpen = params.get("guide") === "performance";
      setGuideOpen(nextOpen);
      setGuideMetricId(nextOpen ? parseMetricId(params.get("metric")) : null);
      const nextLocale = parseGuideLocale(params.get("lang"));
      if (nextLocale) {
        setGuideLocale(nextLocale);
        window.localStorage.setItem(GUIDE_LOCALE_KEY, nextLocale);
      }
    };
    window.addEventListener("popstate", syncFromLocation);
    return () => window.removeEventListener("popstate", syncFromLocation);
  }, []);

  useEffect(() => {
    if (!guideOpen || !visible) {
      return;
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>("[data-guide-close]")?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeGuide();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const drawer = document.querySelector<HTMLElement>(".guide-drawer");
      const focusable = drawer
        ? Array.from(drawer.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'))
        : [];
      if (!focusable.length) {
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [guideOpen, visible]);

  const fetchPerformance = useCallback(async (signal?: AbortSignal, allowIncremental = false) => {
    if (!visible || !selectedNodeId || !selectedNodeCapable || !gpuQuery || !metricQuery) {
      liveCacheRef.current = null;
      setPayload(null);
      return;
    }
    const request = ++requestRef.current;
    const until = Date.now() / 1000;
    const windowSince = until - rangeSeconds;
    const cacheKey = `${selectedNodeId}|${gpuQuery}|${metricQuery}|${rangeSeconds}`;
    const cached = allowIncremental && liveCacheRef.current?.key === cacheKey
      ? liveCacheRef.current.payload
      : null;
    const canIncremental = Boolean(
      cached
      && cached.fullResolution
      && cached.until > windowSince
      && until - cached.until < rangeSeconds * 0.5,
    );
    const params = new URLSearchParams({
      node_id: selectedNodeId,
      gpu_uuid: gpuQuery,
      metrics: metricQuery,
      since: String(canIncremental ? cached!.until + 1e-6 : windowSince),
      until: String(until),
      max_points: String(POINTS_PER_SERIES),
    });
    if (!canIncremental) setLoading(true);
    try {
      const responsePayload = await requestPerformance(params, signal);
      if (request === requestRef.current && !signal?.aborted) {
        const merged = canIncremental && cached
          ? mergeIncrementalPerformance(cached, responsePayload, windowSince, until)
          : responsePayload;
        if (merged) {
          liveCacheRef.current = { key: cacheKey, payload: merged };
          setPayload(merged);
          setError(null);
        } else {
          // Exceeded full-resolution point budget (e.g. faster refresh rate); fall back to full fetch.
          liveCacheRef.current = null;
          const fullParams = new URLSearchParams({
            node_id: selectedNodeId,
            gpu_uuid: gpuQuery,
            metrics: metricQuery,
            since: String(windowSince),
            until: String(until),
            max_points: String(POINTS_PER_SERIES),
          });
          const fullPayload = await requestPerformance(fullParams, signal);
          if (request === requestRef.current && !signal?.aborted) {
            liveCacheRef.current = { key: cacheKey, payload: fullPayload };
            setPayload(fullPayload);
            setError(null);
          }
        }
      }
    } catch (requestError) {
      if (request === requestRef.current && !signal?.aborted) {
        setError((requestError as Error).name === "AbortError"
          ? "Performance request timed out. Try refreshing."
          : (requestError as Error).message);
      }
    } finally {
      if (request === requestRef.current) {
        setLoading(false);
      }
    }
  }, [gpuQuery, metricQuery, rangeSeconds, selectedNodeCapable, selectedNodeId, visible]);

  useEffect(() => {
    const controller = new AbortController();
    let timer = 0;
    let first = true;
    const refresh = async () => {
      await fetchPerformance(controller.signal, !first && live);
      first = false;
      if (live && visible && !controller.signal.aborted) {
        timer = window.setTimeout(() => void refresh(), liveRefreshMs);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [fetchPerformance, live, liveRefreshMs, refreshKey, visible]);

  useEffect(() => {
    if (!visible || !selection || !selectedNode || !gpuQuery || !metricQuery) {
      setSelectionPayload(null);
      return;
    }
    const controller = new AbortController();
    const params = new URLSearchParams({
      node_id: selectedNode.node_id,
      gpu_uuid: gpuQuery,
      metrics: metricQuery,
      since: String(selection.from),
      until: String(selection.to),
      summary_only: "true",
    });
    void requestPerformance(params, controller.signal)
      .then(setSelectionPayload)
      .catch(() => undefined);
    return () => controller.abort();
  }, [visible, gpuQuery, metricQuery, selectedNode?.node_id, selection]);

  const selectRange = useCallback((next: Selection) => {
    setSelection(next);
    setLive(false);
  }, []);

  function toggleCollapsed(id: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      next.has(id) ? next.delete(id) : next.add(id);
      window.localStorage.setItem(COLLAPSE_KEY, JSON.stringify(Array.from(next)));
      return next;
    });
  }

  function setAllCollapsed(value: boolean) {
    const next = new Set<string>();
    if (value) {
      for (const group of visibleGroups) {
        next.add(`group:${group.id}`);
      }
    }
    setCollapsed(next);
    window.localStorage.setItem(COLLAPSE_KEY, JSON.stringify(Array.from(next)));
  }

  function resumeLive() {
    setSelection(null);
    setSelectionPayload(null);
    setLive(true);
    setRefreshKey((previous) => previous + 1);
  }

  function openGuide(metricId: PerformanceMetricId | null, trigger: HTMLElement) {
    guideTriggerRef.current = trigger;
    setGuideMetricId(metricId);
    setGuideOpen(true);
    updateGuideLocation({ open: true, metricId, locale: guideLocale, push: !guideOpen });
  }

  function selectGuideMetric(metricId: PerformanceMetricId) {
    setGuideMetricId(metricId);
    updateGuideLocation({ open: true, metricId, locale: guideLocale, push: false });
  }

  function changeGuideLocale(locale: GuideLocale) {
    setGuideLocale(locale);
    window.localStorage.setItem(GUIDE_LOCALE_KEY, locale);
    updateGuideLocation({ open: true, metricId: guideMetricId, locale, push: false });
  }

  function closeGuide() {
    setGuideOpen(false);
    setGuideMetricId(null);
    if (window.history.state?.constellaGuide) {
      window.history.back();
    } else {
      updateGuideLocation({ open: false, metricId: null, locale: guideLocale, push: false });
    }
    window.requestAnimationFrame(() => guideTriggerRef.current?.focus());
  }

  return (
    <section class="performance-page" hidden={!visible}>
      <div class="performance-head">
        <div>
          <span class="section-kicker">High-resolution hardware telemetry</span>
          <h2>Accelerator performance</h2>
          <p>Compare synchronized compute, memory and non-Tensor pipelines. Drag any chart to analyze one interval.</p>
        </div>
        <div class="performance-actions">
          <button
            type="button"
            class="guide-entry"
            onClick={(event) => openGuide(null, event.currentTarget)}
          >Guide</button>
          <button type="button" class="section-toggle" onClick={() => setAllCollapsed(false)}>Expand all</button>
          <button type="button" class="section-toggle" onClick={() => setAllCollapsed(true)}>Collapse all</button>
        </div>
      </div>

      <div class="performance-toolbar">
        <label>
          <span>Node</span>
          <select value={nodeId} onChange={(event) => setNodeId(event.currentTarget.value)}>
            {nodes.map((node) => (
              <option key={node.node_id} value={node.node_id}>
                {node.node_id} · {profileLabel(node)}
              </option>
            ))}
          </select>
        </label>
        <div class="gpu-switcher" aria-label="GPU selection">
          <span>GPU</span>
          <div>
            {(selectedNode?.gpus || []).map((gpu) => (
              <button
                key={gpu.uuid}
                type="button"
                class={gpuUuids.has(gpu.uuid) ? "is-active" : ""}
                aria-pressed={gpuUuids.has(gpu.uuid)}
                onClick={() => setGpuUuids(toggleValue(gpuUuids, gpu.uuid))}
              >
                GPU{gpu.index}
              </button>
            ))}
            <button
              type="button"
              class={Boolean(selectedNode?.gpus.length) && gpuUuids.size === selectedNode?.gpus.length ? "is-active" : ""}
              onClick={() => setGpuUuids(new Set(selectedNode?.gpus.map((gpu) => gpu.uuid) || []))}
            >All</button>
            <button type="button" onClick={() => setGpuUuids(new Set())}>Clear</button>
          </div>
        </div>
        <div class="performance-ranges" role="group" aria-label="Time range">
          {[5, 15, 60, 120].map((minutes) => (
            <button
              key={minutes}
              type="button"
              class={rangeSeconds === minutes * 60 ? "is-active" : ""}
              onClick={() => setRangeSeconds(minutes * 60)}
            >
              {minutes < 60 ? `${minutes}m` : `${minutes / 60}h`}
            </button>
          ))}
        </div>
        <button type="button" class={`live-control ${live ? "is-active" : ""}`} onClick={resumeLive}>
          {live ? "Live" : "Resume live"}
        </button>
      </div>

      {selection ? (
        <div class="selection-strip">
          <span>Selected interval</span>
          <strong>{formatClock(selection.from)} to {formatClock(selection.to)}</strong>
          <button type="button" onClick={() => { setSelection(null); setSelectionPayload(null); }}>Clear</button>
        </div>
      ) : null}

      {!selectedNode ? (
        <div class="empty-panel">Waiting for cluster nodes</div>
      ) : !selectedNode.performance_profiles?.includes(PROFILE) ? (
        <div class="empty-panel">Detailed performance is not available for this hardware profile. Base monitoring remains active.</div>
      ) : !gpuUuids.size ? (
        <div class="empty-panel">Select at least one GPU.</div>
      ) : error ? (
        <div class="empty-panel">{error}</div>
      ) : payload?.enabled === false ? (
        <div class="empty-panel">High-resolution performance caching is disabled for this service.</div>
      ) : (
        <div class={`performance-groups ${loading && !payload ? "is-loading" : ""}`}>
          {visibleGroups.map((group) => {
            const groupId = `group:${group.id}`;
            const groupCollapsed = collapsed.has(groupId);
            return (
              <section key={group.id} class={`performance-group group-${group.id} ${groupCollapsed ? "is-collapsed" : ""}`}>
                <button type="button" class="performance-group-head" onClick={() => toggleCollapsed(groupId)}>
                  <span>{group.label}</span>
                  <small>{groupCollapsed ? "Expand" : `${group.metrics.length} metric${group.metrics.length === 1 ? "" : "s"} · Collapse`}</small>
                </button>
                {!groupCollapsed ? (
                  <div class="performance-chart-grid">
                    {group.metrics.map((metric) => {
                      const chartId = `chart:${metric.id}`;
                      return (
                        <PerformanceChart
                          key={metric.id}
                          definition={metric}
                          series={payload?.series || []}
                          statsSeries={selectionPayload?.series || payload?.series || []}
                          collapsed={collapsed.has(chartId)}
                          selection={selection}
                          onSelection={selectRange}
                          onToggle={() => toggleCollapsed(chartId)}
                          onGuide={(trigger) => openGuide(metric.id, trigger)}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
      {guideOpen ? (
        <Suspense fallback={<p role="status">Loading guide…</p>}><GuideDrawer
          locale={guideLocale}
          activeMetricId={guideMetricId}
          onLocaleChange={changeGuideLocale}
          onMetricSelect={selectGuideMetric}
          onClose={closeGuide}
        /></Suspense>
      ) : null}
    </section>
  );
});

function PerformanceChart({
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

function toggleValue(values: Set<string>, value: string) {
  const next = new Set(values);
  next.has(value) ? next.delete(value) : next.add(value);
  return next;
}

function readCollapsed() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(COLLAPSE_KEY) || "[]");
    return new Set<string>(Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set<string>();
  }
}

function readGpuSelection(nodeId: string): string[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(`constella.performance.gpus.${nodeId}`) || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function formatClock(timestamp: number) {
  return formatPerformanceTime(timestamp, false);
}

function formatTooltipTime(timestamp: number) {
  return formatPerformanceTime(timestamp, true);
}

const performanceTimeFormatters = [false, true].map((includeDate) => new Intl.DateTimeFormat("en-GB", {
  ...(includeDate ? { month: "short", day: "2-digit" } as const : {}),
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
}));

function formatPerformanceTime(timestamp: number, includeDate: boolean) {
  return performanceTimeFormatters[Number(includeDate)].format(timestamp * 1000);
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

async function requestPerformance(params: URLSearchParams, signal?: AbortSignal) {
  if (!params.has("summary_only")) params.set("view", "chart");
  type WireMetric = MetricPayload | { summary: MetricSummary; values: (number | null)[] };
  type WireSeries = Omit<PerformanceSeries, "metrics"> & { times?: number[]; metrics: Record<string, WireMetric> };
  const payload = await fetchJson<Omit<PerformancePayload, "series"> & { series: WireSeries[] }>(
    `/api/highres/performance?${params}`, { signal },
  );
  let fullResolution = payload.series?.length > 0;
  const series = (payload.series ?? []).map(({ times, metrics, ...gpu }): PerformanceSeries => {
    if (!times) fullResolution = false;
    return {
      ...gpu,
      metrics: Object.fromEntries(Object.entries(metrics).map(([key, metric]) => {
        if ("points" in metric) {
          fullResolution = false;
          return [key, metric];
        }
        if (!times || times.length !== metric.values.length) throw new Error("Invalid performance time axis");
        return [key, { summary: metric.summary, points: times.map((t, i) => [t, metric.values[i]]) }];
      })),
    };
  });
  return { ...payload, series, fullResolution };
}

function summarizePoints(points: [number, number | null][]): MetricSummary {
  const valid: number[] = [];
  let sum = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const v = points[i][1];
    if (v != null && Number.isFinite(v)) {
      valid.push(v);
      sum += v;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  const count = valid.length;
  if (!count) {
    return { avg: null, min: null, max: null, p95: null, sample_count: 0, expected_count: points.length, coverage: 0 };
  }
  valid.sort((a, b) => a - b);
  const round = (v: number) => Math.round(v * 1000) / 1000;
  const p95Idx = Math.ceil((count * 95) / 100) - 1;
  return {
    avg: round(sum / count),
    min: round(minVal),
    max: round(maxVal),
    p95: round(valid[p95Idx]),
    sample_count: count,
    expected_count: points.length,
    coverage: Math.round((count * 10000) / points.length) / 100,
  };
}

function mergeIncrementalPerformance(
  base: PerformancePayload,
  delta: PerformancePayload,
  windowSince: number,
  windowUntil: number,
): PerformancePayload | null {
  if (!delta.fullResolution || base.series.length !== delta.series.length) {
    return null;
  }
  const deltaByGpu = new Map(delta.series.map((s) => [s.gpu_uuid, s]));
  const mergedSeries: PerformanceSeries[] = [];
  for (const prevGpu of base.series) {
    const nextGpu = deltaByGpu.get(prevGpu.gpu_uuid);
    if (!nextGpu) return null;
    const mergedMetrics: Record<string, MetricPayload> = {};
    for (const [metricId, prevMetric] of Object.entries(prevGpu.metrics)) {
      const nextMetric = nextGpu.metrics[metricId];
      const prevPoints = prevMetric.points;
      let startIdx = 0;
      while (startIdx < prevPoints.length && prevPoints[startIdx][0] < windowSince) {
        startIdx++;
      }
      const combined: [number, number | null][] = startIdx > 0 ? prevPoints.slice(startIdx) : prevPoints.slice();
      const lastTs = combined.length ? combined[combined.length - 1][0] : -Infinity;
      if (nextMetric) {
        for (const pt of nextMetric.points) {
          if (pt[0] > lastTs && pt[0] >= windowSince && pt[0] <= windowUntil) {
            combined.push(pt);
          }
        }
      }
      if (combined.length > POINTS_PER_SERIES) {
        return null;
      }
      mergedMetrics[metricId] = {
        points: combined,
        summary: summarizePoints(combined),
      };
    }
    mergedSeries.push({
      ...nextGpu,
      metrics: mergedMetrics,
    });
  }
  return {
    ...delta,
    since: windowSince,
    until: windowUntil,
    series: mergedSeries,
    fullResolution: true,
  };
}

function profileLabel(node: PerformanceNode) {
  const profiles = node.performance_profiles || [];
  if (profiles.includes(PROFILE)) {
    return "NVIDIA GPM";
  }
  return profiles.length ? `unsupported: ${profiles.join(", ")}` : "base telemetry";
}

function parseMetricId(value: string | null): PerformanceMetricId | null {
  return value && PERFORMANCE_METRIC_IDS.includes(value as PerformanceMetricId)
    ? value as PerformanceMetricId
    : null;
}

function parseGuideLocale(value: string | null): GuideLocale | null {
  if (value === "zh-CN" || value === "en") {
    return value;
  }
  return null;
}

function readGuideLocale(params: URLSearchParams): GuideLocale {
  const queryLocale = parseGuideLocale(params.get("lang"));
  if (queryLocale) {
    return queryLocale;
  }
  const savedLocale = parseGuideLocale(window.localStorage.getItem(GUIDE_LOCALE_KEY));
  if (savedLocale) {
    return savedLocale;
  }
  return window.navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function updateGuideLocation({
  open,
  metricId,
  locale,
  push,
}: {
  open: boolean;
  metricId: PerformanceMetricId | null;
  locale: GuideLocale;
  push: boolean;
}) {
  const params = new URLSearchParams(window.location.search);
  if (open) {
    params.set("guide", "performance");
    params.set("lang", locale);
    if (metricId) {
      params.set("metric", metricId);
    } else {
      params.delete("metric");
    }
  } else {
    params.delete("guide");
    params.delete("metric");
    params.delete("lang");
  }
  const state = { ...(window.history.state || {}) } as Record<string, unknown>;
  if (open) {
    state.constellaGuide = true;
  } else {
    delete state.constellaGuide;
  }
  const query = params.toString();
  const url = `${window.location.pathname}${query ? `?${query}` : ""}`;
  if (push) {
    window.history.pushState(state, "", url);
  } else {
    window.history.replaceState(state, "", url);
  }
}
