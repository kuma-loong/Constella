-- Overview reads recent GPU allocations across all nodes and joins thousands of
-- session IDs. Cover both sides to avoid random reads of the large session rows.
CREATE INDEX IF NOT EXISTS idx_usage_history_window ON process_gpu_usages
  (last_seen_at, first_seen_at, session_id, node_id, gpu_uuid, avg_memory_mb);

CREATE INDEX IF NOT EXISTS idx_session_history_lookup ON process_sessions
  (session_id, node_id, pid, ppid, process_start_time, parent_start_time, user,
   task_name, first_seen_at, last_seen_at, status, user_uid);

-- Enumerate candidate jobs by time before fetching their command lines and GPU details.
CREATE INDEX IF NOT EXISTS idx_job_candidates ON process_sessions
  (last_seen_at, node_id, user, pid, ppid, process_start_time, parent_start_time, first_seen_at);

CREATE INDEX IF NOT EXISTS idx_usage_device_window ON process_gpu_usages
  (node_id, gpu_uuid, last_seen_at, first_seen_at, session_id);
DROP INDEX IF EXISTS idx_process_gpu_usages_node_window;
