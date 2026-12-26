# Codex Controller (`codex-controller` v2.3.0)

Zero-dependency MCP Server & Antigravity plugin for full control over the local OpenAI Codex CLI (`codex` 0.180+), with full **subagent model & tree penetration**, sliding lease renewal, parallel background workers, Git worktree/diff ergonomics, and interactive `tmux` TUI control.

> Works with **Antigravity**, **Claude Code**, **Cursor**, **Windsurf**, or any standard stdio MCP client (Node.js 22+, zero `npm install` needed).

## Quick Install

### Prerequisites
- Node.js `>= 22` (uses built-in `node:sqlite`)
- Local OpenAI Codex CLI (`codex --version` >= `0.180.0`)
- Optional: `tmux` (only needed for `codex_interactive_*` tools)

### Option 1: Antigravity Plugin (recommended)

```bash
git clone https://github.com/biefan/codex-controller.git
cd codex-controller
./install.sh
```

`install.sh` copies the plugin to `~/.gemini/config/plugins/codex-controller` and writes `mcp_config.json` with your local absolute path automatically.

### Option 2: Any MCP Client (Claude Code / Cursor / generic `mcp.json`)

```bash
git clone https://github.com/biefan/codex-controller.git
```

**Claude Code:**
```bash
claude mcp add codex -- node --no-warnings /absolute/path/to/codex-controller/scripts/codex-mcp-server.mjs
```

**Generic `mcp_config.json` / Cursor / Windsurf:**
```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": [
        "--no-warnings",
        "/absolute/path/to/codex-controller/scripts/codex-mcp-server.mjs"
      ]
    }
  }
}
```

## Subagent Model Penetration Example

Run a heavy parent model while routing spawned subagents to a faster/cheaper model — or define inline per-role configs without writing TOML files by hand:

```json
{
  "cwd": "/path/to/repo",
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
      "sandbox": "workspace-write",
      "description": "Deep implementation worker"
    }
  },
  "prompt": "Explore the auth module with researcher subagents, then implement the fix."
}
```

