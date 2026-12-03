import { Icon } from "./icons";
import { memo } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { Route } from "./analytics";
import type { AppRoute } from "./app-extension";
import {
  clamp,
  compactGpuName,
  deviceLabel,
  fabricConfigItems,
  fabricConfigSummary,
  fabricNodeSizeClass,
  fmtLatency,
  formatInterval,
  maxClusterLatency,
  nodeHealthPercent,
  sameInterval,
  statusClass,
  tempClass,
} from "./cluster-utils";
import { fmtDuration, fmtGiB, fmtPct } from "./format";
import { buildProcessView, type ProcessDetail } from "./process-details";
import { ProcessDrawer } from "./ProcessDrawer";
import { lastSampleAge, NodeStatusSeal } from "./NodeConnectionState";
import { metricAvailable, reportingCount, telemetryIssues } from "./telemetry-health";
import type { ClusterSnapshot, GpuInfo, LiveState, NodeSnapshot, ThemeMode } from "./types";

export type HeaderProps = {
  snapshot: ClusterSnapshot | null;
  route: AppRoute;
  selectedNode: NodeSnapshot | null;
  themeMode: ThemeMode;
  liveState: LiveState;
  refreshIntervals: number[];
  selectedRefreshInterval: number | null;
  refreshPending: boolean;
  canManageSettings: boolean;
  paused: boolean;
  onRefreshInterval: (interval: number) => void;
  onTheme: () => void;
  onPause: () => void;
  onRefresh: () => void;
  extraNavigation?: ComponentChildren;
  extraActions?: ComponentChildren;
};

export function Header({
  snapshot,
  route,
  selectedNode,
  themeMode,
  liveState,
  refreshIntervals,
  selectedRefreshInterval,
  refreshPending,
  canManageSettings,
  paused,
  onRefreshInterval,
  onTheme,
  onPause,
  onRefresh,
  extraNavigation,
  extraActions,
}: HeaderProps) {
  const themeIcon = themeMode === "system" ? "monitor" : themeMode === "dark" ? "moon" : "sun";
  const pauseTitle = paused ? "Resume stream" : "Pause stream";
  return (
    <header class="topbar">
      <div class="brand">
        <a class="brand-mark" href="/overview" aria-label="Constella overview">
          <img class="brand-logo" src="/logo.svg?v=20260825" alt="" />
        </a>
        <div>
          <h1>
            <a href="/overview">Constella</a>
          </h1>
          <p>{headerLine(snapshot, route.kind === "extension" ? { kind: "overview" } : route, selectedNode)}</p>
        </div>
      </div>

      <Nav snapshot={snapshot} route={route} extraNavigation={extraNavigation} />

      <div class="status-cluster">
        {canManageSettings ? (
          <RefreshControl
            intervals={refreshIntervals}
            selected={selectedRefreshInterval}
            disabled={refreshPending}
            onSelect={onRefreshInterval}
          />
        ) : null}
        <button
          class="icon-button theme-button"
          type="button"
          aria-label={`Theme: ${themeMode}`}
          title={`Theme: ${themeMode}`}
          onClick={onTheme}
        >
          <Icon name={themeIcon} />
        </button>
        <span class={`live-pill is-${liveState}`}>
          <span />
          {liveState}
        </span>
        <button class="icon-button" type="button" aria-label={pauseTitle} title={pauseTitle} onClick={onPause}>
          <Icon name={paused ? "play" : "pause"} />
        </button>
        <button
          class="icon-button"
          type="button"
          aria-label="Refresh snapshot"
          title="Refresh snapshot"
          onClick={onRefresh}
        >
          <Icon name="refresh-cw" />
        </button>
        {extraActions}
      </div>
    </header>
  );
}

export function RefreshControl({
  intervals,
  selected,
  disabled,
  onSelect,
}: {
  intervals: number[];
  selected: number | null;
  disabled: boolean;
  onSelect: (interval: number) => void;
}) {
  return (
    <div class="refresh-control" role="group" aria-label="Refresh interval">
      {intervals
        .filter((interval) => Number.isFinite(interval) && interval > 0)
        .map((interval) => {
          const active = sameInterval(interval, selected);
          return (
            <button
              key={interval}
              class={`refresh-option ${active ? "is-active" : ""}`}
              type="button"
              data-refresh-interval={interval}
              aria-pressed={active ? "true" : "false"}
              disabled={disabled}
              onClick={() => onSelect(interval)}
            >
              {formatInterval(interval)}
            </button>
          );
        })}
    </div>
  );
}

