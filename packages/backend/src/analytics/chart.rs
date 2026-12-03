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

// Use the same compensated sum as SQLite SUM before rounding each displayed value.
#[derive(Default, Clone, Copy)]
struct Sum {
    value: f64,
    correction: f64,
}

impl Sum {
    fn add(&mut self, value: f64) {
        let next = self.value + value;
        self.correction += if self.value.abs() > value.abs() {
            (self.value - next) + value
        } else {
            (value - next) + self.value
        };
        self.value = next;
    }

    fn total(self) -> f64 {
        self.value + self.correction
    }
}

#[derive(Default, Clone, Copy)]
struct Acc {
    gpu: Sum,
    mem: Sum,
    power: Sum,
    temp: Sum,
    weight: i64,
}

#[derive(Default, Clone, Copy)]
struct HeatAcc {
    gpu_sum: Sum,
    gpu_max: f64,
    mem_sum: Sum,
    weight: i64,
}

const STREAM_SQL: &str =
    "SELECT bucket_start, gpu_uuid, sample_count, avg_gpu_utilization, avg_memory_used_mb,
            avg_power_watts, avg_temperature_c, max_gpu_utilization
     FROM gpu_metric_rollups
     WHERE bucket_seconds = ?1 AND node_id = ?2 AND bucket_start >= ?3 AND bucket_start <= ?4 ORDER BY bucket_start";

const STREAM_HALF_OPEN_SQL: &str =
    "SELECT bucket_start, gpu_uuid, sample_count, avg_gpu_utilization, avg_memory_used_mb,
            avg_power_watts, avg_temperature_c, max_gpu_utilization
     FROM gpu_metric_rollups
     WHERE bucket_seconds = ?1 AND node_id = ?2 AND bucket_start >= ?3 AND bucket_start < ?4 ORDER BY bucket_start";

