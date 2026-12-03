use crate::App;
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use constella_protocol::unix_time;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, Row, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

const DAY: f64 = 86_400.0;
const LOOKBACK: f64 = 30.0 * DAY;

#[derive(Default, Deserialize)]
pub struct Filters {
    q: Option<String>,
    user: Option<String>,
    pid: Option<i64>,
    node_id: Option<String>,
    status: Option<String>,
    since: Option<f64>,
    until: Option<f64>,
    max_duration_seconds: Option<f64>,
    recent_seconds: Option<f64>,
    limit: Option<usize>,
}

#[derive(Serialize)]
pub struct Session {
    pub session_id: String,
    pid: i64,
    ppid: Option<i64>,
    task_name: String,
    process_name: String,
    exe: Option<String>,
    cmdline_text: Option<String>,
    started_at: f64,
    last_seen_at: f64,
    status: String,
}

#[derive(Serialize)]
pub struct Device {
    pub node_id: String,
    pub gpu_uuid: String,
    pub gpu_index: Option<i64>,
    gpu_name: Option<String>,
    memory_total_mb: Option<i64>,
}

#[derive(Serialize)]
pub struct Job {
    pub job_key: String,
    pub node_id: String,
    user: String,
    task_name: String,
    pub started_at: f64,
    pub last_seen_at: f64,
    pub duration_seconds: f64,
    status: String,
    pub sessions: Vec<Session>,
    pids: BTreeSet<i64>,
    pub gpus: Vec<Device>,
    gpu_count: usize,
    session_count: usize,
}

struct Group {
    job: Job,
    session_ids: BTreeSet<String>,
    devices: BTreeMap<String, Device>,
}

impl Group {
    fn new(job_key: String, node_id: String, user: String, session: &Session) -> Self {
        Self {
            job: Job {
                job_key,
                node_id,
                user,
                task_name: session.task_name.clone(),
                started_at: session.started_at,
                last_seen_at: session.last_seen_at,
                duration_seconds: 0.0,
                status: session.status.clone(),
                sessions: Vec::new(),
                pids: BTreeSet::new(),
                gpus: Vec::new(),
                gpu_count: 0,
                session_count: 0,
            },
            session_ids: BTreeSet::new(),
            devices: BTreeMap::new(),
        }
    }

    fn add(&mut self, session: Session, device: Device) {
        self.job.started_at = self.job.started_at.min(session.started_at);
        self.job.last_seen_at = self.job.last_seen_at.max(session.last_seen_at);
        if session.status == "running" {
            self.job.status.clone_from(&session.status);
        }
        self.job.pids.insert(session.pid);
        self.devices.insert(device.gpu_uuid.clone(), device);
        if self.session_ids.insert(session.session_id.clone()) {
            self.job.sessions.push(session);
        }
    }

    fn finalize(self) -> Job {
        let mut job = self.job;
        job.duration_seconds = (job.last_seen_at - job.started_at).max(0.0);
        job.sessions
            .sort_by(|a, b| a.started_at.total_cmp(&b.started_at));
        job.gpus = self.devices.into_values().collect();
        job.gpus
            .sort_by_key(|gpu| gpu.gpu_index.unwrap_or(i64::MAX));
        job.gpu_count = job.gpus.len();
        job.session_count = job.sessions.len();
        job
    }
}

fn key_parts(
    pid: i64,
    ppid: Option<i64>,
    first_seen: f64,
    process_start: Option<f64>,
    parent_start: Option<f64>,
) -> (u64, i64) {
    let started = process_start.filter(|at| *at != 0.0).unwrap_or(first_seen);
    let (at, owner_pid) = match parent_start.zip(ppid) {
        Some((parent, ppid)) if (0.0..=600.0).contains(&(started - parent)) => (parent, ppid),
        _ => (started, pid),
    };
    (at.to_bits(), owner_pid)
}

