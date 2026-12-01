-- Overview reads recent GPU allocations across all nodes and joins thousands of
-- session IDs. Cover both sides to avoid random reads of the large session rows.
CREATE INDEX IF NOT EXISTS idx_usage_history_window ON process_gpu_usages
  (last_seen_at, first_seen_at, session_id, node_id, gpu_uuid, avg_memory_mb);

CREATE INDEX IF NOT EXISTS idx_session_history_lookup ON process_sessions
  (session_id, node_id, pid, ppid, process_start_time, parent_start_time, user,
   task_name, first_seen_at, last_seen_at, status, user_uid);
