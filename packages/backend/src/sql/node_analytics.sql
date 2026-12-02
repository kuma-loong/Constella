WITH samples AS (
  SELECT bucket_start, gpu_uuid, sample_count,
    avg_gpu_utilization, max_gpu_utilization, avg_memory_used_mb, max_memory_used_mb,
    avg_power_watts, max_power_watts, avg_temperature_c, max_temperature_c
  FROM gpu_metric_rollups
  WHERE bucket_seconds = ?2 AND node_id = ?3 AND bucket_start >= ?4 AND bucket_start < ?6
  UNION ALL
  SELECT bucket_start, gpu_uuid, sample_count,
    avg_gpu_utilization, max_gpu_utilization, avg_memory_used_mb, max_memory_used_mb,
    avg_power_watts, max_power_watts, avg_temperature_c, max_temperature_c
  FROM gpu_metric_rollups
  WHERE bucket_seconds = 120 AND node_id = ?3 AND bucket_start >= ?6 AND bucket_start < ?7
  UNION ALL
  SELECT bucket_start, gpu_uuid, sample_count,
    avg_gpu_utilization, max_gpu_utilization, avg_memory_used_mb, max_memory_used_mb,
    avg_power_watts, max_power_watts, avg_temperature_c, max_temperature_c
  FROM gpu_metric_rollups
  WHERE bucket_seconds = ?2 AND node_id = ?3 AND bucket_start BETWEEN ?7 AND ?5
), aggregated AS (
  SELECT CAST(bucket_start / ?1 AS INTEGER) * ?1 AS target_start, gpu_uuid,
    SUM(avg_gpu_utilization * sample_count) / SUM(sample_count) AS avg_gpu,
    MAX(max_gpu_utilization) AS max_gpu,
    SUM(avg_memory_used_mb * sample_count) / SUM(sample_count) AS avg_memory,
    MAX(max_memory_used_mb) AS max_memory,
    SUM(avg_power_watts * sample_count) / SUM(sample_count) AS avg_power,
    MAX(max_power_watts) AS max_power,
    SUM(avg_temperature_c * sample_count) / SUM(sample_count) AS avg_temperature,
    MAX(max_temperature_c) AS max_temperature,
    SUM(sample_count) AS total
  FROM samples
  GROUP BY target_start, gpu_uuid
  HAVING total > 0
)
SELECT a.target_start, a.gpu_uuid, g.gpu_index, g.name, a.avg_gpu, a.max_gpu,
       a.avg_memory, a.max_memory, a.avg_power, a.max_power,
       a.avg_temperature, a.max_temperature, a.total
FROM aggregated a
LEFT JOIN gpus g ON g.gpu_id = ?3 || ':' || a.gpu_uuid
ORDER BY a.target_start