export function Nav({
  snapshot,
  route,
  extraNavigation,
}: {
  snapshot: ClusterSnapshot | null;
  route: AppRoute;
  extraNavigation?: ComponentChildren;
}) {
  const overviewActive = route.kind === "overview";
  const jobsActive = route.kind === "jobs";
  const performanceActive = route.kind === "performance";
  return (
    <nav class="top-nav" aria-label="Primary navigation">
      <div class="nav-row nav-row-primary">
        <a class={`nav-link ${overviewActive ? "is-active" : ""}`} aria-current={overviewActive ? "page" : undefined} href="/overview">
          <Icon name="list-tree" />
          <span>Overview</span>
        </a>
        <a class={`nav-link ${jobsActive ? "is-active" : ""}`} aria-current={jobsActive ? "page" : undefined} href="/jobs">
          <Icon name="line-chart" />
          <span>Jobs</span>
        </a>
        <a class={`nav-link ${performanceActive ? "is-active" : ""}`} aria-current={performanceActive ? "page" : undefined} href="/performance">
          <Icon name="activity" />
          <span>Performance</span>
        </a>
        {extraNavigation}
      </div>
      <div class="nav-row nav-row-nodes" aria-label="Nodes">
        {(snapshot?.nodes || []).map((node) => {
          const active = route.kind === "node" && (route.nodeId === node.node_id || route.nodeId === node.hostname);
          return (
            <a
              key={node.node_id}
              class={`nav-link node-link ${active ? "is-active" : ""}`}
              aria-current={active ? "page" : undefined}
              href={`/nodes/${encodeURIComponent(node.node_id)}`}
            >
              <Icon name="server" />
              <span>{node.node_id}</span>
            </a>
          );
        })}
      </div>
    </nav>
  );
}

export function Summary({
  snapshot,
  route,
  selectedNode,
}: {
  snapshot: ClusterSnapshot | null;
  route: Route;
  selectedNode: NodeSnapshot | null;
}) {
  if (!snapshot) {
    return (
      <>
        <SkeletonMetric label="Nodes" value="waiting" meta="cluster snapshot" />
        <SkeletonMetric label="GPU Avg" value="waiting" meta="realtime stream" />
        <SkeletonMetric label="Memory" value="waiting" meta="aggregate usage" />
        <SkeletonMetric label="Power" value="waiting" meta="cluster draw" />
        <SkeletonMetric label="Tasks" value="waiting" meta="active workloads" />
      </>
    );
  }
  if (route.kind === "node") {
    return <NodeSummary nodeId={route.nodeId} node={selectedNode} />;
  }
  const totals = snapshot.totals;
  const gpus = snapshot.nodes.filter(node => node.status !== "offline").flatMap(node => node.gpus);
  const reporting = reportingCount(gpus, "utilization_gpu");
  return (
    <>
      <MetricCard
        iconName="server"
        label="Nodes"
        value={`${totals.online_node_count} / ${totals.node_count}`}
        meta={`${totals.stale_node_count} stale / ${totals.offline_node_count} offline`}
        percent={nodeHealthPercent(totals)}
        tone="green"
      />
      <MetricCard
        iconName="activity"
        label={snapshot.nodes.some(isNpuNode) ? "Accelerator Avg" : "GPU Avg"}
        value={reporting ? fmtPct(totals.avg_gpu_utilization) : "n/a"}
        meta={reporting < gpus.length ? `${reporting}/${gpus.length} reporting` : clusterAcceleratorMeta(snapshot)}
        percent={totals.avg_gpu_utilization}
        tone="cyan"
      />
      <ResourceMetricCards totals={totals} gpus={gpus} />
    </>
  );
}

