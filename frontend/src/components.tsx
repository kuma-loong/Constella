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
  sameInterval,
  statusClass,
  tempClass,
} from "./cluster-utils";
import { fmtDuration, fmtGiB, fmtPct } from "./format";
import { buildProcessView, type ProcessDetail } from "./process-details";
import { ProcessDrawer } from "./ProcessDrawer";
import { lastSampleAge, NodeStatusSeal } from "./NodeConnectionState";
import { metricAvailable, reportingCount, telemetryIssues } from "./telemetry-health";
import type { ClusterSnapshot, GpuInfo, HostMetrics, LiveState, NodeSnapshot, ThemeMode } from "./types";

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
  const pauseTitle = paused ? "Resume live stream" : "Pause live stream";
  const liveLabel = liveStateLabel(liveState);
  return (
    <header class="topbar">
      <div class="topbar-main">
        <div class="brand">
          <a class="brand-link" href="/overview" aria-label="Constella overview">
            <img class="brand-logo" src="/logo.svg?v=20260825" alt="" />
            <span class="brand-name">Constella</span>
          </a>
        </div>

        <Nav route={route} extraNavigation={extraNavigation} />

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
            class={`live-toggle is-${liveState}`}
            type="button"
            aria-pressed={paused ? "true" : "false"}
            aria-label={`${liveLabel} — ${pauseTitle}`}
            title={pauseTitle}
            onClick={onPause}
          >
            <span class="live-dot" aria-hidden="true" />
            <span class="live-label">{liveLabel}</span>
            <span class="live-action" aria-hidden="true">
              <Icon name={paused ? "play" : "pause"} />
            </span>
          </button>
          <div class="toolbar-actions">
            <button
              class="icon-button"
              type="button"
              aria-label="Refresh snapshot"
              title="Refresh snapshot"
              onClick={onRefresh}
            >
              <Icon name="refresh-cw" />
            </button>
            <button
              class="icon-button theme-button"
              type="button"
              aria-label={`Theme: ${themeMode}`}
              title={`Theme: ${themeMode}`}
              onClick={onTheme}
            >
              <Icon name={themeIcon} />
            </button>
          </div>
          {extraActions}
        </div>
      </div>

      <NodeRail snapshot={snapshot} route={route} />
    </header>
  );
}

function liveStateLabel(state: LiveState) {
  switch (state) {
    case "live":
      return "Live";
    case "paused":
      return "Paused";
    case "connecting":
      return "Connecting";
    case "offline":
      return "Offline";
    case "error":
      return "Error";
  }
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
  route,
  extraNavigation,
}: {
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
          <span>Overview</span>
        </a>
        <a class={`nav-link ${jobsActive ? "is-active" : ""}`} aria-current={jobsActive ? "page" : undefined} href="/jobs">
          <span>Jobs</span>
        </a>
        <a class={`nav-link ${performanceActive ? "is-active" : ""}`} aria-current={performanceActive ? "page" : undefined} href="/performance">
          <span>Performance</span>
        </a>
        {extraNavigation}
      </div>
    </nav>
  );
}

