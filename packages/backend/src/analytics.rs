mod chart;

use crate::{App, history};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use constella_protocol::unix_time;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const DAY: i64 = 86400;

#[derive(Deserialize)]
pub struct Filters {
    range: Option<String>,
    view: Option<String>,
}

pub fn range_seconds(name: Option<&str>, default: i64) -> i64 {
    match name {
        Some("1h") => 3600,
        Some("24h") => DAY,
        Some("7d") => 7 * DAY,
        Some("30d") => 30 * DAY,
        _ => default,
    }
}

pub fn round_decimal(value: f64, scale: f64) -> f64 {
    let scaled = value * scale;
    if scaled.fract().abs() == 0.5 {
        let residual = value.mul_add(scale, -scaled);
        if residual > 0.0 {
            return scaled.ceil() / scale;
        }
        if residual < 0.0 {
            return scaled.floor() / scale;
        }
    }
    scaled.round_ties_even() / scale
}

pub async fn node(
    State(app): State<Arc<App>>,
    Path(node): Path<String>,
    Query(filters): Query<Filters>,
    headers: axum::http::HeaderMap,
) -> Response {
    let span = range_seconds(filters.range.as_deref(), DAY);
    let chart = filters.view.as_deref() == Some("chart");
    let gzip = chart && crate::accepts_gzip(&headers);
    let key = format!("node:{span}:{chart}:{gzip}:{node}");
    cached_encoded(app, key, gzip, move |conn| {
        node_analytics(conn, &node, span, unix_time(), chart)
    })
    .await
}

pub async fn cached(
    app: Arc<App>,
    key: String,
    headers: &axum::http::HeaderMap,
    load: impl FnOnce(&Connection) -> rusqlite::Result<Value> + Send + 'static,
) -> Response {
    let gzip = crate::accepts_gzip(headers);
    let key = if gzip { format!("{key}:gz") } else { key };
    cached_encoded(app, key, gzip, load).await
}

async fn cached_encoded(
    app: Arc<App>,
    key: String,
    gzip: bool,
    load: impl FnOnce(&Connection) -> rusqlite::Result<Value> + Send + 'static,
) -> Response {
    if app.database.is_none() {
        return Json(json!({"enabled": false})).into_response();
    }
    let cache = app.analytics_cache.clone();
    match cache
        .read(key, async move {
            let db = app.database.as_ref().expect("enabled database");
            db.read(move |conn| {
                let transaction = conn.unchecked_transaction()?;
                let json = load(&transaction)?;
                transaction.commit()?;
                if gzip {
                    let mut encoder =
                        flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                    serde_json::to_writer(&mut encoder, &json)
                        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
                    return encoder
                        .finish()
                        .map(Bytes::from)
                        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)));
                }
                serde_json::to_vec(&json)
                    .map(Bytes::from)
                    .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
            })
            .await
            .map_err(|error| {
                if error.is::<tokio::sync::TryAcquireError>() {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    eprintln!("SQLite analytics: {error}");
                    StatusCode::INTERNAL_SERVER_ERROR
                }
            })
        })
        .await
    {
        Ok(body) => {
            let mut response = (
                [
                    (header::CONTENT_TYPE, "application/json"),
                    (header::VARY, "Accept-Encoding"),
                    (header::CACHE_CONTROL, "private, no-cache"),
                ],
                body,
            )
                .into_response();
            if gzip {
                response
                    .headers_mut()
                    .insert(header::CONTENT_ENCODING, "gzip".parse().unwrap());
            }
            response
        }
        Err(status) => {
            let detail = if status == StatusCode::SERVICE_UNAVAILABLE {
                "analytics_busy"
            } else {
                "analytics unavailable"
            };
            (status, Json(json!({"detail": detail}))).into_response()
        }
    }
}

