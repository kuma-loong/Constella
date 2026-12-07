import type {
  AcceleratorPerformance,
  ClusterSnapshot,
  GpuInfo,
  GpuProcess,
  HostMetrics,
  NodeSnapshot,
  NodeTotals,
  OtherUserMemory,
} from "./types";

const HISTORY_SIZE = 120;
const HISTORY_FIELDS = [
  "utilization_gpu",
  "memory_total_mb",
  "memory_used_mb",
  "power_watts",
  "temperature_c",
] as const;

const LIVE_GPM_KEYS = [
  "nvidia.gpm.sm_active",
  "nvidia.gpm.sm_occupancy",
  "nvidia.gpm.tensor_active",
  "nvidia.gpm.dram_bw_active",
] as const;

type GpmDelta = {
  s: string;
  at: number;
  m?: Record<string, number> | (number | null)[];
  err?: string | null;
  inv?: string[];
};

type GpuDelta = {
  v?: [number, number, number, number, number, number, number, number, number, number];
  u?: number;
  um?: number;
  mu?: number;
  mf?: number;
  mt?: number;
  mp?: number;
  pw?: number;
  pl?: number;
  pp?: number;
  t?: number;
  cs?: number | null;
  cm?: number | null;
  ps?: string | null;
  err?: string | null;
  te?: Record<string, string>;
  gpm?: GpmDelta | null;
  p?: GpuProcess[];
  pm?: [number, number | null][];
  o?: OtherUserMemory[];
};

type NodePatch = {
  node_id: string;
  seq: number;
  status: string;
  sampled_at: number;
  received_at: number;
  elapsed_ms: number;
  refresh_interval: number;
  process_interval: number;
  error?: string | null;
  host?: HostMetrics | null;
  totals: NodeTotals;
  procs_changed?: boolean;
  gpus: GpuDelta[];
};

type DeltaFrame = {
  delta: true;
  ok: boolean;
  seq: number;
  timestamp: number;
  totals: ClusterSnapshot["totals"];
  nodes: (NodeSnapshot | NodePatch)[];
};

function isFullNode(node: NodeSnapshot | NodePatch): node is NodeSnapshot {
  return "hostname" in node;
}

function gpuHistoryKey(nodeId: string, gpu: GpuInfo): string {
  if (gpu.gpu_id) return gpu.gpu_id;
  return !gpu.uuid || gpu.uuid === "unknown" ? `${nodeId}:index:${gpu.index}` : `${nodeId}:${gpu.uuid}`;
}

function gpuValidForHistory(gpu: GpuInfo): boolean {
  if (gpu.error) return false;
  const errors = gpu.telemetry_errors;
  if (!errors) return true;
  for (const field of HISTORY_FIELDS) {
    if (field in errors) return false;
  }
  return true;
}

function pushRing(prev: number[] | undefined, value: number): number[] {
  if (!prev || prev.length === 0) return [value];
  if (prev.length >= HISTORY_SIZE) {
    const next = prev.slice(prev.length - HISTORY_SIZE + 1);
    next.push(value);
    return next;
  }
  return [...prev, value];
}

function decodeGpmMetrics(m: GpmDelta["m"]): Record<string, number> {
  if (!m) return {};
  if (Array.isArray(m)) {
    const out: Record<string, number> = {};
    for (let i = 0; i < LIVE_GPM_KEYS.length; i++) {
      const val = m[i];
      if (val != null) out[LIVE_GPM_KEYS[i]] = val;
    }
    return out;
  }
  return m;
}

