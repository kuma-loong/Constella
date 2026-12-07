const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function loadDeltaModule() {
  const file = path.resolve(__dirname, "../src/cluster-delta.ts");
  const source = fs.readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  const fn = new Function("exports", "require", "module", outputText);
  fn(mod.exports, require, mod);
  return mod.exports;
}

test("applyClusterMessage merges delta patches, updates 120-pt history ring, and applies compact pm metrics", () => {
  const { applyClusterMessage } = loadDeltaModule();
  const initial = {
    ok: true,
    seq: 1,
    timestamp: 1000,
    totals: {
      node_count: 1, online_node_count: 1, stale_node_count: 0, offline_node_count: 0,
      gpu_count: 1, accelerator_count: 1, card_count: 1, active_processes: 1,
      avg_gpu_utilization: 20, avg_memory_utilization: 50, memory_used_mb: 40960,
      memory_total_mb: 81920, power_watts: 300, power_limit_watts: 700, max_temperature_c: 55,
    },
    nodes: [{
      node_id: "n0", hostname: "h0", seq: 1, sampled_at: 1000, received_at: 1000.01,
      refresh_interval: 1, process_interval: 5, status: "online", source: "nvml",
      host: { cpu_percent: null, cpu_cores: 64, memory_used_mb: 131072, memory_total_mb: 524288, memory_percent: 25.0 },
      totals: {
        gpu_count: 1, accelerator_count: 1, card_count: 1, active_processes: 1,
        avg_gpu_utilization: 20, avg_memory_utilization: 50, memory_used_mb: 40960,
        memory_total_mb: 81920, power_watts: 300, power_limit_watts: 700, max_temperature_c: 55,
      },
      history: { "n0:GPU-0": { gpu: [20], memory: [50], power: [42.9], temperature: [55] } },
      gpus: [{
        index: 0, node_id: "n0", gpu_id: "n0:GPU-0", device_type: "nvidia", uuid: "GPU-0",
        name: "NVIDIA H100", utilization_gpu: 20, utilization_mem: 40,
        memory_total_mb: 81920, memory_used_mb: 40960, memory_free_mb: 40960, memory_percent: 50,
        temperature_c: 55, power_watts: 300, power_limit_watts: 700, power_percent: 42.9,
        processes: [{ pid: 42, name: "python3", gpu_memory_mb: 10000, kind: "compute", runtime_seconds: 100, cmdline: "python3 train.py" }],
        other_users: [],
        telemetry_errors: {},
        performance: { profile: "nvidia.gpm.v1", status: "available", sampled_at: 1000, supported_metrics: ["nvidia.gpm.sm_active"], metrics: { "nvidia.gpm.sm_active": 15 } },
      }],
    }],
    history: {},
  };

  let snap = applyClusterMessage(null, JSON.stringify(initial));
  assert.equal(snap.seq, 1);

  // Delta with compact positional tuple v + 4-element gpm array + unchanged processes
  const delta1 = {
    delta: true, ok: true, seq: 2, timestamp: 1001, totals: initial.totals,
    nodes: [{
      node_id: "n0", seq: 2, status: "online", sampled_at: 1001, received_at: 1001.01,
      elapsed_ms: 5, refresh_interval: 1, process_interval: 5, totals: initial.totals,
      gpus: [{
        v: [75, 65, 50000, 31920, 81920, 61.0, 420, 700, 60.0, 62],
        cs: 1980, cm: 2619, ps: "P0",
        gpm: { s: "available", at: 1001, m: [72.5, null, null, null] },
      }],
    }],
  };
  const snap2 = applyClusterMessage(snap, JSON.stringify(delta1));
  assert.deepEqual(snap2.history, snap2.nodes[0].history);
  assert.equal(snap2.nodes[0].gpus[0].utilization_gpu, 75);
  assert.equal(snap2.nodes[0].gpus[0].name, "NVIDIA H100");
  assert.equal(snap2.nodes[0].gpus[0].processes, snap.nodes[0].gpus[0].processes); // preserved by reference!
  assert.deepEqual(snap2.nodes[0].history["n0:GPU-0"].gpu, [20, 75]);
  assert.equal(snap2.nodes[0].gpus[0].performance.metrics["nvidia.gpm.sm_active"], 72.5);
  assert.deepEqual(snap2.nodes[0].performance_profiles, undefined);
  assert.equal(snap2.nodes[0].host.cpu_percent, null); // first-sample null cpu_percent preserved when omitted
  assert.equal(snap2.nodes[0].host.cpu_cores, 64);
  assert.equal(snap2.nodes[0].host.memory_percent, 25.0);
  assert.deepEqual(snap2.nodes[0].gpus[0].performance.supported_metrics, ["nvidia.gpm.sm_active"]);

  // Delta with compact pm metrics update + updated host metrics
  const delta2 = {
    delta: true, ok: true, seq: 3, timestamp: 1002, totals: initial.totals,
    nodes: [{
      node_id: "n0", seq: 3, status: "online", sampled_at: 1002, received_at: 1002.01,
      elapsed_ms: 5, refresh_interval: 1, process_interval: 5, totals: initial.totals,
      host: { cpu_percent: 41.2, cpu_cores: 64, memory_used_mb: 196608, memory_total_mb: 524288, memory_percent: 37.5 },
      gpus: [{
        u: 80, um: 70, mu: 52000, mf: 29920, mt: 81920, mp: 63.5,
        pw: 430, pl: 700, pp: 61.4, t: 63,
        pm: [[12000, 105]],
      }],
    }],
  };
  const snap3 = applyClusterMessage(snap2, JSON.stringify(delta2));
  assert.equal(snap3.nodes[0].gpus[0].processes[0].gpu_memory_mb, 12000);
  assert.equal(snap3.nodes[0].gpus[0].processes[0].runtime_seconds, 105);
  assert.equal(snap3.nodes[0].gpus[0].processes[0].cmdline, "python3 train.py");
  assert.equal(snap3.nodes[0].host.cpu_percent, 41.2);
  assert.equal(snap3.nodes[0].host.memory_percent, 37.5);
  assert.deepEqual(snap3.nodes[0].history["n0:GPU-0"].gpu, [20, 75, 80]);

  // Delta with host: null explicitly clears stale host telemetry
  const delta3 = {
    delta: true, ok: true, seq: 4, timestamp: 1003, totals: initial.totals,
    nodes: [{
      node_id: "n0", seq: 4, status: "stale", sampled_at: 1003, received_at: 1003.01,
      elapsed_ms: 5, refresh_interval: 1, process_interval: 5, totals: initial.totals,
      host: null,
      gpus: [{ u: 80 }],
    }],
  };
  const snap4 = applyClusterMessage(snap3, JSON.stringify(delta3));
  assert.equal(snap4.nodes[0].host, null);
});
