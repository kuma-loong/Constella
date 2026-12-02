import { createAnalyticsView } from "./analytics-view";
import { createNodeHistoryCache } from "./node-history-cache";
import {
  escapeAttr,
  escapeHtml,
  fmtDuration,
  fmtGiB,
  fmtMiBPerSecond,
  fmtNumber,
  fmtPct,
  DISPLAY_TIME_ZONE,
  formatBucket,
  formatTime,
} from "./format";
import uPlot from "uplot";
import { fetchJson, HistoryTimeout, RequestError } from "./requests";
import "uplot/dist/uPlot.min.css";

export type Route =
  | { kind: "overview" }
  | { kind: "jobs" }
  | { kind: "performance" }
  | { kind: "node"; nodeId: string };

type JobResolution = "auto" | "20s" | "2m" | "1h";
type JobSearchPayload = { enabled: boolean; items?: JobItem[] };

const JOB_RESOLUTIONS: { key: JobResolution; label: string }[] = [
  { key: "auto", label: "Auto" },
  { key: "20s", label: "20s" },
  { key: "2m", label: "2m" },
  { key: "1h", label: "1h" },
];
const JOB_CHART_PX_PER_POINT = 1.8;

type AnalyticsMeta = {
  enabled: boolean;
  generated_at?: number;
  range_start?: number;
  range_end?: number;
  timezone?: string;
  bucket_seconds?: number;
};

type OverviewAnalytics = AnalyticsMeta & {
  user_gpu_hours?: UserGpuHours[];
  job_rankings?: JobRanking[];
  anomalies?: AnomalyItem[];
};

type UserGpuHours = {
  user: string;
  gpu_hours: number;
  weighted_gpu_hours: number;
  task_count: number;
  job_count: number;
  last_seen_at: number;
  top_gpu_models: { name: string; gpu_hours: number }[];
};

type JobRanking = {
  job_key: string;
  user: string;
  node_id: string;
  task_name: string;
  started_at: number;
  last_seen_at: number;
  duration_seconds: number;
  gpu_count: number;
  session_count: number;
  gpu_hours: number;
  weighted_gpu_hours: number;
  status: string;
};

type AnomalyItem = {
  user: string;
  node_id: string;
  task_name: string;
  duration_seconds: number;
  gpu_memory_gb: number;
  recent_avg_gpu_utilization: number;
  idle_tail_seconds: number;
  gpu_uuids: string[];
  gpu_indices?: number[];
  pids?: number[];
  last_seen_at: number;
  reason: string;
};

type NodeAnalytics = AnalyticsMeta & {
  node_id?: string;
  times?: number[];
  gpus?: AnalyticsGpu[];
  series?: AnalyticsSeries[];
  heatmap?: AnalyticsHeatmap[];
  heatmap_bucket_seconds?: number;
};

type AnalyticsGpu = {
  uuid: string;
  gpu_index: number;
  name: string;
  memory_total_mb: number;
};

type AnalyticsPoint = {
  bucket_start: number;
  avg_gpu_utilization: number;
  max_gpu_utilization: number;
  avg_memory_used_mb: number;
  max_memory_used_mb: number;
  avg_power_watts: number;
  max_power_watts: number;
  avg_temperature_c: number;
  max_temperature_c: number;
  sample_count: number;
};

type AnalyticsSeries = {
  gpu_uuid: string;
  gpu_index: number | null;
  gpu_name: string | null;
  points?: AnalyticsPoint[];
  columns?: (number | null)[][];
};

type JobItem = {
  job_key: string;
  user: string;
  node_id: string;
  task_name: string;
  started_at: number;
  last_seen_at: number;
  duration_seconds: number;
  status: string;
  session_count: number;
  gpu_count: number;
  pids: number[];
  gpus: {
    node_id: string;
    gpu_uuid: string;
    gpu_index: number | null;
    gpu_name: string | null;
  }[];
};

type JobPoint = Partial<AnalyticsPoint> & {
  bucket_start: number;
  sampled_at?: number;
  utilization_gpu?: number;
  memory_used_mb?: number;
  power_watts?: number;
  temperature_c?: number;
  performance?: Partial<Record<PerformanceMetric, number | null>>;
};

type JobCurveSeries = {
  node_id: string;
  gpu_uuid: string;
  gpu_index: number | null;
  gpu_name: string | null;
  label: string;
  points: JobPoint[];
};

type JobCurve = AnalyticsMeta & {
  source?: "high_res_memory" | "rollup" | "mixed";
  job_key?: string;
  job?: JobItem;
  range_start?: number;
  range_end?: number;
  coverage_start?: number | null;
  coverage_end?: number | null;
  cache_retention_seconds?: number;
  resolution_seconds?: number | null;
  resolution_mode?: string;
  expired?: boolean;
  warnings?: string[];
  series?: JobCurveSeries[];
};

type PerformanceJobCurve = Omit<JobCurve, "series"> & {
  series?: Array<{
    node_id: string;
    gpu_uuid: string;
    gpu_index: number | null;
    gpu_name?: string | null;
    name?: string | null;
    label?: string;
    metrics: Partial<Record<PerformanceMetric, { points: [number, number | null][] }>>;
  }>;
};

type AnalyticsHeatmap = {
  gpu_uuid: string;
  gpu_index: number | null;
  gpu_name: string | null;
  buckets: Pick<
    AnalyticsPoint,
    "bucket_start" | "avg_gpu_utilization" | "max_gpu_utilization" | "avg_memory_used_mb" | "sample_count"
  >[];
};

type NodeMetric =
  | "avg_gpu_utilization"
  | "avg_memory_used_mb"
  | "avg_power_watts"
  | "avg_temperature_c";

type PerformanceMetric =
  | "nvidia.gpm.sm_active"
  | "nvidia.gpm.sm_occupancy"
  | "nvidia.gpm.tensor_active"
  | "nvidia.gpm.dram_bw_active"
  | "nvidia.gpm.fp16_non_tensor_active"
  | "nvidia.gpm.fp32_non_tensor_active"
  | "nvidia.gpm.fp64_non_tensor_active"
  | "nvidia.gpm.pcie_tx_per_second"
  | "nvidia.gpm.pcie_rx_per_second"
  | "nvidia.gpm.nvlink_tx_per_second"
  | "nvidia.gpm.nvlink_rx_per_second";

type ChartMetric = NodeMetric | PerformanceMetric;

type JobSearchFilters = {
  query: string;
  pid: number | null;
  nodeId: string;
  since: number | null;
};

type AnalyticsControllerOptions = {
  chartView?: boolean;
  overviewElement: HTMLElement;
  nodeElement: HTMLElement;
  jobElement: HTMLElement;
  currentRoute: () => Route;
  renderIcons: () => void;
  requestHeaders?: HeadersInit;
  onAuthenticationRequired?: () => void;
};

const OVERVIEW_RANGES = ["24h", "7d", "30d"];
const NODE_RANGES = ["1h", "24h", "7d", "30d"];
const HEATMAP_HOURS = 12;
const HEATMAP_RANGE = "24h";
const HOUR_SECONDS = 60 * 60;
const ABNORMAL_MEMORY_MB = 20 * 1024;
const ABNORMAL_GPU_UTILIZATION = 5;
const NODE_METRICS: { key: NodeMetric; label: string; max?: number }[] = [
  { key: "avg_gpu_utilization", label: "Utilization", max: 100 },
  { key: "avg_memory_used_mb", label: "Memory" },
  { key: "avg_power_watts", label: "Power" },
  { key: "avg_temperature_c", label: "Temp", max: 100 },
];
const PERFORMANCE_METRICS: { key: PerformanceMetric; label: string; max?: number }[] = [
  { key: "nvidia.gpm.sm_active", label: "SM", max: 100 },
  { key: "nvidia.gpm.sm_occupancy", label: "Occupancy", max: 100 },
  { key: "nvidia.gpm.tensor_active", label: "Tensor", max: 100 },
  { key: "nvidia.gpm.dram_bw_active", label: "DRAM", max: 100 },
  { key: "nvidia.gpm.fp16_non_tensor_active", label: "FP16", max: 100 },
  { key: "nvidia.gpm.fp32_non_tensor_active", label: "FP32", max: 100 },
  { key: "nvidia.gpm.fp64_non_tensor_active", label: "FP64", max: 100 },
  { key: "nvidia.gpm.pcie_tx_per_second", label: "PCIe TX" },
  { key: "nvidia.gpm.pcie_rx_per_second", label: "PCIe RX" },
  { key: "nvidia.gpm.nvlink_tx_per_second", label: "NVLink TX" },
  { key: "nvidia.gpm.nvlink_rx_per_second", label: "NVLink RX" },
];
const JOB_METRICS = [...NODE_METRICS, ...PERFORMANCE_METRICS];
const CHART_COLORS = [
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--chart-6",
  "--chart-7",
  "--chart-8",
];