pub fn key(
    node: &str,
    user: &str,
    pid: i64,
    ppid: Option<i64>,
    first_seen: f64,
    process_start: Option<f64>,
    parent_start: Option<f64>,
) -> String {
    let (at_bits, owner_pid) = key_parts(pid, ppid, first_seen, process_start, parent_start);
    let at = f64::from_bits(at_bits);
    let at = serde_json::to_string(&at).expect("SQLite timestamp is serializable");
    format!("{node}:{user}:{at}:{owner_pid}")
}

const TEXT_MATCH: &str = "(INSTR(LOWER(COALESCE(NULLIF(s.user, ''), 'unknown')), ?) > 0
              OR INSTR(LOWER(s.task_name), ?) > 0
              OR INSTR(LOWER(s.process_name), ?) > 0
              OR INSTR(LOWER(COALESCE(s.exe, '')), ?) > 0
              OR INSTR(LOWER(COALESCE(s.cmdline_text, '')), ?) > 0
              OR INSTR(CAST(s.pid AS TEXT), ?) > 0)";

fn query(
    conn: &Connection,
    filters: &Filters,
    owner: Option<(i64, &str)>,
) -> rusqlite::Result<Vec<Job>> {
    let earliest = unix_time()
        - filters
            .recent_seconds
            .unwrap_or(7.0 * DAY)
            .clamp(60.0, LOOKBACK);
    let since = filters.since.unwrap_or(earliest).max(earliest);
    let mut clauses = vec!["s.last_seen_at >= ?"];
    let mut values = vec![SqlValue::Real(since)];
    if let Some(end) = filters.until {
        clauses.push("s.first_seen_at <= ?");
        values.push(SqlValue::Real(end));
    }
    if let Some(node) = filters.node_id.as_ref().filter(|node| !node.is_empty()) {
        clauses.push("s.node_id = ?");
        values.push(SqlValue::Text(node.clone()));
    }
    if let Some(user) = filters.user.as_ref().filter(|user| !user.is_empty()) {
        clauses.push(if user == "unknown" {
            "COALESCE(NULLIF(s.user, ''), 'unknown') = ?"
        } else {
            "s.user = ?"
        });
        values.push(SqlValue::Text(user.clone()));
    }
    if let Some((pid, _)) = owner {
        clauses.push("(s.pid = ? OR s.ppid = ?)");
        values.extend([SqlValue::Integer(pid), SqlValue::Integer(pid)]);
    }

    let needle = filters
        .q
        .as_deref()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let sql_prefilter = owner.is_none()
        && !needle.is_empty()
        && needle.is_ascii()
        && !needle.bytes().any(|b| b.is_ascii_whitespace());

    let tx = conn.unchecked_transaction()?;
    type CandidateKey = (String, String, u64, i64);

    // Common search terms fill the result limit from the newest jobs. A small
    // indexed sample avoids paying for a second full scan in that case.
    let common_term = if sql_prefilter {
        let sql = format!(
            "SELECT COUNT(*) FROM (SELECT * FROM process_sessions s WHERE {}
             ORDER BY s.last_seen_at DESC LIMIT 32) s WHERE {TEXT_MATCH}", clauses.join(" AND ")
        );
        let probe_values = values.iter().cloned().chain(
            std::iter::repeat_n(SqlValue::Text(needle.clone()), 6)
        );
        tx.query_row(&sql, params_from_iter(probe_values), |row| row.get::<_, i64>(0))? >= 8
    } else {
        false
    };

    // Fast path for ASCII substring search: find matching job keys in one SQL scan
    // before grouping sessions or joining process_gpu_usages.
    let matched_keys: Option<HashSet<CandidateKey>> = if sql_prefilter && !common_term {
        let mut match_clauses = clauses.clone();
        match_clauses.push(TEXT_MATCH);
        let mut match_values = values.clone();
        for _ in 0..6 {
            match_values.push(SqlValue::Text(needle.clone()));
        }
        let match_sql = format!(
            "SELECT s.node_id, s.user, s.pid, s.ppid, s.first_seen_at,
                    s.process_start_time, s.parent_start_time
             FROM process_sessions s WHERE {}",
            match_clauses.join(" AND ")
        );
        let mut keys = HashSet::new();
        {
            let mut stmt = tx.prepare(&match_sql)?;
            let mut rows = stmt.query(params_from_iter(match_values))?;
            while let Some(row) = rows.next()? {
                let node: String = row.get(0)?;
                let user = row
                    .get::<_, Option<String>>(1)?
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "unknown".into());
                let (at_bits, owner_pid) = key_parts(
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                );
                keys.insert((node, user, at_bits, owner_pid));
            }
        }
        if keys.is_empty() {
            tx.commit()?;
            return Ok(Vec::new());
        }
        Some(keys)
    } else {
        None
    };

    let mut candidates: HashMap<CandidateKey, (f64, Vec<i64>)> = HashMap::new();
    {
        let sql = format!(
            "SELECT s.rowid, s.last_seen_at, s.node_id, s.user, s.pid, s.ppid,
             s.first_seen_at, s.process_start_time, s.parent_start_time
             FROM process_sessions s INDEXED BY idx_job_candidates WHERE {}",
            clauses.join(" AND ")
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values))?;
        while let Some(row) = rows.next()? {
            let node: String = row.get(2)?;
            let user_opt: Option<String> = row.get(3)?;
            let user_str = user_opt
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown");
            let pid: i64 = row.get(4)?;
            let ppid: Option<i64> = row.get(5)?;
            let first_seen: f64 = row.get(6)?;
            let proc_start: Option<f64> = row.get(7)?;
            let parent_start: Option<f64> = row.get(8)?;
            if let Some((_, requested)) = owner {
                let full_key = key(&node, user_str, pid, ppid, first_seen, proc_start, parent_start);
                if full_key != requested {
                    continue;
                }
            }
            let (at_bits, owner_pid) = key_parts(pid, ppid, first_seen, proc_start, parent_start);
            let cand_key = (node, user_str.to_owned(), at_bits, owner_pid);
            if let Some(ref allowed) = matched_keys
                && !allowed.contains(&cand_key)
            {
                continue;
            }
            let last: f64 = row.get(1)?;
            let entry = candidates
                .entry(cand_key)
                .or_insert_with(|| (last, Vec::new()));
            entry.0 = entry.0.max(last);
            entry.1.push(row.get(0)?);
        }
    }
    let mut candidates: Vec<_> = candidates.into_values().collect();
    candidates.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
    let limit = filters.limit.unwrap_or(100).clamp(1, 500);
    let mut jobs: Vec<Job> = Vec::new();
    for batch in candidates.chunks(limit.clamp(32, 256)) {
        // A session without a GPU allocation can only inflate this upper bound.
        // Visit ties so the final job-key ordering is preserved.
        if jobs.len() == limit && jobs[limit - 1].last_seen_at > batch[0].0 {
            break;
        }
        let ids: Vec<i64> = batch
            .iter()
            .flat_map(|(_, rows)| rows.iter().copied())
            .collect();
        if ids.is_empty() {
            continue;
        }
        jobs.extend(
            job_details(&tx, &ids)?
                .into_iter()
                .filter(|job| matches(job, filters, &needle)),
        );
        jobs.sort_by(|a, b| {
            b.last_seen_at
                .total_cmp(&a.last_seen_at)
                .then_with(|| a.job_key.cmp(&b.job_key))
        });
        jobs.truncate(limit);
    }
    tx.commit()?;
    Ok(jobs)
}

