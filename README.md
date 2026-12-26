# Codex Controller (`codex-controller` v2.3.0)

零依赖的本地 **OpenAI Codex CLI (`0.180+`)** MCP Server & Antigravity Plugin —— 支持 **子代理模型穿透与状态树观测（Subagent Penetration）**、滑动续租（Sliding Lease）、并行后台 Worker、Git Worktree/Diff 自动汇总，以及干净的 `tmux` 交互式 TUI 控制。

> 适用于 **Antigravity**、**Claude Code**、**Cursor**、**Windsurf** 或任意支持标准 Stdio 的 MCP 客户端。只需要 **Node.js 22+**，无需 `npm install`，开箱即用。

---

## 核心特性（Highlights）

### 1. 子代理全量穿透（Subagent Model & Tree Penetration）
- **主/子模型解耦**：在 `codex_run` / `codex_resume` / `codex_fork` / `codex_interactive_start` 直接传 `subagent_model` 和 `subagent_reasoning_effort`（例如主代理用 `gpt-6.3-astra` 统筹，子代理自动跑 `gpt-6.2-sol` 降本提速）。
- **允许父代理动态选模型**：开启 `allow_subagent_model_override: true` 后，父 Codex 在调用 `spawn_agent` 时可按子任务难度动态指定不同模型与推理强度。
- **内联角色配置（`subagent_roles`）**：免手写 TOML 文件，直接传 JSON 定义不同角色（如 `researcher`、`implementer`）各自的 `model`、`reasoning_effort`、`service_tier`、`sandbox`、`description` 和 `instructions`，Server 自动物化临时 `.toml` 并注入 Codex。
- **配额与深度控制**：一等参数支持 `subagent_max_threads`、`subagent_max_concurrent`、`subagent_max_depth`、`subagent_max_runtime_seconds`、`subagent_instructions`。
- **真·子代理树可观测 & 轨迹直读**：
  - 任务运行中与完成后，自动从 `~/.codex/state_5.sqlite` 汇总 `subagent_summary` 与 `subagents`（每个子代理的 `session_id`、实际 `model`、`reasoning_effort`、`agent_path`、`agent_role`、`agent_nickname`、`tokens_used`）。
  - `codex_sessions` 支持按 `parent_session_id` 递归查询整棵子代理树，或按 `only_subagents` / `include_subagents` 过滤。
  - **`codex_thread_read`**：无需启动 Codex 进程，直接穿透读取任意主线程或子代理线程的元信息、`final_message`、最近对话、工具调用统计与嵌套子代理；需要介入时，直接拿子代理的 `session_id` 调用 `codex_resume` 即可。

### 2. 长任务防误杀 & 上下文友好
- **滑动续租（Sliding Lease）**：默认初始租期 `1800s`，只要有事件/输出活跃就自动 `+900s` 续期（上限默认 `14400s` / 4 小时，传 `max_timeout_seconds: 0` 可无限活跃运行），并支持通过 `codex_job_renew` 随时动态延长。
- **长思考防误杀**：默认 `idle_timeout_seconds: 600s`（10 分钟），在执行 Shell 命令、工具调用和子代理协作（`collab_tool_call`）期间自动给予 **2x 宽限（1200s）**。
- **分层输出 + 完整落盘**：`compact` / `standard` / `full` 三档返回粒度，完整 `final_message` 始终持久化到磁盘 `output_file`（支持 `output_path` 直接输出长篇审计报告，不撑爆主上下文）。
- **自动 Git Diff & Worktree 隔离**：写任务自动记录执行前后的 `git_summary`（仅列出本次新增/变更文件，不被原本脏工作区干扰）；`worktree: true` 自动识别新建的 Git Worktree 路径并精准限定 diff 范围。