function NodeRail({ snapshot, route }: { snapshot: ClusterSnapshot | null; route: AppRoute }) {
  const nodes = snapshot?.nodes || [];
  if (!nodes.length) {
    return null;
  }
  return (
    <div class="node-rail">
      <nav class="node-rail-inner" aria-label="Nodes">
        <span class="node-rail-label">Nodes</span>
        <div class="node-rail-list">
          {nodes.map((node) => {
            const active = route.kind === "node" && (route.nodeId === node.node_id || route.nodeId === node.hostname);
            return (
              <a
                key={node.node_id}
                class={`node-link ${active ? "is-active" : ""} is-${node.status}`}
                aria-current={active ? "page" : undefined}
                href={`/nodes/${encodeURIComponent(node.node_id)}`}
                title={node.error || `${node.node_id} (${node.status})`}
              >
                <span class={`status-dot is-${node.status}`} aria-hidden="true" />
                <span>{node.node_id}</span>
              </a>
            );
          })}
        </div>
      </nav>
    </div>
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
        <SkeletonSummary label="GPU" meta="cluster stream" tone="telemetry" />
        <SkeletonSummary label="VRAM" meta="aggregate memory" tone="violet" />
        <SkeletonSummary label="CPU" meta="host compute" tone="cyan" />
        <SkeletonSummary label="RAM" meta="host memory" tone="green" />
        <SkeletonSummary label="Power & Tasks" meta="draw and workloads" tone="amber" />
      </>
    );
  }
  if (route.kind === "node") {
    return <NodeSummary nodeId={route.nodeId} node={selectedNode} />;
  }
  const totals = snapshot.totals;
  const gpus = snapshot.nodes.filter((node) => node.status !== "offline").flatMap((node) => node.gpus);
  const reporting = reportingCount(gpus, "utilization_gpu");
  const acceleratorLabel = snapshot.nodes.some(isNpuNode) ? "Accelerator" : "GPU";
  const allOnline = totals.node_count > 0 && totals.online_node_count === totals.node_count;
  const healthText = allOnline
    ? `${totals.online_node_count}/${totals.node_count} online`
    : `${totals.online_node_count}/${totals.node_count} online${totals.offline_node_count ? ` · ${totals.offline_node_count} offline` : ""}${totals.stale_node_count ? ` · ${totals.stale_node_count} stale` : ""}`;
  const clusterHost = aggregateClusterHost(snapshot);

  return (
    <>
      <SummaryCell
        label={acceleratorLabel}
        tone="telemetry"
        value={reporting ? fmtPct(totals.avg_gpu_utilization) : "—"}
        empty={!reporting}
        right={<MiniRing percent={totals.avg_gpu_utilization} available={reporting > 0} tone="telemetry" />}
        meta={
          <span class="summary-node-tag">
            <span class={`status-dot ${allOnline ? "is-online" : totals.online_node_count > 0 ? "is-stale" : "is-offline"}`} aria-hidden="true" />
            <span>
              {reporting < gpus.length
                ? `${reporting}/${gpus.length} reporting · ${healthText}`
                : `${clusterAcceleratorMeta(snapshot)} · ${healthText}`}
            </span>
          </span>
        }
      />
      <VramSummaryCell totals={totals} gpus={gpus} />
      <HostCpuSummaryCell
        host={clusterHost.host}
        coverage={
          clusterHost.cpuReporting > 0 && clusterHost.cpuReporting < clusterHost.totalOnline
            ? `${clusterHost.cpuReporting}/${clusterHost.totalOnline} nodes`
            : null
        }
      />
      <HostRamSummaryCell
        host={clusterHost.host}
        coverage={
          clusterHost.memReporting > 0 && clusterHost.memReporting < clusterHost.totalOnline
            ? `${clusterHost.memReporting}/${clusterHost.totalOnline} nodes`
            : null
        }
      />
      <PowerTasksSummaryCell totals={totals} gpus={gpus} />
    </>
  );
}

export function NodeSummary({ nodeId, node }: { nodeId: string; node: NodeSnapshot | null }) {
  if (!node) {
    return (
      <>
        <SummaryCell
          label="GPU"
          tone="telemetry"
          value="—"
          empty
          right={<MiniRing percent={0} available={false} tone="telemetry" />}
          meta={
            <span class="summary-node-tag">
              <span class="status-dot is-offline" aria-hidden="true" />
              <strong>{nodeId}</strong>
              <span>· not found</span>
            </span>
          }
        />
        <SummaryCell label="VRAM" tone="violet" value="—" empty right={<MiniRing percent={0} available={false} tone="violet" />} meta="Unavailable" />
        <SummaryCell label="CPU" tone="cyan" value="—" empty right={<MiniRing percent={0} available={false} tone="cyan" />} meta="Host CPU · unavailable" />
        <SummaryCell label="RAM" tone="green" value="—" empty right={<MiniRing percent={0} available={false} tone="green" />} meta="Host RAM · unavailable" />
        <SummaryCell label="Power & Tasks" tone="amber" value="—" empty meta="No active tasks" />
      </>
    );
  }
  const totals = node.totals;
  const reporting = reportingCount(node.gpus, "utilization_gpu");
  const accelerator = isNpuNode(node) ? "NPU" : "GPU";
  if (node.status === "offline") {
    return (
      <>
        <SummaryCell
          label={accelerator}
          tone="telemetry"
          value="—"
          empty
          right={<MiniRing percent={0} available={false} tone="telemetry" />}
          meta={
            <span class="summary-node-tag">
              <span class="status-dot is-offline" aria-hidden="true" />
              <strong>{node.node_id}</strong>
              <span>· offline</span>
            </span>
          }
        />
        <SummaryCell label="VRAM" tone="violet" value="—" empty right={<MiniRing percent={0} available={false} tone="violet" />} meta="Live reading unavailable" />
        <SummaryCell label="CPU" tone="cyan" value="—" empty right={<MiniRing percent={0} available={false} tone="cyan" />} meta="Live reading unavailable" />
        <SummaryCell label="RAM" tone="green" value="—" empty right={<MiniRing percent={0} available={false} tone="green" />} meta="Live reading unavailable" />
        <SummaryCell label="Power & Tasks" tone="amber" value="—" empty meta="Last sample shown below" />
      </>
    );
  }
  return (
    <>
      <SummaryCell
        label={accelerator}
        tone="telemetry"
        value={reporting ? fmtPct(totals.avg_gpu_utilization) : "—"}
        empty={!reporting}
        right={<MiniRing percent={totals.avg_gpu_utilization} available={reporting > 0} tone="telemetry" />}
        meta={
          <span class="summary-node-tag">
            <span class={`status-dot is-${node.status}`} aria-hidden="true" />
            <strong>{node.node_id}</strong>
            <span>· {reporting < node.gpus.length ? `${reporting}/${node.gpus.length} reporting` : nodeAcceleratorMeta(node)}</span>
          </span>
        }
      />
      <VramSummaryCell totals={totals} gpus={node.gpus} />
      <HostCpuSummaryCell host={node.host} />
      <HostRamSummaryCell host={node.host} />
      <PowerTasksSummaryCell totals={totals} gpus={node.gpus} />
    </>
  );
}