export function NodeSummary({ nodeId, node }: { nodeId: string; node: NodeSnapshot | null }) {
  if (!node) {
    return (
      <>
        <MetricCard iconName="server" label="Node" value={nodeId} meta="not found" percent={0} tone="red" />
        <MetricCard iconName="activity" label="GPU Avg" value="n/a" meta="0 GPUs" percent={0} tone="cyan" />
        <MetricCard iconName="database" label="Memory Used" value="n/a" meta="n/a" percent={0} tone="violet" />
        <MetricCard iconName="zap" label="Power" value="n/a" meta="n/a" percent={0} tone="amber" />
        <MetricCard iconName="users" label="Tasks" value="0" meta="no active tasks" percent={0} tone="red" />
      </>
    );
  }
  const totals = node.totals;
  const reporting = reportingCount(node.gpus, "utilization_gpu");
  const accelerator = node.source === "dcmi" || node.source === "npu-smi" ? "NPU" : "GPU";
  if (node.status === "offline") {
    const unavailable = [
      { icon: "activity", label: `${accelerator} Avg` },
      { icon: "database", label: "Memory Used" },
      { icon: "zap", label: "Power" },
      { icon: "users", label: "Tasks" },
    ];
    return <>
      <MetricCard iconName="server" label="Node" value={node.node_id} meta="OFFLINE · last sample below" percent={0} tone="red" />
      {unavailable.map(item => <MetricCard key={item.label} iconName={item.icon} label={item.label}
        value="—" meta="Live reading unavailable" percent={0} tone="muted" />)}
    </>;
  }
  return (
    <>
      <MetricCard
        iconName="server"
        label="Node"
        value={node.node_id}
        meta={`${node.status} / ${node.hostname}`}
        percent={node.status === "online" ? 100 : 0}
        tone={node.status === "online" ? "green" : "red"}
      />
      <MetricCard
        iconName="activity"
        label={`${accelerator} Avg`}
        value={reporting ? fmtPct(totals.avg_gpu_utilization) : "n/a"}
        meta={reporting < node.gpus.length ? `${reporting}/${node.gpus.length} reporting` : nodeAcceleratorMeta(node)}
        percent={totals.avg_gpu_utilization}
        tone="cyan"
      />
      <ResourceMetricCards totals={totals} gpus={node.gpus} />
    </>
  );
}

function ResourceMetricCards({ totals, gpus }: { totals: NodeSnapshot["totals"]; gpus: GpuInfo[] }) {
  const memoryReporting = reportingCount(gpus, "memory_used_mb", "memory_total_mb");
  const powerReporting = reportingCount(gpus, "power_watts", "power_limit_watts");
  const powerPercent = totals.power_limit_watts
    ? (totals.power_watts / totals.power_limit_watts) * 100
    : 0;
  return (
    <>
      <MetricCard
        iconName="database"
        label="Memory Used"
        value={memoryReporting ? `${fmtGiB(totals.memory_used_mb)} / ${fmtGiB(totals.memory_total_mb)}` : "n/a"}
        meta={memoryReporting < gpus.length ? `${memoryReporting}/${gpus.length} reporting` : fmtPct(totals.avg_memory_utilization)}
        percent={totals.avg_memory_utilization}
        tone="violet"
      />
      <MetricCard
        iconName="zap"
        label="Power"
        value={powerReporting ? `${totals.power_watts.toFixed(0)} W / ${totals.power_limit_watts.toFixed(0)} W` : "n/a"}
        meta={powerReporting < gpus.length ? `${powerReporting}/${gpus.length} reporting` : totals.power_limit_watts ? fmtPct(powerPercent) : "n/a"}
        percent={powerPercent}
        tone="amber"
      />
      <MetricCard
        iconName="users"
        label="Tasks"
        value={`${totals.active_processes}`}
        meta={`max ${totals.max_temperature_c}°C`}
        percent={Math.min(
          100,
          (totals.active_processes / Math.max(1, totals.gpu_count * 4)) * 100,
        )}
        tone="red"
      />
    </>
  );
}

export function SkeletonMetric({ label, value, meta }: { label: string; value: string; meta: string }) {
  return (
    <article class="metric-card skeleton-card">
      <div class="metric-icon" />
      <div>
        <span>{label}</span>
        <strong>{value}</strong>
        <small>{meta}</small>
      </div>
    </article>
  );
}

export function MetricCard({
  iconName,
  label,
  value,
  meta,
  percent,
  tone,
}: {
  iconName: string;
  label: string;
  value: string;
  meta: string;
  percent: number;
  tone: string;
}) {
  return (
    <article class={`metric-card tone-${tone}`}>
      <div class="metric-icon">
        <Icon name={iconName} />
      </div>
      <div>
        <span>{label}</span>
        <strong>{value}</strong>
        <small>{meta}</small>
      </div>
      <div class="metric-rail">
        <span style={{ width: `${clamp(percent)}%` }} />
      </div>
    </article>
  );
}

