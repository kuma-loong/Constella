# 运维手册

## 安装

```bash
cd Constella
./scripts/service/setup-legacy.sh
```

## 后台启动

```bash
./scripts/service/start-legacy.sh
```

可配置项：

```bash
HOST=127.0.0.1 PORT=8765 REFRESH=1.0 PROCESS_REFRESH=5.0 ./scripts/service/start-legacy.sh
```

默认会启动两个后台进程：

```text
manager:     constella serve
local agent: constella agent --manager-url ws://127.0.0.1:8765/api/agents/ws
```

如果本机只作为 manager，不采集本机 GPU：

```bash
LOCAL_AGENT=0 ./scripts/service/start-legacy.sh
```

本机 agent 开启时，脚本会在缺省情况下自动创建 `run/agent-token`，权限为 `600`。也可以显式配置 agent token：

```bash
AGENT_TOKEN_FILE=run/agent-token ./scripts/service/start-legacy.sh
```

manager 日志写入 `logs/constella.log`，PID 写入 `run/constella.pid`。本机 agent 日志写入 `logs/local-agent.log`，PID 写入 `run/local-agent.pid`，状态文件写入 `run/local-agent-state.json`。

## 访问

推荐只绑定本机地址，通过 SSH 转发：

```bash
ssh -N -L 8765:127.0.0.1:8765 <user>@<server>
```

浏览器访问：

```text
http://127.0.0.1:8765/overview
```

## 集群 agent 管理

准备 manager agent token。若本机 agent 已通过 `scripts/service/start-legacy.sh` 启动，通常已经存在 `run/agent-token`：

```bash
mkdir -p run
umask 077
printf '%s\n' 'replace-with-a-random-token' > run/agent-token
chmod 600 run/agent-token
AGENT_TOKEN_FILE=run/agent-token ./scripts/service/start-legacy.sh
```

准备节点清单：

```bash
cp docs/nodes.example.yaml nodes.yaml
```

`nodes.yaml` 中的 `manager_url` 必须是 GPU 节点能访问到的 manager WebSocket 地址，例如：

```text
ws://manager-host:8765/api/agents/ws
```

`manager_hostname` 是 manager 主机本机 agent 在前端中的显示名，`scripts/service/start-legacy.sh` 会把它作为默认 `LOCAL_AGENT_NODE_ID`。也可以用环境变量临时覆盖：

```bash
MANAGER_HOSTNAME=H100 ./scripts/service/start-legacy.sh
```

或者直接设置本机 agent 节点名：

```bash
LOCAL_AGENT_NODE_ID=H100 ./scripts/service/start-legacy.sh
```

本机 Ascend agent 使用 DCMI，并在 DCMI 不可用时回退 `npu-smi`：

```bash
./scripts/service/start-legacy.sh --device ascend
```

集群中的硬件类型按节点配置：

```yaml
nodes:
  - id: gpu-node
    host: gpu-node
    device: nvidia
  - id: npu-node
    host: npu-node
    device: ascend
```

启动、状态、停止：

```bash
./scripts/cluster/start-legacy.sh
./scripts/cluster/status-legacy.sh
./scripts/cluster/stop-legacy.sh
```

重复执行 `./scripts/cluster/start-legacy.sh` 是幂等的：远端 pid 存活时返回 running；pid 过期时清理后重启。

普通用户部署限制：

- 不使用 sudo，不写 `/etc`，不安装 system service。
- GPU 节点不需要安装 `uv`；只要求 `python3 >= 3.10`。manager 会同步最小 agent runtime。
- agent 默认写入 `~/.constella/run/agent.pid`、`~/.constella/logs/agent.log`、`~/.constella/run/agent-state.json`。
- 节点重启后 agent 不保证自动恢复；重新执行 `./scripts/cluster/start-legacy.sh` 即可。
- token 通过 stdin 写入远端 env 文件，不放在 SSH 命令行参数中。

## 可选组件

- SQLite 历史库默认关闭，只在需要持久化 GPU/任务历史和分析看板时启用。配置和维护见 [SQLite History](HISTORY.md)。
- Cloudflare Tunnel 是可选部署方式，用于在不开放服务器入站端口的情况下绑定域名访问。配置见 [Cloudflare Tunnel](CLOUD_TUNNEL.md)。

