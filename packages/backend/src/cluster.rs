use axum::{body::Bytes, extract::ws::Utf8Bytes};
use constella_protocol::{Gpu, HostMetrics, Sample, Settings, unix_time};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const HISTORY_SIZE: usize = 120;
static EMPTY_HISTORY: BTreeMap<String, Series> = BTreeMap::new();

#[derive(Default, Serialize)]
struct Series {
    gpu: VecDeque<f64>,
    memory: VecDeque<f64>,
    power: VecDeque<f64>,
    temperature: VecDeque<f64>,
}

impl Series {
    fn push(&mut self, gpu: &Gpu) {
        for (series, value) in [
            (&mut self.gpu, f64::from(gpu.utilization_gpu)),
            (&mut self.memory, memory_percent(gpu)),
            (&mut self.power, power_percent(gpu)),
            (&mut self.temperature, f64::from(gpu.temperature_c)),
        ] {
            if series.len() == HISTORY_SIZE {
                series.pop_front();
            }
            series.push_back(value);
        }
    }
}

#[derive(Default, Serialize)]
struct Totals {
    gpu_count: usize,
    accelerator_count: usize,
    card_count: usize,
    active_processes: usize,
    avg_gpu_utilization: f64,
    avg_memory_utilization: f64,
    memory_used_mb: u64,
    memory_total_mb: u64,
    power_watts: f64,
    power_limit_watts: f64,
    max_temperature_c: u32,
}

impl Totals {
    fn from_gpus<'a>(gpus: impl IntoIterator<Item = (&'a str, &'a Gpu)>) -> Self {
        let mut totals = Self::default();
        let mut cards = HashSet::new();
        let mut processes = HashSet::new();
        let mut utilization = (0.0, 0.0);
        for (node, gpu) in gpus {
            totals.gpu_count += 1;
            let fallback = gpu_id(node, gpu);
            let card = gpu.card_id.as_deref().unwrap_or(&fallback).to_owned();
            cards.insert((node, &gpu.device_type, card));
            processes.extend(gpu.processes.iter().map(|process| (node, process.pid)));
            for user in &gpu.other_users {
                totals.active_processes =
                    totals.active_processes.saturating_add(user.process_count);
            }
            if valid(gpu, &["utilization_gpu"]) {
                utilization.0 += f64::from(gpu.utilization_gpu);
                utilization.1 += 1.0;
            }
            if valid(gpu, &["memory_total_mb", "memory_used_mb"]) {
                totals.memory_total_mb = totals.memory_total_mb.saturating_add(gpu.memory_total_mb);
                totals.memory_used_mb = totals.memory_used_mb.saturating_add(gpu.memory_used_mb);
            }
            if valid(gpu, &["power_watts", "power_limit_watts"]) {
                totals.power_watts += gpu.power_watts;
                totals.power_limit_watts += gpu.power_limit_watts;
            }
            if valid(gpu, &["temperature_c"]) {
                totals.max_temperature_c = totals.max_temperature_c.max(gpu.temperature_c);
            }
        }
        totals.accelerator_count = totals.gpu_count;
        totals.card_count = cards.len();
        totals.active_processes = totals.active_processes.saturating_add(processes.len());
        totals.avg_gpu_utilization = ratio(utilization.0, utilization.1, 1.0);
        totals.avg_memory_utilization = ratio(
            totals.memory_used_mb as f64,
            totals.memory_total_mb as f64,
            100.0,
        );
        totals.power_watts = ratio(totals.power_watts, 1.0, 1.0);
        totals.power_limit_watts = ratio(totals.power_limit_watts, 1.0, 1.0);
        totals
    }
}

pub fn valid(gpu: &Gpu, metrics: &[&str]) -> bool {
    gpu.error.is_none()
        && metrics
            .iter()
            .all(|metric| !gpu.telemetry_errors.contains_key(*metric))
}

fn ratio(numerator: f64, denominator: f64, multiplier: f64) -> f64 {
    if denominator > 0.0 {
        (numerator / denominator * multiplier * 10.0).round() / 10.0
    } else {
        0.0
    }
}

fn memory_percent(gpu: &Gpu) -> f64 {
    ratio(gpu.memory_used_mb as f64, gpu.memory_total_mb as f64, 100.0)
}

fn power_percent(gpu: &Gpu) -> f64 {
    ratio(gpu.power_watts, gpu.power_limit_watts, 100.0)
}

pub fn gpu_id(node: &str, gpu: &Gpu) -> String {
    if gpu.uuid.is_empty() || gpu.uuid == "unknown" {
        format!("{node}:index:{}", gpu.index)
    } else {
        format!("{node}:{}", gpu.uuid)
    }
}

struct Node {
    hostname: String,
    agent_version: String,
    connection: Option<u64>,
    received_at: f64,
    last_seen: Instant,
    seq: Option<u64>,
    static_rev: u64,
    proc_rev: u64,
    proc_static_rev: u64,
    host: Option<HostMetrics>,
    sample: Arc<Sample>,
    history: BTreeMap<String, Series>,
}

