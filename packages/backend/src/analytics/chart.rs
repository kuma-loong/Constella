// Browser projection. uPlot takes one shared time axis and one value column per GPU.
use super::{grouped, round_decimal};
use rusqlite::{Connection, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    ops::{Range, RangeInclusive},
};

#[derive(Serialize)]
struct Device {
    gpu_uuid: String,
    gpu_index: Option<i64>,
    gpu_name: Option<String>,
    columns: [Vec<Option<f64>>; 4],
}

#[derive(Default)]
struct Acc {
    gpu: f64,
    mem: f64,
    power: f64,
    temp: f64,
    weight: i64,
}

#[derive(Default)]
struct HeatAcc {
    gpu_sum: f64,
    gpu_max: f64,
    mem_sum: f64,
    weight: i64,
}

const STREAM_SQL: &str =
    "SELECT bucket_start, gpu_uuid, sample_count, avg_gpu_utilization, avg_memory_used_mb,
            avg_power_watts, avg_temperature_c, max_gpu_utilization
     FROM gpu_metric_rollups
     WHERE bucket_seconds = ?1 AND node_id = ?2 AND bucket_start >= ?3 AND bucket_start <= ?4";

const STREAM_HALF_OPEN_SQL: &str =
    "SELECT bucket_start, gpu_uuid, sample_count, avg_gpu_utilization, avg_memory_used_mb,
            avg_power_watts, avg_temperature_c, max_gpu_utilization
     FROM gpu_metric_rollups
     WHERE bucket_seconds = ?1 AND node_id = ?2 AND bucket_start >= ?3 AND bucket_start < ?4";