export function Fabric({ snapshot }: { snapshot: ClusterSnapshot }) {
  const configItems = fabricConfigItems(snapshot);
  return (
    <>
      <div class="fabric-config">
        <div class="fabric-title">
          <span class="fabric-kicker">Cluster fabric</span>
          <strong>{fabricConfigSummary(snapshot, configItems)}</strong>
        </div>
        <div class="fabric-config-chips">
          {configItems.length ? (
            configItems.map((item) => (
              <span class="fabric-config-chip" key={`${item.name}:${item.architecture || ""}`}>
                <b>{item.count} ×</b>
                <span>
                  <strong>{item.name}</strong>
                  {item.architecture ? <small>{item.architecture}</small> : null}
                </span>
              </span>
            ))
          ) : (
            <span class="fabric-config-empty">waiting for GPU inventory</span>
          )}
        </div>
      </div>
      <div class="fabric-node-grid">
        {snapshot.nodes.length ? (
          snapshot.nodes.map((node) => <FabricNodeCard key={node.node_id} node={node} now={snapshot.timestamp} />)
        ) : (
          <div class="empty-panel">no nodes</div>
        )}
      </div>
    </>
  );
}

export const FabricNodeCard = memo(function FabricNodeCard({ node, now }: { node: NodeSnapshot; now?: number }) {
  const { status } = node;
  const offline = status === "offline";
  return (
    <a
      class={`fabric-node-card is-${node.status} ${fabricNodeSizeClass(node)}`}
      href={`/nodes/${encodeURIComponent(node.node_id)}`}
      title={node.error || node.hostname}
      aria-label={offline ? `${node.node_id}, offline. Open last sample and history.` : undefined}
    >
      <div class="fabric-node-head">
        <div>
          <span>{node.node_id}</span>
          <strong>{node.hostname}</strong>
        </div>
        <em>{node.status}{node.gpus.some(gpu => telemetryIssues(gpu).length) ? " · degraded" : ""}</em>
      </div>
      <div class="fabric-node-meta">
        {nodeAcceleratorMeta(node)} / {offline ? `last sample ${lastSampleAge(node, now)}` : `${fmtPct(node.totals.avg_gpu_utilization)} avg / ${fmtLatency(node)}`}
      </div>
      <div class="fabric-node-gpus">
        {node.gpus.length ? (
          node.gpus.map((gpu) => (
            <div class={`fabric-chip ${statusClass(gpu.utilization_gpu)}`} title={`${node.node_id} GPU${gpu.index}`} key={gpu.uuid}>
              <span>{deviceLabel(node, gpu)}</span>
              <strong>{metricAvailable(gpu, "utilization_gpu") ? `${Math.round(gpu.utilization_gpu)}%` : "n/a"}</strong>
              <small>{metricAvailable(gpu, "memory_used_mb") ? fmtGiB(gpu.memory_used_mb) : "n/a"}</small>
            </div>
          ))
        ) : (
          <span class="fabric-empty">no accelerators</span>
        )}
      </div>
      {status === "offline" || status === "error" ? <NodeStatusSeal status={status} /> : null}
    </a>
  );
});

export function GpuGrid({ nodeId, node }: { nodeId: string; node: NodeSnapshot | null }) {
  if (!node) {
    return <div class="empty-panel">Node {nodeId} not found</div>;
  }
  if (!node.gpus.length) {
    return <div class="empty-panel">{node.error || "No GPU snapshot available"}</div>;
  }
  return <>{node.gpus.map((gpu) => <GpuCard key={gpu.uuid} node={node} gpu={gpu} history={node.history[gpu.gpu_id || `${node.node_id}:${gpu.uuid}`] || {}} />)}</>;
}