impl Node {
    fn status(&self, settings: Settings) -> &'static str {
        self.status_at(settings, Instant::now()).0
    }

    fn status_at(&self, settings: Settings, now: Instant) -> (&'static str, Option<Instant>) {
        let offline =
            self.last_seen + Duration::from_secs_f64((10.0 * settings.refresh_interval).max(30.0));
        if self.connection.is_none() || now >= offline {
            return ("offline", None);
        }
        let stale =
            self.last_seen + Duration::from_secs_f64((3.0 * settings.refresh_interval).max(5.0));
        if now >= stale {
            return ("stale", Some(offline));
        }
        let status = if self.sample.error.is_some() {
            "error"
        } else if self.seq.is_none() {
            "connecting"
        } else {
            "online"
        };
        (status, Some(stale))
    }

    fn live_host(&self, status: &str) -> Option<&HostMetrics> {
        match status {
            "online" | "error" => self.host.as_ref(),
            _ => None,
        }
    }

    fn output<'a>(
        &'a self,
        node_id: &'a str,
        settings: Settings,
        status: &'static str,
    ) -> NodeOutput<'a> {
        let mut output = NodeOutput::new(
            NodeMetadata {
                node_id,
                hostname: &self.hostname,
                agent_version: &self.agent_version,
                seq: self.seq.unwrap_or_default(),
                received_at: self.received_at,
            },
            &self.sample,
            settings,
            status,
            Some(&self.history),
        );
        output.host = self.live_host(status);
        output
    }
}

#[derive(Serialize)]
pub struct NodeMetadata<'a> {
    pub node_id: &'a str,
    pub hostname: &'a str,
    pub agent_version: &'a str,
    pub seq: u64,
    pub received_at: f64,
}

pub fn raw_snapshot(
    metadata: NodeMetadata<'_>,
    sample: &Sample,
    settings: Settings,
) -> serde_json::Result<String> {
    let status = if sample.error.is_some() {
        "error"
    } else {
        "online"
    };
    serde_json::to_string(&NodeOutput::new(metadata, sample, settings, status, None))
}

#[derive(Serialize)]
struct GpuOutput<'a> {
    #[serde(flatten)]
    gpu: &'a Gpu,
    node_id: &'a str,
    gpu_id: String,
    memory_percent: f64,
    power_percent: f64,
}

#[derive(Serialize)]
struct HardwareGpu<'a> {
    index: u32,
    uuid: &'a str,
    name: &'a str,
    architecture: Option<&'a str>,
}

#[derive(Serialize)]
struct Hardware<'a> {
    gpus: Vec<HardwareGpu<'a>>,
}

#[derive(Serialize)]
struct NodeOutput<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<&'a HostMetrics>,
    #[serde(flatten)]
    metadata: NodeMetadata<'a>,
    status: &'static str,
    refresh_interval: f64,
    process_interval: f64,
    sampled_at: f64,
    elapsed_ms: f64,
    source: &'a str,
    driver_version: Option<&'a str>,
    cuda_driver_version: Option<&'a str>,
    nvml_version: Option<&'a str>,
    error: Option<&'a str>,
    gpus: Vec<GpuOutput<'a>>,
    history: &'a BTreeMap<String, Series>,
    totals: Totals,
    #[serde(skip_serializing_if = "Option::is_none")]
    hardware: Option<Hardware<'a>>,
    performance_profiles: std::collections::BTreeSet<&'a str>,
}

impl<'a> NodeOutput<'a> {
    fn new(
        metadata: NodeMetadata<'a>,
        sample: &'a Sample,
        settings: Settings,
        status: &'static str,
        history: Option<&'a BTreeMap<String, Series>>,
    ) -> Self {
        let node_id = metadata.node_id;
        let gpus = sample
            .gpus
            .iter()
            .map(|gpu| GpuOutput {
                gpu,
                node_id,
                gpu_id: gpu_id(node_id, gpu),
                memory_percent: memory_percent(gpu),
                power_percent: power_percent(gpu),
            })
            .collect();
        Self {
            host: None,
            metadata,
            status,
            refresh_interval: settings.refresh_interval,
            process_interval: settings.process_interval,
            sampled_at: sample.sampled_at,
            elapsed_ms: sample.elapsed_ms,
            source: &sample.source,
            driver_version: sample.driver_version.as_deref(),
            cuda_driver_version: sample.cuda_driver_version.as_deref(),
            nvml_version: sample.nvml_version.as_deref(),
            error: sample.error.as_deref(),
            gpus,
            history: history.unwrap_or(&EMPTY_HISTORY),
            totals: Totals::from_gpus(sample.gpus.iter().map(|gpu| (node_id, gpu))),
            hardware: history.map(|_| Hardware {
                gpus: sample
                    .gpus
                    .iter()
                    .map(|gpu| HardwareGpu {
                        index: gpu.index,
                        uuid: &gpu.uuid,
                        name: &gpu.name,
                        architecture: gpu.architecture.as_deref(),
                    })
                    .collect(),
            }),
            performance_profiles: sample
                .gpus
                .iter()
                .filter_map(|gpu| gpu.performance.as_ref())
                .map(|performance| performance.profile.as_str())
                .collect(),
        }
    }
}