fn job_details(conn: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<Job>> {
    let mut stmt = conn.prepare_cached(
        "SELECT s.session_id, s.pid, s.ppid, s.task_name, s.process_name, s.exe, s.cmdline_text,
            s.first_seen_at, s.last_seen_at, s.status, s.node_id, s.user, s.process_start_time,
            s.parent_start_time, u.gpu_uuid, g.gpu_index, g.name, g.memory_total_mb
         FROM json_each(?) ids
         CROSS JOIN process_sessions s ON s.rowid = ids.value
         CROSS JOIN process_gpu_usages u ON u.session_id = s.session_id
         LEFT JOIN gpus g ON g.node_id = u.node_id AND g.uuid = u.gpu_uuid
         ORDER BY s.last_seen_at DESC, u.last_seen_at, u.first_seen_at, s.session_id, u.gpu_uuid",
    )?;
    let ids = serde_json::to_string(ids).expect("SQLite rowids serialize as integers");
    let mut rows = stmt.query([ids])?;
    let mut groups = HashMap::new();
    while let Some(row) = rows.next()? {
        add_row(&mut groups, row)?;
    }
    Ok(groups.into_values().map(Group::finalize).collect())
}

fn add_row(groups: &mut HashMap<String, Group>, row: &Row<'_>) -> rusqlite::Result<()> {
    let session = Session {
        session_id: row.get(0)?,
        pid: row.get(1)?,
        ppid: row.get(2)?,
        task_name: row.get(3)?,
        process_name: row.get(4)?,
        exe: row.get(5)?,
        cmdline_text: row.get(6)?,
        started_at: row.get(7)?,
        last_seen_at: row.get(8)?,
        status: row.get(9)?,
    };
    let node_id: String = row.get(10)?;
    let user = row
        .get::<_, Option<String>>(11)?
        .filter(|user| !user.is_empty())
        .unwrap_or_else(|| "unknown".into());
    let key = key(
        &node_id,
        &user,
        session.pid,
        session.ppid,
        session.started_at,
        row.get(12)?,
        row.get(13)?,
    );
    let device = Device {
        node_id: node_id.clone(),
        gpu_uuid: row.get(14)?,
        gpu_index: row.get(15)?,
        gpu_name: row.get(16)?,
        memory_total_mb: row.get(17)?,
    };
    groups
        .entry(key.clone())
        .or_insert_with(|| Group::new(key, node_id, user, &session))
        .add(session, device);
    Ok(())
}

fn contains_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() {
        return true;
    }
    if n.len() > h.len() {
        return false;
    }
    let first = n[0];
    let limit = h.len() - n.len();
    for i in 0..=limit {
        if h[i].to_ascii_lowercase() == first
            && h[i + 1..i + n.len()]
                .iter()
                .zip(&n[1..])
                .all(|(&a, &b)| a.to_ascii_lowercase() == b)
        {
            return true;
        }
    }
    false
}