### 3. Codex CLI `0.180+` 原生适配 & 灵活权限控制
- 原生对齐 `--effort`（完整支持 `low` / `medium` / `high` / `xhigh` / `max` / `ultra` / `persistent`）、`--service-tier`、`--verbosity`、`--reasoning-summary`、`--web-search`、`--approvals-reviewer`、`--subagents/--no-subagents`、`--read-memories`、`--output-schema`、`--trust`、`-p/--profile`。
- **支持无沙盒 / 跳过审批执行（三种方式）**：
  - **继承默认**：不传 `sandbox` / `bypass_sandbox` 时，完全尊重用户 `~/.codex/config.toml` 中的 `sandbox_mode` 与 `approval_policy`（例如已配置 `sandbox_mode = "danger-full-access"`、`approval_policy = "never"` 时默认即不走沙盒，子代理同样继承）。
  - **显式绕过**：传 `bypass_sandbox: true`，直接透传 `--dangerously-bypass-approvals-and-sandbox`（`codex_run` / `codex_resume` / `codex_fork` / `codex_review` / `codex_interactive_start` 均支持）。
  - **按次/按角色指定**：传 `sandbox: "read-only" | "workspace-write" | "danger-full-access"`（`subagent_roles.<role>.sandbox` 同样支持独立设置）。
- `codex_health` 自动解析 `[agents]`、`[features.multi_agent_v2]` 生效配置，并从 `~/.codex/models_cache.json` 列出本地可用模型及各自支持的推理等级。
- 修复 `codex_review` 同时传 `mode`（`uncommitted` / `base` / `commit`）和自定义 `prompt` 时的 CLI 参数冲突，完整输出结构化 JSONL 结果。

---

## 快速安装（Quick Install）

### 环境要求
- **Node.js `>= 22`**（使用内置 `node:sqlite`，零第三方依赖）
- 本地已安装并登录 **OpenAI Codex CLI**（`codex --version` >= `0.180.0`）
- 可选：`tmux`（仅 `codex_interactive_*` 交互式 TUI 工具需要）

### 方式一：Antigravity 插件一键安装（推荐）

```bash
git clone https://github.com/biefan/codex-controller.git
cd codex-controller
./install.sh
```

`install.sh` 会将插件安装到 `~/.gemini/config/plugins/codex-controller`，并自动生成指向你本机绝对路径的 `mcp_config.json`。安装后在 Antigravity 中运行 `/mcp` 重载即可生效。

### 方式二：Claude Code / Cursor / 任意 MCP 客户端

```bash
git clone https://github.com/biefan/codex-controller.git
```

**Claude Code 一行接入：**
```bash
claude mcp add codex -- node --no-warnings /你的绝对路径/codex-controller/scripts/codex-mcp-server.mjs
```

**Cursor / Windsurf / 通用 `mcp_config.json`：**
```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": [
        "--no-warnings",
        "/你的绝对路径/codex-controller/scripts/codex-mcp-server.mjs"
      ]
    }
  }
}
```

---

## 子代理穿透使用示例（Example）

主代理使用强推理模型统筹，同时给子代理指定默认轻量模型，并按角色拆分 `researcher` 与 `implementer`：

```json
{
  "cwd": "/path/to/your-repo",
  "model": "gpt-6.3-astra",
  "reasoning_effort": "high",
  "subagents": true,
  "subagent_model": "gpt-6.2-sol",
  "subagent_reasoning_effort": "medium",
  "allow_subagent_model_override": true,
  "subagent_max_threads": 6,
  "subagent_max_depth": 2,
  "subagent_roles": {
    "researcher": {
      "model": "gpt-6.2-sol",
      "reasoning_effort": "low",
      "sandbox": "read-only",
      "description": "Fast read-only codebase explorer"
    },
    "implementer": {
      "model": "gpt-6.3-astra",
      "reasoning_effort": "high",
      "service_tier": "fast",
      "sandbox": "workspace-write",
      "description": "Deep implementation worker"
    }
  },
  "prompt": "先派 researcher 子代理并行梳理 auth 模块，再整合实现修复并补齐单测。"
}
```

> **提示**：部分模型（如 `gpt-6.3-astra`）的服务端会拒绝开启 `allow_subagent_service_tier_override: true`（修改保留工具 schema 会返回 HTTP 400）；需要按角色区分 `service_tier` 时，直接在 `subagent_roles.<role>.service_tier` 中配置即可。