#[derive(Serialize)]
struct Snapshot<'a> {
    ok: bool,
    seq: u64,
    timestamp: f64,
    nodes: Vec<NodeOutput<'a>>,
    totals: ClusterTotals,
    history: BTreeMap<&'a str, &'a Series>,
}

#[derive(Serialize)]
struct ClusterTotals {
    #[serde(flatten)]
    telemetry: Totals,
    node_count: usize,
    online_node_count: usize,
    stale_node_count: usize,
    offline_node_count: usize,
}

pub struct ObservedNode {
    pub complete: bool,
    pub processes: Vec<(u32, Option<f64>)>,
}

#[derive(Default)]
pub struct Cluster {
    nodes: Mutex<BTreeMap<String, Node>>,
    snapshot_cache: Mutex<Option<CachedSnapshot>>,
    seq: AtomicU64,
}

#[derive(Clone)]
pub struct ClusterPayload {
    pub seq: u64,
    pub json: Bytes,
    pub text: Utf8Bytes,
    compressed: Arc<OnceLock<Bytes>>,
}

impl ClusterPayload {
    pub fn gzip(&self) -> Bytes {
        self.compressed
            .get_or_init(|| {
                let mut encoder =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                encoder.write_all(&self.json).expect("in-memory gzip write");
                Bytes::from(encoder.finish().expect("in-memory gzip finish"))
            })
            .clone()
    }
}

struct CachedSnapshot {
    seq: u64,
    settings: Settings,
    expires_at: Instant,
    payload: ClusterPayload,
}

impl Cluster {
    /// Only the capabilities the browser needs to select a high-resolution query.
    pub fn performance_nodes(&self) -> serde_json::Value {
        let nodes: Vec<_> = self
            .nodes
            .lock()
            .unwrap()
            .iter()
            .map(|(id, node)| (id.clone(), node.sample.clone()))
            .collect();
        let devices:Vec<_> = nodes.into_iter().map(|(id,sample)|{
            let profiles:std::collections::BTreeSet<_>=sample.gpus.iter().filter_map(|g|g.performance.as_ref().map(|p|&p.profile)).collect();
            let gpus:Vec<_>=sample.gpus.iter().map(|g|serde_json::json!({"index":g.index,"uuid":g.uuid,
                "performance":g.performance.as_ref().map(|p| serde_json::json!({"supported_metrics":p.supported_metrics}))})).collect();
            serde_json::json!({"node_id":id,"performance_profiles":profiles,"gpus":gpus})
        }).collect();
        serde_json::Value::Array(devices)
    }

    pub fn connect(
        &self,
        node_id: String,
        hostname: String,
        agent_version: String,
        connection: u64,
    ) {
        let mut nodes = self.nodes.lock().unwrap();
        let node = nodes.entry(node_id).or_insert_with(|| Node {
            hostname: String::new(),
            agent_version: String::new(),
            connection: None,
            received_at: 0.0,
            last_seen: Instant::now(),
            seq: None,
            static_rev: 1,
            proc_rev: 1,
            proc_static_rev: 1,
            host: None,
            sample: Arc::new(Sample {
                source: "agent".into(),
                ..Sample::default()
            }),
            history: BTreeMap::new(),
        });
        // A reconnect starts a new sequence, even when the hardware is unchanged.
        node.static_rev = node.static_rev.wrapping_add(1);
        node.hostname = hostname;
        node.agent_version = agent_version;
        node.connection = Some(connection);
        node.last_seen = Instant::now();
        node.received_at = unix_time();
        node.seq = None;
        node.host = None;
        self.bump();
    }

    pub fn ingest(
        &self,
        node_id: &str,
        connection: u64,
        seq: u64,
        mut sample: Sample,
    ) -> Option<Arc<Sample>> {
        if sample.gpus.len() > 256 || sample.sampled_at <= 0.0 || sample.elapsed_ms < 0.0 {
            return None;
        }
        let mut ids = HashSet::new();
        for gpu in &mut sample.gpus {
            if !ids.insert(gpu_id(node_id, gpu)) {
                return None;
            }
            sanitize(gpu);
        }
        let mut nodes = self.nodes.lock().unwrap();
        let node = nodes.get_mut(node_id)?;
        if node.connection != Some(connection) || node.seq.is_some_and(|previous| seq <= previous) {
            return None;
        }
        node.history.retain(|id, _| ids.contains(id));
        for gpu in &sample.gpus {
            let id = gpu_id(node_id, gpu);
            let fields = [
                "utilization_gpu",
                "memory_total_mb",
                "memory_used_mb",
                "power_watts",
                "temperature_c",
            ];
            if valid(gpu, &fields) {
                node.history.entry(id).or_default().push(gpu);
            } else {
                node.history.remove(&id);
            }
        }
        let static_changed = !same_static_layout(&node.sample, &sample);
        let proc_static_changed = static_changed
            || node
                .sample
                .gpus
                .iter()
                .zip(sample.gpus.iter())
                .any(|(old, new)| {
                    old.other_users != new.other_users
                        || !same_process_identities(&old.processes, &new.processes)
                });
        let procs_changed = proc_static_changed
            || node
                .sample
                .gpus
                .iter()
                .zip(sample.gpus.iter())
                .any(|(old, new)| old.processes != new.processes);
        if static_changed {
            node.static_rev = node.static_rev.wrapping_add(1);
        }
        if proc_static_changed {
            node.proc_static_rev = node.proc_static_rev.wrapping_add(1);
        }
        if procs_changed {
            node.proc_rev = node.proc_rev.wrapping_add(1);
        }
        // Only the live cluster owns host metrics. The shared sample also feeds SQLite.
        node.host = sample.host.take();
        let sample = Arc::new(sample);
        node.sample = sample.clone();
        node.seq = Some(seq);
        node.last_seen = Instant::now();
        node.received_at = unix_time();
        self.bump();
        Some(sample)
    }