export const GpuCard = memo(function GpuCard({
  node,
  gpu,
  history,
}: {
  node: NodeSnapshot;
  gpu: GpuInfo;
  history: Record<string, number[]>;
}) {
  const accelerator = node.source === "dcmi" || node.source === "npu-smi" ? "NPU" : "GPU";
  const cardDevices = gpu.device_type === "ascend" && gpu.card_id != null
    ? node.gpus.filter((item) => item.device_type === "ascend" && item.card_id === gpu.card_id)
    : [gpu];
  const isDualDie = cardDevices.length > 1;
  const cardPower = cardDevices.reduce((sum, item) => sum + item.power_watts, 0);
  const cardPowerLimit = cardDevices.reduce((sum, item) => sum + item.power_limit_watts, 0);
  const cardPowerPercent = cardPowerLimit ? (cardPower / cardPowerLimit) * 100 : 0;
  const issues = telemetryIssues(gpu);
  const utilizationAvailable = metricAvailable(gpu, "utilization_gpu");
  const memoryAvailable = metricAvailable(gpu, "memory_used_mb", "memory_total_mb");
  const powerAvailable = cardDevices.every(item => metricAvailable(item, "power_watts", "power_limit_watts"));
  const subtitle = [
    node.node_id,
    gpu.pci_bus_id,
    gpu.pstate,
    gpu.compute_mode,
    gpu.mig_mode ? `MIG ${gpu.mig_mode}` : null,
    gpu.ecc_mode ? `ECC ${gpu.ecc_mode}` : null,
  ]
    .filter(Boolean)
    .join(" / ");
  const basicStats = [
    { label: "Memory Util", value: metricAvailable(gpu, "utilization_mem") ? fmtPct(gpu.utilization_mem) : "n/a" },
    { label: "SM Clock", value: gpu.clock_sm_mhz ? `${gpu.clock_sm_mhz} MHz` : "n/a" },
    { label: "Node / Latency", value: node.status === "offline" ? "offline / last sample" : `${node.status} / ${fmtLatency(node)}` },
    { label: "Memory Clock", value: gpu.clock_mem_mhz ? `${gpu.clock_mem_mhz} MHz` : "n/a" },
  ];
  const gpm =
    node.performance_profiles?.includes("nvidia.gpm.v1") &&
    gpu.performance?.profile === "nvidia.gpm.v1" &&
    gpu.performance.status !== "unsupported"
      ? gpu.performance
      : null;
  return (
    <article class={`gpu-card ${node.status === "offline" ? "is-offline" : ""}`}>
      <div class="gpu-head">
        <div>
          <span class="gpu-index" title={gpu.uuid}>
            {isDualDie ? `Card ${gpu.card_id} · Die ${gpu.die_id ?? gpu.index}` : `${accelerator}${gpu.index}`}
            {node.status === "offline" ? <span class="last-sample-label">LAST SAMPLE</span> : null}
          </span>
          <h3>{compactGpuName(gpu.name)}</h3>
          <p>{subtitle || gpu.uuid}</p>
        </div>
        <div class={`temp-badge ${tempClass(gpu.temperature_c)}`}>{metricAvailable(gpu, "temperature_c") ? `${gpu.temperature_c}°C` : "n/a"}</div>
      </div>

      {issues.length ? <div class="gpu-telemetry-warning">{issues.join("; ")}</div> : null}

      <div class="spark-wrap">
        <Sparkline values={utilizationAvailable ? history.gpu || [] : []} color="var(--telemetry)" max={100} />
      </div>

      <div class="bar-stack">
        <Bar label={accelerator} value={utilizationAvailable ? gpu.utilization_gpu : 0} meta={utilizationAvailable ? fmtPct(gpu.utilization_gpu) : "n/a"} tone="green" />
        <Bar
          label="Memory"
          value={memoryAvailable ? gpu.memory_percent : 0}
          meta={memoryAvailable ? `${fmtGiB(gpu.memory_used_mb)} / ${fmtGiB(gpu.memory_total_mb)}` : "n/a"}
          tone="cyan"
        />
        <Bar
          label={isDualDie ? "Card Power" : "Power"}
          value={powerAvailable ? (isDualDie ? cardPowerPercent : gpu.power_percent) : 0}
          meta={powerAvailable ? `${(isDualDie ? cardPower : gpu.power_watts).toFixed(0)} / ${(isDualDie ? cardPowerLimit : gpu.power_limit_watts).toFixed(0)} W` : "n/a"}
          tone="amber"
        />
      </div>

      {gpm ? (
        <a
          class={`performance-stats is-${gpm.status}`}
          href={`/performance?node=${encodeURIComponent(node.node_id)}&gpu=${encodeURIComponent(gpu.uuid)}`}
          aria-label={`Open GPU ${gpu.index} performance details`}
        >
          <PerformanceStat label="SM Active" value={gpm.metrics["nvidia.gpm.sm_active"]} status={gpm.status} />
          <PerformanceStat label="Occupancy" value={gpm.metrics["nvidia.gpm.sm_occupancy"]} status={gpm.status} />
          <PerformanceStat label="Tensor" value={gpm.metrics["nvidia.gpm.tensor_active"]} status={gpm.status} />
          <PerformanceStat label="DRAM BW" value={gpm.metrics["nvidia.gpm.dram_bw_active"]} status={gpm.status} />
        </a>
      ) : (
        <div class="performance-stats basic-stats">
          {basicStats.map(({ label, value }) => <GpuStat key={label} label={label} value={value} />)}
        </div>
      )}
    </article>
  );
});

