# Codex Controller Rules

When the user asks you to control, delegate to, collaborate with, or review via Codex, use the `codex-controller` MCP tools instead of manually wrapping `codex` shell commands:

- **One-shot or first-turn coding task**: `codex_run` (inherits `~/.codex/config.toml` defaults unless overridden; auto-includes before/after `git_summary` for write tasks and detects `worktree` path when `worktree: true`; save `thread_id` for follow-ups).
- **Subagent penetration & model control**: pass `subagents: true`, `subagent_model`, `subagent_reasoning_effort`, `allow_subagent_model_override: true`, `allow_subagent_service_tier_override: true`, `subagent_max_threads` / `subagent_max_concurrent` / `subagent_max_depth` / `subagent_max_runtime_seconds`, `subagent_instructions`, or inline `subagent_roles` (`{ researcher: { model, reasoning_effort, sandbox, description, instructions } }`) on `codex_run` / `codex_resume` / `codex_fork` / `codex_interactive_start`. Spawned child threads are surfaced automatically in `subagents` / `subagent_summary`, searchable via `codex_sessions(parent_session_id=...)`, and readable directly via `codex_thread_read(session_id=...)`.
- **Long audit / analysis reports**: `codex_run` with `sandbox: "read-only"`, `output_path: "docs/..."`, and `detail: "compact"` so the full report lands directly on disk without flooding context.
- **Multi-turn conversation**: `codex_resume` with `session_id` (works for both root threads and individual subagent `session_id`s; omit for `--last`). Use `codex_sessions` to discover past `session_id`s or parent/child subagent trees, and `codex_thread_read` to inspect any thread's final answer, recent messages, tool calls, and child subagents directly.
- **Branching an exploration**: `codex_fork` with `session_id`.
- **Code review**: `codex_review` (`mode`: `uncommitted`, `base`, `commit`, or `custom`; safely supports combining `mode` with focused `prompt`).
- **Parallel Codex workers**: call `codex_run` with `background: true` (and `worktree: true` when multiple workers edit the same Git repo), wait in bulk with `codex_job_wait` (`mode: "all"` or `"any"`), inspect details with `codex_job_status`, dynamically extend long jobs with `codex_job_renew` (auto-renewal is already on by default up to 4h, or pass `max_timeout_seconds: 0`), and stop with `codex_job_cancel`.
- **Queueing into an existing thread**: `codex_queue` with `session_id` and `message`.
- **Interactive TUI session**: `codex_interactive_start`, `codex_interactive_send`, `codex_interactive_read`, `codex_interactive_stop`.
- Always verify Codex's file changes and test results in the workspace before reporting done.