    pub fn disconnect(&self, node_id: &str, connection: u64) {
        let mut nodes = self.nodes.lock().unwrap();
        if let Some(node) = nodes.get_mut(node_id)
            && node.connection == Some(connection)
        {
            node.connection = None;
            self.bump();
        }
    }

    fn bump(&self) {
        self.seq.fetch_add(1, Ordering::Relaxed);
    }

    pub fn sequence(&self) -> u64 {
        self.seq.load(Ordering::Relaxed)
    }

    pub fn observed_processes(
        &self,
        settings: Settings,
        now: f64,
    ) -> BTreeMap<String, ObservedNode> {
        let nodes = self.nodes.lock().unwrap();
        nodes
            .iter()
            .filter(|(_, node)| {
                node.status(settings) == "online"
                    && now - node.sample.sampled_at < (3.0 * settings.process_interval).max(30.0)
            })
            .map(|(id, node)| {
                let gpus = &node.sample.gpus;
                let observed = ObservedNode {
                    complete: !gpus.is_empty()
                        && gpus.iter().all(|gpu| {
                            gpu.error.is_none()
                                && gpu.other_users.is_empty()
                                && !gpu.telemetry_errors.contains_key("processes")
                        }),
                    processes: gpus
                        .iter()
                        .flat_map(|gpu| {
                            gpu.processes
                                .iter()
                                .map(|process| (process.pid, process.process_start_time))
                        })
                        .collect(),
                };
                (id.clone(), observed)
            })
            .collect()
    }

    pub fn snapshot(&self, settings: Settings) -> ClusterPayload {
        self.snapshot_at(settings, Instant::now())
    }

    pub fn delta(&self, settings: Settings, state: &mut DeltaState) -> ClusterPayload {
        self.delta_at(settings, Instant::now(), state)
    }

    fn delta_at(&self, settings: Settings, now: Instant, state: &mut DeltaState) -> ClusterPayload {
        let nodes = self.nodes.lock().unwrap();
        let seq = self.sequence();
        if !state.initialized || nodes.len() < state.nodes.len() {
            let mut next_nodes = BTreeMap::new();
            let payloads: Vec<_> = nodes
                .iter()
                .map(|(id, node)| {
                    let (status, _) = node.status_at(settings, now);
                    next_nodes.insert(
                        id.clone(),
                        DeltaNodeState {
                            seq: node.seq,
                            status,
                            static_rev: node.static_rev,
                            proc_rev: node.proc_rev,
                            proc_static_rev: node.proc_static_rev,
                        },
                    );
                    node.output(id, settings, status)
                })
                .collect();
            let totals = cluster_totals(&payloads);
            let history = cluster_history(&payloads);
            let json = serde_json::to_vec(&Snapshot {
                ok: totals.online_node_count != 0,
                seq,
                timestamp: unix_time(),
                nodes: payloads,
                totals,
                history,
            })
            .expect("cluster response is serializable");
            state.initialized = true;
            state.settings = Some(settings);
            state.nodes = next_nodes;
            return make_payload(seq, json);
        }
        let settings_changed = state.settings != Some(settings);
        let mut online = 0usize;
        let mut stale = 0usize;
        let mut offline = 0usize;
        let mut online_gpus = Vec::new();
        let mut delta_nodes = Vec::new();
        for (id, node) in nodes.iter() {
            let (status, _) = node.status_at(settings, now);
            match status {
                "online" => online += 1,
                "stale" => stale += 1,
                "offline" => offline += 1,
                _ => {}
            }
            if status != "offline" {
                online_gpus.extend(node.sample.gpus.iter().map(|gpu| (id.as_str(), gpu)));
            }
            let prev = state.nodes.get(id);
            let needs_full = prev.is_none_or(|p| {
                p.static_rev != node.static_rev || (p.seq != node.seq
                    && p.seq.and_then(|seq| seq.checked_add(1)) != node.seq)
            });
            if needs_full {
                delta_nodes.push(DeltaNode::Full(node.output(id, settings, status)));
            } else {
                let prev = prev.unwrap();
                let changed = settings_changed || prev.seq != node.seq || prev.status != status;
                if changed {
                    let proc_mode = if prev.proc_static_rev != node.proc_static_rev {
                        ProcDeltaMode::Full
                    } else if prev.proc_rev != node.proc_rev {
                        ProcDeltaMode::MetricsOnly
                    } else {
                        ProcDeltaMode::Unchanged
                    };
                    let gpus = node
                        .sample
                        .gpus
                        .iter()
                        .map(|gpu| GpuDelta::from_gpu(gpu, proc_mode))
                        .collect();
                    delta_nodes.push(DeltaNode::Patch(NodePatch {
                        host: node.live_host(status),
                        node_id: id,
                        seq: node.seq.unwrap_or_default(),
                        status,
                        sampled_at: node.sample.sampled_at,
                        received_at: node.received_at,
                        elapsed_ms: node.sample.elapsed_ms,
                        refresh_interval: settings.refresh_interval,
                        process_interval: settings.process_interval,
                        error: node.sample.error.as_deref(),
                        totals: Totals::from_gpus(
                            node.sample.gpus.iter().map(|gpu| (id.as_str(), gpu)),
                        ),
                        procs_changed: matches!(proc_mode, ProcDeltaMode::Full),
                        gpus,
                    }));
                }
            }
            state.nodes.insert(
                id.clone(),
                DeltaNodeState {
                    seq: node.seq,
                    status,
                    static_rev: node.static_rev,
                    proc_rev: node.proc_rev,
                    proc_static_rev: node.proc_static_rev,
                },
            );
        }
        state.settings = Some(settings);
        let totals = ClusterTotals {
            node_count: nodes.len(),
            online_node_count: online,
            stale_node_count: stale,
            offline_node_count: offline,
            telemetry: Totals::from_gpus(online_gpus),
        };
        let json = serde_json::to_vec(&DeltaFrame {
            delta: true,
            ok: totals.online_node_count != 0,
            seq,
            timestamp: unix_time(),
            totals,
            nodes: delta_nodes,
        })
        .expect("cluster delta is serializable");
        make_payload(seq, json)
    }