pub(super) fn load(
    conn: &Connection,
    node: &str,
    window: &RangeInclusive<f64>,
    source: i64,
    width: i64,
    archived: &Range<f64>,
) -> rusqlite::Result<Value> {
    let mut gpu_meta: HashMap<String, (Option<i64>, Option<String>)> = HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT uuid, gpu_index, name FROM gpus WHERE node_id = ?",
        )?;
        let mut rows = stmt.query([node])?;
        while let Some(row) = rows.next()? {
            gpu_meta.insert(row.get(0)?, (row.get(1)?, row.get(2)?));
        }
    }

    let end = *window.end();
    let first_hour = (end / 3600.).ceil() * 3600. - 12. * 3600.;
    let inline_heatmap = source == 20 && archived.is_empty() && *window.start() <= first_hour;

    let mut times: Vec<i64> = Vec::new();
    let mut devices: BTreeMap<String, Device> = BTreeMap::new();
    let mut current_bucket: Option<i64> = None;
    let mut bucket_acc: HashMap<String, Acc> = HashMap::new();
    let mut heat_acc: BTreeMap<(i64, String), HeatAcc> = BTreeMap::new();

    let flush_bucket = |target_start: i64,
                        acc_map: &mut HashMap<String, Acc>,
                        times: &mut Vec<i64>,
                        devices: &mut BTreeMap<String, Device>,
                        gpu_meta: &HashMap<String, (Option<i64>, Option<String>)>| {
        if acc_map.is_empty() {
            return;
        }
        let mut any_valid = false;
        for acc in acc_map.values() {
            if acc.weight > 0 {
                any_valid = true;
                break;
            }
        }
        if !any_valid {
            acc_map.clear();
            return;
        }
        times.push(target_start);
        let col_idx = times.len() - 1;
        for (uuid, acc) in acc_map.drain() {
            if acc.weight <= 0 {
                continue;
            }
            let w = acc.weight as f64;
            let device = devices.entry(uuid.clone()).or_insert_with(|| {
                let (gpu_index, gpu_name) = gpu_meta
                    .get(&uuid)
                    .cloned()
                    .unwrap_or((None, None));
                Device {
                    gpu_uuid: uuid,
                    gpu_index,
                    gpu_name,
                    columns: Default::default(),
                }
            });
            let vals = [
                round_decimal(acc.gpu / w, 10.),
                round_decimal(acc.mem / w, 10.),
                round_decimal(acc.power / w, 10.),
                round_decimal(acc.temp / w, 10.),
            ];
            for (column, val) in device.columns.iter_mut().zip(vals) {
                column.resize(col_idx, None);
                column.push(Some(val));
            }
        }
    };

    let mut scan = |sql: &str, bucket_seconds: i64, from: f64, to: f64| -> rusqlite::Result<()> {
        let mut stmt = conn.prepare_cached(sql)?;
        let mut rows = stmt.query(params![bucket_seconds, node, from, to])?;
        let width_f = width as f64;
        while let Some(row) = rows.next()? {
            let bucket_start: f64 = row.get(0)?;
            let uuid: String = row.get(1)?;
            let weight: i64 = row.get(2)?;
            if weight <= 0 {
                continue;
            }
            let avg_gpu: f64 = row.get(3)?;
            let avg_mem: f64 = row.get(4)?;
            let avg_power: f64 = row.get(5)?;
            let avg_temp: f64 = row.get(6)?;
            let target_start = ((bucket_start / width_f) as i64) * width;
            if current_bucket != Some(target_start) {
                if let Some(prev) = current_bucket {
                    flush_bucket(prev, &mut bucket_acc, &mut times, &mut devices, &gpu_meta);
                }
                current_bucket = Some(target_start);
            }
            let w = weight as f64;
            let entry = bucket_acc.entry(uuid.clone()).or_default();
            entry.gpu += avg_gpu * w;
            entry.mem += avg_mem * w;
            entry.power += avg_power * w;
            entry.temp += avg_temp * w;
            entry.weight += weight;

            if inline_heatmap && bucket_start >= first_hour && bucket_start <= end {
                let max_gpu: f64 = row.get(7)?;
                let h_bucket = ((bucket_start / 3600.0) as i64) * 3600;
                let h = heat_acc.entry((h_bucket, uuid)).or_default();
                h.gpu_sum += avg_gpu * w;
                if h.weight == 0 || max_gpu > h.gpu_max {
                    h.gpu_max = max_gpu;
                }
                h.mem_sum += avg_mem * w;
                h.weight += weight;
            }
        }
        Ok(())
    };

    if archived.is_empty() {
        scan(STREAM_SQL, source, *window.start(), end)?;
    } else {
        scan(STREAM_HALF_OPEN_SQL, source, *window.start(), archived.start)?;
        scan(STREAM_HALF_OPEN_SQL, 120, archived.start, archived.end)?;
        scan(STREAM_SQL, source, archived.end, end)?;
    }
    if let Some(prev) = current_bucket {
        flush_bucket(prev, &mut bucket_acc, &mut times, &mut devices, &gpu_meta);
    }

    let mut series: Vec<_> = devices.into_values().collect();
    for device in &mut series {
        for column in &mut device.columns {
            column.resize(times.len(), None);
        }
    }
    series.sort_by_key(|d| (d.gpu_index.is_none(), d.gpu_index));

    let heatmap = if inline_heatmap {
        let mut by_gpu: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for ((h_bucket, uuid), h) in heat_acc {
            if h.weight <= 0 {
                continue;
            }
            let w = h.weight as f64;
            by_gpu.entry(uuid).or_default().push(json!({
                "bucket_start": h_bucket,
                "avg_gpu_utilization": round_decimal(h.gpu_sum / w, 10.0),
                "max_gpu_utilization": round_decimal(h.gpu_max, 10.0),
                "avg_memory_used_mb": round_decimal(h.mem_sum / w, 10.0),
                "sample_count": h.weight,
            }));
        }
        let mut heat_series: Vec<_> = by_gpu
            .into_iter()
            .map(|(uuid, buckets)| {
                let (gpu_index, gpu_name) = gpu_meta.get(&uuid).cloned().unwrap_or((None, None));
                (gpu_index, json!({
                    "gpu_uuid": uuid,
                    "gpu_index": gpu_index,
                    "gpu_name": gpu_name,
                    "buckets": buckets,
                }))
            })
            .collect();
        heat_series.sort_by_key(|(idx, _)| (idx.is_none(), idx.unwrap_or(0)));
        json!(heat_series.into_iter().map(|(_, v)| v).collect::<Vec<_>>())
    } else {
        json!(grouped(
            conn,
            node,
            &(first_hour..=end),
            20,
            3600,
            true,
            &(first_hour..first_hour),
        )?)
    };

    Ok(
        json!({"enabled":true,"node_id":node,"generated_at":end,"range_start":window.start(),"range_end":end,"timezone":"Asia/Shanghai","bucket_seconds":width,"times":times,"series":series,"heatmap_bucket_seconds":3600,"heatmap":heatmap}),
    )
}