function applyGpuDelta(prev: GpuInfo, delta: GpuDelta, procsChanged: boolean): GpuInfo {
  let performance: AcceleratorPerformance | null | undefined = prev.performance;
  if (delta.gpm) {
    const prevPerf = prev.performance;
    performance = {
      profile: prevPerf?.profile ?? "nvidia.gpm.v1",
      status: delta.gpm.s,
      sampled_at: delta.gpm.at,
      interval_ms: prevPerf?.interval_ms,
      supported_metrics: prevPerf?.supported_metrics,
      metrics: decodeGpmMetrics(delta.gpm.m),
      error: delta.gpm.err ?? null,
      invalid_metrics: delta.gpm.inv ?? [],
    };
  } else if (delta.gpm === null) {
    performance = null;
  }
  let processes = prev.processes;
  if (procsChanged) {
    processes = delta.p ?? [];
  } else if (delta.pm && delta.pm.length === prev.processes.length) {
    processes = prev.processes.map((proc, i) => ({
      ...proc,
      gpu_memory_mb: delta.pm![i][0],
      runtime_seconds: delta.pm![i][1],
    }));
  }
  const v = delta.v;
  return {
    ...prev,
    utilization_gpu: v ? v[0] : (delta.u ?? prev.utilization_gpu),
    utilization_mem: v ? v[1] : (delta.um ?? prev.utilization_mem),
    memory_used_mb: v ? v[2] : (delta.mu ?? prev.memory_used_mb),
    memory_free_mb: v ? v[3] : (delta.mf ?? prev.memory_free_mb),
    memory_total_mb: v ? v[4] : (delta.mt ?? prev.memory_total_mb),
    memory_percent: v ? v[5] : (delta.mp ?? prev.memory_percent),
    power_watts: v ? v[6] : (delta.pw ?? prev.power_watts),
    power_limit_watts: v ? v[7] : (delta.pl ?? prev.power_limit_watts),
    power_percent: v ? v[8] : (delta.pp ?? prev.power_percent),
    temperature_c: v ? v[9] : (delta.t ?? prev.temperature_c),
    clock_sm_mhz: delta.cs ?? null,
    clock_mem_mhz: delta.cm ?? null,
    pstate: delta.ps ?? null,
    error: delta.err ?? null,
    telemetry_errors: delta.te ?? {},
    performance,
    processes,
    other_users: procsChanged ? (delta.o ?? []) : prev.other_users,
  };
}

function applyNodePatch(prev: NodeSnapshot, patch: NodePatch): NodeSnapshot {
  const procsChanged = Boolean(patch.procs_changed);
  const gpus = prev.gpus.map((gpu, i) => {
    const delta = patch.gpus[i];
    return delta ? applyGpuDelta(gpu, delta, procsChanged) : gpu;
  });
  let history = prev.history;
  if (patch.seq !== prev.seq) {
    const nextHistory: Record<string, Record<string, number[]>> = {};
    for (const gpu of gpus) {
      const id = gpuHistoryKey(prev.node_id, gpu);
      if (gpuValidForHistory(gpu)) {
        const series = prev.history[id];
        nextHistory[id] = {
          gpu: pushRing(series?.gpu, gpu.utilization_gpu),
          memory: pushRing(series?.memory, gpu.memory_percent),
          power: pushRing(series?.power, gpu.power_percent),
          temperature: pushRing(series?.temperature, gpu.temperature_c),
        };
      }
    }
    history = nextHistory;
  }
  return {
    ...prev,
    seq: patch.seq,
    status: patch.status,
    sampled_at: patch.sampled_at,
    received_at: patch.received_at,
    elapsed_ms: patch.elapsed_ms,
    refresh_interval: patch.refresh_interval,
    process_interval: patch.process_interval,
    error: patch.error ?? null,
    host: patch.host !== undefined ? patch.host : prev.host,
    totals: patch.totals,
    gpus,
    history,
  };
}

export function applyClusterMessage(
  previous: ClusterSnapshot | null,
  raw: string,
): ClusterSnapshot {
  const parsed = JSON.parse(raw) as ClusterSnapshot | DeltaFrame;
  if (!("delta" in parsed) || !parsed.delta) {
    return parsed as ClusterSnapshot;
  }
  if (!previous) {
    throw new Error("Received cluster delta before initial snapshot");
  }
  const byId = new Map<string, NodeSnapshot>();
  for (const node of previous.nodes) {
    byId.set(node.node_id, node);
  }
  let changed = false;
  for (const entry of parsed.nodes) {
    if (isFullNode(entry)) {
      byId.set(entry.node_id, entry);
      changed = true;
    } else {
      const existing = byId.get(entry.node_id);
      if (!existing || existing.gpus.length !== entry.gpus.length) {
        throw new Error(`Missing base state for node ${entry.node_id}`);
      }
      byId.set(entry.node_id, applyNodePatch(existing, entry));
      changed = true;
    }
  }
  const nodes = changed
    ? Array.from(byId.values()).sort((a, b) => a.node_id.localeCompare(b.node_id))
    : previous.nodes;
  return {
    ok: parsed.ok,
    seq: parsed.seq,
    timestamp: parsed.timestamp,
    totals: parsed.totals,
    nodes,
    history: changed ? Object.assign({}, ...nodes.map(node => node.history)) : previous.history,
  };
}