export function createAnalyticsController({
  chartView = false,
  overviewElement,
  nodeElement,
  jobElement,
  currentRoute,
  renderIcons,
  requestHeaders,
  onAuthenticationRequired,
}: AnalyticsControllerOptions) {
  let overviewRange = "7d";
  let overviewPayload: OverviewAnalytics | null = null;
  let overviewKey = "";
  let overviewLoading = false;
  let overviewError = "";
  let overviewRequest: AbortController | null = null;
  let overviewPendingRange = "";
  let overviewRetryTimer = 0;
  let overviewLoadedAt = 0;
  let nodeRange = "24h";
  let nodeMetric: NodeMetric = "avg_gpu_utilization";
  const selectedGpuUuids = new Set<string>();
  let nodePayload: NodeAnalytics | null = null;
  let nodeHeatmapPayload: NodeAnalytics | null = null;
  let nodeKey = "";
  let nodeId = "";
  const nodeResponses = createNodeHistoryCache<NodeAnalytics>();
  let nodeLoading = false;
  let nodeHeatmapLoading = false;
  let nodeError = "";
  let nodeHeatmapError = "";
  let nodeRequest: AbortController | null = null;
  let nodeChart: uPlot | null = null;
  let nodeChartResize: ResizeObserver | null = null;
  let jobQuery = "";
  let jobFilters: JobSearchFilters = emptyJobSearchFilters();
  let jobPayload: JobSearchPayload | null = null;
  let jobKey = "";
  let jobsLoading = false;
  let selectedJobKey = "";
  let jobCurvePayload: JobCurve | null = null;
  let jobCurveKey = "";
  let jobCurveLoading = false;
  let jobCurveRequest = 0;
  let jobMetric: ChartMetric = "avg_gpu_utilization";
  let jobResolution: JobResolution = "auto";
  const selectedJobGpuUuids = new Set<string>();
  let jobChartExpanded = false;
  let jobChart: uPlot | null = null;
  let jobChartResize: ResizeObserver | null = null;
  let jobModalChart: uPlot | null = null;
  let jobModalChartResize: ResizeObserver | null = null;

  const overviewView = createAnalyticsView(overviewElement);
  const nodeView = createAnalyticsView(nodeElement, destroyNodeChart);
  const jobView = createAnalyticsView(jobElement, destroyJobChart);

  function handleClick(target: HTMLButtonElement) {
    const action = target.dataset.analyticsAction;
    if (action === "overview-range" && target.dataset.range) {
      if (overviewRange === target.dataset.range) return true;
      overviewRange = target.dataset.range;
      overviewPayload = null;
      overviewKey = "";
      renderOverview();
      void fetchOverview();
      return true;
    }
    if (action === "node-range" && target.dataset.range) {
      nodeRange = target.dataset.range;
      void fetchNode(currentRoute());
      return true;
    }
    if (action === "node-metric" && target.dataset.metric) {
      nodeMetric = target.dataset.metric as NodeMetric;
      renderNode(currentRoute());
      return true;
    }
    if (action === "node-gpu") {
      updateSelectedGpu(target.dataset.gpuUuid || null);
      renderNode(currentRoute());
      return true;
    }
    if (action === "job-refresh") {
      jobKey = "";
      jobCurveKey = "";
      void fetchJobs();
      if (selectedJobKey) {
        void fetchJobCurve(selectedJobKey);
      }
      return true;
    }
    if (action === "job-select" && target.dataset.jobKey) {
      selectedJobKey = target.dataset.jobKey;
      jobCurvePayload = null;
      jobCurveKey = "";
      selectedJobGpuUuids.clear();
      jobChartExpanded = false;
      renderJobs();
      void fetchJobCurve(selectedJobKey);
      return true;
    }
    if (action === "job-resolution" && target.dataset.resolution) {
      jobResolution = normalizeJobResolution(target.dataset.resolution);
      jobCurvePayload = null;
      jobCurveKey = "";
      jobChartExpanded = false;
      renderJobs();
      if (selectedJobKey) {
        void fetchJobCurve(selectedJobKey);
      }
      return true;
    }
    if (action === "job-gpu") {
      updateSelectedJobGpu(target.dataset.gpuUuid || null);
      renderJobs();
      return true;
    }
    if (action === "job-expand") {
      jobChartExpanded = true;
      renderJobs();
      return true;
    }
    if (action === "job-collapse") {
      jobChartExpanded = false;
      renderJobs();
      return true;
    }
    if (action === "overview-refresh") {
      overviewRequest?.abort();
      overviewRequest = null;
      overviewKey = "";
      void fetchOverview();
      return true;
    }
    if (action === "node-refresh") {
      void fetchNode(currentRoute(), true);
      return true;
    }
    return false;
  }

  function handleChange(target: HTMLSelectElement) {
    if (!target.matches("[data-job-metric]")) {
      return false;
    }
    const nextMetric = target.value as ChartMetric;
    if (!JOB_METRICS.some((item) => item.key === nextMetric) || nextMetric === jobMetric) {
      return false;
    }
    const kindChanged = isPerformanceMetric(jobMetric) !== isPerformanceMetric(nextMetric);
    jobMetric = nextMetric;
    if (kindChanged) {
      jobCurvePayload = null;
      jobCurveKey = "";
    }
    renderJobs();
    if (kindChanged && selectedJobKey) {
      void fetchJobCurve(selectedJobKey);
    }
    return true;
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && jobChartExpanded) {
      event.preventDefault();
      jobChartExpanded = false;
      renderJobs();
      return true;
    }
    return false;
  }

  function handleSubmit(target: HTMLFormElement) {
    if (!target.matches("[data-job-search-form]")) {
      return false;
    }
    submitJobSearch();
    return true;
  }

  function submitJobSearch() {
    const input = jobElement.querySelector<HTMLInputElement>("[data-job-query]");
    jobQuery = input?.value.trim() || "";
    jobFilters = { ...emptyJobSearchFilters(), query: jobQuery };
    window.history.replaceState(
      window.history.state,
      "",
      jobQuery ? `/jobs?q=${encodeURIComponent(jobQuery)}` : "/jobs",
    );
    jobKey = "";
    selectedJobKey = "";
    selectedJobGpuUuids.clear();
    jobChartExpanded = false;
    jobCurvePayload = null;
    jobCurveKey = "";
    renderJobs();
    void fetchJobs();
  }

  function syncJobsLocation(search: string) {
    const params = new URLSearchParams(search);
    jobFilters = {
      query: params.get("q")?.trim() || "",
      pid: finiteInteger(params.get("pid")),
      nodeId: params.get("node_id")?.trim() || "",
      since: finiteNumber(params.get("since")),
    };
    jobQuery = jobFilters.query || (jobFilters.pid == null ? "" : String(jobFilters.pid));
    jobPayload = null;
    jobKey = "";
    selectedJobKey = params.get("job_key") || "";
    selectedJobGpuUuids.clear();
    jobChartExpanded = false;
    jobCurvePayload = null;
    jobCurveKey = "";
  }

  async function fetchOverview(force = false, failures = 0) {
    window.clearTimeout(overviewRetryTimer);
    const key = overviewRange;
    if (!force && overviewKey === key && Date.now() - overviewLoadedAt < 60_000) return;
    if (overviewRequest && overviewPendingRange === key) return;
    overviewRequest?.abort();
    const request = new AbortController();
    overviewRequest = request;
    overviewPendingRange = key;
    overviewKey = "";
    overviewLoading = true;
    overviewError = "";
    renderOverview();
    try {
      const payload = await fetchJson<OverviewAnalytics>(
        `/api/analytics/overview?range=${encodeURIComponent(overviewRange)}`,
        { signal: request.signal, headers: requestHeaders, monitorDownload: true },
      );
      if (overviewRequest !== request) return;
      overviewPayload = payload;
      overviewKey = key;
      overviewLoadedAt = Date.now();
    } catch (error) {
      if (overviewRequest !== request || request.signal.aborted) return;
      if (error instanceof RequestError && error.status === 401) onAuthenticationRequired?.();
      const http = error instanceof RequestError ? error : null;
      const reason = http ? `HTTP ${http.status}` : error instanceof HistoryTimeout ? error.message : "network or response error";
      const retry = http ? [408, 429, 502, 503, 504].includes(http.status) : !(error instanceof SyntaxError);
      overviewError = `History could not be loaded (${reason}). ${retry ? "Retrying automatically." : "Retry with Refresh analytics."}`;
      if (http?.requestId) overviewError += ` Request ID: ${http.requestId}`;
      if (retry) {
        const delay = Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
        overviewRetryTimer = window.setTimeout(() => {
          if (!document.hidden && !overviewElement.hidden && navigator.onLine && currentRoute().kind === "overview" && overviewRange === key) {
            void fetchOverview(true, failures + 1);
          }
        }, delay);
      }
    } finally {
      if (overviewRequest === request) {
        overviewRequest = null;
        overviewLoading = false;
        renderOverview();
        renderIcons();
      }
    }
  }

  async function fetchNode(route: Route, force = false) {
    if (route.kind !== "node") return;
    const range = nodeRange;
    const key = `${route.nodeId}:${range}`;
    const heatmapKey = chartView ? key : `${route.nodeId}:${HEATMAP_RANGE}`;
    if (force) { nodeResponses.delete(key); nodeResponses.delete(heatmapKey); }
    const history = nodeResponses.get(key);
    const heatmap = nodeResponses.get(heatmapKey);
    if (history && heatmap && history === nodePayload && heatmap === nodeHeatmapPayload && nodeKey === key && !nodeError && !nodeHeatmapError) return;
    if (!force && nodeRequest && nodeKey === key) return;
    nodeRequest?.abort();
    const request = new AbortController();
    nodeRequest = request;
    const sameNode = nodeId === route.nodeId;
    if (!sameNode) selectedGpuUuids.clear();
    nodePayload = history || (sameNode && nodeKey === key ? nodePayload : null);
    nodeHeatmapPayload = heatmap || (sameNode ? nodeHeatmapPayload : null);
    nodeId = route.nodeId;
    nodeKey = key;
    nodeError = nodeHeatmapError = "";
    nodeLoading = !history;
    nodeHeatmapLoading = !heatmap;
    const paint = () => {
      const active = currentRoute();
      if (active.kind === "node" && active.nodeId === route.nodeId) { renderNode(active); renderIcons(); }
    };
    paint();
    if (history && heatmap) { nodeRequest = null; return; }
    const update = async (part: "history" | "heatmap" | "both", period: string) => {
      const requestedAt = Date.now();
      try {
        const value = await fetchJson<NodeAnalytics>(
          `/api/analytics/node/${encodeURIComponent(route.nodeId)}?${chartView ? "view=chart&" : ""}range=${encodeURIComponent(period)}`,
          { signal: request.signal, headers: requestHeaders, monitorDownload: true },
        );
        if (nodeRequest !== request || request.signal.aborted) return;
        nodeResponses.set(`${route.nodeId}:${period}`, value, requestedAt);
        if (part !== "heatmap") nodePayload = value;
        if (part !== "history") nodeHeatmapPayload = value;
      } catch (error) {
        if (nodeRequest !== request || request.signal.aborted) return;
        if (error instanceof RequestError && error.status === 401) onAuthenticationRequired?.();
        if (part !== "heatmap") nodeError = "History could not be loaded. Showing any previously loaded data. Retry with Refresh history.";
        if (part !== "history") nodeHeatmapError = "Heatmap could not be loaded. Showing any previously loaded data. Retry with Refresh history.";
      } finally {
        if (nodeRequest === request) {
          if (part !== "heatmap") nodeLoading = false;
          if (part !== "history") nodeHeatmapLoading = false;
          paint();
        }
      }
    };
    await Promise.all(chartView || range === HEATMAP_RANGE
      ? [update("both", range)]
      : [!history && update("history", range), !heatmap && update("heatmap", HEATMAP_RANGE)]);
    if (nodeRequest === request) nodeRequest = null;
  }

  async function fetchJobs() {
    const key = JSON.stringify(jobFilters);
    if (jobsLoading || jobKey === key) {
      return;
    }
    jobsLoading = true;
    renderJobs();
    const params = new URLSearchParams({ limit: "80" });
    const locationParams = new URLSearchParams(location.search);
    if (locationParams.has("job_key") || locationParams.get("range") === "30d") {
      params.set("recent_seconds", "2592000");
    }
    if (jobFilters.query) {
      params.set("q", jobFilters.query);
    }
    if (jobFilters.pid != null) {
      params.set("pid", String(jobFilters.pid));
    }
    if (jobFilters.nodeId) {
      params.set("node_id", jobFilters.nodeId);
    }
    if (jobFilters.since != null) {
      params.set("since", String(jobFilters.since));
    }
    try {
      jobPayload = await fetchJson<JobSearchPayload>(`/api/highres/jobs?${params.toString()}`, { headers: requestHeaders });
      jobKey = key;
      if (!selectedJobKey && jobPayload.items?.length) {
        selectedJobKey = jobPayload.items[0].job_key;
      }
      if (selectedJobKey) void fetchJobCurve(selectedJobKey);
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) onAuthenticationRequired?.();
      jobPayload = { enabled: false };
      jobKey = "";
    } finally {
      jobsLoading = false;
      renderJobs();
      renderIcons();
    }
  }

  async function fetchJobCurve(key: string) {
    const performance = isPerformanceMetric(jobMetric);
    const curveKey = `${key}:${jobResolution}:${performance ? "performance" : "base"}`;
    if (!key || jobCurveKey === curveKey) {
      return;
    }
    const request = ++jobCurveRequest;
    jobCurveLoading = true;
    renderJobs();
    try {
      const params = new URLSearchParams({ resolution: jobResolution });
      if (performance) {
        params.set("metrics", PERFORMANCE_METRICS.map((item) => item.key).join(","));
      }
      const endpoint = performance ? "performance" : "gpu";
      const nextPayload = await fetchJson<JobCurve | PerformanceJobCurve>(`/api/highres/jobs/${encodeURIComponent(key)}/${endpoint}?${params.toString()}`, {
        headers: requestHeaders,
      });
      if (request === jobCurveRequest) {
        jobCurvePayload = performance ? normalizePerformanceJobCurve(nextPayload as PerformanceJobCurve) : nextPayload as JobCurve;
        jobCurveKey = curveKey;
        if (nextPayload.resolution_mode === "1h") jobResolution = "1h";
      }
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) onAuthenticationRequired?.();
      if (request === jobCurveRequest) {
        jobCurvePayload = { enabled: false, series: [] };
        jobCurveKey = "";
      }
    } finally {
      if (request === jobCurveRequest) {
        jobCurveLoading = false;
        renderJobs();
        renderIcons();
      }
    }
  }

  function renderOverview() {
    const payload = overviewPayload;
    const disabled = payload && payload.enabled === false;
    overviewView.render(`
      <div class="analytics-head" data-view-key="header">
        <div>
          <span class="section-kicker">History</span>
          <h2>Usage and jobs</h2>
          <p>${disabled ? "SQLite history is not enabled" : overviewError && !payload ? "History unavailable" : metaText(payload)}</p>
        </div>
        <div class="analytics-actions">
          ${rangeButtons(OVERVIEW_RANGES, overviewRange, "overview-range")}
          <button class="icon-button" type="button" data-analytics-action="overview-refresh" aria-label="Refresh analytics" title="Refresh analytics">
            <i data-lucide="refresh-cw"></i>
          </button>
        </div>
      </div>
      ${overviewError ? `<div role="alert">${escapeHtml(overviewError)}</div>` : ""}
      ${
        disabled
          ? disabledAnalytics("Enable DB_PATH to show historical usage without changing the realtime path.")
          : payload ? overviewBody(payload) : overviewLoading ? loadingPanel("loading historical usage") : ""
      }
    `);
  }

  function renderNode(route: Route) {
    if (route.kind !== "node") {
      nodeView.render("");
      return;
    }
    syncSelectedGpu();
    const payload = nodePayload;
    const disabled = payload && payload.enabled === false;
    nodeView.render(`
      <div class="analytics-head" data-view-key="header">
        <div>
          <span class="section-kicker">Node history</span>
          <h2>${escapeHtml(route.nodeId)} trends and heatmap</h2>
          <p>${disabled ? "SQLite history is not enabled" : metaText(payload)}</p>
        </div>
        <div class="analytics-actions">
          ${rangeButtons(NODE_RANGES, nodeRange, "node-range")}
          ${metricButtons(nodeMetric)}
          <button class="icon-button" type="button" data-analytics-action="node-refresh" aria-label="Refresh history" title="Refresh history">
            <i data-lucide="refresh-cw"></i>
          </button>
        </div>
      </div>
      ${nodeError ? `<div role="alert">${escapeHtml(nodeError)}</div>` : ""}
      ${nodeHeatmapError ? `<div role="alert">${escapeHtml(nodeHeatmapError)}</div>` : ""}
      ${
        disabled
          ? disabledAnalytics("Enable DB_PATH to show node rollups and heatmaps.")
          : nodeLoading && !payload && !nodeHeatmapPayload
            ? loadingPanel("loading node history")
            : nodeBody(payload, nodeHeatmapPayload, nodeHeatmapLoading)
      }
    `, () => {
      if (!disabled && payload?.series?.some(hasNodePoints)) mountNodeChart(payload.series, nodeMetric);
    });
  }

  function renderJobs() {
    const disabled = jobPayload && jobPayload.enabled === false;
    const jobs = jobPayload?.items || [];
    const selected = jobs.find((item) => item.job_key === selectedJobKey) || jobCurvePayload?.job || null;
    const visibleSeries = selectedJobSeries(jobCurvePayload?.series || []);
    const expanded = jobChartExpanded && visibleSeries.some((item) => item.points.length)
      ? expandedJobChart(visibleSeries, jobMetric) : "";
    jobView.render(`
      <div class="analytics-head" data-view-key="header">
        <div>
          <span class="section-kicker">Job curves</span>
          <h2>Search workload GPU curves</h2>
          <p>${disabled ? "SQLite history is not enabled" : jobMetaText(jobCurvePayload, jobs.length)}</p>
        </div>
        <form class="analytics-actions job-search-actions" data-job-search-form>
          <label class="job-search">
            <span>Search</span>
            <input data-job-query type="search" value="${escapeAttr(jobQuery)}" placeholder="user, task, command, pid" />
          </label>
          <div class="job-toolbar-buttons">
            ${jobMetricSelect(jobMetric)}
            <button class="icon-button" type="submit" aria-label="Search jobs" title="Search jobs">
              <i data-lucide="search"></i>
            </button>
            <button class="icon-button" type="button" data-analytics-action="job-refresh" aria-label="Refresh jobs" title="Refresh jobs">
              <i data-lucide="refresh-cw"></i>
            </button>
          </div>
        </form>
      </div>
      <div class="job-feature-note">
        <strong>Recent jobs · up to 30 days of history.</strong>
        <span>Search starts with the last 7 days. Jobs older than 7 days use hourly GPU measurements.</span>
      </div>
      ${
        disabled
          ? disabledAnalytics("Enable DB_PATH to search jobs and render persisted rollup fallback curves.")
          : jobsLoading && !jobPayload
            ? loadingPanel("loading recent jobs")
            : jobsBody(jobs, selected)
      }
      ${expanded}
    `, () => {
      if (!disabled && !jobCurveLoading && visibleSeries.some((item) => item.points.length)) mountJobChart(visibleSeries, jobMetric);
    });
  }

  function overviewBody(payload: OverviewAnalytics | null) {
    const users = payload?.user_gpu_hours || [];
    const jobs = payload?.job_rankings || [];
    const anomalies = payload?.anomalies || [];
    return `
      <div class="analytics-grid" data-view-key="grid">
        <article class="analytics-card span-6">
          <div class="card-title">
            <span><i data-lucide="bar-chart-3"></i>User GPU hours</span>
            <em>GPU hours are weighted by GPU model</em>
          </div>
          ${
            users.length
              ? analyticsTable(
                  ["User", "GPU hours", "Jobs", "Models", "Last seen"],
                  users.slice(0, 8).map((item) => [
                    item.user,
                    fmtNumber(item.weighted_gpu_hours),
                    String(item.job_count),
                    item.top_gpu_models.map((model) => model.name).join(", ") || "n/a",
                    formatTime(item.last_seen_at),
                  ]),
                )
              : emptyInline("no user history in this range")
          }
        </article>
        <article class="analytics-card span-6">
          <div class="card-title">
            <span><i data-lucide="table-2"></i>Job rankings</span>
            <em>Top 8</em>
          </div>
          ${
            jobs.length
              ? analyticsTable(
                  ["Task", "User", "Node", "GPU hours", "Runtime", "Status"],
                  jobs.slice(0, 8).map((item) => [
                    item.task_name,
                    item.user,
                    item.node_id,
                    fmtNumber(item.weighted_gpu_hours),
                    fmtDuration(item.duration_seconds),
                    item.status,
                  ]),
                )
              : emptyInline("no job history in this range")
          }
        </article>
        <div class="analytics-head analytics-inline-head span-12">
          <div>
            <span class="section-kicker">Operations</span>
            <h2>GPU reservations</h2>
            <p>${metaText(payload)}</p>
          </div>
        </div>
        <article class="analytics-card span-12">
          <div class="card-title">
            <span><i data-lucide="alert-triangle"></i>Low-utilization reservations</span>
            <em>${anomalies.length} signals</em>
          </div>
          <div class="anomaly-list">
            ${
              anomalies.length
                ? anomalies.slice(0, 6).map(anomalyCard).join("")
                : emptyInline("no clear low-utilization reservations")
            }
          </div>
        </article>
      </div>
    `;
  }

  function nodeBody(payload: NodeAnalytics | null, heatmapPayload: NodeAnalytics | null, heatmapLoading: boolean) {
    const series = payload?.series || [];
    const heatmap = heatmapPayload?.heatmap || [];
    const heatRows = hourlyHeatmapRows(heatmap, heatmapPayload);
    const hasHeatmap = heatRows.some((row) => row.cells.some((cell) => cell.hasData));
    return `
      <div class="analytics-grid" data-view-key="grid">
        <article class="analytics-card span-12">
          <div class="card-title">
            <span><i data-lucide="line-chart"></i>${metricLabel(nodeMetric)} history</span>
            <em><span data-node-selection-summary>${selectionSummary(series)}</span> / ${
              payload?.bucket_seconds ? `${formatBucket(payload.bucket_seconds)} resolution` : "resolution unavailable"
            }</em>
          </div>
          ${
            series.some(hasNodePoints)
              ? lineChart(series, nodeMetric)
            : nodeLoading ? loadingPanel("loading node history")
            : emptyInline(nodeError ? "History unavailable — retry loading" : "no rollup points in this range")
          }
        </article>
        <article class="analytics-card span-12 heatmap-card">
          <div class="card-title">
            <span><i data-lucide="activity"></i>GPU Heatmap</span>
            <em>Past ${HEATMAP_HOURS} hours</em>
          </div>
          ${
            heatmapLoading && !heatmapPayload
              ? emptyInline("loading GPU heatmap")
              : hasHeatmap
              ? heatmapChart(heatRows)
              : emptyInline(nodeHeatmapError ? "Heatmap unavailable — retry loading" : "No GPU history for the past 12 hours")
          }
        </article>
      </div>
    `;
  }

  function jobsBody(jobs: JobItem[], selected: JobItem | null) {
    return `
      <div class="analytics-grid" data-view-key="grid">
        <article class="analytics-card span-4 job-list-card" data-view-key="job-list" data-view-scope="${escapeAttr(JSON.stringify(jobFilters))}">
          <div class="card-title">
            <span><i data-lucide="table-2"></i>Recent jobs</span>
            <em>${jobs.length} shown</em>
          </div>
          ${
            jobs.length
              ? `<div class="job-list">${jobs.map(jobListItem).join("")}</div>`
              : emptyInline("no jobs match the current filter")
          }
        </article>
        <article class="analytics-card span-8 job-curve-card" data-view-key="job-detail" data-view-scope="${escapeAttr(selectedJobKey)}">${jobCurveBody(selected)}</article>
      </div>
    `;
  }

  function jobCurveBody(selected: JobItem | null) {
    return `
          <div class="card-title">
            <span><i data-lucide="line-chart"></i>${selected ? escapeHtml(selected.task_name) : "GPU curve"}</span>
            <div class="job-title-controls">
              <em>Resolution</em>
              ${jobResolutionButtons(jobResolution, !!selected && selected.started_at < Date.now() / 1000 - 604800)}
            </div>
          </div>
          ${selected ? jobDetail(selected) : emptyInline("select a job to render its GPU curve")}
          ${
            jobCurveLoading && !jobCurvePayload
              ? emptyInline("loading job curve")
              : jobCurvePayload?.series?.some((item) => item.points.length)
                ? jobLineChart(jobCurvePayload.series, jobMetric)
                : selected
                  ? emptyInline("no curve points are available for this job window")
                  : ""
          }
          ${jobWarnings(jobCurvePayload)}
    `;
  }

  function jobListItem(item: JobItem) {
    const active = item.job_key === selectedJobKey;
    const gpuLabel = item.gpus.map((gpu) => `GPU${gpu.gpu_index ?? "?"}`).join(", ") || `${item.gpu_count} GPUs`;
    return `
      <button
        class="job-list-item ${active ? "is-active" : ""}"
        type="button"
        data-analytics-action="job-select"
        data-job-key="${escapeAttr(item.job_key)}"
        aria-pressed="${active}"
      >
        <strong>${escapeHtml(item.task_name)}</strong>
        <span>${escapeHtml(item.user)} / ${escapeHtml(item.node_id)} / ${escapeHtml(gpuLabel)}</span>
        <small>${fmtDuration(item.duration_seconds)} / ${formatTime(item.last_seen_at)} / ${escapeHtml(item.status)}</small>
      </button>
    `;
  }

  function jobDetail(item: JobItem) {
    const pids = item.pids.length ? item.pids.join(", ") : "n/a";
    return `
      <div class="job-detail-strip">
        <span><b>User</b>${escapeHtml(item.user)}</span>
        <span><b>Node</b>${escapeHtml(item.node_id)}</span>
        <span><b>Runtime</b>${fmtDuration(item.duration_seconds)}</span>
        <span><b>PIDs</b>${escapeHtml(pids)}</span>
      </div>
    `;
  }

  function jobLineChart(series: JobCurveSeries[], metric: ChartMetric) {
    const hasPoints = selectedJobSeries(series).some((item) => item.points.length);
    return `
      <div class="chart-wrap job-chart-wrap">
        <div class="chart-tools">
          <button class="icon-button chart-expand-button" type="button" data-analytics-action="job-expand" aria-label="Expand job curve" title="Expand job curve" ${hasPoints ? "" : "disabled"}>
            <i data-lucide="maximize-2"></i>
          </button>
        </div>
        <div class="chart-plot chart-scroll uplot-theme" data-view-key="job-plot" data-chart-scope="${escapeAttr(selectedJobKey)}">
          <div class="line-chart" data-job-chart aria-label="${escapeAttr(metricLabel(metric))} job curve"></div>
        </div>
        ${jobLegend(series)}
      </div>
    `;
  }

  function mountJobChart(series: JobCurveSeries[], metric: ChartMetric) {
    const inline = mountMetricChart({
      target: jobElement.querySelector<HTMLElement>("[data-job-chart]"),
      series,
      metric,
      alignedData: alignedJobChartData,
      hasPoints: item => item.points.length > 0,
      labels: (item) => item.label,
      height: chartHeight(),
      minPointWidth: JOB_CHART_PX_PER_POINT,
    });
    if (inline) {
      jobChart = inline.chart;
      jobChartResize = inline.resize;
    }
    const modal = mountMetricChart({
      target: jobElement.querySelector<HTMLElement>("[data-job-chart-modal]"),
      series,
      metric,
      alignedData: alignedJobChartData,
      hasPoints: item => item.points.length > 0,
      labels: (item) => item.label,
      height: expandedChartHeight(),
      minPointWidth: 2.2,
    });
    if (modal) {
      jobModalChart = modal.chart;
      jobModalChartResize = modal.resize;
    }
  }

  function destroyJobChart() {
    jobChartResize?.disconnect();
    jobChartResize = null;
    jobChart?.destroy();
    jobChart = null;
    jobModalChartResize?.disconnect();
    jobModalChartResize = null;
    jobModalChart?.destroy();
    jobModalChart = null;
  }

  function jobLegend(series: JobCurveSeries[]) {
    return `
      <div class="chart-legend" data-view-key="gpu-legend" data-chart-scope="${escapeAttr(selectedJobKey)}">
        <button class="${selectedJobGpuUuids.size === 0 ? "is-active" : ""}" type="button" data-analytics-action="job-gpu" data-legend-all="true" aria-pressed="${selectedJobGpuUuids.size === 0 ? "true" : "false"}">
          <b style="background:var(--text)"></b>All
        </button>
        ${series
          .map((item, index) => {
            const selected = isJobGpuSelected(item.gpu_uuid);
            return `
              <button
                class="${selected ? "is-selected" : "is-muted"}"
                type="button"
                data-analytics-action="job-gpu"
                data-gpu-uuid="${escapeAttr(item.gpu_uuid)}"
                aria-pressed="${selected ? "true" : "false"}"
              ><b style="background:var(${CHART_COLORS[index % CHART_COLORS.length]})"></b>${escapeHtml(item.label)}</button>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function expandedJobChart(series: JobCurveSeries[], metric: ChartMetric) {
    return `
      <div class="chart-modal-backdrop" data-view-key="job-modal" role="presentation">
        <section class="chart-modal" role="dialog" aria-modal="true" aria-label="${escapeAttr(metricLabel(metric))} job curve expanded">
          <div class="chart-modal-head">
            <div>
              <span class="section-kicker">Expanded curve</span>
              <h2>${escapeHtml(metricLabel(metric))} by GPU</h2>
            </div>
            <button class="icon-button" type="button" data-analytics-action="job-collapse" aria-label="Close expanded curve" title="Close expanded curve">
              <i data-lucide="x"></i>
            </button>
          </div>
          <div class="chart-plot chart-scroll uplot-theme" data-view-key="job-plot" data-chart-scope="${escapeAttr(selectedJobKey)}">
            <div class="line-chart line-chart-expanded" data-job-chart-modal aria-label="${escapeAttr(metricLabel(metric))} expanded job curve"></div>
          </div>
          ${jobLegend(series)}
        </section>
      </div>
    `;
  }

  function syncSelectedGpu() {
    const series = nodePayload?.series || [];
    if (!selectedGpuUuids.size || !series.length) {
      return;
    }
    const available = new Set(series.map((item) => item.gpu_uuid));
    for (const uuid of Array.from(selectedGpuUuids)) {
      if (!available.has(uuid)) {
        selectedGpuUuids.delete(uuid);
      }
    }
  }

  function updateSelectedGpu(gpuUuid: string | null) {
    if (!gpuUuid) {
      selectedGpuUuids.clear();
      return;
    }
    if (!selectedGpuUuids.size) {
      selectedGpuUuids.add(gpuUuid);
      return;
    }
    if (selectedGpuUuids.has(gpuUuid)) {
      selectedGpuUuids.delete(gpuUuid);
      return;
    }
    selectedGpuUuids.add(gpuUuid);
  }

  function updateSelectedJobGpu(gpuUuid: string | null) {
    if (!gpuUuid) {
      selectedJobGpuUuids.clear();
      return;
    }
    if (!selectedJobGpuUuids.size) {
      selectedJobGpuUuids.add(gpuUuid);
      return;
    }
    if (selectedJobGpuUuids.has(gpuUuid)) {
      selectedJobGpuUuids.delete(gpuUuid);
      return;
    }
    selectedJobGpuUuids.add(gpuUuid);
  }

  function isJobGpuSelected(gpuUuid: string) {
    return selectedJobGpuUuids.size === 0 || selectedJobGpuUuids.has(gpuUuid);
  }

  function selectedJobSeries(series: JobCurveSeries[]) {
    return series.filter((item) => isJobGpuSelected(item.gpu_uuid));
  }

  function metricButtons(selected: NodeMetric) {
    return metricButtonsForAction(selected, "node-metric");
  }

  function lineChart(series: AnalyticsSeries[], metric: NodeMetric) {
    return `
      <div class="chart-wrap node-history-chart">
        <div class="chart-plot uplot-theme">
          <div class="line-chart" data-node-chart aria-label="${escapeAttr(metricLabel(metric))} history"></div>
        </div>
        <div class="chart-legend" data-view-key="gpu-legend">
          <button class="${selectedGpuUuids.size === 0 ? "is-active" : ""}" type="button" data-analytics-action="node-gpu" data-legend-all="true" aria-pressed="${selectedGpuUuids.size === 0 ? "true" : "false"}">
            <b style="background:var(--text)"></b>All
          </button>
          ${series
            .map((item, index) => {
              const selected = isGpuSelected(item.gpu_uuid);
              return `
                <button
                  class="${selected ? "is-selected" : "is-muted"}"
                  type="button"
                  data-analytics-action="node-gpu"
                  data-gpu-uuid="${escapeAttr(item.gpu_uuid)}"
                  data-legend-gpu-uuid="${escapeAttr(item.gpu_uuid)}"
                  aria-pressed="${selected ? "true" : "false"}"
                ><b style="background:var(${CHART_COLORS[index % CHART_COLORS.length]})"></b>GPU${item.gpu_index ?? "?"}</button>
              `;
            })
            .join("")}
        </div>
      </div>
    `;
  }

  function mountNodeChart(series: AnalyticsSeries[], metric: NodeMetric) {
    const mounted = mountMetricChart({
      target: nodeElement.querySelector<HTMLElement>("[data-node-chart]"),
      series,
      metric,
      hasPoints: hasNodePoints,
      alignedData: (items, selected) => {
        const starts = nodePayload?.times;
        if (!starts) return alignedChartData(items, selected);
        const index = NODE_METRICS.findIndex(m => m.key === selected);
        return { starts, data: [starts, ...items.map(gpu => gpu.columns![index])] as uPlot.AlignedData };
      },
      labels: (item) => `GPU${item.gpu_index ?? "?"}`,
      show: (item) => isGpuSelected(item.gpu_uuid),
      height: chartHeight(),
    });
    if (mounted) {
      nodeChart = mounted.chart;
      nodeChartResize = mounted.resize;
    }
  }

  function destroyNodeChart() {
    nodeChartResize?.disconnect();
    nodeChartResize = null;
    nodeChart?.destroy();
    nodeChart = null;
  }

  function isGpuSelected(gpuUuid: string) {
    return selectedGpuUuids.size === 0 || selectedGpuUuids.has(gpuUuid);
  }

  function selectionSummary(series: AnalyticsSeries[]) {
    if (!selectedGpuUuids.size) {
      return "all GPUs";
    }
    const selected = series.filter((item) => selectedGpuUuids.has(item.gpu_uuid));
    if (!selected.length) {
      return "all GPUs";
    }
    return selected.map((item) => `GPU${item.gpu_index ?? "?"}`).join(", ");
  }

  return {
    dispose: () => { window.clearTimeout(overviewRetryTimer); nodeRequest?.abort(); overviewRequest?.abort(); nodeResponses.clear(); },
    handleClick,
    handleChange,
    handleKeyDown,
    handleSubmit,
    syncJobsLocation,
    fetchOverview,
    fetchNode,
    fetchJobs,
    renderOverview,
    renderNode,
    renderJobs,
  };
}