    fn snapshot_at(&self, settings: Settings, now: Instant) -> ClusterPayload {
        let nodes = self.nodes.lock().unwrap();
        let seq = self.sequence();
        let mut cache = self.snapshot_cache.lock().unwrap();
        if let Some(snapshot) = &*cache
            && snapshot.seq == seq
            && snapshot.settings == settings
            && now < snapshot.expires_at
        {
            return snapshot.payload.clone();
        }
        // Refresh the timestamp on idle heartbeats and expire earlier if a node changes status.
        let mut expires_at = now + Duration::from_secs(5);
        let payloads: Vec<_> = nodes
            .iter()
            .map(|(id, node)| {
                let (status, change) = node.status_at(settings, now);
                if let Some(change) = change {
                    expires_at = expires_at.min(change);
                }
                node.output(id, settings, status)
            })
            .collect();
        let totals = ClusterTotals {
            node_count: nodes.len(),
            online_node_count: payloads
                .iter()
                .filter(|node| node.status == "online")
                .count(),
            stale_node_count: payloads
                .iter()
                .filter(|node| node.status == "stale")
                .count(),
            offline_node_count: payloads
                .iter()
                .filter(|node| node.status == "offline")
                .count(),
            telemetry: Totals::from_gpus(
                payloads
                    .iter()
                    .filter(|node| node.status != "offline")
                    .flat_map(|node| node.gpus.iter().map(|gpu| (gpu.node_id, gpu.gpu))),
            ),
        };
        let history = cluster_history(&payloads);
        let json = serde_json::to_vec(&Snapshot {
            ok: totals.online_node_count != 0,
            seq,
            timestamp: unix_time(),
            nodes: payloads,
            totals,
            history,
        })
        .expect("cluster response is serializable");
        let payload = make_payload(seq, json);
        *cache = Some(CachedSnapshot {
            seq,
            settings,
            expires_at,
            payload: payload.clone(),
        });
        payload
    }

    pub fn health(&self, settings: Settings, agent_ingest_enabled: bool) -> serde_json::Value {
        let nodes = self.nodes.lock().unwrap();
        let mut degraded = 0;
        let mut invalid = 0;
        let mut gpu_count = 0;
        let mut online = 0;
        for node in nodes.values() {
            let status = node.status(settings);
            online += usize::from(status == "online");
            if status != "offline" {
                gpu_count += node.sample.gpus.len();
            }
            for gpu in &node.sample.gpus {
                let bad_performance = gpu.performance.as_ref().is_some_and(|performance| {
                    invalid += performance.invalid_metrics.len();
                    performance.error.is_some() || !performance.invalid_metrics.is_empty()
                });
                degraded += usize::from(
                    gpu.error.is_some() || !gpu.telemetry_errors.is_empty() || bad_performance,
                );
            }
        }
        serde_json::json!({
            "ok": true, "seq": self.sequence(), "source": "manager",
            "agent_ingest_enabled": agent_ingest_enabled, "node_count": nodes.len(),
            "online_node_count": online, "gpu_count": gpu_count,
            "telemetry": {"degraded_gpu_count": degraded, "invalid_metric_count": invalid},
            "database": {"enabled": false, "healthy": true},
        })
    }
}