执行后可以直接穿透查看所有子代理：
- 返回结果与 `codex_job_status` 自带 `subagent_summary` 和 `subagents`（一目了然看到每个子代理跑了什么模型、消耗多少 token）。
- `codex_sessions({ "parent_session_id": "<thread_id>", "recursive": true })`：拉取完整父子线程树。
- `codex_thread_read({ "session_id": "<subagent_session_id>" })`：直接穿透读取某个子代理的完整输出、最近消息与工具调用记录。
- `codex_resume({ "session_id": "<subagent_session_id>", "prompt": "..." })`：直接切入单个子代理继续多轮追问或纠偏。

---

## MCP 工具清单（16 Tools）

| Tool | 说明 |
| :--- | :--- |
| `codex_run` | 启动非交互 Codex 任务（`codex exec --json`），支持同步/后台并行、Worktree 隔离、全量 `0.180` 参数与子代理模型/角色穿透。 |
| `codex_resume` | 继续已有会话（支持主线程或单个子代理 `session_id`，不传则 `--last`）。 |
| `codex_fork` | 从指定会话分叉出独立新线程（支持 `worktree: true`）。 |
| `codex_review` | 代码审查（`codex exec review --json`），支持 `uncommitted` / `base` / `commit` / `custom`，且可安全组合 `mode` + 自定义 `prompt`。 |
| `codex_job_status` | 列出任务历史（含跨重启持久化记录）或查看/等待/顺延单个任务，支持 `compact` / `standard` / `full` 与实时 `subagents` 树。 |
| `codex_job_wait` | 一次调用批量等待多个后台任务（`mode: "all"` 或 `"any"`，单次最长 300s，可顺带 `extend_seconds` 续租）。 |
| `codex_job_renew` | 运行中动态续租、调整/解除 `max_timeout_seconds` 上限，或修改 `idle_timeout_seconds` / `auto_renew`。 |
| `codex_job_cancel` | 终止运行中的后台任务（若已有 `thread_id` 会一并返回方便后续 resume）。 |
| `codex_sessions` | 搜索本地 `~/.codex` 会话与父子代理树（支持 `cwd`、`query`、`parent_session_id`、`only_subagents`、`include_subagents`）。 |
| `codex_thread_read` | 直接穿透读取本地任意主线程或子代理线程的元信息、`final_message`、最近对话、工具调用统计与嵌套子代理（不启动 Codex 进程）。 |
| `codex_queue` | 向已有 Codex 会话排队投递后续消息（`codex queue`）。 |
| `codex_interactive_start` | 在托管的 `tmux` 会话中启动持久化交互式 Codex TUI（同样支持子代理参数透传）。 |
| `codex_interactive_send` | 向交互式 `tmux` 会话发送文本或按键（如 `C-c`、`Escape`），自动等待屏幕稳定并清洗 ANSI 转义符。 |
| `codex_interactive_read` | 读取已清洗 ANSI 的终端屏幕内容（不传 `session_name` 则列出全部活跃 TUI 会话）。 |
| `codex_interactive_stop` | 停止并清理指定的交互式 `tmux` 会话。 |
| `codex_health` | 诊断 Codex CLI 版本、`~/.codex/config.toml` 默认配置（含 `[agents]` 与 `multi_agent_v2`）、本地 `available_models`、任务数与活跃 TUI 会话。 |

---

## 端到端自测（Verification）

内置 18 项端到端测试（覆盖同步/异步执行、多轮 resume/fork、代码审查、并行 `job_wait`、自动/手动续租、Worktree、Git Diff、真机子代理跨模型穿透、`codex_thread_read` 以及重启持久化）：

```bash
npm test
# 或：
node --no-warnings ./scripts/test-mcp.mjs
```

如需指定子代理穿透测试使用的主/子模型，可通过环境变量覆盖（默认自动从本地 `models_cache.json` 选择）：

```bash
TEST_PARENT_MODEL=gpt-6.3-astra TEST_SUBAGENT_MODEL=gpt-6.2-sol npm test
```

## License

MIT