fn node_analytics(
    conn: &Connection,
    node: &str,
    span: i64,
    end: f64,
    chart: bool,
) -> rusqlite::Result<Value> {
    let start = end - span as f64;
    let source = if span <= 7 * DAY { 20 } else { 120 };
    let target = ((span + 559) / 560).max(source);
    let target = ((target + source - 1) / source) * source;
    let heatmap_width = if span <= 3600 {
        300
    } else if span <= DAY {
        3600
    } else if span <= 7 * DAY {
        21600
    } else {
        DAY
    };
    // Only substitute complete archive buckets that fit both chart grids.
    // The cursor also moves back when late samples invalidate archived buckets.
    let window = start..=end;
    let mut archived = start..start;
    if source == 20 && target % 120 == 0 && heatmap_width % 120 == 0 {
        let cursor: Option<f64> = conn.query_row(
            "SELECT MAX(next_bucket) FROM constella_archive_cursor
             WHERE table_name = 'gpu_metric_rollups' AND target_seconds = 120",
            [],
            |row| row.get(0),
        )?;
        let first = (start / 120.0).floor() * 120.0 + 120.0;
        let last = (end / 120.0).floor() * 120.0;
        if let Some(limit) = cursor.map(|at| at.min(last)).filter(|at| *at > first) {
            archived = first..limit;
        }
    }
    if chart {
        return chart::load(conn, node, &window, source, target, &archived);
    }
    let gpus = history::fetch(
        conn,
        "SELECT uuid, gpu_index, name, memory_total_mb FROM gpus",
        vec![("node_id = ?", SqlValue::Text(node.to_owned()))],
        "ORDER BY gpu_index ASC",
        [],
    )?;
    let series = grouped(conn, node, &window, source, target, false, &archived)?;
    let heatmap = grouped(conn, node, &window, source, heatmap_width, true, &archived)?;
    Ok(json!({
        "enabled": true, "generated_at": end, "range_start": start, "range_end": end,
        "timezone": "Asia/Shanghai", "bucket_seconds": target, "node_id": node,
        "gpus": gpus, "series": series, "heatmap": heatmap, "heatmap_bucket_seconds": heatmap_width,
    }))
}

#[derive(Serialize)]
struct Series {
    gpu_uuid: String,
    gpu_index: Option<i64>,
    gpu_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    points: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    buckets: Option<Vec<Value>>,
}

fn grouped(
    conn: &Connection,
    node: &str,
    window: &std::ops::RangeInclusive<f64>,
    source: i64,
    target: i64,
    heatmap: bool,
    archived: &std::ops::Range<f64>,
) -> rusqlite::Result<Vec<Series>> {
    let mut query = conn.prepare_cached(include_str!("sql/node_analytics.sql"))?;
    let mut rows = query.query(params![
        target,
        source,
        node,
        window.start(),
        window.end(),
        archived.start,
        archived.end
    ])?;
    let mut series = BTreeMap::new();
    let round = |value: f64| round_decimal(value, 10.0);
    while let Some(row) = rows.next()? {
        let uuid: String = row.get(1)?;
        let gpu = match series.entry(uuid.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => entry.insert(Series {
                gpu_uuid: uuid,
                gpu_index: row.get(2)?,
                gpu_name: row.get(3)?,
                points: (!heatmap).then(Vec::new),
                buckets: heatmap.then(Vec::new),
            }),
        };
        let mut point = json!({
            "bucket_start": row.get::<_, i64>(0)?,
            "avg_gpu_utilization": round(row.get(4)?),
            "max_gpu_utilization": round(row.get(5)?),
            "avg_memory_used_mb": round(row.get(6)?),
            "sample_count": row.get::<_, i64>(12)?,
        });
        if let Some(points) = &mut gpu.points {
            point["max_memory_used_mb"] = json!(row.get::<_, i64>(7)?);
            point["avg_power_watts"] = json!(round(row.get(8)?));
            point["max_power_watts"] = json!(round(row.get(9)?));
            point["avg_temperature_c"] = json!(round(row.get(10)?));
            point["max_temperature_c"] = json!(row.get::<_, i64>(11)?);
            points.push(point);
        } else if let Some(buckets) = &mut gpu.buckets {
            buckets.push(point);
        }
    }
    let mut series: Vec<_> = series.into_values().collect();
    series.sort_by_key(|gpu| (gpu.gpu_index.is_none(), gpu.gpu_index.unwrap_or(0)));
    Ok(series)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seven_day_curve_uses_only_complete_archived_intervals() {
        let mut conn = Connection::open_in_memory().unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute_batch(include_str!("sql/schema.sql")).unwrap();
        crate::archive::initialize(&tx).unwrap();
        tx.commit().unwrap();
        let first = 3 * DAY;
        let end = (first + 7 * DAY + 20) as f64;
        let cursor = first + 240;
        let insert = |at, width, value, weight| {
            conn.execute(
                "INSERT INTO gpu_metric_rollups VALUES
                 (?1, ?2, 'node', 'gpu', ?3, ?3, ?3, ?3, ?3, ?3, ?3, ?3, ?4)",
                params![at, width, value, weight],
            )
            .unwrap();
        };
        // The left archive bucket includes samples outside the requested interval.
        insert(first, 20, 90, 1);
        insert(first + 20, 20, 10, 2);
        insert(first, 120, 50, 3);
        insert(first + 120, 20, 30, 4);
        insert(first + 120, 120, 30, 4);
        // A late sample can make the archive at the cursor stale.
        insert(cursor, 20, 80, 3);
        insert(cursor, 120, 20, 1);
        insert(end as i64, 20, 40, 1);
        let read = || node_analytics(&conn, "node", 7 * DAY, end, false).unwrap();
        let expected = read();
        conn.execute(
            "INSERT INTO constella_archive_cursor VALUES ('gpu_metric_rollups', 120, ?)",
            [cursor],
        )
        .unwrap();
        assert_eq!(read(), expected);
        // Prove the closed middle interval really is read from the archive.
        conn.execute(
            "DELETE FROM gpu_metric_rollups WHERE bucket_seconds = 20 AND bucket_start = ?",
            [first + 120],
        )
        .unwrap();
        assert_eq!(read(), expected);
    }
}