启用 SQLite 时显式传入 `DB_PATH`：

```bash
DB_PATH=run/constella.db ./scripts/service/start-legacy.sh
```

数据库路径由部署环境决定，项目脚本不假设系统盘或专用数据盘。

未启用 SQLite 时，历史分析 API 返回 `enabled:false`，不影响实时监控：

```bash
curl -s http://127.0.0.1:8765/api/analytics/overview
curl -s http://127.0.0.1:8765/api/analytics/node/<node_id>
```

作业曲线页面位于：

```text
http://127.0.0.1:8765/jobs
```

支持 NVML GPM 的 NVIDIA 节点还会提供性能分析页面：

```text
http://127.0.0.1:8765/performance
```

默认自动探测 GPM。需要排障或控制存储时可分别关闭采集和持久化：

```bash
CONSTELLA_NVML_GPM=off ./scripts/service/start-legacy.sh
CONSTELLA_NVIDIA_GPM_HIGHRES=off ./scripts/service/start-legacy.sh
CONSTELLA_NVIDIA_GPM_ROLLUP=off DB_PATH=run/constella.db ./scripts/service/start-legacy.sh
```

三个开关均只影响 NVIDIA GPM 能力，不影响基础 NVML、`nvidia-smi` 回退或
Ascend DCMI/`npu-smi` 路径。
指标含义、支持条件、缓存/rollup 数据路径和故障状态见
[NVIDIA GPM 性能监控](NVML_GPM_METRICS_zh.md)。

如需使用独立高精度 sidecar，在启动服务时启用：

```bash
DB_PATH=run/constella.db HIGHRES_SIDECAR=1 ./scripts/service/start-legacy.sh
```

默认 sidecar 监听 `127.0.0.1:8766`，订阅 manager 的
`ws://127.0.0.1:8765/api/highres/stream`。可用 `HIGHRES_HOST`、`HIGHRES_PORT`、
`HIGHRES_MANAGER_STREAM_URL` 和 `HIGHRES_TOKEN_FILE` 覆盖。

相关状态与接口验证：

```bash
curl -s http://127.0.0.1:8765/api/highres/status
curl -s 'http://127.0.0.1:8765/api/highres/jobs?limit=20'
curl -s http://127.0.0.1:8766/api/highres/status
```

`/api/highres/status` 即使未启用 SQLite 也可查看内存 ring buffer 状态；作业搜索和曲线详情需要 `DB_PATH`，因为作业元数据来自 SQLite。

## 状态、停止、重启

```bash
./scripts/service/status-legacy.sh
./scripts/service/stop-legacy.sh
./scripts/service/start-legacy.sh
```

## 验证采样

```bash
uv run constella probe --pretty
COUNT=20 ./scripts/dev/bench_probe.sh
```

正常情况下 `probe` 的 `source` 为 `nvml`。如果为 `nvidia-smi`，说明 NVML 路径失败但兜底仍可用。服务模式下，本机采样警告在 `logs/local-agent.log` 中。

## 验证集群 API

```bash
curl -s http://127.0.0.1:8765/api/cluster/snapshot
```

节点的实时 CPU 和物理内存由 `GET /api/cluster/snapshot` 和 `/ws/cluster?mode=delta` 的 `nodes[].host` 提供。前端可以直接使用 WebSocket 的首个完整快照，再应用后续节点补丁。

| 字段 | 含义 |
| --- | --- |
| `cpu_percent` | 整机 CPU 忙碌百分比（0–100），按相邻采样计算，空闲和 I/O 等待均不计入忙碌 |
| `cpu_cores` | 在线逻辑 CPU 数 |
| `memory_used_mb`、`memory_total_mb` | 已用和总物理内存，单位 MiB，已用量按 MemTotal 减 MemAvailable 计算 |
| `memory_percent` | 已用物理内存占比（0–100） |

单项不可用时为 `null`，包括 agent 首次采样时的 CPU 占比。旧版 agent 或失去实时数据的节点在完整快照中省略 `host`，在节点补丁中以 `host: null` 清除旧值。上述指标只保存在 manager 内存中。