Then inspect spawned subagents directly:
- Job results & live `codex_job_status` automatically include `subagent_summary` and `subagents` (each child's `session_id`, `agent_path`, `agent_role`, `agent_nickname`, actual `model`, `reasoning_effort`, and `tokens_used`).
- `codex_sessions({ "parent_session_id": "<thread_id>", "recursive": true })` lists the full subagent tree.
- `codex_thread_read({ "session_id": "<subagent_session_id>" })` reads any subagent's full transcript, `final_message`, tool calls, and nested children directly from `~/.codex` without launching Codex.
- `codex_resume({ "session_id": "<subagent_session_id>", "prompt": "..." })` continues directly inside an individual subagent thread if needed.

## Highlights in v2.3.0

- **Full subagent model & policy penetration**: Pass `subagent_model`, `subagent_reasoning_effort`, `allow_subagent_model_override`, `allow_subagent_service_tier_override`, `subagent_max_threads`, `subagent_max_concurrent`, `subagent_max_depth`, `subagent_max_runtime_seconds`, `subagent_instructions`, and inline `subagent_roles` (auto-materialized role TOML files) directly on `codex_run`, `codex_resume`, `codex_fork`, and `codex_interactive_start`.
- **Live subagent tree visibility & direct transcript reading (`codex_thread_read`)**: Running and finished jobs automatically surface spawned child/descendant threads (`subagents` + `subagent_summary` with actual per-child model, effort, role, `agent_path`, and token usage). `codex_sessions` now supports `parent_session_id` tree queries and `only_subagents`/`include_subagents` filters, and the new `codex_thread_read` tool inspects any root or subagent thread's final answer, recent messages, tool-call summary, and children directly from `~/.codex` without launching Codex.
- **Full 0.180.0 reasoning & model awareness**: Expanded `reasoning_effort` to include `max`, `ultra`, and `persistent`; added `--approvals-reviewer`; and upgraded `codex_health` to report `[agents]`, `[features.multi_agent_v2]`, and local `available_models` from `models_cache.json`.

## Highlights from v2.2.0

- **Long-horizon `xhigh` idle resilience**: Raised default `idle_timeout_seconds` to `600s` (10 min) and extended the `2x` active grace (`1200s`) across `command_execution`, `tool_call`, `mcp_tool_call`, and `collab_tool_call` (subagents) to prevent false kills during deep reasoning/synthesis.
- **Accurate `codex_resume` flags & worktree Git diffs**: Removed unsupported `--worktree` from `codex_resume` (with a clear hint to use `codex_fork`), forwarded explicit `service_tier` via `-c` on resume, and auto-scoped `git_summary` to the resumed thread's actual worktree directory.
- **Better observability & hygiene**: Job snapshots surface effective `model`, `reasoning_effort`, and `service_tier`; `/tmp/codex-controller-logs` automatically prunes old logs and generated role TOMLs (keeps latest 300 jobs / 14 days).
- **Audit-ready `output_path` & automatic `git_summary`**: Save full untruncated reports directly to disk and capture before/after Git diffs automatically.
- **Sliding lease & dynamic renewal**: Starts with a `1800s` lease and **auto-renews `+900s` whenever active** up to `14400s` (4h, or `max_timeout_seconds: 0` for unlimited), paired with an activity-based `idle_timeout_seconds` (`600s`, 2x grace during active commands/tools/subagents).

## Capabilities (16 MCP Tools)

| Tool | Purpose |
| :--- | :--- |
| `codex_run` | Run a non-interactive Codex task (`codex exec --json`), sync or background, inheriting `config.toml` defaults with full 0.180 flag & subagent overrides. |
| `codex_resume` | Continue a multi-turn Codex session by `session_id` (`thread_id`, root or subagent) or `--last`. |
| `codex_fork` | Branch an existing Codex session into a new independent thread. |
| `codex_review` | Run `codex exec review --json` on uncommitted changes, a base branch, a commit, or custom instructions (mode + prompt supported together). |
| `codex_job_status` | List recent jobs (including persisted history) or inspect/wait/extend a job with `compact` / `standard` / `full` detail and live `subagents` tree. |
| `codex_job_wait` | Wait for multiple background jobs in one call (`mode: "all"` or `"any"`, up to 300s, optional `extend_seconds`). |
| `codex_job_renew` | Dynamically extend a running job's lease, raise/remove its max ceiling, or adjust `idle_timeout_seconds` / `auto_renew` on the fly. |
| `codex_job_cancel` | Cancel a running background Codex job. |
| `codex_sessions` | List and search local Codex CLI sessions & parent/child subagent trees from `~/.codex`. |
| `codex_thread_read` | Penetrate and inspect any local root or subagent thread's metadata, final answer, recent messages, tool-call summary, and child subagents directly from `~/.codex`. |
| `codex_queue` | Queue a follow-up message for an existing Codex session (`codex queue`). |
| `codex_interactive_start` | Launch a persistent interactive Codex TUI inside a managed `tmux` session (supports subagent overrides too). |
| `codex_interactive_send` | Send text or special keys to an interactive Codex `tmux` session and wait for clean settled output. |
| `codex_interactive_read` | Capture ANSI-cleaned screen output from an interactive session (or list active sessions). |
| `codex_interactive_stop` | Stop an interactive Codex `tmux` session. |
| `codex_health` | Check Codex CLI version, inherited `config.toml` defaults (incl. `[agents]` & `multi_agent_v2`), `available_models`, running/persisted jobs, and active interactive sessions. |

## Verification

Run the bundled end-to-end test suite (18 tests covering sync/async runs, multi-turn resume/fork, code review, parallel batch wait, lease renewal, worktrees, git summary, subagent model penetration, and `codex_thread_read`):

```bash
npm test
# or:
node --no-warnings ./scripts/test-mcp.mjs
```

Optionally override models used in the subagent penetration test:

```bash
TEST_PARENT_MODEL=gpt-6.3-astra TEST_SUBAGENT_MODEL=gpt-6.2-sol npm test
```