function emptyJobSearchFilters(): JobSearchFilters {
  return { query: "", pid: null, nodeId: "", since: null };
}

function finiteInteger(value: string | null) {
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function finiteNumber(value: string | null) {
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function metricButtonsForAction(selected: ChartMetric, action: string) {
  return `
    <div class="segmented metric-tabs" role="group">
      ${NODE_METRICS.map(
        (metric) => `
          <button
            class="${metric.key === selected ? "is-active" : ""}"
            type="button"
            data-analytics-action="${action}"
            data-metric="${metric.key}"
            aria-pressed="${metric.key === selected ? "true" : "false"}"
          >${metric.label}</button>
        `,
      ).join("")}
    </div>
  `;
}

function jobMetricSelect(selected: ChartMetric) {
  const options = (metrics: readonly { key: ChartMetric; label: string }[]) => metrics.map(
    (metric) => `<option value="${escapeAttr(metric.key)}"${metric.key === selected ? " selected" : ""}>${escapeHtml(metric.label)}</option>`,
  ).join("");
  return `
    <label class="job-metric-select">
      <span>Metric</span>
      <span class="job-metric-control">
        <select data-job-metric aria-label="Job curve metric">
          <optgroup label="Base telemetry">${options(NODE_METRICS)}</optgroup>
          <optgroup label="NVIDIA GPM">${options(PERFORMANCE_METRICS)}</optgroup>
        </select>
        <i data-lucide="chevron-down" aria-hidden="true"></i>
      </span>
    </label>
  `;
}

function jobResolutionButtons(selected: JobResolution, hourlyOnly = false) {
  return `
    <div class="segmented job-resolution-tabs" role="group" aria-label="Job curve resolution">
      ${JOB_RESOLUTIONS.map(
        (item) => `
          <button
            class="${item.key === selected ? "is-active" : ""}"
            type="button"
            data-analytics-action="job-resolution"
            data-resolution="${item.key}"
            ${hourlyOnly && (item.key === "20s" || item.key === "2m") ? 'disabled title="Jobs older than 7 days use hourly measurements"' : ""}
            aria-pressed="${item.key === selected ? "true" : "false"}"
          >${item.label}</button>
        `,
      ).join("")}
    </div>
  `;
}

function mountMetricChart<T>({
  target,
  series,
  metric,
  alignedData,
  hasPoints,
  labels,
  show,
  height,
  minPointWidth,
}: {
  target: HTMLElement | null;
  series: T[];
  metric: ChartMetric;
  alignedData: (series: T[], metric: ChartMetric) => { starts: number[]; data: uPlot.AlignedData };
  hasPoints: (item: T) => boolean;
  labels: (item: T, index: number) => string;
  show?: (item: T) => boolean;
  height: number;
  minPointWidth?: number;
}) {
  if (!target) {
    return null;
  }
  const plotSeries = series.filter(hasPoints);
  const chartData = alignedData(plotSeries, metric);
  if (!chartData.starts.length) {
    return null;
  }
  const metricDef = JOB_METRICS.find((item) => item.key === metric) || NODE_METRICS[0];
  let peak = 1;
  if (!metricDef.max) {
    plotSeries.forEach((item, i) => {
      if (show && !show(item)) return;
      for (const v of chartData.data[i + 1]) if (v != null && Number.isFinite(v)) peak = Math.max(peak, v);
    });
  }
  const maxValue = metricDef.max || peak * 1.08;
  const colors = chartColors();
  const resizeTarget = minPointWidth ? target.parentElement || target : target;
  const targetWidth = chartTargetWidth(resizeTarget);
  const width = chartPlotWidth(targetWidth, chartData.starts.length, minPointWidth);
  if (minPointWidth) {
    target.style.width = `${width}px`;
  }
  const css = chartCss();
  const opts: uPlot.Options = {
    width,
    height,
    tzDate: (timestamp) => uPlot.tzDate(new Date(timestamp * 1000), DISPLAY_TIME_ZONE),
    padding: [8, 10, 0, 0],
    scales: {
      x: { time: true },
      y: { range: [0, maxValue] },
    },
    axes: [
      {
        stroke: css.muted,
        grid: { stroke: css.border, width: 1 },
        space: chartAxisSpace(),
        ticks: { stroke: css.border },
        values: (_self, ticks) => sparseAxisLabels(ticks, chartMaxXAxisLabels(width), (value) => formatTime(Number(value))),
      },
      {
        size: chartYAxisSize(metric),
        gap: 8,
        stroke: css.muted,
        grid: { stroke: css.border, width: 1 },
        ticks: { stroke: css.border },
        values: (_self, ticks) => ticks.map((value) => formatMetricTick(Number(value), metric)),
      },
    ],
    cursor: { drag: { x: false, y: false } },
    legend: { show: true },
    series: [
      {},
      ...plotSeries.map((item, index) => ({
        label: labels(item, index),
        show: show ? show(item) : true,
        stroke: colors[index % colors.length],
        width: 2.5,
        points: { show: false },
        spanGaps: false,
        value: (_self: uPlot, value: number | null | undefined) =>
          value === null || value === undefined ? "n/a" : formatMetricTick(Number(value), metric),
      })),
    ],
  };
  const chart = new uPlot(opts, chartData.data, target);
  if (minPointWidth && resizeTarget !== target) {
    enableHorizontalChartDrag(resizeTarget);
  }
  const resize = new ResizeObserver(([entry]) => {
    const nextTargetWidth = Math.max(320, Math.floor(entry.contentRect.width));
    const nextWidth = chartPlotWidth(nextTargetWidth, chartData.starts.length, minPointWidth);
    if (nextWidth !== chart.width) {
      if (minPointWidth) {
        target.style.width = `${nextWidth}px`;
      }
      chart.setSize({ width: nextWidth, height });
    }
  });
  resize.observe(resizeTarget);
  return { chart, resize };
}

const draggableCharts = new WeakSet<HTMLElement>();

function enableHorizontalChartDrag(target: HTMLElement) {
  if (draggableCharts.has(target)) return;
  draggableCharts.add(target);
  let dragging = false;
  let startX = 0;
  let startScrollLeft = 0;
  target.addEventListener("pointerdown", (event) => {
    if (target.scrollWidth <= target.clientWidth) {
      return;
    }
    dragging = true;
    startX = event.clientX;
    startScrollLeft = target.scrollLeft;
    target.setPointerCapture(event.pointerId);
  });
  target.addEventListener("pointermove", (event) => {
    if (!dragging) {
      return;
    }
    target.scrollLeft = startScrollLeft - (event.clientX - startX);
    event.preventDefault();
  });
  const stopDragging = (event: PointerEvent) => {
    if (!dragging) {
      return;
    }
    dragging = false;
    if (target.hasPointerCapture(event.pointerId)) {
      target.releasePointerCapture(event.pointerId);
    }
  };
  target.addEventListener("pointerup", stopDragging);
  target.addEventListener("pointercancel", stopDragging);
}

function jobMetaText(payload: JobCurve | null, jobCount: number) {
  if (!payload) {
    return jobCount ? `${jobCount} recent jobs, select one to load curves` : "Recent short jobs use memory cache when covered, otherwise rollup history.";
  }
  const source = payload.source ? sourceLabel(payload.source) : "unknown source";
  const range = payload.range_start && payload.range_end ? `${formatTime(payload.range_start)}-${formatTime(payload.range_end)}` : "selected range";
  const resolution = payload.resolution_seconds ? `${formatBucket(payload.resolution_seconds)} resolution` : "native resolution";
  return `${source} / ${range} / ${resolution}`;
}

function sourceLabel(source: string) {
  if (source === "high_res_memory") {
    return "high-res memory";
  }
  if (source === "mixed") {
    return "mixed coverage";
  }
  return "rollup";
}

function jobWarnings(payload: JobCurve | null) {
  const warnings = payload?.warnings || [];
  if (!warnings.length) {
    return "";
  }
  return `
    <div class="job-warnings">
      ${warnings.map((warning) => `<span><i data-lucide="alert-triangle"></i>${escapeHtml(warning)}</span>`).join("")}
    </div>
  `;
}

function rangeButtons(values: string[], selected: string, action: string) {
  return `
    <div class="segmented" role="group">
      ${values
        .map(
          (value) => `
            <button
              class="${value === selected ? "is-active" : ""}"
              type="button"
              data-analytics-action="${action}"
              data-range="${value}"
              aria-pressed="${value === selected ? "true" : "false"}"
            >${value}</button>
          `,
        )
        .join("")}
    </div>
  `;
}

function analyticsTable(headers: string[], rows: string[][]) {
  return `
    <div class="analytics-table-wrap">
      <table class="analytics-table">
        <thead><tr>${headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("")}</tr></thead>
        <tbody>
          ${rows
            .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
            .join("")}
        </tbody>
      </table>
    </div>
  `;
}

function anomalyCard(item: AnomalyItem) {
  const gpuLabel = item.gpu_indices?.length
    ? item.gpu_indices.map((index) => `GPU${index}`).join(", ")
    : `${item.gpu_uuids.length} GPU${item.gpu_uuids.length === 1 ? "" : "s"}`;
  const pidLabel = compactPids(item.pids || []);
  const detailTitle = [
    item.reason,
    item.gpu_uuids.length ? `GPU UUIDs: ${item.gpu_uuids.join(", ")}` : "",
    item.pids?.length ? `PIDs: ${item.pids.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return `
    <div class="anomaly-card" title="${escapeAttr(detailTitle)}">
      <strong>${escapeHtml(item.task_name)}</strong>
      <span>${escapeHtml(item.user)} / ${escapeHtml(item.node_id)} / ${escapeHtml(gpuLabel)} / ${escapeHtml(pidLabel)}</span>
      <div>
        <b>${fmtNumber(item.gpu_memory_gb)} GiB</b>
        <b>${fmtPct(item.recent_avg_gpu_utilization)} recent GPU</b>
        <b>${fmtDuration(item.idle_tail_seconds)} idle tail</b>
        <b>${fmtDuration(item.duration_seconds)} runtime</b>
        <b>${formatTime(item.last_seen_at)} last seen</b>
      </div>
    </div>
  `;
}

function compactPids(pids: number[]) {
  if (!pids.length) {
    return "pid n/a";
  }
  const sorted = [...pids].sort((a, b) => a - b);
  return sorted.length === 1 ? `pid ${sorted[0]}` : `pid ${sorted[0]} +${sorted.length - 1}`;
}

type HourlyHeatCell = {
  start: number;
  end: number;
  avg: number;
  peak: number;
  memoryAvg: number;
  hasData: boolean;
  isAbnormal: boolean;
};

type HourlyHeatRow = {
  gpuIndex: number | null;
  cells: HourlyHeatCell[];
};

function heatmapChart(rows: HourlyHeatRow[]) {
  return `
    <div class="heatmap-scroll">
      <div class="heatmap">
        ${rows.map(heatmapRow).join("")}
        ${heatAxis(rows[0]?.cells.map((cell) => cell.start) || [])}
      </div>
    </div>
    <div class="heat-legend" aria-label="Heatmap utilization and abnormal occupancy legend">
      <div class="heat-legend-scale">
        <b class="heat-legend-ramp"></b>
        <span class="heat-legend-labels">
          <span>idle</span>
          <span>low</span>
          <span>active</span>
          <span>busy</span>
        </span>
      </div>
      <div class="heat-legend-abnormal">
        <b aria-hidden="true"></b>
        <span>abnormal occupancy</span>
      </div>
    </div>
  `;
}

function hourlyHeatmapRows(items: AnalyticsHeatmap[], payload: NodeAnalytics | null): HourlyHeatRow[] {
  const rangeEnd = payload?.range_end || payload?.generated_at || Date.now() / 1000;
  const end = Math.ceil(rangeEnd / HOUR_SECONDS) * HOUR_SECONDS;
  const starts = Array.from({ length: HEATMAP_HOURS }, (_item, index) => end - (HEATMAP_HOURS - index) * HOUR_SECONDS);
  return items.map((item) => ({
    gpuIndex: item.gpu_index,
    cells: starts.map((start) => hourlyHeatCell(item, start, rangeEnd)),
  }));
}

function hourlyHeatCell(item: AnalyticsHeatmap, start: number, rangeEnd: number): HourlyHeatCell {
  let samples = 0;
  let gpuWeighted = 0;
  let memoryWeighted = 0;
  let peak = 0;
  for (const bucket of item.buckets) {
    if (bucket.bucket_start < start || bucket.bucket_start >= start + HOUR_SECONDS) {
      continue;
    }
    const weight = Math.max(1, bucket.sample_count || 0);
    samples += weight;
    gpuWeighted += (bucket.avg_gpu_utilization || 0) * weight;
    memoryWeighted += (bucket.avg_memory_used_mb || 0) * weight;
    peak = Math.max(peak, bucket.max_gpu_utilization || 0);
  }
  const avg = samples ? gpuWeighted / samples : 0;
  const memoryAvg = samples ? memoryWeighted / samples : 0;
  return {
    start,
    end: start + HOUR_SECONDS,
    avg,
    peak,
    memoryAvg,
    hasData: samples > 0,
    isAbnormal:
      samples > 0 &&
      start + HOUR_SECONDS <= rangeEnd &&
      memoryAvg >= ABNORMAL_MEMORY_MB &&
      avg <= ABNORMAL_GPU_UTILIZATION,
  };
}

function heatmapRow(row: HourlyHeatRow) {
  return `
    <div class="heat-row-label">GPU${row.gpuIndex ?? "?"}</div>
    <div class="heat-row">
      ${row.cells.map((cell) => heatmapCell(row, cell)).join("")}
    </div>
  `;
}

function heatmapCell(row: HourlyHeatRow, cell: HourlyHeatCell) {
  const gpuLabel = `GPU${row.gpuIndex ?? "?"}`;
  const tooltip = cell.hasData
    ? [
        gpuLabel,
        `${heatFullTime(cell.start)}-${heatClock(cell.end)}`,
        `GPU avg ${fmtPct(cell.avg)} · peak ${fmtPct(cell.peak)}`,
        `Mem avg ${fmtGiB(cell.memoryAvg)}`,
        ...(cell.isAbnormal ? ["Abnormal occupancy · >= 20 GiB, <= 5 GPU util"] : []),
      ].join("\n")
    : [gpuLabel, `${heatFullTime(cell.start)}-${heatClock(cell.end)}`, "No data"].join("\n");
  const stateClass = cell.isAbnormal ? " is-abnormal" : cell.hasData ? "" : " is-missing";
  return `
    <span
      class="heat-cell${stateClass}"
      tabindex="0"
      role="img"
      aria-label="${escapeMultilineAttr(tooltip)}"
      data-tooltip="${escapeMultilineAttr(tooltip)}"
      style="${cell.hasData && !cell.isAbnormal ? `background:${heatColor(cell.avg)}` : ""}"
    ></span>
  `;
}

function metricValue(point: AnalyticsPoint, metric: ChartMetric) {
  return isPerformanceMetric(metric) ? 0 : Number(point[metric] || 0);
}

function metricLabel(metric: ChartMetric) {
  return JOB_METRICS.find((item) => item.key === metric)?.label || "GPU";
}

function hasNodePoints(item: AnalyticsSeries) {
  return !!(item.columns?.[0]?.length || item.points?.length);
}

function alignedChartData(series: AnalyticsSeries[], metric: ChartMetric) {
  return alignBucketSeries<{points: AnalyticsPoint[]}, AnalyticsPoint>(
    series.map(item => ({points: item.points ?? []})),
    (point) => metricValue(point, metric),
  );
}

function alignedJobChartData(series: JobCurveSeries[], metric: ChartMetric) {
  return alignBucketSeries<JobCurveSeries, JobPoint>(
    series,
    (point) => jobMetricValue(point, metric),
  );
}

function alignBucketSeries<T extends { points: P[] }, P extends { bucket_start: number }>(
  series: T[],
  valueAt: (point: P) => number | null,
) {
  const starts = Array.from(
    new Set(series.flatMap((item) => item.points.map((point) => point.bucket_start))),
  ).sort((a, b) => a - b);
  const data: uPlot.AlignedData = [
    starts,
    ...series.map((item) => {
      const values = new Map(item.points.map((point) => [point.bucket_start, valueAt(point)]));
      return starts.map((start) => values.get(start) ?? null);
    }),
  ];
  return { starts, data };
}

function jobMetricValue(point: JobPoint, metric: ChartMetric) {
  if (isPerformanceMetric(metric)) {
    const value = point.performance?.[metric];
    return value === null || value === undefined ? null : Number(value);
  }
  if (metric === "avg_gpu_utilization") {
    return Number(point.avg_gpu_utilization ?? point.utilization_gpu ?? 0);
  }
  if (metric === "avg_memory_used_mb") {
    return Number(point.avg_memory_used_mb ?? point.memory_used_mb ?? 0);
  }
  if (metric === "avg_power_watts") {
    return Number(point.avg_power_watts ?? point.power_watts ?? 0);
  }
  return Number(point.avg_temperature_c ?? point.temperature_c ?? 0);
}

function isPerformanceMetric(metric: ChartMetric): metric is PerformanceMetric {
  return metric.startsWith("nvidia.gpm.");
}

function normalizePerformanceJobCurve(payload: PerformanceJobCurve): JobCurve {
  return {
    ...payload,
    series: (payload.series || []).map((item) => {
      const starts = Array.from(
        new Set(
          PERFORMANCE_METRICS.flatMap((definition) =>
            (item.metrics[definition.key]?.points || []).map((point) => point[0]),
          ),
        ),
      ).sort((a, b) => a - b);
      const values = new Map(
        PERFORMANCE_METRICS.map((definition) => [
          definition.key,
          new Map(item.metrics[definition.key]?.points || []),
        ]),
      );
      return {
        node_id: item.node_id,
        gpu_uuid: item.gpu_uuid,
        gpu_index: item.gpu_index,
        gpu_name: item.gpu_name ?? item.name ?? null,
        label: item.label || `GPU${item.gpu_index ?? "?"}`,
        points: starts.map((bucket_start) => ({
          bucket_start,
          sampled_at: bucket_start,
          performance: Object.fromEntries(
            PERFORMANCE_METRICS.map((definition) => [
              definition.key,
              values.get(definition.key)?.get(bucket_start) ?? null,
            ]),
          ) as Partial<Record<PerformanceMetric, number | null>>,
        })),
      };
    }),
  };
}

function chartCss() {
  const styles = getComputedStyle(document.documentElement);
  return {
    border: styles.getPropertyValue("--chart-grid").trim() || styles.getPropertyValue("--border").trim(),
    muted: styles.getPropertyValue("--chart-axis").trim() || styles.getPropertyValue("--muted").trim(),
  };
}

function chartColors() {
  const styles = getComputedStyle(document.documentElement);
  return CHART_COLORS.map((token) => styles.getPropertyValue(token).trim()).filter(Boolean);
}

function chartHeight() {
  return window.matchMedia("(max-width: 760px)").matches ? 240 : 320;
}

function expandedChartHeight() {
  return window.matchMedia("(max-width: 760px)").matches ? Math.floor(window.innerHeight * 0.58) : Math.min(560, Math.floor(window.innerHeight * 0.58));
}

function normalizeJobResolution(value: string): JobResolution {
  return JOB_RESOLUTIONS.some((item) => item.key === value) ? (value as JobResolution) : "auto";
}

function chartTargetWidth(target: HTMLElement) {
  const styles = getComputedStyle(target);
  const padding = Number.parseFloat(styles.paddingLeft) + Number.parseFloat(styles.paddingRight);
  const measuredWidth = target.clientWidth || target.parentElement?.clientWidth || 760;
  return Math.max(320, Math.floor(measuredWidth - padding));
}

function chartPlotWidth(targetWidth: number, pointCount: number, minPointWidth?: number) {
  if (!minPointWidth || pointCount <= 1) {
    return targetWidth;
  }
  return Math.max(targetWidth, Math.ceil(pointCount * minPointWidth));
}

function chartAxisSpace() {
  return window.matchMedia("(max-width: 760px)").matches ? 108 : 92;
}

function chartMaxXAxisLabels(width: number) {
  return Math.max(2, Math.floor(width / chartAxisSpace()));
}

function chartYAxisSize(metric: ChartMetric) {
  if (metric === "avg_memory_used_mb") {
    return 82;
  }
  if (isBandwidthMetric(metric)) {
    return 92;
  }
  if (metric === "avg_power_watts") {
    return 66;
  }
  return 58;
}

function sparseAxisLabels<T>(ticks: T[], maxLabels: number, format: (value: T) => string) {
  const step = Math.max(1, Math.ceil(ticks.length / maxLabels));
  return ticks.map((value, index) => (index === 0 || index === ticks.length - 1 || index % step === 0 ? format(value) : ""));
}

function formatMetricTick(value: number, metric: ChartMetric) {
  if (metric === "avg_memory_used_mb") {
    return fmtGiB(value);
  }
  if (isBandwidthMetric(metric)) {
    return fmtMiBPerSecond(value);
  }
  if (metric === "avg_gpu_utilization" || isPerformanceMetric(metric)) {
    return fmtPct(value);
  }
  if (metric === "avg_power_watts") {
    return `${value.toFixed(0)} W`;
  }
  return `${value.toFixed(0)}°C`;
}

function isBandwidthMetric(metric: ChartMetric): metric is PerformanceMetric {
  return isPerformanceMetric(metric) && metric.endsWith("_per_second");
}

function heatAxis(starts: number[]) {
  if (!starts.length) {
    return "";
  }
  return `
    <div class="heat-axis-spacer"></div>
    <div class="heat-axis">
      ${starts.map((start) => `<span>${escapeHtml(heatHour(start))}</span>`).join("")}
    </div>
  `;
}

function heatHour(epochSeconds: number) {
  return heatParts(epochSeconds).hour;
}

function heatColor(value: number) {
  if (value < 5) return "var(--surface-sunken)";
  if (value < 35) return interpolateColor("#dcefe2", "#8bd8ad", (value - 5) / 30);
  if (value < 70) return interpolateColor("#8bd8ad", "#3ebc8c", (value - 35) / 35);
  if (value < 90) return interpolateColor("#3ebc8c", "#168ca0", (value - 70) / 20);
  return interpolateColor("#168ca0", "#0a5365", (value - 90) / 10);
}

function heatFullTime(epochSeconds: number) {
  const parts = heatParts(epochSeconds);
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

function heatClock(epochSeconds: number) {
  const parts = heatParts(epochSeconds);
  return `${parts.hour}:${parts.minute}`;
}

function heatParts(epochSeconds: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DISPLAY_TIME_ZONE,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochSeconds * 1000));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || "00";
  return {
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
  };
}

function escapeMultilineAttr(value: string) {
  return escapeHtml(value).replace(/\n/g, "&#10;");
}

function interpolateColor(from: string, to: string, amount: number) {
  const start = parseHexColor(from);
  const end = parseHexColor(to);
  const t = Math.max(0, Math.min(1, amount));
  return `rgb(${Math.round(start[0] + (end[0] - start[0]) * t)}, ${Math.round(
    start[1] + (end[1] - start[1]) * t,
  )}, ${Math.round(start[2] + (end[2] - start[2]) * t)})`;
}

function parseHexColor(value: string): [number, number, number] {
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ];
}

function metaText(payload: AnalyticsMeta | null) {
  if (!payload?.generated_at) {
    return "waiting for SQLite rollups";
  }
  const range =
    payload.range_start && payload.range_end
      ? `${formatTime(payload.range_start)} - ${formatTime(payload.range_end)}`
      : "selected range";
  return `${range} / generated ${formatTime(payload.generated_at)} / ${payload.timezone || DISPLAY_TIME_ZONE}`;
}

function disabledAnalytics(message: string) {
  return `<div class="empty-panel analytics-disabled">${escapeHtml(message)}</div>`;
}

function loadingPanel(message: string) {
  return `<div class="empty-panel">${escapeHtml(message)}</div>`;
}

function emptyInline(message: string) {
  return `<div class="empty-inline">${escapeHtml(message)}</div>`;
}