fn make_payload(seq: u64, json: Vec<u8>) -> ClusterPayload {
    let json = Bytes::from(json);
    let text = Utf8Bytes::try_from(json.clone()).expect("serialized JSON is UTF-8");
    ClusterPayload {
        seq,
        json,
        text,
        compressed: Arc::default(),
    }
}

fn cluster_history<'a>(nodes: &[NodeOutput<'a>]) -> BTreeMap<&'a str, &'a Series> {
    nodes.iter().flat_map(|node| node.history.iter().map(|(id, series)| (id.as_str(), series))).collect()
}

fn cluster_totals(payloads: &[NodeOutput<'_>]) -> ClusterTotals {
    ClusterTotals {
        node_count: payloads.len(),
        online_node_count: payloads
            .iter()
            .filter(|node| node.status == "online")
            .count(),
        stale_node_count: payloads
            .iter()
            .filter(|node| node.status == "stale")
            .count(),
        offline_node_count: payloads
            .iter()
            .filter(|node| node.status == "offline")
            .count(),
        telemetry: Totals::from_gpus(
            payloads
                .iter()
                .filter(|node| node.status != "offline")
                .flat_map(|node| node.gpus.iter().map(|gpu| (gpu.node_id, gpu.gpu))),
        ),
    }
}

fn same_static_layout(a: &Sample, b: &Sample) -> bool {
    a.source == b.source
        && a.driver_version == b.driver_version
        && a.cuda_driver_version == b.cuda_driver_version
        && a.nvml_version == b.nvml_version
        && a.gpus.len() == b.gpus.len()
        && a.gpus.iter().zip(b.gpus.iter()).all(|(x, y)| {
            x.index == y.index
                && x.uuid == y.uuid
                && x.device_type == y.device_type
                && x.card_id == y.card_id
                && x.die_id == y.die_id
                && x.name == y.name
                && x.architecture == y.architecture
                && x.pci_bus_id == y.pci_bus_id
                && x.max_clock_sm_mhz == y.max_clock_sm_mhz
                && x.max_clock_mem_mhz == y.max_clock_mem_mhz
                && x.mig_mode == y.mig_mode
                && x.ecc_mode == y.ecc_mode
                && x.compute_mode == y.compute_mode
                && x.performance.as_ref().map(|p| (&p.profile, &p.supported_metrics))
                    == y.performance.as_ref().map(|p| (&p.profile, &p.supported_metrics))
        })
}

fn same_process_identities(
    a: &[constella_protocol::Process],
    b: &[constella_protocol::Process],
) -> bool {
    a.len() == b.len()
        && a.iter().zip(b.iter()).all(|(x, y)| {
            x.pid == y.pid
                && x.name == y.name
                && x.kind == y.kind
                && x.ppid == y.ppid
                && x.user_uid == y.user_uid
                && x.user == y.user
                && x.task_name == y.task_name
                && x.exe == y.exe
                && x.cmdline == y.cmdline
                && x.cmdline_hash == y.cmdline_hash
                && x.process_start_time == y.process_start_time
                && x.parent_start_time == y.parent_start_time
                && x.detail_status == y.detail_status
                && x.detail_error == y.detail_error
        })
}

#[derive(Clone, Copy)]
enum ProcDeltaMode {
    Unchanged,
    MetricsOnly,
    Full,
}

#[derive(Default)]
pub struct DeltaState {
    initialized: bool,
    settings: Option<Settings>,
    nodes: BTreeMap<String, DeltaNodeState>,
}

struct DeltaNodeState {
    seq: Option<u64>,
    status: &'static str,
    static_rev: u64,
    proc_rev: u64,
    proc_static_rev: u64,
}

#[derive(Serialize)]
struct DeltaFrame<'a> {
    delta: bool,
    ok: bool,
    seq: u64,
    timestamp: f64,
    totals: ClusterTotals,
    nodes: Vec<DeltaNode<'a>>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum DeltaNode<'a> {
    Full(NodeOutput<'a>),
    Patch(NodePatch<'a>),
}

#[derive(Serialize)]
struct NodePatch<'a> {
    host: Option<&'a HostMetrics>,
    node_id: &'a str,
    seq: u64,
    status: &'static str,
    sampled_at: f64,
    received_at: f64,
    elapsed_ms: f64,
    refresh_interval: f64,
    process_interval: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    totals: Totals,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    procs_changed: bool,
    gpus: Vec<GpuDelta<'a>>,
}

#[derive(Serialize)]
struct GpuDelta<'a> {
    /// Positional core telemetry:
    /// [u, um, mu, mf, mt, mp, pw, pl, pp, t]
    v: (u32, u32, u64, u64, u64, f64, f64, f64, f64, u32),
    #[serde(skip_serializing_if = "Option::is_none")]
    cs: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cm: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ps: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    err: Option<&'a str>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    te: &'a BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpm: Option<GpmDelta<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    p: Option<&'a [constella_protocol::Process]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pm: Option<Vec<(u64, Option<u64>)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    o: Option<&'a [constella_protocol::OtherUser]>,
}

const LIVE_GPM_KEYS: [&str; 4] = [
    "nvidia.gpm.sm_active",
    "nvidia.gpm.sm_occupancy",
    "nvidia.gpm.tensor_active",
    "nvidia.gpm.dram_bw_active",
];

#[derive(Serialize)]
struct GpmDelta<'a> {
    s: &'a str,
    at: f64,
    /// Positional live GPM card metrics in LIVE_GPM_KEYS order.
    #[serde(skip_serializing_if = "Option::is_none")]
    m: Option<[Option<f64>; 4]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    err: Option<&'a str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    inv: &'a Vec<String>,
}