function VramSummaryCell({ totals, gpus }: { totals: NodeSnapshot["totals"]; gpus: GpuInfo[] }) {
  const memoryReporting = reportingCount(gpus, "memory_used_mb", "memory_total_mb");
  const pair = memoryReporting ? fmtGiBPair(totals.memory_used_mb, totals.memory_total_mb) : null;
  return (
    <SummaryCell
      label="VRAM"
      tone="violet"
      value={pair ? pair.value : "—"}
      unit={pair ? pair.unit : undefined}
      empty={!pair}
      right={<MiniRing percent={totals.avg_memory_utilization} available={memoryReporting > 0} tone="violet" />}
      meta={
        memoryReporting < gpus.length
          ? `${memoryReporting}/${gpus.length} reporting`
          : `${fmtPct(totals.avg_memory_utilization)} allocated`
      }
    />
  );
}

function HostCpuSummaryCell({ host, coverage }: { host?: HostMetrics | null; coverage?: string | null }) {
  const cpuPct = finiteNumber(host?.cpu_percent);
  const cores = finiteNumber(host?.cpu_cores);
  const hasHost = host != null;
  const metaParts: string[] = [];
  if (cores != null && cores > 0) metaParts.push(`${Math.round(cores)} cores`);
  if (cpuPct == null && hasHost) metaParts.push("sampling");
  if (coverage) metaParts.push(coverage);
  const meta = metaParts.length
    ? metaParts.join(" · ")
    : cpuPct != null
      ? "Host CPU"
      : "Host CPU · unavailable";
  return (
    <SummaryCell
      label="CPU"
      tone="cyan"
      value={cpuPct != null ? fmtPct(cpuPct) : "—"}
      empty={cpuPct == null}
      right={<MiniRing percent={cpuPct ?? 0} available={cpuPct != null} tone="cyan" />}
      meta={meta}
    />
  );
}

function HostRamSummaryCell({ host, coverage }: { host?: HostMetrics | null; coverage?: string | null }) {
  const usedMb = finiteNumber(host?.memory_used_mb);
  const totalMb = finiteNumber(host?.memory_total_mb);
  const explicitPct = finiteNumber(host?.memory_percent);
  const derivedPct = usedMb != null && totalMb != null && totalMb > 0 ? (usedMb / totalMb) * 100 : null;
  const pct = explicitPct ?? derivedPct;
  const pair = usedMb != null && totalMb != null && totalMb > 0 ? fmtGiBPair(usedMb, totalMb) : null;
  const available = pair != null || pct != null;
  const metaParts: string[] = [];
  if (pair && pct != null) {
    metaParts.push(`${fmtPct(pct)} used`);
  } else if (!available) {
    metaParts.push("Host RAM · unavailable");
  } else {
    metaParts.push("Host RAM");
  }
  if (coverage) metaParts.push(coverage);
  return (
    <SummaryCell
      label="RAM"
      tone="green"
      value={pair ? pair.value : pct != null ? fmtPct(pct) : "—"}
      unit={pair ? pair.unit : undefined}
      empty={!available}
      right={<MiniRing percent={pct ?? 0} available={pct != null} tone="green" />}
      meta={metaParts.join(" · ")}
    />
  );
}