fn matches(job: &Job, request: &Filters, needle: &str) -> bool {
    if request
        .status
        .as_ref()
        .is_some_and(|status| !status.is_empty() && *status != job.status)
        || request.pid.is_some_and(|pid| !job.pids.contains(&pid))
        || request
            .max_duration_seconds
            .is_some_and(|max| job.duration_seconds > max.clamp(1.0, 7.0 * DAY))
    {
        return false;
    }
    if needle.is_empty() {
        return true;
    }
    if needle.is_ascii() && !needle.bytes().any(|b| b.is_ascii_whitespace()) {
        return contains_ascii_ci(&job.user, needle)
            || job.sessions.iter().any(|session| {
                contains_ascii_ci(&session.task_name, needle)
                    || contains_ascii_ci(&session.process_name, needle)
                    || session
                        .exe
                        .as_deref()
                        .is_some_and(|s| contains_ascii_ci(s, needle))
                    || session
                        .cmdline_text
                        .as_deref()
                        .is_some_and(|s| contains_ascii_ci(s, needle))
                    || session.pid.to_string().contains(needle)
            });
    }
    job.user.to_lowercase().contains(needle)
        || job.sessions.iter().any(|session| {
            format!(
                "{} {} {} {} {}",
                session.task_name,
                session.process_name,
                session.exe.as_deref().unwrap_or_default(),
                session.cmdline_text.as_deref().unwrap_or_default(),
                session.pid
            )
            .to_lowercase()
            .contains(needle)
        })
}

#[derive(Serialize)]
struct JobsResponse {
    enabled: bool,
    items: Vec<Job>,
}

