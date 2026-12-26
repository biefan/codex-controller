---
name: codex-controller
description: >-
  Control local OpenAI Codex CLI (0.180+) through the codex-controller MCP server:
  delegate coding tasks, run multi-turn resume/fork sessions, perform JSONL code
  reviews, fan out parallel background Codex workers with batch waiting, search
  local sessions, queue follow-up messages, and drive interactive Codex TUI
  sessions in tmux.
---

# Codex Controller Playbook (v2.3)

Use the `codex-controller` MCP server tools to orchestrate local Codex CLI cleanly, with full subagent penetration, minimal context overhead, sliding lease renewal, and built-in Git/audit ergonomics.

## 1. Coding Tasks, Subagent Penetration & Multi-Turn Collaboration

1. Start a session with `codex_run`:
   - Set `cwd` to the target repository.
   - Omit `sandbox`, `model`, `reasoning_effort`, and `service_tier` to inherit the user's `~/.codex/config.toml` defaults, or pass explicit overrides (`sandbox: "read-only" | "workspace-write" | "danger-full-access"`, `reasoning_effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent"`, `service_tier: "fast"`, `approvals_reviewer`, `web_search`, `output_schema`, `trust`).
   - **Subagent model & policy penetration** (supported on `codex_run`, `codex_resume`, `codex_fork`, and `codex_interactive_start`):
     - `subagents: true | false` to explicitly enable/disable subagents.
     - `subagent_model` + `subagent_reasoning_effort` to set a different default model/effort for spawned subagents (e.g., parent `gpt-6.3-astra`, subagents `gpt-6.2-sol` at `medium`).
     - `allow_subagent_model_override: true` (and `allow_subagent_service_tier_override: true`) to expose per-call model/tier selection on Codex's `spawn_agent` tool so the parent can route subtasks dynamically.
     - `subagent_max_threads`, `subagent_max_concurrent`, `subagent_max_depth`, `subagent_max_runtime_seconds`, `subagent_instructions`.
     - `subagent_roles`: inline role map (e.g. `{ researcher: { model: "gpt-6.2-sol", reasoning_effort: "medium", sandbox: "read-only", description: "Fast explorer" } }`) — automatically materialized as role TOML configs.
   - **Live subagent tree visibility**: Job results and running `codex_job_status` snapshots automatically include `subagent_summary` and `subagents` (each child's `session_id`, `agent_path`, `agent_role`, `agent_nickname`, actual `model`, `reasoning_effort`, and `tokens_used`).
   - Sliding lease & dynamic renewal are enabled by default (`timeout_seconds: 1800` initial lease, `auto_renew: true` adding `+900s` whenever active up to `max_timeout_seconds: 14400` / 4h, or `0` for unlimited; `idle_timeout_seconds: 600` with 2x grace during active shell commands, tool calls, and subagents).
   - Call `codex_job_renew` (or pass `extend_seconds` to `codex_job_status` / `codex_job_wait`) to manually extend or adjust timeouts on any running long-horizon job.
   - **Automatic Git summary**: Write-capable `codex_run` / `codex_resume` / `codex_fork` calls inside Git repos automatically capture a before/after `git_summary` (`newly_changed_files`, `untracked_files`, `diff_stat`, `head_before/after`, `committed`) so you immediately see what Codex actually changed (set `include_git_summary: false` to disable).
   - **Isolated worktrees**: Passing `worktree: true` automatically returns `worktree: { path, branch, head, detached }` and scopes `git_summary` to that exact worktree (note: `worktree: true` cannot be combined with `ephemeral: true`).
   - **Long audit reports**: Pass `output_path` (e.g. `"docs/audit-report.md"`) with `sandbox: "read-only"` and `detail: "compact"` to save the full untruncated report directly to disk without bloating main context.
   - Save the returned `thread_id`. If `final_message` is long, the full text is always saved to `output_file` (and `output_path` if requested).
2. Continue the same Codex context with `codex_resume`:
   - Pass `session_id: <thread_id>` (works for both root threads and individual subagent `session_id`s!) and your follow-up `prompt` (or omit `session_id` for `--last`).
3. Branch an exploration without losing the original thread using `codex_fork` (`session_id` + `prompt`).

## 2. Code Review (`codex exec review --json`)

Call `codex_review`:
- Uncommitted working tree: `{ "cwd": "/path/to/repo", "mode": "uncommitted" }`
- Branch diff: `{ "cwd": "/path/to/repo", "mode": "base", "base": "main" }`
- Specific commit: `{ "cwd": "/path/to/repo", "mode": "commit", "commit": "<sha>" }`
- Adversarial / focused review: combine any `mode` (or `mode: "custom"`) with `"prompt": "Focus on race conditions, auth bypasses, and silent error swallowing."` (the server cleanly handles CLI flag conflicts and returns structured `thread_id`, `final_message`, and `usage`).

## 3. Parallel Background Workers & Batch Waiting

When running multiple Codex tasks concurrently:
1. Call `codex_run` with `background: true` (and `worktree: true` if multiple workers edit the same Git repo).
2. Wait on all or any of them in a single call with `codex_job_wait`:
   - `{ "job_ids": ["job_a", "job_b"], "mode": "all", "wait_seconds": 120 }` (or `mode: "any"` to react as soon as the first finishes; omit `job_ids` to watch all running jobs).
3. Inspect a single job with `codex_job_status`:
   - Running jobs return a lean progress snapshot (`active`, `elapsed_seconds`, `idle_seconds`, `files_changed`, `last_commentary`) without flooding context.
   - Completed jobs default to `detail: "standard"` (`final_message` up to 16k chars + `output_file` + `files_changed` + compact `commands_summary`). Use `detail: "full"` (with optional `message_offset`/`message_limit`) or read `output_file` directly for huge outputs.
   - Persisted jobs survive MCP server restarts and remain inspectable via `codex_job_status`.
4. Extend a long-running job dynamically with `codex_job_renew` (or pass `extend_seconds` to `codex_job_status` / `codex_job_wait`), and cancel stuck or obsolete jobs with `codex_job_cancel` (returns `thread_id` if available for later resume).

## 4. Session Discovery, Subagent Penetration & Queueing

- `codex_sessions`: search local `~/.codex` threads by `cwd` or `query`, filter root-only (`include_subagents: false`) or subagents-only (`only_subagents: true`), or pass `parent_session_id` to inspect the full recursive subagent tree spawned by a task.
- `codex_thread_read`: penetrate any local root or subagent `session_id` directly from `~/.codex` (metadata, `final_message`, `recent_messages`, `tool_calls_summary`, and `children`) without starting a Codex process.
- `codex_queue`: queue a follow-up message onto an existing session (`session_id` + `message`, optional `resume: true`).

## 5. Interactive TUI Control (tmux)

When the user wants a live interactive Codex session they can also attach to:
1. `codex_interactive_start` -> returns `session_name`, `tmux_attach_cmd`, and clean ANSI-stripped initial screen.
2. `codex_interactive_send` -> sends `text` and/or tmux `keys` and waits for the screen to settle (`wait_for_stable: true` by default).
3. `codex_interactive_read` -> reads clean terminal output (or lists active sessions when `session_name` is omitted).
4. `codex_interactive_stop` -> closes the tmux session cleanly.

## 6. Diagnostics

Call `codex_health` to inspect Codex CLI version, inherited `~/.codex/config.toml` defaults, running/persisted jobs, and active interactive sessions.