function PowerTasksSummaryCell({ totals, gpus }: { totals: NodeSnapshot["totals"]; gpus: GpuInfo[] }) {
  const powerReporting = reportingCount(gpus, "power_watts", "power_limit_watts");
  const powerPercent = totals.power_limit_watts ? (totals.power_watts / totals.power_limit_watts) * 100 : 0;
  const pair = powerReporting ? fmtPowerPair(totals.power_watts, totals.power_limit_watts) : null;
  const tempReporting = reportingCount(gpus, "temperature_c");
  const tasksLabel = `${totals.active_processes} ${totals.active_processes === 1 ? "task" : "tasks"}`;
  const powerMeta = powerReporting < gpus.length
    ? `${powerReporting}/${gpus.length} reporting`
    : totals.power_limit_watts
      ? `${fmtPct(powerPercent)} TDP`
      : null;
  return (
    <SummaryCell
      label="Power & Tasks"
      tone="amber"
      value={pair ? pair.value : "—"}
      unit={pair ? pair.unit : undefined}
      empty={!pair}
      right={
        tempReporting ? (
          <span class={`summary-temp ${tempClass(totals.max_temperature_c)}`}>
            max {totals.max_temperature_c}°C
          </span>
        ) : null
      }
      meta={powerMeta ? `${tasksLabel} · ${powerMeta}` : tasksLabel}
    />
  );
}

type SummaryTone = "telemetry" | "violet" | "cyan" | "green" | "amber";

function SkeletonSummary({ label, meta, tone = "telemetry" }: { label: string; meta: string; tone?: SummaryTone }) {
  return (
    <article class={`summary-cell skeleton-cell tone-${tone}`}>
      <div class="summary-cell-top">
        <span class="summary-label">
          <span class="summary-dot" aria-hidden="true" />
          {label}
        </span>
        <MiniRing percent={0} available={false} tone={tone} />
      </div>
      <div class="summary-value">
        <strong>—</strong>
      </div>
      <div class="summary-meta">{meta}</div>
    </article>
  );
}

function SummaryCell({
  label,
  tone,
  value,
  unit,
  meta,
  right,
  empty = false,
}: {
  label: string;
  tone: SummaryTone;
  value: string;
  unit?: string;
  meta: ComponentChildren;
  right?: ComponentChildren;
  empty?: boolean;
}) {
  return (
    <article class={`summary-cell tone-${tone} ${empty ? "is-empty" : ""}`}>
      <div class="summary-cell-top">
        <span class="summary-label">
          <span class="summary-dot" aria-hidden="true" />
          {label}
        </span>
        {right ? <div class="summary-visual">{right}</div> : null}
      </div>
      <div class="summary-value">
        <strong>{value}</strong>
        {unit ? <span class="summary-unit">{unit}</span> : null}
      </div>
      <div class="summary-meta">{meta}</div>
    </article>
  );
}

function MiniRing({
  percent,
  available = true,
  tone = "telemetry",
}: {
  percent: number;
  available?: boolean;
  tone?: SummaryTone;
}) {
  const radius = 13;
  const circumference = 2 * Math.PI * radius;
  const value = available ? clamp(percent) : 0;
  const dashOffset = circumference * (1 - value / 100);
  const stateClass = !available ? "is-empty" : value >= 92 ? "is-hot" : "is-normal";
  return (
    <svg class={`mini-ring tone-${tone} ${stateClass}`} viewBox="0 0 34 34" aria-hidden="true">
      <circle class="mini-ring-track" cx="17" cy="17" r={radius} />
      {available && value > 0 ? (
        <circle
          class="mini-ring-fill"
          cx="17"
          cy="17"
          r={radius}
          stroke-dasharray={circumference.toFixed(2)}
          stroke-dashoffset={dashOffset.toFixed(2)}
        />
      ) : null}
    </svg>
  );
}

function finiteNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function fmtCompactDecimal(value: number): string {
  if (value >= 100) {
    const rounded = Math.round(value * 10) / 10;
    return Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
  }
  if (value >= 10) {
    const rounded = Math.round(value * 10) / 10;
    return Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
  }
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(2);
}