pub(super) fn load(
    conn: &Connection,
    node: &str,
    window: &RangeInclusive<f64>,
    source: i64,
    width: i64,
    archived: &Range<f64>,
) -> rusqlite::Result<Value> {
    let mut gpu_to_idx: HashMap<String, usize> = HashMap::new();
    let mut devices: Vec<Device> = Vec::new();
    let mut seen_device: Vec<bool> = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT uuid, gpu_index, name FROM gpus WHERE node_id = ?",
        )?;
        let mut rows = stmt.query([node])?;
        while let Some(row) = rows.next()? {
            let uuid: String = row.get(0)?;
            let idx = devices.len();
            gpu_to_idx.insert(uuid.clone(), idx);
            devices.push(Device {
                gpu_uuid: uuid,
                gpu_index: row.get(1)?,
                gpu_name: row.get(2)?,
                columns: Default::default(),
            });
            seen_device.push(false);
        }
    }

    let end = *window.end();
    let first_hour = (end / 3600.).ceil() * 3600. - 12. * 3600.;
    let inline_heatmap = source == 20 && archived.is_empty() && *window.start() <= first_hour;

    let mut times: Vec<i64> = Vec::with_capacity(600);
    let mut current_bucket: Option<i64> = None;
    let mut bucket_acc: Vec<Acc> = vec![Acc::default(); devices.len()];
    let mut bucket_dirty = false;
    let mut heat_acc: BTreeMap<(i64, usize), HeatAcc> = BTreeMap::new();

    let flush_bucket = |target_start: i64,
                        acc_vec: &mut [Acc],
                        dirty: &mut bool,
                        times: &mut Vec<i64>,
                        devices: &mut [Device],
                        seen: &mut [bool]| {
        if !*dirty {
            return;
        }
        *dirty = false;
        times.push(target_start);
        let col_idx = times.len() - 1;
        for (gidx, acc) in acc_vec.iter_mut().enumerate() {
            if acc.weight <= 0 {
                continue;
            }
            seen[gidx] = true;
            let w = acc.weight as f64;
            let device = &mut devices[gidx];
            let vals = [
                round_decimal(acc.gpu.total() / w, 10.),
                round_decimal(acc.mem.total() / w, 10.),
                round_decimal(acc.power.total() / w, 10.),
                round_decimal(acc.temp.total() / w, 10.),
            ];
            for (column, val) in device.columns.iter_mut().zip(vals) {
                column.resize(col_idx, None);
                column.push(Some(val));
            }
            *acc = Acc::default();
        }
    };

    let mut scan = |sql: &str, bucket_seconds: i64, from: f64, to: f64| -> rusqlite::Result<()> {
        let mut stmt = conn.prepare_cached(sql)?;
        let mut rows = stmt.query(params![bucket_seconds, node, from, to])?;
        let width_f = width as f64;
        while let Some(row) = rows.next()? {
            let bucket_start: f64 = row.get(0)?;
            let weight: i64 = row.get(2)?;
            if weight <= 0 {
                continue;
            }
            let uuid_ref = row.get_ref(1)?.as_str()?;
            let gidx = match gpu_to_idx.get(uuid_ref) {
                Some(&idx) => idx,
                None => {
                    let idx = devices.len();
                    let owned = uuid_ref.to_owned();
                    gpu_to_idx.insert(owned.clone(), idx);
                    devices.push(Device {
                        gpu_uuid: owned,
                        gpu_index: None,
                        gpu_name: None,
                        columns: Default::default(),
                    });
                    seen_device.push(false);
                    bucket_acc.push(Acc::default());
                    idx
                }
            };
            let avg_gpu: f64 = row.get(3)?;
            let avg_mem: f64 = row.get(4)?;
            let avg_power: f64 = row.get(5)?;
            let avg_temp: f64 = row.get(6)?;
            let target_start = ((bucket_start / width_f) as i64) * width;
            if current_bucket != Some(target_start) {
                if let Some(prev) = current_bucket {
                    flush_bucket(
                        prev,
                        &mut bucket_acc,
                        &mut bucket_dirty,
                        &mut times,
                        &mut devices,
                        &mut seen_device,
                    );
                }
                current_bucket = Some(target_start);
            }
            let w = weight as f64;
            let entry = &mut bucket_acc[gidx];
            entry.gpu.add(avg_gpu * w);
            entry.mem.add(avg_mem * w);
            entry.power.add(avg_power * w);
            entry.temp.add(avg_temp * w);
            entry.weight += weight;
            bucket_dirty = true;

            if inline_heatmap && bucket_start >= first_hour && bucket_start <= end {
                let max_gpu: f64 = row.get(7)?;
                let h_bucket = ((bucket_start / 3600.0) as i64) * 3600;
                let h = heat_acc.entry((h_bucket, gidx)).or_default();
                h.gpu_sum.add(avg_gpu * w);
                if h.weight == 0 || max_gpu > h.gpu_max {
                    h.gpu_max = max_gpu;
                }
                h.mem_sum.add(avg_mem * w);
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
        flush_bucket(
            prev,
            &mut bucket_acc,
            &mut bucket_dirty,
            &mut times,
            &mut devices,
            &mut seen_device,
        );
    }

    let heatmap = if inline_heatmap {
        let mut by_gpu: Vec<Vec<Value>> = (0..devices.len()).map(|_| Vec::new()).collect();
        for ((h_bucket, gidx), h) in heat_acc {
            if h.weight <= 0 {
                continue;
            }
            let w = h.weight as f64;
            by_gpu[gidx].push(json!({
                "bucket_start": h_bucket,
                "avg_gpu_utilization": round_decimal(h.gpu_sum.total() / w, 10.0),
                "max_gpu_utilization": round_decimal(h.gpu_max, 10.0),
                "avg_memory_used_mb": round_decimal(h.mem_sum.total() / w, 10.0),
                "sample_count": h.weight,
            }));
        }
        let mut heat_series: Vec<_> = by_gpu
            .into_iter()
            .enumerate()
            .filter(|(_, buckets)| !buckets.is_empty())
            .map(|(gidx, buckets)| {
                let d = &devices[gidx];
                (
                    d.gpu_index,
                    d.gpu_uuid.clone(),
                    json!({
                        "gpu_uuid": d.gpu_uuid,
                        "gpu_index": d.gpu_index,
                        "gpu_name": d.gpu_name,
                        "buckets": buckets,
                    }),
                )
            })
            .collect();
        heat_series.sort_by(|a, b| (a.0.is_none(), a.0.unwrap_or(0), &a.1).cmp(&(b.0.is_none(), b.0.unwrap_or(0), &b.1)));
        json!(heat_series.into_iter().map(|(_, _, v)| v).collect::<Vec<_>>())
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

    let mut series: Vec<Device> = devices
        .into_iter()
        .zip(seen_device)
        .filter_map(|(mut d, seen)| {
            if !seen {
                return None;
            }
            for column in &mut d.columns {
                column.resize(times.len(), None);
            }
            Some(d)
        })
        .collect();
    series.sort_by(|a, b| {
        (a.gpu_index.is_none(), a.gpu_index, &a.gpu_uuid)
            .cmp(&(b.gpu_index.is_none(), b.gpu_index, &b.gpu_uuid))
    });

    Ok(
        json!({"enabled":true,"node_id":node,"generated_at":end,"range_start":window.start(),"range_end":end,"timezone":"Asia/Shanghai","bucket_seconds":width,"times":times,"series":series,"heatmap_bucket_seconds":3600,"heatmap":heatmap}),
    )
}
