// Browser projection. uPlot takes one shared time axis and one value column per GPU.
use super::{grouped, round_decimal};
use rusqlite::{Connection, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    ops::{Range, RangeInclusive},
};

#[derive(Serialize)]
struct Device {
    gpu_uuid: String,
    gpu_index: Option<i64>,
    gpu_name: Option<String>,
    columns: [Vec<Option<f64>>; 4],
}

pub(super) fn load(
    conn: &Connection,
    node: &str,
    window: &RangeInclusive<f64>,
    source: i64,
    width: i64,
    archived: &Range<f64>,
) -> rusqlite::Result<Value> {
    let mut stmt = conn.prepare_cached(include_str!("../sql/node_analytics.sql"))?;
    let mut rows = stmt.query(params![
        width,
        source,
        node,
        window.start(),
        window.end(),
        archived.start,
        archived.end
    ])?;
    let mut times = Vec::new();
    let mut devices = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let t: i64 = row.get(0)?;
        if times.last() != Some(&t) {
            times.push(t);
        }
        let uuid: String = row.get(1)?;
        let device = match devices.entry(uuid.clone()) {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(e) => e.insert(Device {
                gpu_uuid: uuid,
                gpu_index: row.get(2)?,
                gpu_name: row.get(3)?,
                columns: Default::default(),
            }),
        };
        for (column, idx) in device.columns.iter_mut().zip([4, 6, 8, 10]) {
            column.resize(times.len() - 1, None);
            column.push(Some(round_decimal(row.get(idx)?, 10.)));
        }
    }
    let mut series: Vec<_> = devices.into_values().collect();
    for device in &mut series {
        for column in &mut device.columns {
            column.resize(times.len(), None);
        }
    }
    series.sort_by_key(|d| (d.gpu_index.is_none(), d.gpu_index));
    let end = *window.end();
    let first_hour = (end / 3600.).ceil() * 3600. - 12. * 3600.;
    let heatmap = grouped(
        conn,
        node,
        &(first_hour..=end),
        20,
        3600,
        true,
        &(first_hour..first_hour),
    )?;
    Ok(
        json!({"enabled":true,"node_id":node,"generated_at":end,"range_start":window.start(),"range_end":end,"timezone":"Asia/Shanghai","bucket_seconds":width,"times":times,"series":series,"heatmap_bucket_seconds":3600,"heatmap":heatmap}),
    )
}