function PerformanceStat({ label, value, status }: { label: string; value?: number; status: string }) {
  return <GpuStat label={label} value={status === "available" ? (Number.isFinite(value) ? fmtPct(value || 0) : "n/a") : status} />;
}

function GpuStat({ label, value }: { label: string; value: string }) {
  return (
    <span>
      <small>{label}</small>
      <strong>{value}</strong>
    </span>
  );
}

export function Bar({ label, value, meta, tone }: { label: string; value: number; meta: string; tone: string }) {
  return (
    <div class={`bar-row tone-${tone}`}>
      <div class="bar-label">
        <span>{label}</span>
        <strong>{meta}</strong>
      </div>
      <div class="bar-track">
        <span style={{ width: `${clamp(value)}%` }} />
      </div>
    </div>
  );
}

export const Sparkline = memo(function Sparkline({ values, color, max }: { values: number[]; color: string; max: number }) {
  const width = 180;
  const height = 46;
  const points = useMemo(
    () =>
      values
        .map((value, index) => {
          const x = (index / Math.max(1, values.length - 1)) * width;
          const y = height - (clamp(value) / max) * (height - 6) - 3;
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(" "),
    [values, max],
  );
  return (
    <svg class="spark" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="GPU history">
      {values.length >= 2 ? <polyline points={points} style={{ stroke: color }} /> : null}
    </svg>
  );
});

export const ProcessSection = memo(function ProcessSection({
  showDetails = true,
  hidden,
  nodeId,
  node,
  collapsed,
}: {
  hidden: boolean;
  nodeId: string;
  node: NodeSnapshot | null;
  collapsed: boolean;
  showDetails?: boolean;
}) {
  const procCacheRef = useRef<{
    nodeId: string;
    status: string;
    procs: (GpuInfo["processes"] | undefined)[];
    others: (GpuInfo["other_users"] | undefined)[];
    view: ReturnType<typeof buildProcessView>;
  } | null>(null);
  const view = useMemo(() => {
    const prev = procCacheRef.current;
    if (
      prev &&
      node &&
      prev.nodeId === node.node_id &&
      prev.status === node.status &&
      prev.procs.length === node.gpus.length &&
      node.gpus.every((g, i) => prev.procs[i] === g.processes && prev.others[i] === g.other_users)
    ) {
      return prev.view;
    }
    const next = buildProcessView(node);
    if (node) {
      procCacheRef.current = {
        nodeId: node.node_id,
        status: node.status,
        procs: node.gpus.map((g) => g.processes),
        others: node.gpus.map((g) => g.other_users),
        view: next,
      };
    } else {
      procCacheRef.current = null;
    }
    return next;
  }, [node]);
  const [selectedProcess, setSelectedProcess] = useState<ProcessDetail | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const liveSelection = selectedProcess
    ? view.details.find((detail) => sameProcess(detail, selectedProcess)) || null
    : null;

  useEffect(() => {
    setSelectedProcess(null);
  }, [hidden, nodeId, showDetails]);

  function openProcess(detail: ProcessDetail, trigger: HTMLButtonElement) {
    triggerRef.current = trigger;
    setSelectedProcess(detail);
  }

  function closeProcess() {
    setSelectedProcess(null);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  }

  return (
    <section
      class={`process-section collapsible-section ${collapsed ? "is-collapsed" : ""}`}
      data-collapse-section="processes"
      hidden={hidden}
    >
      <div class="section-head">
        <div>
          <h2>{node?.status === "offline" ? "Tasks at last sample" : "Active accelerator tasks"}</h2>
          <span>
            {node?.node_id || nodeId} / {view.rows.length} {node?.status === "offline" ? "recorded · current status unknown" : "active"}
          </span>
        </div>
        <button
          class="section-toggle"
          type="button"
          data-collapse-target="processes"
          aria-expanded={collapsed ? "false" : "true"}
          aria-controls="processTablePanel"
        >
          {collapsed ? "Expand" : "Collapse"}
        </button>
      </div>
      <div class="process-table-wrap" id="processTablePanel" data-collapse-panel hidden={collapsed}>
        <table class="process-table">
          <thead>
            <tr>
              <th>Node</th>
              <th>Device</th>
              <th>User</th>
              <th>PID</th>
              <th>Task</th>
              <th>Memory</th>
              <th>Runtime</th>
              <th>Type</th>
            </tr>
          </thead>
          <tbody>
            {view.rows.length ? (
              view.rows.slice(0, 80).map((row) => (
                <tr title={row.title} key={row.key}>
                  <td>{row.node}</td>
                  <td>
                    <div class="process-devices">
                      {row.devices.map((device) => <span class="gpu-pill" key={device}>{device}</span>)}
                    </div>
                  </td>
                  <td>{row.user}</td>
                  <td>{row.pid}</td>
                  <td>
                    {showDetails && row.detail ? (
                      <button
                        class="process-detail-trigger"
                        type="button"
                        aria-label={`Open details for ${row.task}, PID ${row.pid}`}
                        onClick={(event) => openProcess(row.detail!, event.currentTarget)}
                      >{row.task}</button>
                    ) : row.task}
                  </td>
                  <td>{fmtGiB(row.memory)}</td>
                  <td>{fmtDuration(row.runtime)}</td>
                  <td>{row.kind}</td>
                </tr>
              ))
            ) : (
              <tr>
                <td colspan={8} class="empty">
                  {node?.status === "offline" ? "No tasks recorded at last sample" : "no active accelerator tasks"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {showDetails && selectedProcess ? (
        <ProcessDrawer
          detail={liveSelection || selectedProcess}
          active={Boolean(liveSelection)}
          snapshotOnly={node?.status === "offline"}
          onClose={closeProcess}
        />
      ) : null}
    </section>
  );
});

function sameProcess(left: ProcessDetail, right: ProcessDetail) {
  return left.pid === right.pid && (
    left.processStartTime == null ||
    right.processStartTime == null ||
    left.processStartTime === right.processStartTime
  );
}

export { Icon } from "./icons";

function headerLine(snapshot: ClusterSnapshot | null, route: Route, selectedNode: NodeSnapshot | null) {
  if (!snapshot) {
    return "waiting for snapshot";
  }
  const totals = snapshot.totals;
  if (route.kind === "node") {
    return selectedNode
      ? `${selectedNode.node_id} / ${selectedNode.status} / ${nodeAcceleratorMeta(selectedNode)} / ${selectedNode.status === "offline" ? `last sample ${lastSampleAge(selectedNode, snapshot.timestamp)}` : fmtLatency(selectedNode)} / seq ${selectedNode.seq}`
      : `${route.nodeId} / node not found / ${totals.node_count} nodes`;
  }
  const latency = maxClusterLatency(snapshot);
  const latencyText = latency === null ? "latency n/a" : `${latency.toFixed(0)} ms max`;
  return `${totals.node_count} nodes / ${totals.online_node_count} online / ${clusterAcceleratorMeta(snapshot)} / ${latencyText} / seq ${snapshot.seq}`;
}

function clusterAcceleratorMeta(snapshot: ClusterSnapshot): string {
  const cards = snapshot.totals.card_count ?? snapshot.totals.gpu_count;
  const devices = snapshot.totals.accelerator_count ?? snapshot.totals.gpu_count;
  if (cards < devices) {
    return `${cards} cards / ${devices} dies`;
  }
  return `${devices} ${snapshot.nodes.some(isNpuNode) ? "accelerators" : "GPUs"}`;
}

function nodeAcceleratorMeta(node: NodeSnapshot): string {
  const cards = node.totals.card_count ?? node.totals.gpu_count;
  const devices = node.totals.accelerator_count ?? node.totals.gpu_count;
  if (cards < devices) {
    return `${cards} cards / ${devices} dies`;
  }
  const label = node.source === "dcmi" || node.source === "npu-smi" ? "NPUs" : "GPUs";
  return `${devices} ${label}`;
}

function isNpuNode(node: NodeSnapshot): boolean {
  return node.source === "dcmi" || node.source === "npu-smi";
}