function fmtGiBPair(usedMb: number, totalMb: number): { value: string; unit: string } {
  const usedGiB = usedMb / 1024;
  const totalGiB = totalMb / 1024;
  if (totalGiB >= 1024) {
    const usedTiB = usedGiB / 1024;
    const totalTiB = totalGiB / 1024;
    return {
      value: fmtCompactDecimal(usedTiB),
      unit: `/ ${fmtCompactDecimal(totalTiB)} TiB`,
    };
  }
  return {
    value: fmtCompactDecimal(usedGiB),
    unit: `/ ${fmtCompactDecimal(totalGiB)} GiB`,
  };
}

function fmtPowerPair(watts: number, limitWatts: number): { value: string; unit: string } {
  if (limitWatts >= 10000 || watts >= 10000) {
    const kw = watts / 1000;
    const limitKw = limitWatts / 1000;
    return {
      value: fmtCompactDecimal(kw),
      unit: limitKw > 0 ? `/ ${fmtCompactDecimal(limitKw)} kW` : "kW",
    };
  }
  return {
    value: watts.toFixed(0),
    unit: limitWatts > 0 ? `/ ${limitWatts.toFixed(0)} W` : "W",
  };
}

function aggregateClusterHost(snapshot: ClusterSnapshot): {
  host: HostMetrics | null;
  cpuReporting: number;
  memReporting: number;
  totalOnline: number;
} {
  const onlineNodes = snapshot.nodes.filter((node) => node.status !== "offline");
  const backendHost = snapshot.totals.host;
  if (
    backendHost &&
    (finiteNumber(backendHost.cpu_percent) != null ||
      finiteNumber(backendHost.cpu_cores) != null ||
      finiteNumber(backendHost.memory_used_mb) != null ||
      finiteNumber(backendHost.memory_percent) != null)
  ) {
    return {
      host: backendHost,
      cpuReporting: finiteNumber(backendHost.cpu_percent) != null ? onlineNodes.length : 0,
      memReporting:
        finiteNumber(backendHost.memory_used_mb) != null || finiteNumber(backendHost.memory_percent) != null
          ? onlineNodes.length
          : 0,
      totalOnline: onlineNodes.length,
    };
  }

  let hasAnyHost = false;
  let cpuWeightedSum = 0;
  let cpuCoreWeight = 0;
  let cpuSimpleSum = 0;
  let cpuReporting = 0;
  let coreSum = 0;
  let coreCount = 0;
  let memUsedSum = 0;
  let memTotalSum = 0;
  let memPairCount = 0;
  let memPctSum = 0;
  let memPctCount = 0;

  for (const node of onlineNodes) {
    const host = node.host;
    if (!host) continue;
    const cpu = finiteNumber(host.cpu_percent);
    const cores = finiteNumber(host.cpu_cores);
    const used = finiteNumber(host.memory_used_mb);
    const total = finiteNumber(host.memory_total_mb);
    const pct = finiteNumber(host.memory_percent);
    if (cpu == null && cores == null && used == null && total == null && pct == null) continue;
    hasAnyHost = true;
    if (cpu != null) {
      cpuSimpleSum += cpu;
      cpuReporting += 1;
      if (cores != null && cores > 0) {
        cpuWeightedSum += cpu * cores;
        cpuCoreWeight += cores;
      }
    }
    if (cores != null && cores > 0) {
      coreSum += cores;
      coreCount += 1;
    }
    if (used != null && total != null && total > 0) {
      memUsedSum += used;
      memTotalSum += total;
      memPairCount += 1;
    } else if (pct != null) {
      memPctSum += pct;
      memPctCount += 1;
    }
  }

  if (!hasAnyHost) {
    return { host: null, cpuReporting: 0, memReporting: 0, totalOnline: onlineNodes.length };
  }

  const cpuPercent =
    cpuReporting === 0
      ? null
      : cpuCoreWeight > 0 && coreCount >= cpuReporting
        ? cpuWeightedSum / cpuCoreWeight
        : cpuSimpleSum / cpuReporting;
  const memoryPercent =
    memPairCount > 0 && memTotalSum > 0
      ? (memUsedSum / memTotalSum) * 100
      : memPctCount > 0
        ? memPctSum / memPctCount
        : null;

  return {
    host: {
      cpu_percent: cpuPercent,
      cpu_cores: coreCount > 0 ? coreSum : null,
      memory_used_mb: memPairCount > 0 ? memUsedSum : null,
      memory_total_mb: memPairCount > 0 ? memTotalSum : null,
      memory_percent: memoryPercent,
    },
    cpuReporting,
    memReporting: memPairCount + memPctCount,
    totalOnline: onlineNodes.length,
  };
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