#[cfg(test)]
mod chart_tests {
    use super::*;

    #[test]
    fn chart_columns_preserve_curve_values_and_missing_samples() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!("sql/schema.sql")).unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        crate::archive::initialize(&tx).unwrap();
        tx.commit().unwrap();
        let end = 50 * DAY + 1800;
        for (offset, gpu, x) in [
            (21600, "a", 27),
            (1200, "b", 3),
            (300, "b", 7),
            (0, "a", 44),
        ] {
            for width in [20, 120] {
                conn.execute("INSERT INTO gpu_metric_rollups VALUES (?1,?2,'node',?3,?4*1.25,?4*2,?4*3,?4*4,?4*5,?4*6,?4*7,?4*8,2)",
                    params![(end-offset)/width*width,width,gpu,x]).unwrap();
            }
        }
        let daily = node_analytics(&conn, "node", DAY, end as f64, false).unwrap();
        for span in [3600, DAY, 7 * DAY, 30 * DAY] {
            let legacy = node_analytics(&conn, "node", span, end as f64, false).unwrap();
            let chart = node_analytics(&conn, "node", span, end as f64, true).unwrap();
            assert_eq!(chart["bucket_seconds"], legacy["bucket_seconds"]);
            assert_eq!(chart["heatmap"], daily["heatmap"]);
            let times = chart["times"].as_array().unwrap();
            assert!(times.windows(2).all(|w| w[0].as_i64() < w[1].as_i64()));
            let devices = legacy["series"].as_array().unwrap();
            assert_eq!(devices.len(), chart["series"].as_array().unwrap().len());
            for (idx, gpu) in devices.iter().enumerate() {
                let new = &chart["series"][idx];
                assert_eq!(new["gpu_uuid"], gpu["gpu_uuid"]);
                let points = gpu["points"].as_array().unwrap();
                for (col, metric) in [
                    "avg_gpu_utilization",
                    "avg_memory_used_mb",
                    "avg_power_watts",
                    "avg_temperature_c",
                ]
                .iter()
                .enumerate()
                {
                    let values = new["columns"][col].as_array().unwrap();
                    assert_eq!(values.len(), times.len());
                    assert_eq!(values.iter().filter(|v| !v.is_null()).count(), points.len());
                    for (i, t) in times.iter().enumerate() {
                        assert_eq!(
                            &values[i],
                            points
                                .iter()
                                .find(|p| &p["bucket_start"] == t)
                                .map(|p| &p[*metric])
                                .unwrap_or(&Value::Null)
                        );
                    }
                }
            }
        }
    }
}