impl<'a> GpuDelta<'a> {
    fn from_gpu(gpu: &'a Gpu, proc_mode: ProcDeltaMode) -> Self {
        let gpm = gpu.performance.as_ref().map(|perf| {
            let vals = [
                perf.metrics.get(LIVE_GPM_KEYS[0]).copied(),
                perf.metrics.get(LIVE_GPM_KEYS[1]).copied(),
                perf.metrics.get(LIVE_GPM_KEYS[2]).copied(),
                perf.metrics.get(LIVE_GPM_KEYS[3]).copied(),
            ];
            let m = vals.iter().any(Option::is_some).then_some(vals);
            GpmDelta {
                s: &perf.status,
                at: perf.sampled_at,
                m,
                err: perf.error.as_deref(),
                inv: &perf.invalid_metrics,
            }
        });
        let (p, pm, o) = match proc_mode {
            ProcDeltaMode::Unchanged => (None, None, None),
            ProcDeltaMode::MetricsOnly => (
                None,
                (!gpu.processes.is_empty()).then(|| {
                    gpu.processes
                        .iter()
                        .map(|proc| (proc.gpu_memory_mb, proc.runtime_seconds))
                        .collect()
                }),
                None,
            ),
            ProcDeltaMode::Full => (
                Some(gpu.processes.as_slice()),
                None,
                Some(gpu.other_users.as_slice()),
            ),
        };
        Self {
            v: (
                gpu.utilization_gpu,
                gpu.utilization_mem,
                gpu.memory_used_mb,
                gpu.memory_free_mb,
                gpu.memory_total_mb,
                memory_percent(gpu),
                gpu.power_watts,
                gpu.power_limit_watts,
                power_percent(gpu),
                gpu.temperature_c,
            ),
            cs: gpu.clock_sm_mhz,
            cm: gpu.clock_mem_mhz,
            ps: gpu.pstate.as_deref(),
            err: gpu.error.as_deref(),
            te: &gpu.telemetry_errors,
            gpm,
            p,
            pm,
            o,
        }
    }
}