pub async fn search(
    State(app): State<Arc<App>>,
    Query(request): Query<Filters>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let Some(db) = &app.database else {
        return Ok(Json(json!({"enabled": false, "items": []})).into_response());
    };
    if [
        request.since,
        request.until,
        request.max_duration_seconds,
        request.recent_seconds,
    ]
    .into_iter()
    .flatten()
    .any(|number| !number.is_finite())
    {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({"detail": "invalid Jobs time filter"})),
        ));
    }
    let raw = db
        .read(move |conn| {
            let items = query(conn, &request, None)?;
            serde_json::to_vec(&JobsResponse {
                enabled: true,
                items,
            })
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
        })
        .await
        .map_err(read_error)?;
    Ok(crate::json_bytes_response(raw, &headers))
}

pub fn lookup(conn: &Connection, job_key: &str) -> rusqlite::Result<Option<Job>> {
    let mut parts = job_key.rsplitn(4, ':');
    let (Some(owner), Some(at), Some(user), Some(node)) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Ok(None);
    };
    let (Ok(owner), Ok(at)) = (owner.parse::<i64>(), at.parse::<f64>()) else {
        return Ok(None);
    };
    if !at.is_finite() || owner <= 0 {
        return Ok(None);
    }
    let filters = Filters {
        user: Some(user.into()),
        node_id: Some(node.into()),
        recent_seconds: Some(LOOKBACK),
        ..Filters::default()
    };
    Ok(query(conn, &filters, Some((owner, job_key)))?
        .into_iter()
        .find(|job| job.job_key == job_key))
}

pub async fn detail(
    State(app): State<Arc<App>>,
    Path(job_key): Path<String>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let Some(db) = &app.database else {
        return Ok(Json(json!({"enabled": false})).into_response());
    };
    let raw = db
        .read(move |conn| {
            let Some(item) = lookup(conn, &job_key)? else {
                return Ok(None);
            };
            let bytes = serde_json::to_vec(&json!({"enabled": true, "item": item}))
                .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
            Ok(Some(bytes))
        })
        .await
        .map_err(read_error)?;
    raw.map(|bytes| crate::json_bytes_response(bytes, &headers))
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({"detail": "job not found"})),
            )
        })
}

pub fn read_error(error: crate::Error) -> (StatusCode, Json<Value>) {
    eprintln!("SQLite Jobs query: {error}");
    let status = if error.is::<tokio::sync::TryAcquireError>() {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    (status, Json(json!({"detail": "Jobs query unavailable"})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_matching_session_and_ungrouped_gpu_rows_preserve_job_limit() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!("sql/schema.sql")).unwrap();
        conn.execute_batch(include_str!("sql/usage_indexes.sql"))
            .unwrap();
        let now = unix_time();
        let add = |id: i64, parent: Option<i64>, at: f64, last: f64, task: &str, gpu: bool| {
            conn.execute(
                "INSERT INTO process_sessions(session_id,node_id,pid,ppid,process_start_time,parent_start_time,
                 user,task_name,process_name,first_seen_at,last_seen_at,duration_seconds,status,sample_count)
                 VALUES (?1,'n',?2,?3,?4,?5,'u',?6,'p',?4,?7,0,'ended',1)",
                rusqlite::params![id.to_string(), id, parent, at, parent.map(|_| now-2000.0), task, last],
            ).unwrap();
            if gpu {
                conn.execute(
                    "INSERT INTO process_gpu_usages VALUES (?1,'n','g',?2,?3,0,0,0,1)",
                    rusqlite::params![id.to_string(), at, last],
                )
                .unwrap();
            }
        };
        // The newest candidates have no GPU allocations.
        for pid in 100..140 {
            add(pid, None, now - 100.0, now, "cpu", false);
        }
        add(1, None, now - 2000.0, now - 500.0, "match", true);
        add(2, Some(1), now - 1800.0, now - 300.0, "child", true);
        add(3, None, now - 1800.0, now - 100.0, "other", true);
        let filters = Filters {
            q: Some("match".into()),
            limit: Some(1),
            ..Default::default()
        };
        let found = query(&conn, &filters, None).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].session_count, 2);
        assert_eq!(found[0].last_seen_at, now - 300.0);
        let detail = lookup(&conn, &found[0].job_key).unwrap().unwrap();
        assert_eq!(json!(detail), json!(found[0]));
    }
}