fn sanitize(gpu: &mut Gpu) {
    for (value, field, max) in [
        (&mut gpu.utilization_gpu, "utilization_gpu", 100),
        (&mut gpu.utilization_mem, "utilization_mem", 100),
        (&mut gpu.temperature_c, "temperature_c", 150),
    ] {
        if *value > max {
            *value = 0;
            gpu.telemetry_errors
                .insert(field.into(), "Reading out of range".into());
        }
    }
    if gpu.memory_used_mb > gpu.memory_total_mb {
        gpu.memory_used_mb = 0;
        gpu.telemetry_errors.insert(
            "memory_used_mb".into(),
            "Memory usage exceeds capacity".into(),
        );
    }
    for (value, field) in [
        (&mut gpu.power_watts, "power_watts"),
        (&mut gpu.power_limit_watts, "power_limit_watts"),
    ] {
        if !(0.0..=10_000.0).contains(value) {
            *value = 0.0;
            gpu.telemetry_errors
                .insert(field.into(), "Reading out of range".into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_share_bytes_and_expire_on_updates_settings_and_status() {
        let cluster = Cluster::default();
        cluster.connect("node".into(), "host".into(), "test".into(), 1);
        let settings = Settings::new(1.0, 5.0).unwrap();
        let connecting = cluster.snapshot(settings);
        cluster
            .ingest(
                "node",
                1,
                1,
                Sample {
                    sampled_at: 1.0,
                    ..Sample::default()
                },
            )
            .unwrap();
        let now = cluster.nodes.lock().unwrap()["node"].last_seen;
        let online = cluster.snapshot_at(settings, now + Duration::from_secs(4));
        let same = cluster.snapshot_at(settings, now + Duration::from_millis(4500));
        assert_eq!(online.json.as_ptr(), same.json.as_ptr());
        assert_eq!(online.json.as_ptr(), online.text.as_str().as_ptr());
        assert_ne!(connecting.json.as_ptr(), online.json.as_ptr());
        assert_eq!(status(&online), "online");

        let stale = cluster.snapshot_at(settings, now + Duration::from_secs(5));
        assert_eq!(status(&stale), "stale");
        let slow = Settings::new(5.0, 5.0).unwrap();
        let slower = cluster.snapshot_at(slow, now + Duration::from_secs(5));
        assert_eq!(status(&slower), "online");
        let offline = cluster.snapshot_at(settings, now + Duration::from_secs(30));
        assert_eq!(status(&offline), "offline");
    }

    #[test]
    fn delta_mode_sends_initial_full_then_compact_patches_and_omits_unchanged_processes() {
        let cluster = Cluster::default();
        cluster.connect("node".into(), "host".into(), "test".into(), 1);
        let settings = Settings::new(1.0, 5.0).unwrap();
        let make_sample = |util: u32, mem_mb: u64, at: f64| Sample {
            sampled_at: at,
            source: "nvml".into(),
            gpus: vec![Gpu {
                index: 0,
                device_type: "nvidia".into(),
                uuid: "GPU-0".into(),
                name: "NVIDIA H100".into(),
                utilization_gpu: util,
                memory_total_mb: 81920,
                memory_used_mb: mem_mb,
                memory_free_mb: 81920 - mem_mb,
                power_watts: 300.0,
                power_limit_watts: 700.0,
                temperature_c: 55,
                processes: vec![constella_protocol::Process {
                    pid: 42,
                    name: "python3".into(),
                    gpu_memory_mb: mem_mb,
                    kind: "compute".into(),
                    cmdline: Some("python3 train.py --long-arg".into()),
                    ..Default::default()
                }],
                ..Gpu::default()
            }],
            ..Sample::default()
        };
        cluster.ingest("node", 1, 1, make_sample(20, 10000, 10.0)).unwrap();
        let mut state = DeltaState::default();
        let first = cluster.delta(settings, &mut state);
        let first_val: serde_json::Value = serde_json::from_slice(&first.json).unwrap();
        assert!(first_val.get("delta").is_none());
        assert_eq!(first_val["nodes"][0]["gpus"][0]["utilization_gpu"], 20);
        assert_eq!(first_val["nodes"][0]["gpus"][0]["processes"][0]["pid"], 42);

        // Second sample: only utilization changed, processes identical -> compact patch without processes
        cluster.ingest("node", 1, 2, make_sample(85, 10000, 11.0)).unwrap();
        let second = cluster.delta(settings, &mut state);
        let second_val: serde_json::Value = serde_json::from_slice(&second.json).unwrap();
        assert_eq!(second_val["delta"], true);
        assert_eq!(second_val["nodes"][0]["gpus"][0]["v"][0], 85);
        assert!(second_val["nodes"][0].get("procs_changed").is_none());
        assert!(second_val["nodes"][0]["gpus"][0].get("p").is_none());
        assert!(second.json.len() < first.json.len());

        // Third sample: only process memory changed -> compact pm metrics update without full cmdline!
        cluster.ingest("node", 1, 3, make_sample(90, 20000, 12.0)).unwrap();
        let third = cluster.delta(settings, &mut state);
        let third_val: serde_json::Value = serde_json::from_slice(&third.json).unwrap();
        assert_eq!(third_val["delta"], true);
        assert!(third_val["nodes"][0].get("procs_changed").is_none());
        assert!(third_val["nodes"][0]["gpus"][0].get("p").is_none());
        assert_eq!(third_val["nodes"][0]["gpus"][0]["pm"][0][0], 20000);
        cluster.ingest("node", 1, 4, make_sample(40, 10000, 13.0)).unwrap();
        cluster.ingest("node", 1, 5, make_sample(50, 10000, 14.0)).unwrap();
        let skipped: serde_json::Value = serde_json::from_slice(&cluster.delta(settings, &mut state).json).unwrap();
        assert_eq!(skipped["nodes"][0]["history"]["node:GPU-0"]["gpu"], serde_json::json!([20.0,85.0,90.0,40.0,50.0]));
        assert_eq!(first_val["history"], first_val["nodes"][0]["history"]);

    }

    #[test]
    fn host_metrics_are_live_only_and_cleared_for_legacy_samples() {
        let cluster = Cluster::default();
        cluster.connect("node".into(), "host".into(), "test".into(), 1);
        let settings = Settings::new(1.0, 5.0).unwrap();
        let sample = |host| Sample { sampled_at: 1.0, host, ..Sample::default() };
        let host = HostMetrics { cpu_percent: Some(25.0), ..HostMetrics::default() };
        let for_storage = cluster.ingest("node", 1, 1, sample(Some(host))).unwrap();
        assert!(for_storage.host.is_none());
        let mut state = DeltaState::default();
        let read = |payload: ClusterPayload| serde_json::from_slice::<serde_json::Value>(&payload.json).unwrap();
        assert_eq!(read(cluster.delta(settings, &mut state))["nodes"][0]["host"]["cpu_percent"], 25.0);
        cluster.ingest("node", 1, 2, sample(None)).unwrap();
        let delta = read(cluster.delta(settings, &mut state));
        assert_eq!(delta["delta"], true);
        assert_eq!(delta["nodes"][0].get("host"), Some(&serde_json::Value::Null));
        assert!(read(cluster.snapshot(settings))["nodes"][0].get("host").is_none());
    }

    fn status(payload: &ClusterPayload) -> String {
        serde_json::from_slice::<serde_json::Value>(&payload.json).unwrap()["nodes"][0]["status"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}
