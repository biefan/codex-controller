#!/usr/bin/env node
/**
 * codex-controller MCP Server v2.3.0 (Zero-dependency Node.js 22+ ESM)
 *
 * Exposes native MCP tools for controlling local OpenAI Codex CLI (0.180+):
 *   - Non-interactive tasks (sync & parallel background) with JSONL event parsing
 *   - Native 0.180 flags (--effort incl. max/ultra/persistent, --service-tier, --verbosity,
 *     --web-search, --approvals-reviewer, --subagents, etc.)
 *   - Full subagent penetration: configure subagent model/effort, dynamic spawn_agent model &
 *     service_tier overrides, max threads/depth/runtime, inline subagent_roles (auto TOML),
 *     live parent->child thread tree inspection, and direct subagent transcript reading
 *   - Respects ~/.codex/config.toml defaults instead of overriding sandbox unexpectedly
 *   - Sliding lease renewal + smart idle timeout (2x grace for active commands, tools & subagents)
 *   - Context-friendly tiered output (compact / standard / full) + full output saved to disk
 *   - Multi-job batch waiting (codex_job_wait: any / all) & disk-persisted job history with auto-pruning
 *   - Fixed codex_review using `codex exec review --json` (supports mode + custom prompt cleanly)
 *   - Local session & subagent tree discovery (codex_sessions), thread inspection (codex_thread_read),
 *     and message queueing (codex_queue)
 *   - Clean interactive Codex TUI control via tmux (ANSI stripping + screen-settle waiting)
 *   - MCP progress notifications for live visibility during long waits
 */

import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "codex-controller";
const SERVER_VERSION = "2.3.0";
const CODEX_BIN = process.env.CODEX_BIN || "codex";
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
const TMUX_BIN = process.env.TMUX_BIN || "tmux";
const TMUX_PREFIX = "codex-ctrl-";
const LOG_DIR = process.env.CODEX_CONTROLLER_LOG_DIR || join(tmpdir(), "codex-controller-logs");
const ROLES_DIR = join(LOG_DIR, "roles");

let DatabaseSyncClass = null;
try {
  ({ DatabaseSync: DatabaseSyncClass } = await import("node:sqlite"));
} catch {
  DatabaseSyncClass = null;
}

const DEFAULT_TIMEOUT_SECONDS = 1800; // 30 min initial lease (0 = unlimited)
const DEFAULT_RENEW_STEP_SECONDS = 900; // +15 min per automatic activity renewal
const DEFAULT_MAX_TIMEOUT_SECONDS = 14400; // 4 hour auto-renew ceiling (0 = unlimited while active)
const MAX_CONFIGURABLE_TIMEOUT_SECONDS = 86400; // 24 hour explicit max (or 0 for unlimited)
const DEFAULT_IDLE_TIMEOUT_SECONDS = 600; // 10 min without any output/events (2x during active commands/tools/subagents; 0 = disabled)
const MAX_IDLE_TIMEOUT_SECONDS = 7200;
const MAX_PERSISTED_JOBS = 300;
const MAX_PERSISTED_AGE_MS = 14 * 24 * 3600 * 1000;
const EXTENDED_IDLE_ITEM_TYPES = new Set([
  "command_execution",
  "tool_call",
  "mcp_tool_call",
  "collab_tool_call",
]);

try {
  mkdirSync(LOG_DIR, { recursive: true });
  mkdirSync(ROLES_DIR, { recursive: true });
} catch {
  // best-effort log dir
}

function pruneOldDiskLogs() {
  if (!existsSync(LOG_DIR)) return;
  try {
    const now = Date.now();
    const entries = readdirSync(LOG_DIR)
      .filter((f) => f.startsWith("job_") && f.endsWith(".json"))
      .map((f) => {
        const full = join(LOG_DIR, f);
        try {
          return { name: f, full, mtime: statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const tooMany = i >= MAX_PERSISTED_JOBS;
      const tooOld = now - entry.mtime > MAX_PERSISTED_AGE_MS;
      if (!tooMany && !tooOld) continue;
      const mdPath = entry.full.replace(/\.json$/, ".md");
      try { unlinkSync(entry.full); } catch {}
      try { if (existsSync(mdPath)) unlinkSync(mdPath); } catch {}
    }

    if (existsSync(ROLES_DIR)) {
      for (const rf of readdirSync(ROLES_DIR)) {
        if (!rf.endsWith(".toml")) continue;
        const full = join(ROLES_DIR, rf);
        try {
          if (now - statSync(full).mtimeMs > MAX_PERSISTED_AGE_MS) {
            unlinkSync(full);
          }
        } catch {}
      }
    }
  } catch {
    // best-effort pruning
  }
}

pruneOldDiskLogs();

/** @type {Map<string, JobRecord>} */
const jobs = new Map();

/** @type {Map<string | number, AbortController>} */
const activeRequests = new Map();

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

function nowIso() {
  return new Date().toISOString();
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((res) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      res();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      res();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function truncateText(text, maxChars = 12000) {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function oneLine(text, maxChars = 180) {
  if (!text) return "";
  const compact = String(text).replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 3)}...`;
}

function stripAnsi(text) {
  if (!text) return "";
  // Strip CSI, OSC, and single-char ANSI escape sequences
  return text
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, "")
    .replace(/\x1B[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

function cleanTerminalOutput(raw, shouldStripAnsi = true) {
  let out = shouldStripAnsi ? stripAnsi(raw) : raw;
  const lines = out.split("\n").map((l) => l.replace(/[ \t]+$/g, ""));
  // Trim leading and trailing empty lines
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

function resolveCwd(cwd) {
  const target = cwd ? resolve(String(cwd)) : process.cwd();
  if (!existsSync(target)) {
    throw new Error(`Working directory does not exist: ${target}`);
  }
  return target;
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function tomlString(val) {
  return JSON.stringify(String(val));
}

function extractTomlTable(raw, sectionName) {
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`, "m");
  const match = headerRe.exec(raw);
  if (!match) return "";
  const rest = raw.slice(match.index + match[0].length);
  const nextHeader = rest.search(/^\s*\[/m);
  return nextHeader >= 0 ? rest.slice(0, nextHeader) : rest;
}

function pickTomlScalar(sectionText, key) {
  if (!sectionText) return null;
  const m = sectionText.match(new RegExp(`^\\s*${key}\\s*=\\s*([^\\r\\n#]+)`, "m"));
  if (!m) return null;
  const v = m[1].trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+$/.test(v)) return Number(v);
  return v;
}

function readCodexConfigDefaults() {
  const configPath = join(CODEX_HOME, "config.toml");
  if (!existsSync(configPath)) return null;
  try {
    const raw = readFileSync(configPath, "utf8");
    // Top-level keys before the first [table] section
    const topSection = raw.split(/^\s*\[/m)[0] || "";
    const agentsSection = extractTomlTable(raw, "agents");
    const featuresSection = extractTomlTable(raw, "features");
    const multiAgentV2Section = extractTomlTable(raw, "features.multi_agent_v2");

    // Discover custom [agents.<role>] tables
    const configuredRoles = [];
    for (const rm of raw.matchAll(/^\s*\[agents\.([a-zA-Z0-9_-]+)\]\s*(?:#.*)?$/gm)) {
      if (rm[1] && !configuredRoles.includes(rm[1])) configuredRoles.push(rm[1]);
    }

    const agents = {
      enabled: pickTomlScalar(agentsSection, "enabled"),
      default_subagent_model: pickTomlScalar(agentsSection, "default_subagent_model"),
      default_subagent_reasoning_effort: pickTomlScalar(
        agentsSection,
        "default_subagent_reasoning_effort"
      ),
      max_threads: pickTomlScalar(agentsSection, "max_threads"),
      max_concurrent_threads_per_session: pickTomlScalar(
        agentsSection,
        "max_concurrent_threads_per_session"
      ),
      max_depth: pickTomlScalar(agentsSection, "max_depth"),
      job_max_runtime_seconds: pickTomlScalar(agentsSection, "job_max_runtime_seconds"),
      ...(configuredRoles.length > 0 ? { configured_roles: configuredRoles } : {}),
    };
    const cleanAgents = Object.fromEntries(
      Object.entries(agents).filter(([, v]) => v !== null && v !== undefined)
    );

    const multiAgentV2 = {
      enabled:
        pickTomlScalar(multiAgentV2Section, "enabled") ??
        pickTomlScalar(featuresSection, "multi_agent_v2"),
      expose_spawn_agent_model_overrides: pickTomlScalar(
        multiAgentV2Section,
        "expose_spawn_agent_model_overrides"
      ),
      expose_spawn_agent_service_tier: pickTomlScalar(
        multiAgentV2Section,
        "expose_spawn_agent_service_tier"
      ),
    };
    const cleanMultiAgentV2 = Object.fromEntries(
      Object.entries(multiAgentV2).filter(([, v]) => v !== null && v !== undefined)
    );

    return {
      config_path: configPath,
      model: pickTomlScalar(topSection, "model"),
      model_reasoning_effort: pickTomlScalar(topSection, "model_reasoning_effort"),
      sandbox_mode: pickTomlScalar(topSection, "sandbox_mode"),
      approval_policy: pickTomlScalar(topSection, "approval_policy"),
      service_tier: pickTomlScalar(topSection, "service_tier"),
      ...(Object.keys(cleanAgents).length > 0 ? { agents: cleanAgents } : {}),
      ...(Object.keys(cleanMultiAgentV2).length > 0 ? { multi_agent_v2: cleanMultiAgentV2 } : {}),
    };
  } catch {
    return null;
  }
}

function readAvailableModels() {
  const cachePath = join(CODEX_HOME, "models_cache.json");
  if (!existsSync(cachePath)) return [];
  try {
    const data = JSON.parse(readFileSync(cachePath, "utf8"));
    const models = Array.isArray(data?.models) ? data.models : [];
    return models
      .filter((m) => m && m.slug && m.visibility !== "hide")
      .map((m) => ({
        slug: m.slug,
        default_reasoning_level: m.default_reasoning_level || null,
        supported_reasoning_levels: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((r) => (typeof r === "string" ? r : r?.effort))
              .filter(Boolean)
          : [],
      }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Subagent thread penetration (SQLite + rollout transcript reader)
// ---------------------------------------------------------------------------

function parseThreadSource(rawSource) {
  if (!rawSource || typeof rawSource !== "string") {
    return {
      source_kind: "unknown",
      parent_session_id: null,
      depth: null,
      agent_path: null,
      agent_nickname: null,
      agent_role: null,
    };
  }
  const trimmed = rawSource.trim();
  if (!trimmed.startsWith("{")) {
    return {
      source_kind: trimmed,
      parent_session_id: null,
      depth: 0,
      agent_path: null,
      agent_nickname: null,
      agent_role: null,
    };
  }
  try {
    const parsed = JSON.parse(trimmed);
    const sub = parsed?.subagent;
    if (typeof sub === "string") {
      return {
        source_kind: `subagent:${sub}`,
        parent_session_id: null,
        depth: null,
        agent_path: null,
        agent_nickname: null,
        agent_role: null,
      };
    }
    if (sub && typeof sub === "object" && sub.thread_spawn) {
      const ts = sub.thread_spawn;
      return {
        source_kind: "subagent",
        parent_session_id: ts.parent_thread_id || null,
        depth: typeof ts.depth === "number" ? ts.depth : null,
        agent_path: ts.agent_path || null,
        agent_nickname: ts.agent_nickname || null,
        agent_role: ts.agent_role || null,
      };
    }
    return {
      source_kind: Object.keys(parsed)[0] || "unknown",
      parent_session_id: null,
      depth: null,
      agent_path: null,
      agent_nickname: null,
      agent_role: null,
    };
  } catch {
    return {
      source_kind: trimmed,
      parent_session_id: null,
      depth: null,
      agent_path: null,
      agent_nickname: null,
      agent_role: null,
    };
  }
}

function formatThreadRow(r) {
  const src = parseThreadSource(r.source);
  const agentPath = r.agent_path || src.agent_path || null;
  const agentRole = r.agent_role || src.agent_role || null;
  const agentNickname = r.agent_nickname || src.agent_nickname || null;
  const parentId = src.parent_session_id || r.attached_thread_parent_id || null;
  return {
    session_id: r.id,
    ...(r.name ? { name: r.name } : {}),
    source_kind: src.source_kind,
    ...(parentId ? { parent_session_id: parentId } : {}),
    ...(src.depth !== null && src.depth !== undefined ? { depth: src.depth } : {}),
    ...(agentPath ? { agent_path: agentPath } : {}),
    ...(agentRole ? { agent_role: agentRole } : {}),
    ...(agentNickname ? { agent_nickname: agentNickname } : {}),
    title_preview: oneLine(r.title || "", 180),
    cwd: r.cwd || "",
    model: r.model || null,
    ...(r.reasoning_effort ? { reasoning_effort: r.reasoning_effort } : {}),
    ...(r.tokens_used ? { tokens_used: Number(r.tokens_used) } : {}),
    ...(r.git_branch ? { git_branch: r.git_branch } : {}),
    updated_at: r.updated_at ? new Date(Number(r.updated_at) * 1000).toISOString() : null,
    archived: Boolean(r.archived),
    ...(r.rollout_path ? { rollout_path: r.rollout_path } : {}),
  };
}

function querySubagentTree(
  rootSessionId,
  { recursive = true, maxNodes = 64, includeArchived = true } = {}
) {
  if (!rootSessionId || !DatabaseSyncClass) return [];
  const dbPath = join(CODEX_HOME, "state_5.sqlite");
  if (!existsSync(dbPath)) return [];

  let db;
  try {
    db = new DatabaseSyncClass(dbPath, { readOnly: true });
    const archivedClause = includeArchived ? "" : "AND archived = 0";
    const rows = db
      .prepare(
        `
        SELECT id, name, title, cwd, model, reasoning_effort, tokens_used, git_branch,
               created_at, updated_at, archived, source, agent_path, agent_role, agent_nickname,
               rollout_path, attached_thread_parent_id
        FROM threads
        WHERE (source LIKE '%thread_spawn%' OR attached_thread_parent_id IS NOT NULL)
        ${archivedClause}
        ORDER BY created_at ASC
      `
      )
      .all();

    const byParent = new Map();
    for (const r of rows) {
      const formatted = formatThreadRow(r);
      const pid = formatted.parent_session_id;
      if (!pid) continue;
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(formatted);
    }

    const result = [];
    const visited = new Set([String(rootSessionId)]);
    const queue = [String(rootSessionId)];

    while (queue.length > 0 && result.length < maxNodes) {
      const currentParent = queue.shift();
      const children = byParent.get(currentParent) || [];
      for (const child of children) {
        if (visited.has(child.session_id)) continue;
        visited.add(child.session_id);
        result.push(child);
        if (result.length >= maxNodes) break;
        if (recursive) {
          queue.push(child.session_id);
        }
      }
    }

    return result;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function summarizeSubagents(subagents) {
  if (!Array.isArray(subagents) || subagents.length === 0) return null;
  const models = new Set();
  const roles = new Set();
  let totalTokens = 0;
  let maxDepth = 0;
  for (const sa of subagents) {
    if (sa.model) models.add(sa.model);
    if (sa.agent_role) roles.add(sa.agent_role);
    if (Number.isFinite(sa.tokens_used)) totalTokens += sa.tokens_used;
    if (Number.isFinite(sa.depth) && sa.depth > maxDepth) maxDepth = sa.depth;
  }
  return {
    count: subagents.length,
    total_tokens_used: totalTokens,
    models_used: Array.from(models),
    ...(roles.size > 0 ? { roles_used: Array.from(roles) } : {}),
    ...(maxDepth > 0 ? { max_depth: maxDepth } : {}),
  };
}

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") {
      parts.push(part);
    } else if (typeof part.text === "string") {
      parts.push(part.text);
    } else if (typeof part.output_text === "string") {
      parts.push(part.output_text);
    } else if (typeof part.input_text === "string") {
      parts.push(part.input_text);
    }
  }
  return parts.join("\n").trim();
}

function readRolloutSummary(
  rolloutPath,
  { tailMessages = 6, messageOffset = 0, messageLimit = 16000, includeToolCalls = true } = {}
) {
  if (!rolloutPath || !existsSync(rolloutPath)) {
    return {
      rollout_available: false,
      final_message: "",
      recent_messages: [],
    };
  }
  try {
    const raw = readFileSync(rolloutPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const messages = [];
    const toolCounts = {};
    const recentToolCalls = [];
    let lastAssistantFinal = "";
    let lastAssistantAny = "";
    let lastTurnModel = null;
    let lastTurnEffort = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }

      if (ev.type === "turn_context" && ev.payload) {
        if (ev.payload.model) lastTurnModel = ev.payload.model;
        if (ev.payload.effort || ev.payload.reasoning_effort) {
          lastTurnEffort = ev.payload.effort || ev.payload.reasoning_effort;
        }
        continue;
      }

      if (ev.type === "response_item" && ev.payload) {
        const p = ev.payload;
        if (p.type === "message" && (p.role === "assistant" || p.role === "user")) {
          const text = extractMessageText(p.content);
          if (text) {
            messages.push({
              role: p.role,
              ...(p.phase ? { phase: p.phase } : {}),
              timestamp: ev.timestamp || null,
              text,
            });
            if (p.role === "assistant") {
              lastAssistantAny = text;
              if (p.phase === "final_answer") {
                lastAssistantFinal = text;
              }
            }
          }
        } else if (p.type === "agent_message" && typeof p.text === "string" && p.text.trim()) {
          const text = p.text.trim();
          messages.push({
            role: "assistant",
            ...(p.phase ? { phase: p.phase } : {}),
            timestamp: ev.timestamp || null,
            text,
          });
          lastAssistantAny = text;
          if (p.phase === "final_answer" || !p.phase) {
            lastAssistantFinal = text;
          }
        } else if (
          includeToolCalls &&
          (p.type === "function_call" || p.type === "custom_tool_call")
        ) {
          const toolName = p.name || p.type;
          toolCounts[toolName] = (toolCounts[toolName] || 0) + 1;
          recentToolCalls.push({
            name: toolName,
            timestamp: ev.timestamp || null,
            ...(p.arguments
              ? { args_preview: oneLine(typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments), 160) }
              : {}),
            ...(p.input
              ? { input_preview: oneLine(typeof p.input === "string" ? p.input : JSON.stringify(p.input), 160) }
              : {}),
          });
        }
      }
    }

    const fullFinal = lastAssistantFinal || lastAssistantAny || "";
    const offset = Math.max(0, Number(messageOffset) || 0);
    const limit = clamp(messageLimit, 500, 200000, 16000);
    const slicedFinal = fullFinal.slice(offset, offset + limit);

    const recentMessages = messages.slice(-clamp(tailMessages, 0, 50, 6)).map((m) => ({
      role: m.role,
      ...(m.phase ? { phase: m.phase } : {}),
      ...(m.timestamp ? { timestamp: m.timestamp } : {}),
      text: truncateText(m.text, 2000),
    }));

    const out = {
      rollout_available: true,
      total_messages: messages.length,
      final_message: slicedFinal,
      final_message_chars: fullFinal.length,
      ...(offset > 0 || offset + limit < fullFinal.length
        ? {
            final_message_truncated: true,
            final_message_slice: {
              offset,
              returned_chars: slicedFinal.length,
              has_more: offset + limit < fullFinal.length,
              next_offset: offset + slicedFinal.length,
            },
          }
        : {}),
      recent_messages: recentMessages,
      ...(lastTurnModel ? { last_turn_model: lastTurnModel } : {}),
      ...(lastTurnEffort ? { last_turn_reasoning_effort: lastTurnEffort } : {}),
    };

    if (includeToolCalls) {
      const totalCalls = Object.values(toolCounts).reduce((a, b) => a + b, 0);
      out.tool_calls_summary = {
        total: totalCalls,
        by_tool: toolCounts,
        recent: recentToolCalls.slice(-15),
      };
    }

    return out;
  } catch (err) {
    return {
      rollout_available: false,
      error: err.message,
      final_message: "",
      recent_messages: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Git baseline / diff summary & worktree detection helpers
// ---------------------------------------------------------------------------

async function runGit(cwd, args) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15000,
    });
    return { ok: true, stdout };
  } catch (err) {
    return { ok: false, stdout: err.stdout || "", stderr: err.stderr || err.message };
  }
}

function parsePorcelainStatus(stdout) {
  const entries = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    // Handle renames: "old -> new"
    const arrowIdx = filePath.indexOf(" -> ");
    if (arrowIdx >= 0) filePath = filePath.slice(arrowIdx + 4);
    // Unquote simple git quoted paths
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath) entries.push({ status, path: filePath });
  }
  return entries;
}

function parseWorktreeList(stdout) {
  const result = [];
  let current = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) result.push(current);
      current = { path: line.slice("worktree ".length).trim(), head: null, branch: null, detached: false };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim().slice(0, 12);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (current && line.trim() === "detached") {
      current.detached = true;
    }
  }
  if (current) result.push(current);
  return result;
}

function statFingerprint(root, relPath) {
  try {
    const st = statSync(join(root, relPath));
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

async function captureGitBaseline(cwd, includeWorktrees = false) {
  const topRes = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!topRes.ok) return null;
  const repoRoot = topRes.stdout.trim();
  if (!repoRoot) return null;

  const [headRes, statusRes, wtRes] = await Promise.all([
    runGit(repoRoot, ["rev-parse", "--short", "HEAD"]),
    runGit(repoRoot, ["status", "--porcelain=v1", "-uall"]),
    includeWorktrees ? runGit(repoRoot, ["worktree", "list", "--porcelain"]) : Promise.resolve(null),
  ]);

  const filesBefore = new Map();
  if (statusRes.ok) {
    for (const e of parsePorcelainStatus(statusRes.stdout)) {
      filesBefore.set(e.path, {
        status: e.status,
        fp: statFingerprint(repoRoot, e.path),
      });
    }
  }

  const worktreesBefore = new Set();
  if (wtRes?.ok) {
    for (const wt of parseWorktreeList(wtRes.stdout)) {
      worktreesBefore.add(resolve(wt.path));
    }
  }

  return {
    repoRoot,
    headBefore: headRes.ok ? headRes.stdout.trim() : null,
    filesBefore,
    worktreesBefore,
  };
}

async function lookupThreadCwdFromSqlite(threadId) {
  if (!threadId) return null;
  const dbPath = join(CODEX_HOME, "state_5.sqlite");
  if (!existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT cwd FROM threads WHERE id = ?").get(String(threadId));
      return row?.cwd ? resolve(String(row.cwd)) : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function detectJobWorktree(job) {
  if (!job.worktreeRequested) return null;

  let detectedPath = null;
  // 1. Primary (race-free for parallel worktree workers): look up exact thread cwd in state_5.sqlite
  if (job.threadId) {
    const sqliteCwd = await lookupThreadCwdFromSqlite(job.threadId);
    if (sqliteCwd && sqliteCwd !== resolve(job.cwd) && existsSync(sqliteCwd)) {
      detectedPath = sqliteCwd;
    }
  }

  // 2. Fallback: diff `git worktree list --porcelain` against pre-spawn baseline
  if (!detectedPath && job.gitBaseline?.repoRoot) {
    const wtRes = await runGit(job.gitBaseline.repoRoot, ["worktree", "list", "--porcelain"]);
    if (wtRes.ok) {
      const currentList = parseWorktreeList(wtRes.stdout);
      const newlyAdded = currentList.filter(
        (wt) => !job.gitBaseline.worktreesBefore.has(resolve(wt.path))
      );
      if (newlyAdded.length === 1) {
        detectedPath = resolve(newlyAdded[0].path);
      } else if (newlyAdded.length > 1) {
        // Pick the most recently modified worktree dir as best-effort fallback
        newlyAdded.sort((a, b) => {
          try {
            return statSync(b.path).mtimeMs - statSync(a.path).mtimeMs;
          } catch {
            return 0;
          }
        });
        detectedPath = resolve(newlyAdded[0].path);
      }
    }
  }

  if (!detectedPath) return null;

  const [headRes, branchRes] = await Promise.all([
    runGit(detectedPath, ["rev-parse", "--short", "HEAD"]),
    runGit(detectedPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
  ]);
  const branchRaw = branchRes.ok ? branchRes.stdout.trim() : null;
  const detached = branchRaw === "HEAD";

  return {
    path: detectedPath,
    head: headRes.ok ? headRes.stdout.trim() : null,
    branch: detached ? null : branchRaw,
    detached,
  };
}

async function computeGitSummary(job) {
  if (!job.includeGitSummary) return null;
  const targetRoot = job.worktreeInfo?.path || job.gitBaseline?.repoRoot;
  if (!targetRoot || !existsSync(targetRoot)) return null;

  const [headRes, branchRes, statusRes, diffStatRes, stagedStatRes] = await Promise.all([
    runGit(targetRoot, ["rev-parse", "--short", "HEAD"]),
    runGit(targetRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(targetRoot, ["status", "--porcelain=v1", "-uall"]),
    runGit(targetRoot, ["diff", "--stat"]),
    runGit(targetRoot, ["diff", "--cached", "--stat"]),
  ]);

  if (!statusRes.ok) return null;
  const currentEntries = parsePorcelainStatus(statusRes.stdout);
  const isFreshWorktree = Boolean(job.worktreeInfo?.path);
  const filesBefore = job.gitBaseline?.filesBefore || new Map();

  const newlyChanged = [];
  const untracked = [];
  for (const e of currentEntries) {
    if (e.status === "??") untracked.push(e.path);
    if (isFreshWorktree) {
      newlyChanged.push(e.path);
    } else {
      const prev = filesBefore.get(e.path);
      if (!prev || prev.status !== e.status || prev.fp !== statFingerprint(targetRoot, e.path)) {
        newlyChanged.push(e.path);
      }
    }
  }

  const headBefore = job.gitBaseline?.headBefore || null;
  const headAfter = headRes.ok ? headRes.stdout.trim() : null;
  const branchRaw = branchRes.ok ? branchRes.stdout.trim() : null;

  const summary = {
    repo_root: targetRoot,
    branch: branchRaw === "HEAD" ? "DETACHED" : branchRaw,
    head_before: headBefore,
    head_after: headAfter,
    committed: Boolean(headBefore && headAfter && headBefore !== headAfter),
    newly_changed_files: newlyChanged.slice(0, 80),
    ...(newlyChanged.length > 80 ? { newly_changed_total: newlyChanged.length } : {}),
    total_dirty_files: currentEntries.length,
  };

  if (untracked.length > 0) {
    summary.untracked_files = untracked.slice(0, 40);
    if (untracked.length > 40) summary.untracked_total = untracked.length;
  }

  const diffStat = diffStatRes.ok ? diffStatRes.stdout.trim() : "";
  if (diffStat) {
    summary.diff_stat = truncateText(diffStat, 2500);
  }
  const stagedStat = stagedStatRes.ok ? stagedStatRes.stdout.trim() : "";
  if (stagedStat) {
    summary.staged_diff_stat = truncateText(stagedStat, 1500);
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Subagent config flag compilation & role TOML materialization
// ---------------------------------------------------------------------------

function materializeSubagentRoleToml(roleName, spec) {
  const lines = [];
  if (spec.model) lines.push(`model = ${tomlString(spec.model)}`);
  if (spec.reasoning_effort) {
    lines.push(`model_reasoning_effort = ${tomlString(spec.reasoning_effort)}`);
  }
  if (spec.service_tier) lines.push(`service_tier = ${tomlString(spec.service_tier)}`);
  if (spec.sandbox) lines.push(`sandbox_mode = ${tomlString(spec.sandbox)}`);
  if (spec.verbosity) lines.push(`model_verbosity = ${tomlString(spec.verbosity)}`);
  if (spec.web_search) lines.push(`web_search = ${tomlString(spec.web_search)}`);
  if (spec.instructions) {
    lines.push(`developer_instructions = ${tomlString(spec.instructions)}`);
  }
  if (lines.length === 0) return null;

  mkdirSync(ROLES_DIR, { recursive: true });
  const filePath = join(ROLES_DIR, `role-${roleName}-${randomUUID().slice(0, 8)}.toml`);
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

function appendSubagentConfigFlags(args, params, mode) {
  const isExec = mode === "exec";

  // Enable/disable subagents: native --subagents/--no-subagents on `codex exec`,
  // and `-c agents.enabled=true|false` on resume / fork / interactive.
  if (params.subagents === true) {
    if (isExec) {
      args.push("--subagents");
    } else {
      args.push("-c", "agents.enabled=true");
    }
  } else if (params.subagents === false) {
    if (isExec) {
      args.push("--no-subagents");
    } else {
      args.push("-c", "agents.enabled=false");
    }
  }

  if (params.subagent_model) {
    args.push("-c", `agents.default_subagent_model=${tomlString(params.subagent_model)}`);
  }
  if (params.subagent_reasoning_effort) {
    args.push(
      "-c",
      `agents.default_subagent_reasoning_effort=${tomlString(params.subagent_reasoning_effort)}`
    );
  }
  if (typeof params.allow_subagent_model_override === "boolean") {
    args.push(
      "-c",
      `features.multi_agent_v2.expose_spawn_agent_model_overrides=${params.allow_subagent_model_override}`
    );
  }
  if (typeof params.allow_subagent_service_tier_override === "boolean") {
    args.push(
      "-c",
      `features.multi_agent_v2.expose_spawn_agent_service_tier=${params.allow_subagent_service_tier_override}`
    );
  }
  if (params.subagent_max_threads !== undefined && params.subagent_max_threads !== null) {
    const n = Math.max(1, Math.trunc(Number(params.subagent_max_threads)));
    if (Number.isFinite(n)) args.push("-c", `agents.max_threads=${n}`);
  }
  if (params.subagent_max_concurrent !== undefined && params.subagent_max_concurrent !== null) {
    const n = Math.max(1, Math.trunc(Number(params.subagent_max_concurrent)));
    if (Number.isFinite(n)) {
      args.push("-c", `agents.max_concurrent_threads_per_session=${n}`);
    }
  }
  if (params.subagent_max_depth !== undefined && params.subagent_max_depth !== null) {
    const n = Math.max(0, Math.trunc(Number(params.subagent_max_depth)));
    if (Number.isFinite(n)) args.push("-c", `agents.max_depth=${n}`);
  }
  if (
    params.subagent_max_runtime_seconds !== undefined &&
    params.subagent_max_runtime_seconds !== null
  ) {
    const n = Math.max(1, Math.trunc(Number(params.subagent_max_runtime_seconds)));
    if (Number.isFinite(n)) args.push("-c", `agents.job_max_runtime_seconds=${n}`);
  }
  if (params.subagent_instructions && String(params.subagent_instructions).trim()) {
    args.push(
      "-c",
      `features.multi_agent_v2.subagent_developer_instructions=${tomlString(
        params.subagent_instructions
      )}`
    );
  }

  if (params.subagent_roles && typeof params.subagent_roles === "object") {
    for (const [roleName, spec] of Object.entries(params.subagent_roles)) {
      if (!/^[a-zA-Z0-9_-]{1,48}$/.test(roleName)) {
        throw new Error(
          `Invalid subagent role name '${roleName}': use 1-48 alphanumeric, underscore, or hyphen characters.`
        );
      }
      if (!spec || typeof spec !== "object") {
        throw new Error(`subagent_roles.${roleName} must be an object.`);
      }
      if (spec.description) {
        args.push("-c", `agents.${roleName}.description=${tomlString(spec.description)}`);
      }
      if (Array.isArray(spec.nickname_candidates) && spec.nickname_candidates.length > 0) {
        const arr = spec.nickname_candidates.map((n) => tomlString(n)).join(", ");
        args.push("-c", `agents.${roleName}.nickname_candidates=[${arr}]`);
      }
      if (spec.config_file) {
        const resolvedPath = resolve(String(spec.config_file));
        if (!existsSync(resolvedPath)) {
          throw new Error(
            `subagent_roles.${roleName}.config_file does not exist: ${resolvedPath}`
          );
        }
        args.push("-c", `agents.${roleName}.config_file=${tomlString(resolvedPath)}`);
      } else {
        const generatedPath = materializeSubagentRoleToml(roleName, spec);
        if (generatedPath) {
          args.push("-c", `agents.${roleName}.config_file=${tomlString(generatedPath)}`);
        }
      }
    }
  }
}

function extractSubagentConfigSummary(params) {
  if (!params || typeof params !== "object") return null;
  const out = {};
  if (typeof params.subagents === "boolean") out.enabled = params.subagents;
  if (params.subagent_model) out.default_model = String(params.subagent_model);
  if (params.subagent_reasoning_effort) {
    out.default_reasoning_effort = String(params.subagent_reasoning_effort);
  }
  if (typeof params.allow_subagent_model_override === "boolean") {
    out.allow_model_override = params.allow_subagent_model_override;
  }
  if (typeof params.allow_subagent_service_tier_override === "boolean") {
    out.allow_service_tier_override = params.allow_subagent_service_tier_override;
  }
  if (params.subagent_max_threads !== undefined) {
    out.max_threads = Number(params.subagent_max_threads);
  }
  if (params.subagent_max_concurrent !== undefined) {
    out.max_concurrent = Number(params.subagent_max_concurrent);
  }
  if (params.subagent_max_depth !== undefined) {
    out.max_depth = Number(params.subagent_max_depth);
  }
  if (params.subagent_max_runtime_seconds !== undefined) {
    out.max_runtime_seconds = Number(params.subagent_max_runtime_seconds);
  }
  if (params.subagent_roles && typeof params.subagent_roles === "object") {
    const roleNames = Object.keys(params.subagent_roles);
    if (roleNames.length > 0) out.roles = roleNames;
  }
  return Object.keys(out).length > 0 ? out : null;
}

// ---------------------------------------------------------------------------
// CLI flag builders (aligned with codex-cli 0.180+)
// ---------------------------------------------------------------------------

/**
 * Append native options supported by `codex exec`, `codex exec resume`,
 * `codex exec fork`, and `codex exec review`.
 */
function appendExecFlags(args, params, mode) {
  const isExec = mode === "exec";
  const isResume = mode === "resume";
  const isFork = mode === "fork";
  const isReview = mode === "review";

  if (params.model) {
    args.push("-m", String(params.model));
  }
  if (params.reasoning_effort) {
    args.push("--effort", String(params.reasoning_effort));
  }
  if (params.verbosity) {
    args.push("--verbosity", String(params.verbosity));
  }
  if (params.reasoning_summary) {
    args.push("--reasoning-summary", String(params.reasoning_summary));
  }

  // --service-tier is supported natively by exec, fork, review; on resume use -c override
  if (params.service_tier) {
    if (isResume) {
      args.push("-c", `service_tier=${tomlString(params.service_tier)}`);
    } else {
      args.push("--service-tier", String(params.service_tier));
    }
  }

  // --web-search and --approvals-reviewer are supported by exec, resume, fork (not review)
  if (!isReview) {
    if (params.web_search) {
      args.push("--web-search", String(params.web_search));
    }
    if (params.approvals_reviewer) {
      args.push("--approvals-reviewer", String(params.approvals_reviewer));
    }
  }

  // --profile, -s/--sandbox, --approve-for-me, --add-dir are on `codex exec`
  if (isExec) {
    if (params.profile) {
      args.push("-p", String(params.profile));
    }
    if (params.approve_for_me === true) {
      args.push("--approve-for-me");
    }
    if (Array.isArray(params.add_dirs)) {
      for (const dir of params.add_dirs) {
        if (dir) args.push("--add-dir", resolve(String(dir)));
      }
    }
  }

  // Subagent enable/model/effort/override/quota/roles flags (exec, resume, fork)
  if (!isReview) {
    appendSubagentConfigFlags(args, params, mode);
  }

  // --read-memories / --no-read-memories are on exec & review
  if (isExec || isReview) {
    if (params.read_memories === true) {
      args.push("--read-memories");
    } else if (params.read_memories === false) {
      args.push("--no-read-memories");
    }
  }

  // Sandbox / bypass handling:
  // Respect user's ~/.codex/config.toml unless sandbox or bypass_sandbox is explicitly specified!
  if (params.bypass_sandbox === true) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else if (isExec && params.sandbox) {
    args.push("-s", String(params.sandbox));
  }

  // --worktree is supported by exec and fork (not resume or review)
  if (params.worktree === true) {
    if (isResume) {
      throw new Error(
        "`worktree: true` is not supported by `codex exec resume`; use `codex_fork` with `worktree: true` instead."
      );
    }
    if (!isReview) {
      if (params.ephemeral === true) {
        throw new Error("`worktree: true` cannot be combined with `ephemeral: true` in Codex CLI.");
      }
      args.push("--worktree");
    }
  }

  if (params.ephemeral === true) {
    args.push("--ephemeral");
  }

  if (params.skip_git_repo_check !== false) {
    args.push("--skip-git-repo-check");
  }

  if (params.trust === true) {
    args.push("--trust");
  }

  // --output-schema is supported by exec, resume, fork (not review)
  if (params.output_schema && !isReview) {
    args.push("--output-schema", resolve(String(params.output_schema)));
  }

  // -i/--image is supported by exec, resume, fork (not review)
  if (Array.isArray(params.images) && !isReview) {
    for (const img of params.images) {
      if (img) args.push("-i", resolve(String(img)));
    }
  }

  if (Array.isArray(params.enable_features)) {
    for (const f of params.enable_features) {
      if (f) args.push("--enable", String(f));
    }
  }
  if (Array.isArray(params.disable_features)) {
    for (const f of params.disable_features) {
      if (f) args.push("--disable", String(f));
    }
  }

  if (Array.isArray(params.extra_config)) {
    for (const kv of params.extra_config) {
      if (kv && typeof kv === "string") {
        args.push("-c", kv);
      }
    }
  }
}

/**
 * Append flags supported by interactive `codex` TUI root command.
 */
function appendInteractiveFlags(args, params) {
  if (params.model) {
    args.push("-m", String(params.model));
  }
  if (params.profile) {
    args.push("-p", String(params.profile));
  }
  if (params.bypass_sandbox === true) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else if (params.sandbox) {
    args.push("-s", String(params.sandbox));
  }
  if (params.approve_for_me === true) {
    args.push("--approve-for-me");
  }
  if (params.worktree === true) {
    args.push("--worktree");
  }
  if (params.search === true) {
    args.push("--search");
  }
  if (Array.isArray(params.add_dirs)) {
    for (const dir of params.add_dirs) {
      if (dir) args.push("--add-dir", resolve(String(dir)));
    }
  }
  if (Array.isArray(params.images)) {
    for (const img of params.images) {
      if (img) args.push("-i", resolve(String(img)));
    }
  }
  if (params.reasoning_effort) {
    // Interactive root CLI still configures effort via -c or config.toml
    args.push("-c", `model_reasoning_effort="${String(params.reasoning_effort)}"`);
  }
  if (params.service_tier) {
    args.push("-c", `service_tier=${tomlString(params.service_tier)}`);
  }
  appendSubagentConfigFlags(args, params, "interactive");
  if (Array.isArray(params.enable_features)) {
    for (const f of params.enable_features) {
      if (f) args.push("--enable", String(f));
    }
  }
  if (Array.isArray(params.disable_features)) {
    for (const f of params.disable_features) {
      if (f) args.push("--disable", String(f));
    }
  }
  if (Array.isArray(params.extra_config)) {
    for (const kv of params.extra_config) {
      if (kv && typeof kv === "string") {
        args.push("-c", kv);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// JSONL event parsing & job formatting
// ---------------------------------------------------------------------------

function summarizeItem(item) {
  if (!item || typeof item !== "object") return null;
  const type = item.type || "unknown";

  if (type === "agent_message") {
    return {
      type,
      phase: item.phase || null,
      text: truncateText(item.text || "", 2000),
    };
  }
  if (type === "command_execution") {
    return {
      type,
      command: oneLine(item.command || "", 240),
      status: item.status || "",
      exit_code: item.exit_code ?? null,
      output_preview: truncateText(item.aggregated_output || "", 600),
    };
  }
  if (type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    return {
      type,
      status: item.status || "",
      changes: changes.map((c) => ({
        path: c?.path || "",
        kind: c?.kind || "",
      })),
    };
  }
  if (type === "collab_tool_call") {
    const receivers = Array.isArray(item.receiver_thread_ids)
      ? item.receiver_thread_ids
      : item.receiver_thread_id
      ? [item.receiver_thread_id]
      : [];
    return {
      type,
      tool: item.tool || item.name || null,
      status: item.status || null,
      ...(receivers.length > 0 ? { receiver_thread_ids: receivers } : {}),
      ...(item.prompt ? { prompt_preview: oneLine(String(item.prompt), 180) } : {}),
      ...(item.error ? { error: oneLine(String(item.error), 200) } : {}),
    };
  }
  if (type === "tool_call" || type === "mcp_tool_call") {
    return {
      type,
      name: item.name || item.tool || null,
      status: item.status || null,
      error: item.error ? oneLine(String(item.error), 200) : null,
    };
  }
  if (type === "web_search") {
    return {
      type,
      query: oneLine(item.query || "", 180),
      status: item.status || null,
    };
  }
  if (type === "reasoning") {
    return {
      type,
      text: truncateText(item.text || "", 400),
    };
  }
  return {
    type,
    id: item.id || null,
    status: item.status || null,
  };
}

function describeActiveItem(item) {
  if (!item || typeof item !== "object") return null;
  const type = item.type || "unknown";
  if (type === "command_execution") {
    return `running: ${oneLine(item.command || "", 140)}`;
  }
  if (type === "file_change") {
    const paths = Array.isArray(item.changes)
      ? item.changes.map((c) => c?.path).filter(Boolean).slice(0, 4)
      : [];
    return paths.length > 0 ? `editing: ${paths.join(", ")}` : "editing files";
  }
  if (type === "collab_tool_call") {
    const toolName = item.tool || item.name || "subagent";
    const hint = item.prompt ? `: ${oneLine(String(item.prompt), 90)}` : "";
    return `subagent(${toolName})${hint}`;
  }
  if (type === "tool_call" || type === "mcp_tool_call") {
    return `tool: ${item.name || item.tool || type}`;
  }
  if (type === "web_search") {
    return `searching: ${oneLine(item.query || "", 100)}`;
  }
  if (type === "reasoning") {
    return "reasoning";
  }
  return type;
}

function getFullFinalMessage(job) {
  if (job.finalMessage) return job.finalMessage;
  if (job.rawStdout && job.rawStdout.trim()) return job.rawStdout.trim();
  return "";
}

function buildCommandsSummary(commands, maxRecent = 8) {
  const total = commands.length;
  const failed = commands.filter((c) => c.exit_code !== null && c.exit_code !== 0);
  const summary = {
    total,
    failed: failed.length,
  };
  if (maxRecent > 0 && total > 0) {
    summary.recent = commands.slice(-maxRecent).map((c) => ({
      command: c.command,
      exit_code: c.exit_code,
      ...(c.exit_code && c.exit_code !== 0 && c.error_preview
        ? { error_preview: c.error_preview }
        : {}),
    }));
  }
  return summary;
}

function formatLeaseInfo(job, now = Date.now()) {
  const deadlineMs = job.deadlineAtMs;
  const maxDeadlineMs = job.maxDeadlineAtMs;
  const remainingSeconds =
    deadlineMs === undefined || deadlineMs === null
      ? null
      : !Number.isFinite(deadlineMs)
      ? null
      : Math.max(0, Math.round((deadlineMs - now) / 1000));

  return {
    deadline_at:
      deadlineMs && Number.isFinite(deadlineMs) ? new Date(deadlineMs).toISOString() : "unlimited",
    remaining_seconds: remainingSeconds,
    auto_renew: job.autoRenew !== false,
    renew_count: job.renewCount || 0,
    renew_step_seconds: job.renewStepMs ? Math.round(job.renewStepMs / 1000) : DEFAULT_RENEW_STEP_SECONDS,
    max_deadline_at:
      maxDeadlineMs && Number.isFinite(maxDeadlineMs)
        ? new Date(maxDeadlineMs).toISOString()
        : "unlimited",
    idle_timeout_seconds:
      job.idleTimeoutMs !== undefined ? Math.round(job.idleTimeoutMs / 1000) : DEFAULT_IDLE_TIMEOUT_SECONDS,
    ...(job.lastRenewedAt ? { last_renewed_at: job.lastRenewedAt } : {}),
    ...(job.lastRenewReason ? { last_renew_reason: job.lastRenewReason } : {}),
  };
}

function renewJobLease(job, params = {}, reason = "manual") {
  if (!job || job.status !== "running") {
    throw new Error(`Job ${job?.id || ""} is not running (status=${job?.status || "unknown"})`);
  }

  const now = Date.now();
  const startedAtMs = Date.parse(job.startedAt) || now;
  const hasExplicitLeaseField =
    params.extend_seconds !== undefined ||
    params.max_timeout_seconds !== undefined ||
    params.idle_timeout_seconds !== undefined ||
    params.auto_renew !== undefined ||
    params.renew_step_seconds !== undefined;

  // Update auto_renew toggle if provided
  if (typeof params.auto_renew === "boolean") {
    job.autoRenew = params.auto_renew;
  }

  // Update renew step if provided
  if (params.renew_step_seconds !== undefined) {
    job.renewStepMs = clamp(params.renew_step_seconds, 10, 7200, DEFAULT_RENEW_STEP_SECONDS) * 1000;
  }

  // Update idle timeout if provided (0 disables)
  if (params.idle_timeout_seconds !== undefined) {
    const rawIdle = Number(params.idle_timeout_seconds);
    job.idleTimeoutMs =
      rawIdle === 0
        ? 0
        : clamp(rawIdle, 15, MAX_IDLE_TIMEOUT_SECONDS, DEFAULT_IDLE_TIMEOUT_SECONDS) * 1000;
  }

  // Update max ceiling if provided (0 = unlimited)
  if (params.max_timeout_seconds !== undefined) {
    const rawMax = Number(params.max_timeout_seconds);
    job.maxDeadlineAtMs =
      rawMax === 0
        ? Infinity
        : startedAtMs + clamp(rawMax, 10, MAX_CONFIGURABLE_TIMEOUT_SECONDS, DEFAULT_MAX_TIMEOUT_SECONDS) * 1000;
  }

  // Extend deadline (default +1800s if called with no lease tuning fields)
  const extendParam =
    params.extend_seconds !== undefined
      ? Number(params.extend_seconds)
      : hasExplicitLeaseField
      ? undefined
      : DEFAULT_TIMEOUT_SECONDS;

  if (extendParam !== undefined) {
    if (extendParam === 0) {
      job.deadlineAtMs = Infinity;
      job.maxDeadlineAtMs = Infinity;
    } else {
      const addMs = clamp(extendParam, 10, MAX_CONFIGURABLE_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS) * 1000;
      const baseMs = Number.isFinite(job.deadlineAtMs) ? Math.max(now, job.deadlineAtMs) : now;
      job.deadlineAtMs = baseMs + addMs;
      // Manual renewal always raises ceiling if needed so caller's extension is never silently clipped
      if (Number.isFinite(job.maxDeadlineAtMs) && job.deadlineAtMs > job.maxDeadlineAtMs) {
        job.maxDeadlineAtMs = job.deadlineAtMs;
      }
    }
  }

  job.lastActivityAt = now;
  job.renewCount = (job.renewCount || 0) + 1;
  job.lastRenewedAt = nowIso();
  job.lastRenewReason = reason;
  persistJobToDisk(job, false);
  return formatLeaseInfo(job, now);
}

function formatJobSnapshot(job, options = {}) {
  const detail = options.detail || "standard"; // "compact" | "standard" | "full"
  const now = Date.now();
  const startedMs = Date.parse(job.startedAt);
  const finishedMs = job.finishedAt ? Date.parse(job.finishedAt) : now;
  const durationMs = Math.max(0, finishedMs - startedMs);
  const idleSeconds =
    job.status === "running"
      ? Math.max(0, Math.round((now - (job.lastActivityAt || startedMs)) / 1000))
      : 0;

  const filesChanged = Array.isArray(job.filesChanged)
    ? job.filesChanged
    : Array.from(job.filesChanged || []);
  const commands = Array.isArray(job.commands) ? job.commands : [];
  const fullMessage = getFullFinalMessage(job);

  const liveSubagents = job.threadId
    ? querySubagentTree(job.threadId, { recursive: true, maxNodes: 64 })
    : Array.isArray(job.subagents)
    ? job.subagents
    : [];
  const subagentsList =
    liveSubagents.length > 0
      ? liveSubagents
      : Array.isArray(job.subagents)
      ? job.subagents
      : [];
  const subagentSummary = summarizeSubagents(subagentsList);

  // Lean progress snapshot while still running (unless caller explicitly wants detail="full")
  if (job.status === "running" && detail !== "full") {
    const runningSnap = {
      job_id: job.id,
      kind: job.kind,
      status: job.status,
      thread_id: job.threadId,
      cwd: job.cwd,
      model: job.model || null,
      ...(job.reasoningEffort ? { reasoning_effort: job.reasoningEffort } : {}),
      ...(job.serviceTier ? { service_tier: job.serviceTier } : {}),
      ...(job.subagentConfig ? { subagent_config: job.subagentConfig } : {}),
      elapsed_seconds: Math.round(durationMs / 1000),
      idle_seconds: idleSeconds,
      lease: formatLeaseInfo(job, now),
      items_count: job.items.length,
      files_changed_count: filesChanged.length,
      ...(filesChanged.length > 0 ? { files_changed: filesChanged.slice(-20) } : {}),
      commands_summary: buildCommandsSummary(commands, detail === "compact" ? 3 : 5),
      ...(subagentSummary ? { subagent_summary: subagentSummary } : {}),
      ...(subagentsList.length > 0
        ? {
            subagents: subagentsList.slice(0, 12).map((sa) => ({
              session_id: sa.session_id,
              ...(sa.parent_session_id ? { parent_session_id: sa.parent_session_id } : {}),
              ...(sa.depth !== undefined ? { depth: sa.depth } : {}),
              ...(sa.agent_path ? { agent_path: sa.agent_path } : {}),
              ...(sa.agent_role ? { agent_role: sa.agent_role } : {}),
              ...(sa.agent_nickname ? { agent_nickname: sa.agent_nickname } : {}),
              model: sa.model,
              ...(sa.reasoning_effort ? { reasoning_effort: sa.reasoning_effort } : {}),
              ...(sa.tokens_used ? { tokens_used: sa.tokens_used } : {}),
              updated_at: sa.updated_at,
            })),
          }
        : {}),
      ...(job.activeItem ? { active: job.activeItem } : {}),
      ...(job.lastCommentary
        ? { last_commentary: truncateText(job.lastCommentary, 600) }
        : {}),
      ...(job.worktreeInfo ? { worktree: job.worktreeInfo } : {}),
      ...(job.outputPath ? { output_path: job.outputPath } : {}),
      log_file: job.logFile,
    };
    if (job.stderr && job.stderr.trim()) {
      runningSnap.stderr_tail = truncateText(job.stderr.trim(), 500);
    }
    return runningSnap;
  }

  // Finished job (or detail="full")
  const base = {
    job_id: job.id,
    kind: job.kind,
    status: job.status,
    thread_id: job.threadId,
    cwd: job.cwd,
    model: job.model || null,
    ...(job.reasoningEffort ? { reasoning_effort: job.reasoningEffort } : {}),
    ...(job.serviceTier ? { service_tier: job.serviceTier } : {}),
    ...(job.subagentConfig ? { subagent_config: job.subagentConfig } : {}),
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    duration_ms: durationMs,
    duration_seconds: Math.round(durationMs / 1000),
    exit_code: job.exitCode,
  };

  if (job.status === "running") {
    base.idle_seconds = idleSeconds;
    base.lease = formatLeaseInfo(job, now);
    if (job.activeItem) base.active = job.activeItem;
  } else if ((job.renewCount || 0) > 0) {
    base.renew_count = job.renewCount;
  }

  if (detail === "full") {
    const offset = Math.max(0, Number(options.message_offset) || 0);
    const limit = clamp(options.message_limit, 500, 200000, 60000);
    const sliced = fullMessage.slice(offset, offset + limit);
    base.final_message = sliced;
    base.final_message_chars = fullMessage.length;
    if (offset > 0 || offset + limit < fullMessage.length) {
      base.final_message_slice = {
        offset,
        returned_chars: sliced.length,
        has_more: offset + limit < fullMessage.length,
        next_offset: offset + sliced.length,
      };
    }
  } else {
    const maxChars = detail === "compact" ? 4000 : 16000;
    base.final_message = truncateText(fullMessage, maxChars);
    if (fullMessage.length > maxChars) {
      base.final_message_truncated = true;
      base.final_message_chars = fullMessage.length;
    }
  }

  // If timed out / failed / cancelled with no final answer, surface last commentary
  if (!base.final_message && job.lastCommentary) {
    base.last_commentary = truncateText(job.lastCommentary, 2000);
  }

  if (filesChanged.length > 0) {
    base.files_changed = detail === "full" ? filesChanged : filesChanged.slice(0, 50);
    if (detail !== "full" && filesChanged.length > 50) {
      base.files_changed_total = filesChanged.length;
    }
  }

  base.items_count = job.items.length;
  base.commands_summary = buildCommandsSummary(
    commands,
    detail === "compact" ? 3 : detail === "full" ? 30 : 8
  );

  if (job.usage) {
    base.usage = job.usage;
  }

  if (subagentSummary) {
    base.subagent_summary = subagentSummary;
    const limitSa = detail === "full" ? subagentsList.length : detail === "compact" ? 10 : 30;
    base.subagents = subagentsList.slice(0, limitSa).map((sa) => ({
      session_id: sa.session_id,
      ...(sa.parent_session_id ? { parent_session_id: sa.parent_session_id } : {}),
      ...(sa.depth !== undefined ? { depth: sa.depth } : {}),
      ...(sa.agent_path ? { agent_path: sa.agent_path } : {}),
      ...(sa.agent_role ? { agent_role: sa.agent_role } : {}),
      ...(sa.agent_nickname ? { agent_nickname: sa.agent_nickname } : {}),
      model: sa.model,
      ...(sa.reasoning_effort ? { reasoning_effort: sa.reasoning_effort } : {}),
      ...(sa.tokens_used ? { tokens_used: sa.tokens_used } : {}),
      updated_at: sa.updated_at,
    }));
  } else if (Array.isArray(job.subagentCalls) && job.subagentCalls.length > 0) {
    base.subagent_calls_count = job.subagentCalls.length;
  }

  if (detail === "full") {
    const itemsLimit = clamp(options.items_limit, 1, 200, 30);
    base.events_count = job.eventsCount;
    base.recent_items = job.items.slice(-itemsLimit);
    if (Array.isArray(job.subagentCalls) && job.subagentCalls.length > 0) {
      base.subagent_calls = job.subagentCalls.slice(-30);
    }
  }

  if (job.stderr && job.stderr.trim()) {
    base.stderr_tail = truncateText(
      job.stderr.trim(),
      detail === "full" ? 4000 : detail === "compact" ? 500 : 1500
    );
  }

  if (job.error) {
    base.error = job.error;
  }

  if (job.worktreeInfo) {
    base.worktree = job.worktreeInfo;
  }
  if (job.gitSummary) {
    base.git_summary = job.gitSummary;
  }
  if (job.outputPath) {
    base.output_path = job.outputPath;
    if (job.outputPathBytes !== null && job.outputPathBytes !== undefined) {
      base.output_path_bytes = job.outputPathBytes;
    }
  }
  if (job.outputFile && fullMessage.length > 0) {
    base.output_file = job.outputFile;
  }
  base.log_file = job.logFile;

  return base;
}

function persistJobToDisk(job, writeOutputFile = false) {
  try {
    const fullMessage = getFullFinalMessage(job);
    if (writeOutputFile && fullMessage.length > 0) {
      writeFileSync(job.outputFile, fullMessage, "utf8");
    }

    const record = {
      schema_version: 2,
      id: job.id,
      kind: job.kind,
      status: job.status,
      pid: job.child?.pid || job.pid || null,
      threadId: job.threadId,
      cwd: job.cwd,
      model: job.model,
      reasoningEffort: job.reasoningEffort || null,
      serviceTier: job.serviceTier || null,
      subagentConfig: job.subagentConfig || null,
      subagents: Array.isArray(job.subagents) ? job.subagents.slice(0, 64) : [],
      subagentCalls: Array.isArray(job.subagentCalls) ? job.subagentCalls.slice(-100) : [],
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      lastActivityAt: job.lastActivityAt,
      exitCode: job.exitCode,
      finalMessage: fullMessage,
      lastCommentary: job.lastCommentary,
      usage: job.usage,
      items: job.items.slice(-200),
      commands: job.commands.slice(-200),
      filesChanged: Array.from(job.filesChanged),
      eventsCount: job.eventsCount,
      stderr: truncateText(job.stderr.trim(), 8000),
      error: job.error,
      activeItem: job.activeItem,
      renewCount: job.renewCount || 0,
      lastRenewedAt: job.lastRenewedAt || null,
      lastRenewReason: job.lastRenewReason || null,
      worktreeInfo: job.worktreeInfo || null,
      gitSummary: job.gitSummary || null,
      outputPath: job.outputPath || null,
      outputPathBytes: job.outputPathBytes ?? null,
      outputFile: job.outputFile,
      logFile: job.logFile,
    };
    writeFileSync(job.logFile, JSON.stringify(record, null, 2), "utf8");
  } catch {
    // ignore log write failures
  }
}

function normalizeLoadedDiskJob(raw, filePath) {
  // Support both v2 persisted format and legacy v1 format
  const isV2 = raw.schema_version === 2;
  const id = raw.id || raw.job_id;
  if (!id) return null;

  let status = raw.status || "unknown";
  let error = raw.error || null;
  if (status === "running") {
    if (!raw.pid || !isPidAlive(raw.pid)) {
      status = "orphaned";
      error =
        error ||
        "Previous MCP server process exited while job was running. Resume using thread_id if available.";
    }
  }

  const outputFile = raw.outputFile || join(LOG_DIR, `${id}.md`);
  let finalMessage = isV2 ? raw.finalMessage || "" : raw.final_message || "";
  if (!finalMessage && existsSync(outputFile)) {
    try {
      finalMessage = readFileSync(outputFile, "utf8");
    } catch {
      // ignore
    }
  }

  return {
    id,
    kind: raw.kind || "exec",
    status,
    pid: raw.pid || null,
    threadId: isV2 ? raw.threadId || null : raw.thread_id || null,
    cwd: raw.cwd || "",
    model: raw.model || null,
    reasoningEffort: raw.reasoningEffort || null,
    serviceTier: raw.serviceTier || null,
    subagentConfig: raw.subagentConfig || null,
    subagents: Array.isArray(raw.subagents) ? raw.subagents : [],
    subagentCalls: Array.isArray(raw.subagentCalls) ? raw.subagentCalls : [],
    startedAt: isV2 ? raw.startedAt : raw.started_at,
    finishedAt: isV2 ? raw.finishedAt : raw.finished_at,
    lastActivityAt: raw.lastActivityAt || Date.parse(isV2 ? raw.finishedAt || raw.startedAt : raw.finished_at || raw.started_at) || Date.now(),
    exitCode: isV2 ? raw.exitCode ?? null : raw.exit_code ?? null,
    finalMessage,
    lastCommentary: raw.lastCommentary || "",
    usage: raw.usage || null,
    items: Array.isArray(raw.items) ? raw.items : Array.isArray(raw.recent_items) ? raw.recent_items : [],
    commands: Array.isArray(raw.commands) ? raw.commands : [],
    filesChanged: new Set(Array.isArray(raw.filesChanged) ? raw.filesChanged : []),
    eventsCount: isV2 ? raw.eventsCount || 0 : raw.events_count || 0,
    rawStdout: "",
    stderr: isV2 ? raw.stderr || "" : raw.stderr_tail || "",
    error,
    activeItem: null,
    renewCount: raw.renewCount || 0,
    lastRenewedAt: raw.lastRenewedAt || null,
    lastRenewReason: raw.lastRenewReason || null,
    worktreeInfo: raw.worktreeInfo || null,
    gitSummary: raw.gitSummary || null,
    outputPath: raw.outputPath || null,
    outputPathBytes: raw.outputPathBytes ?? null,
    outputFile,
    logFile: raw.logFile || raw.log_file || filePath,
    fromDisk: true,
  };
}

function getJobById(jobId) {
  const id = String(jobId || "").trim();
  if (!id) return null;
  if (jobs.has(id)) return jobs.get(id);

  // Fallback to persisted disk log across MCP restarts
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId || safeId !== id) return null;
  const filePath = join(LOG_DIR, `${safeId}.json`);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return normalizeLoadedDiskJob(raw, filePath);
  } catch {
    return null;
  }
}

function listRecentDiskJobs(limit = 20) {
  if (!existsSync(LOG_DIR)) return [];
  try {
    const entries = readdirSync(LOG_DIR)
      .filter((f) => f.startsWith("job_") && f.endsWith(".json"))
      .map((f) => {
        const full = join(LOG_DIR, f);
        try {
          return { full, mtime: statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);

    const out = [];
    for (const entry of entries) {
      try {
        const raw = JSON.parse(readFileSync(entry.full, "utf8"));
        const norm = normalizeLoadedDiskJob(raw, entry.full);
        if (norm) out.push(norm);
      } catch {
        // skip corrupted json
      }
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Progress notifications (MCP notifications/progress)
// ---------------------------------------------------------------------------

function createProgressReporter(progressToken) {
  if (progressToken === null || progressToken === undefined) {
    return () => {};
  }
  let lastSentAt = 0;
  let seq = 0;
  return (message, force = false) => {
    const now = Date.now();
    if (!force && now - lastSentAt < 2000) return;
    lastSentAt = now;
    seq += 1;
    sendMessage({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress: seq,
        message: oneLine(message, 200),
      },
    });
  };
}

// ---------------------------------------------------------------------------
// Core job spawner
// ---------------------------------------------------------------------------

function killChildProcess(child) {
  if (!child) return;
  try {
    child.kill("SIGTERM");
    setTimeout(() => {
      try {
        if (!child.killed) child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 3000).unref();
  } catch {
    // ignore
  }
}

function processJsonlEvent(job, ev, onProgress) {
  job.eventsCount += 1;
  job.lastActivityAt = Date.now();

  if (ev.type === "thread.started" && ev.thread_id) {
    job.threadId = ev.thread_id;
    persistJobToDisk(job, false);
    onProgress?.(`started thread ${ev.thread_id}`, true);
    if (job.worktreeRequested && !job.worktreeInfo) {
      detectJobWorktree(job)
        .then((wt) => {
          if (wt) {
            job.worktreeInfo = wt;
            persistJobToDisk(job, false);
          }
        })
        .catch(() => {});
    }
    return;
  }

  if (ev.type === "item.started" && ev.item) {
    job.activeItemType = ev.item.type || null;
    job.activeItem = describeActiveItem(ev.item);
    if (job.activeItem) {
      onProgress?.(`step ${job.items.length + 1}: ${job.activeItem}`);
    }
    return;
  }

  if (ev.type === "item.completed" && ev.item) {
    job.activeItem = null;
    job.activeItemType = null;
    const item = ev.item;
    const summary = summarizeItem(item);
    if (summary) job.items.push(summary);

    if (item.type === "agent_message" && typeof item.text === "string") {
      if (item.phase === "commentary") {
        job.lastCommentary = item.text;
        onProgress?.(`commentary: ${oneLine(item.text, 120)}`);
      } else {
        job.finalMessage = item.text;
        job.lastCommentary = item.text;
      }
    } else if (item.type === "command_execution") {
      const cmdRecord = {
        command: oneLine(item.command || "", 180),
        status: item.status || "",
        exit_code: item.exit_code ?? null,
        error_preview:
          item.exit_code && item.exit_code !== 0
            ? truncateText((item.aggregated_output || "").trim(), 400)
            : "",
      };
      job.commands.push(cmdRecord);
      onProgress?.(
        `cmd exit=${cmdRecord.exit_code ?? "?"}: ${oneLine(cmdRecord.command, 100)}`
      );
    } else if (item.type === "file_change" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch?.path) job.filesChanged.add(String(ch.path));
      }
      onProgress?.(`changed ${job.filesChanged.size} file(s)`);
    } else if (item.type === "collab_tool_call") {
      const rec = {
        tool: item.tool || item.name || "collab",
        status: item.status || null,
        ...(Array.isArray(item.receiver_thread_ids)
          ? { receiver_thread_ids: item.receiver_thread_ids }
          : item.receiver_thread_id
          ? { receiver_thread_ids: [item.receiver_thread_id] }
          : {}),
        ...(item.prompt ? { prompt_preview: oneLine(String(item.prompt), 160) } : {}),
        timestamp: nowIso(),
      };
      job.subagentCalls.push(rec);
      onProgress?.(`subagent ${rec.tool}: ${rec.status || "done"}`);
    }

    if (job.items.length % 10 === 0) {
      persistJobToDisk(job, false);
    }
    return;
  }

  if (ev.type === "turn.completed" && ev.usage) {
    job.usage = ev.usage;
    return;
  }

  if (ev.type === "error" || ev.type === "turn.failed") {
    job.error = ev.message || ev.error?.message || JSON.stringify(ev);
  }
}

function startCodexJob({
  kind,
  args,
  cwd,
  model = null,
  reasoningEffort = null,
  serviceTier = null,
  subagentConfig = null,
  parseJsonl = true,
  timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
  maxTimeoutSeconds = DEFAULT_MAX_TIMEOUT_SECONDS,
  renewStepSeconds = DEFAULT_RENEW_STEP_SECONDS,
  autoRenew = true,
  idleTimeoutSeconds = DEFAULT_IDLE_TIMEOUT_SECONDS,
  outputPath = null,
  worktreeRequested = false,
  includeGitSummary = false,
  gitBaseline = null,
  stdinText = null,
  onProgress = null,
}) {
  const id = `job_${randomUUID().slice(0, 8)}`;
  const logFile = join(LOG_DIR, `${id}.json`);
  const outputFile = join(LOG_DIR, `${id}.md`);
  const resolvedOutputPath = outputPath ? resolve(cwd, String(outputPath)) : null;
  const cfgDefaults = readCodexConfigDefaults();
  const effectiveModel = model || cfgDefaults?.model || null;
  const effectiveEffort = reasoningEffort || cfgDefaults?.model_reasoning_effort || null;
  const effectiveServiceTier = serviceTier || cfgDefaults?.service_tier || null;

  const rawInitial =
    timeoutSeconds === undefined || timeoutSeconds === null
      ? DEFAULT_TIMEOUT_SECONDS
      : Number(timeoutSeconds);
  const initialLeaseMs =
    rawInitial === 0
      ? Infinity
      : clamp(rawInitial, 5, MAX_CONFIGURABLE_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS) * 1000;

  const rawMax =
    maxTimeoutSeconds === undefined || maxTimeoutSeconds === null
      ? DEFAULT_MAX_TIMEOUT_SECONDS
      : Number(maxTimeoutSeconds);
  const maxTotalMs =
    rawMax === 0 || !Number.isFinite(initialLeaseMs)
      ? Infinity
      : Math.max(
          initialLeaseMs,
          clamp(rawMax, 10, MAX_CONFIGURABLE_TIMEOUT_SECONDS, DEFAULT_MAX_TIMEOUT_SECONDS) * 1000
        );

  const rawRenewStep =
    renewStepSeconds === undefined || renewStepSeconds === null
      ? Number.isFinite(initialLeaseMs)
        ? Math.min(Math.round(initialLeaseMs / 1000), DEFAULT_RENEW_STEP_SECONDS)
        : DEFAULT_RENEW_STEP_SECONDS
      : Number(renewStepSeconds);
  const renewStepMs = clamp(rawRenewStep, 5, 7200, DEFAULT_RENEW_STEP_SECONDS) * 1000;

  const rawIdle =
    idleTimeoutSeconds === undefined || idleTimeoutSeconds === null
      ? DEFAULT_IDLE_TIMEOUT_SECONDS
      : Number(idleTimeoutSeconds);
  const idleTimeoutMs =
    rawIdle === 0
      ? 0
      : clamp(rawIdle, 15, MAX_IDLE_TIMEOUT_SECONDS, DEFAULT_IDLE_TIMEOUT_SECONDS) * 1000;

  let resolveDone;
  const donePromise = new Promise((res) => {
    resolveDone = res;
  });

  const startedAtMs = Date.now();
  const job = {
    id,
    kind,
    args,
    cwd,
    model: effectiveModel,
    reasoningEffort: effectiveEffort,
    serviceTier: effectiveServiceTier,
    subagentConfig: subagentConfig || null,
    subagents: [],
    subagentCalls: [],
    status: "running",
    threadId: null,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: null,
    lastActivityAt: startedAtMs,
    deadlineAtMs: Number.isFinite(initialLeaseMs) ? startedAtMs + initialLeaseMs : Infinity,
    maxDeadlineAtMs: Number.isFinite(maxTotalMs) ? startedAtMs + maxTotalMs : Infinity,
    autoRenew: autoRenew !== false,
    renewStepMs,
    idleTimeoutMs,
    renewCount: 0,
    lastRenewedAt: null,
    lastRenewReason: null,
    exitCode: null,
    finalMessage: "",
    lastCommentary: "",
    usage: null,
    items: [],
    commands: [],
    filesChanged: new Set(),
    activeItem: null,
    activeItemType: null,
    eventsCount: 0,
    rawStdout: "",
    stderr: "",
    error: null,
    worktreeRequested: Boolean(worktreeRequested),
    worktreeInfo: null,
    includeGitSummary: Boolean(includeGitSummary),
    gitBaseline: gitBaseline || null,
    gitSummary: null,
    outputPath: resolvedOutputPath,
    outputPathBytes: null,
    outputFile,
    logFile,
    child: null,
    watchdogInterval: null,
    donePromise,
  };

  jobs.set(id, job);

  // Add `-o outputFile` right after `--json` (strictly in [OPTIONS] before positional args)
  const finalArgs = [...args];
  const jsonIdx = finalArgs.indexOf("--json");
  const supportsOutputFile =
    kind === "exec" || kind === "resume" || kind === "fork" || kind === "review";
  if (
    supportsOutputFile &&
    jsonIdx >= 0 &&
    !finalArgs.includes("-o") &&
    !finalArgs.includes("--output-last-message")
  ) {
    finalArgs.splice(jsonIdx + 1, 0, "-o", outputFile);
  }

  const child = spawn(CODEX_BIN, finalArgs, {
    cwd,
    env: { ...process.env, NO_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  job.child = child;
  persistJobToDisk(job, false);

  if (stdinText !== null && stdinText !== undefined) {
    child.stdin.write(String(stdinText));
  }
  child.stdin.end();

  let stdoutBuffer = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    job.lastActivityAt = Date.now();
    if (!parseJsonl) {
      job.rawStdout += chunk;
      return;
    }

    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const ev = JSON.parse(trimmed);
        processJsonlEvent(job, ev, onProgress);
      } catch {
        job.rawStdout += `${line}\n`;
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    job.lastActivityAt = Date.now();
    job.stderr += chunk;
    if (job.stderr.length > 32000) {
      job.stderr = job.stderr.slice(-16000);
    }
  });

  // Single deterministic watchdog: handles idle timeout + automatic sliding lease renewal + hard ceiling
  job.watchdogInterval = setInterval(() => {
    if (job.status !== "running") return;
    const now = Date.now();
    const idleMs = now - job.lastActivityAt;
    const elapsedS = Math.round((now - startedAtMs) / 1000);

    // Give 2x idle grace while Codex is actively waiting on a shell command, tool call, or subagent
    const effectiveIdleMs =
      job.idleTimeoutMs > 0
        ? EXTENDED_IDLE_ITEM_TYPES.has(job.activeItemType)
          ? job.idleTimeoutMs * 2
          : job.idleTimeoutMs
        : 0;

    if (effectiveIdleMs > 0 && idleMs >= effectiveIdleMs) {
      job.status = "timed_out";
      const resumeHint = job.threadId
        ? ` Resume with codex_resume(session_id="${job.threadId}").`
        : "";
      job.error = `Idle timeout: no output/events for ${Math.round(idleMs / 1000)}s (elapsed ${elapsedS}s).${resumeHint}`;
      killChildProcess(child);
      return;
    }

    if (Number.isFinite(job.deadlineAtMs)) {
      const leadMs = Math.min(30_000, Math.max(2_000, Math.floor(job.renewStepMs / 3)));
      const approaching = now >= job.deadlineAtMs - leadMs;
      if (approaching) {
        const isActive = effectiveIdleMs === 0 || idleMs < effectiveIdleMs;
        const canExtend =
          job.autoRenew &&
          isActive &&
          (!Number.isFinite(job.maxDeadlineAtMs) || job.deadlineAtMs < job.maxDeadlineAtMs);

        if (canExtend) {
          const baseMs = Math.max(now, job.deadlineAtMs);
          const nextDeadline = Number.isFinite(job.maxDeadlineAtMs)
            ? Math.min(baseMs + job.renewStepMs, job.maxDeadlineAtMs)
            : baseMs + job.renewStepMs;
          job.deadlineAtMs = nextDeadline;
          job.renewCount += 1;
          job.lastRenewedAt = nowIso();
          job.lastRenewReason = "auto_activity";
          persistJobToDisk(job, false);
          onProgress?.(
            `auto-renewed lease #${job.renewCount} (+${Math.round(job.renewStepMs / 1000)}s, remaining ${Math.round((nextDeadline - now) / 1000)}s)`,
            true
          );
          return;
        }

        if (now >= job.deadlineAtMs) {
          job.status = "timed_out";
          const resumeHint = job.threadId
            ? ` Resume with codex_resume(session_id="${job.threadId}").`
            : "";
          job.error = `Lease expired after ${elapsedS}s (renewals: ${job.renewCount}). Pass max_timeout_seconds: 0 or call codex_job_renew for longer jobs.${resumeHint}`;
          killChildProcess(child);
        }
      }
    }
  }, 2000);
  job.watchdogInterval.unref();

  const cleanupTimers = () => {
    if (job.watchdogInterval) clearInterval(job.watchdogInterval);
    job.watchdogInterval = null;
  };

  child.on("error", (err) => {
    cleanupTimers();
    job.status = "failed";
    job.error = err.message;
    job.finishedAt = nowIso();
    job.activeItem = null;
    job.activeItemType = null;
    persistJobToDisk(job, true);
    resolveDone(job);
  });

  child.on("close", async (code, signal) => {
    cleanupTimers();
    if (parseJsonl && stdoutBuffer.trim()) {
      try {
        const ev = JSON.parse(stdoutBuffer.trim());
        processJsonlEvent(job, ev, null);
      } catch {
        job.rawStdout += stdoutBuffer;
      }
    }

    // If `-o outputFile` captured a fuller final message, prefer it when finalMessage is empty
    if (!job.finalMessage && existsSync(outputFile)) {
      try {
        const diskMsg = readFileSync(outputFile, "utf8").trim();
        if (diskMsg) job.finalMessage = diskMsg;
      } catch {
        // ignore
      }
    }

    job.exitCode = code;
    job.finishedAt = nowIso();
    job.activeItem = null;
    job.activeItemType = null;
    if (job.status === "running") {
      if (code === 0) {
        job.status = "completed";
      } else if (signal) {
        job.status = "cancelled";
        job.error = job.error || `Terminated by signal ${signal}`;
      } else {
        job.status = "failed";
        job.error = job.error || `Exited with code ${code}`;
      }
    }

    // Write full output directly to caller-specified output_path (e.g. audit reports)
    const fullMsg = getFullFinalMessage(job);
    if (job.outputPath && fullMsg.length > 0) {
      try {
        mkdirSync(dirname(job.outputPath), { recursive: true });
        writeFileSync(job.outputPath, fullMsg, "utf8");
        job.outputPathBytes = Buffer.byteLength(fullMsg, "utf8");
      } catch (writeErr) {
        job.stderr += `\n[codex-controller] Failed to write output_path '${job.outputPath}': ${writeErr.message}`;
      }
    }

    // Detect worktree path/branch, subagent tree, and compute before/after git diff summary
    try {
      if (job.threadId) {
        job.subagents = querySubagentTree(job.threadId, { recursive: true, maxNodes: 64 });
      }
      if (job.worktreeRequested) {
        const wt = await detectJobWorktree(job);
        if (wt) job.worktreeInfo = wt;
      }
      if (job.includeGitSummary) {
        job.gitSummary = await computeGitSummary(job);
      }
    } catch {
      // non-fatal post-run diagnostics
    }

    persistJobToDisk(job, true);
    onProgress?.(`finished (${job.status})`, true);
    resolveDone(job);
  });

  return job;
}

// ---------------------------------------------------------------------------
// Interactive tmux session helpers
// ---------------------------------------------------------------------------

function normalizeTmuxName(name) {
  const safe = (name || `${TMUX_PREFIX}${randomUUID().slice(0, 6)}`)
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .slice(0, 48);
  return safe.startsWith(TMUX_PREFIX) ? safe : `${TMUX_PREFIX}${safe}`;
}

async function runTmux(args) {
  try {
    const { stdout, stderr } = await execFileAsync(TMUX_BIN, args, {
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    return {
      ok: false,
      stdout: err.stdout || "",
      stderr: err.stderr || err.message,
      code: err.code,
    };
  }
}

async function captureTmuxPane(sessionName, lines = 120, shouldStripAnsi = true) {
  const clamped = clamp(lines, 20, 2000, 120);
  const res = await runTmux([
    "capture-pane",
    "-t",
    sessionName,
    "-p",
    "-S",
    `-${clamped}`,
  ]);
  if (!res.ok) {
    throw new Error(`Failed to read tmux session '${sessionName}': ${res.stderr.trim()}`);
  }
  return cleanTerminalOutput(res.stdout, shouldStripAnsi);
}

/**
 * Wait until the tmux pane output changes (optional) and stabilizes for `stableMs`,
 * up to `maxWaitMs`. Avoids returning half-rendered frames or wasting time on fixed sleeps.
 */
async function waitForPaneSettle(
  sessionName,
  {
    beforeScreen = null,
    maxWaitMs = 3500,
    stableMs = 700,
    captureLines = 120,
    shouldStripAnsi = true,
    signal = null,
  }
) {
  const deadline = Date.now() + maxWaitMs;
  let lastScreen = beforeScreen ?? "";
  let changed = beforeScreen === null;
  let stableSince = Date.now();

  while (Date.now() < deadline && !signal?.aborted) {
    await sleep(250, signal);
    let current;
    try {
      current = await captureTmuxPane(sessionName, captureLines, shouldStripAnsi);
    } catch {
      continue;
    }
    if (current !== lastScreen) {
      changed = true;
      lastScreen = current;
      stableSince = Date.now();
    } else if (changed && Date.now() - stableSince >= stableMs) {
      return current;
    }
  }

  try {
    return await captureTmuxPane(sessionName, captureLines, shouldStripAnsi);
  } catch {
    return lastScreen;
  }
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function handleCodexRun(params, ctx) {
  const prompt = String(params.prompt || "").trim();
  if (!prompt) throw new Error("`prompt` is required");

  const cwd = resolveCwd(params.cwd);
  const args = ["exec", "--json", "-C", cwd];
  appendExecFlags(args, params, "exec");
  args.push("-");

  const includeGitSummary =
    params.include_git_summary !== undefined
      ? Boolean(params.include_git_summary)
      : params.sandbox !== "read-only";
  const worktreeRequested = params.worktree === true;
  const gitBaseline =
    includeGitSummary || worktreeRequested
      ? await captureGitBaseline(cwd, worktreeRequested)
      : null;

  const onProgress = params.background === true ? null : createProgressReporter(ctx.progressToken);
  const job = startCodexJob({
    kind: "exec",
    args,
    cwd,
    model: params.model || null,
    reasoningEffort: params.reasoning_effort || null,
    serviceTier: params.service_tier || null,
    subagentConfig: extractSubagentConfigSummary(params),
    parseJsonl: true,
    timeoutSeconds: params.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
    maxTimeoutSeconds: params.max_timeout_seconds ?? DEFAULT_MAX_TIMEOUT_SECONDS,
    renewStepSeconds: params.renew_step_seconds,
    autoRenew: params.auto_renew !== false,
    idleTimeoutSeconds: params.idle_timeout_seconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
    outputPath: params.output_path || null,
    worktreeRequested,
    includeGitSummary,
    gitBaseline,
    stdinText: prompt,
    onProgress,
  });

  if (params.background === true) {
    // Wait briefly (up to 150ms) in case thread_id arrives almost immediately, without slowing fan-out
    await Promise.race([job.donePromise, sleep(150, ctx.signal)]);
    return {
      started: true,
      job_id: job.id,
      status: job.status,
      thread_id: job.threadId,
      cwd,
      lease: formatLeaseInfo(job),
      log_file: job.logFile,
      message: `Codex job ${job.id} started in background. Use codex_job_wait, codex_job_status, or codex_job_renew to manage.`,
    };
  }

  await Promise.race([job.donePromise, waitAbort(ctx.signal)]);
  return formatJobSnapshot(job, { detail: params.detail || "standard" });
}

async function handleCodexResume(params, ctx) {
  const prompt = String(params.prompt || "").trim();
  if (!prompt) throw new Error("`prompt` is required");

  const cwd = resolveCwd(params.cwd);
  const args = ["exec", "resume", "--json"];
  appendExecFlags(args, params, "resume");

  if (params.session_id) {
    args.push(String(params.session_id), "-");
  } else {
    args.push("--last", "-");
  }

  const includeGitSummary =
    params.include_git_summary !== undefined ? Boolean(params.include_git_summary) : true;
  // If resuming a session whose thread lives in a worktree (or different dir), scope git_summary there
  let gitBaselineCwd = cwd;
  if (includeGitSummary && params.session_id) {
    const threadCwd = await lookupThreadCwdFromSqlite(params.session_id);
    if (threadCwd && existsSync(threadCwd)) {
      gitBaselineCwd = threadCwd;
    }
  }
  const gitBaseline = includeGitSummary ? await captureGitBaseline(gitBaselineCwd, false) : null;

  const onProgress = params.background === true ? null : createProgressReporter(ctx.progressToken);
  const job = startCodexJob({
    kind: "resume",
    args,
    cwd,
    model: params.model || null,
    reasoningEffort: params.reasoning_effort || null,
    serviceTier: params.service_tier || null,
    subagentConfig: extractSubagentConfigSummary(params),
    parseJsonl: true,
    timeoutSeconds: params.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
    maxTimeoutSeconds: params.max_timeout_seconds ?? DEFAULT_MAX_TIMEOUT_SECONDS,
    renewStepSeconds: params.renew_step_seconds,
    autoRenew: params.auto_renew !== false,
    idleTimeoutSeconds: params.idle_timeout_seconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
    outputPath: params.output_path || null,
    worktreeRequested: false,
    includeGitSummary,
    gitBaseline,
    stdinText: prompt,
    onProgress,
  });

  if (params.background === true) {
    await Promise.race([job.donePromise, sleep(150, ctx.signal)]);
    return {
      started: true,
      job_id: job.id,
      status: job.status,
      session_id: params.session_id || "last",
      cwd,
      lease: formatLeaseInfo(job),
      log_file: job.logFile,
      message: `Codex resume job ${job.id} started in background.`,
    };
  }

  await Promise.race([job.donePromise, waitAbort(ctx.signal)]);
  return formatJobSnapshot(job, { detail: params.detail || "standard" });
}

async function handleCodexFork(params, ctx) {
  const sessionId = String(params.session_id || "").trim();
  const prompt = String(params.prompt || "").trim();
  if (!sessionId) throw new Error("`session_id` is required");
  if (!prompt) throw new Error("`prompt` is required");

  const cwd = resolveCwd(params.cwd);
  const args = ["exec", "fork", "--json"];
  appendExecFlags(args, params, "fork");
  args.push(sessionId, "-");

  const includeGitSummary =
    params.include_git_summary !== undefined ? Boolean(params.include_git_summary) : true;
  const worktreeRequested = params.worktree === true;
  const gitBaseline =
    includeGitSummary || worktreeRequested
      ? await captureGitBaseline(cwd, worktreeRequested)
      : null;

  const onProgress = params.background === true ? null : createProgressReporter(ctx.progressToken);
  const job = startCodexJob({
    kind: "fork",
    args,
    cwd,
    model: params.model || null,
    reasoningEffort: params.reasoning_effort || null,
    serviceTier: params.service_tier || null,
    subagentConfig: extractSubagentConfigSummary(params),
    parseJsonl: true,
    timeoutSeconds: params.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
    maxTimeoutSeconds: params.max_timeout_seconds ?? DEFAULT_MAX_TIMEOUT_SECONDS,
    renewStepSeconds: params.renew_step_seconds,
    autoRenew: params.auto_renew !== false,
    idleTimeoutSeconds: params.idle_timeout_seconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
    outputPath: params.output_path || null,
    worktreeRequested,
    includeGitSummary,
    gitBaseline,
    stdinText: prompt,
    onProgress,
  });

  if (params.background === true) {
    await Promise.race([job.donePromise, sleep(150, ctx.signal)]);
    return {
      started: true,
      job_id: job.id,
      status: job.status,
      forked_from: sessionId,
      cwd,
      lease: formatLeaseInfo(job),
      log_file: job.logFile,
      message: `Codex fork job ${job.id} started in background.`,
    };
  }

  await Promise.race([job.donePromise, waitAbort(ctx.signal)]);
  return formatJobSnapshot(job, { detail: params.detail || "standard" });
}

async function handleCodexReview(params, ctx) {
  const cwd = resolveCwd(params.cwd);
  const mode = params.mode || (params.prompt ? "custom" : "uncommitted");
  const customPrompt = params.prompt ? String(params.prompt).trim() : "";

  const args = ["exec", "review", "--json"];
  appendExecFlags(args, params, "review");

  let stdinText = null;

  if (mode === "custom" || customPrompt) {
    // In codex-cli 0.180+, [PROMPT] conflicts with --uncommitted / --base / --commit.
    // Combine explicit scope + custom instructions into stdin prompt cleanly.
    let scopeHeader = "";
    if (mode === "uncommitted") {
      scopeHeader =
        "Review all uncommitted working-tree changes (staged, unstaged, and untracked files) in this repository.";
    } else if (mode === "base") {
      if (!params.base) throw new Error("`base` branch is required when mode='base'");
      scopeHeader = `Review all changes in this repository compared against base branch \`${String(params.base)}\` (git diff ${String(params.base)}...HEAD and uncommitted work if relevant).`;
    } else if (mode === "commit") {
      if (!params.commit) throw new Error("`commit` SHA is required when mode='commit'");
      scopeHeader = `Review the changes introduced by commit \`${String(params.commit)}\`${params.title ? ` (${String(params.title)})` : ""}.`;
    } else if (mode !== "custom") {
      throw new Error(`Invalid review mode: ${mode}. Use uncommitted, base, commit, or custom.`);
    }

    if (!customPrompt && mode === "custom") {
      throw new Error("`prompt` is required when mode='custom'");
    }

    stdinText = scopeHeader
      ? `${scopeHeader}\n\nFocus / instructions:\n${customPrompt}`
      : customPrompt;
    args.push("-");
  } else {
    if (mode === "uncommitted") {
      args.push("--uncommitted");
    } else if (mode === "base") {
      if (!params.base) throw new Error("`base` branch is required when mode='base'");
      args.push("--base", String(params.base));
    } else if (mode === "commit") {
      if (!params.commit) throw new Error("`commit` SHA is required when mode='commit'");
      args.push("--commit", String(params.commit));
    } else {
      throw new Error(`Invalid review mode: ${mode}. Use uncommitted, base, commit, or custom.`);
    }
    if (params.title) {
      args.push("--title", String(params.title));
    }
  }

  const includeGitSummary = params.include_git_summary === true;
  const gitBaseline = includeGitSummary ? await captureGitBaseline(cwd, false) : null;

  const onProgress = params.background === true ? null : createProgressReporter(ctx.progressToken);
  const job = startCodexJob({
    kind: "review",
    args,
    cwd,
    model: params.model || null,
    reasoningEffort: params.reasoning_effort || null,
    serviceTier: params.service_tier || null,
    parseJsonl: true,
    timeoutSeconds: params.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
    maxTimeoutSeconds: params.max_timeout_seconds ?? DEFAULT_MAX_TIMEOUT_SECONDS,
    renewStepSeconds: params.renew_step_seconds,
    autoRenew: params.auto_renew !== false,
    idleTimeoutSeconds: params.idle_timeout_seconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
    outputPath: params.output_path || null,
    worktreeRequested: false,
    includeGitSummary,
    gitBaseline,
    stdinText,
    onProgress,
  });

  if (params.background === true) {
    await Promise.race([job.donePromise, sleep(150, ctx.signal)]);
    return {
      started: true,
      job_id: job.id,
      status: job.status,
      mode,
      cwd,
      lease: formatLeaseInfo(job),
      log_file: job.logFile,
      message: `Codex review job ${job.id} started in background.`,
    };
  }

  await Promise.race([job.donePromise, waitAbort(ctx.signal)]);
  return formatJobSnapshot(job, { detail: params.detail || "standard" });
}

async function handleJobStatus(params, ctx) {
  if (!params.job_id) {
    const limit = clamp(params.limit, 1, 100, 20);
    const includeHistory = params.include_history !== false;
    const byId = new Map();

    for (const j of jobs.values()) {
      byId.set(j.id, j);
    }
    if (includeHistory) {
      for (const dj of listRecentDiskJobs(limit * 2)) {
        if (!byId.has(dj.id)) byId.set(dj.id, dj);
      }
    }

    const sorted = Array.from(byId.values())
      .sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0))
      .slice(0, limit);

    const list = sorted.map((j) => {
      const durationMs = Math.max(
        0,
        (j.finishedAt ? Date.parse(j.finishedAt) : Date.now()) - Date.parse(j.startedAt || 0)
      );
      return {
        job_id: j.id,
        kind: j.kind,
        status: j.status,
        thread_id: j.threadId,
        cwd: j.cwd,
        started_at: j.startedAt,
        finished_at: j.finishedAt,
        duration_seconds: Math.round(durationMs / 1000),
        items_count: j.items.length,
        files_changed_count: j.filesChanged instanceof Set ? j.filesChanged.size : (j.filesChanged || []).length,
        ...(j.activeItem ? { active: j.activeItem } : {}),
        ...(j.fromDisk ? { persisted_only: true } : {}),
      };
    });

    return {
      total: list.length,
      running: list.filter((x) => x.status === "running").length,
      jobs: list,
    };
  }

  const job = getJobById(params.job_id);
  if (!job) {
    throw new Error(`Job not found: ${params.job_id}`);
  }

  // Optional inline lease renewal while checking status
  if (params.extend_seconds !== undefined && job.status === "running" && !job.fromDisk) {
    renewJobLease(job, { extend_seconds: params.extend_seconds }, "manual");
  }

  const waitSeconds = clamp(params.wait_seconds, 0, 300, 0);
  if (waitSeconds > 0 && job.status === "running" && job.donePromise) {
    const onProgress = createProgressReporter(ctx.progressToken);
    const heartbeat = setInterval(() => {
      if (job.status === "running") {
        const elapsed = Math.round((Date.now() - Date.parse(job.startedAt)) / 1000);
        onProgress(
          `${job.id}: ${elapsed}s elapsed, ${job.items.length} steps${job.activeItem ? ` (${job.activeItem})` : ""}`
        );
      }
    }, 5000);
    try {
      await Promise.race([
        job.donePromise,
        sleep(waitSeconds * 1000, ctx.signal),
      ]);
    } finally {
      clearInterval(heartbeat);
    }
  }

  return formatJobSnapshot(job, {
    detail: params.detail || "standard",
    message_offset: params.message_offset,
    message_limit: params.message_limit,
    items_limit: params.items_limit,
  });
}

async function handleJobWait(params, ctx) {
  const mode = params.mode || "all"; // "all" | "any"
  if (mode !== "all" && mode !== "any") {
    throw new Error(`Invalid wait mode: ${mode}. Use "all" or "any".`);
  }

  const waitSeconds = clamp(params.wait_seconds, 1, 300, 90);
  const detail = params.detail || "compact";

  let targetJobs = [];
  if (Array.isArray(params.job_ids) && params.job_ids.length > 0) {
    for (const id of params.job_ids) {
      const j = getJobById(id);
      if (!j) throw new Error(`Job not found: ${id}`);
      targetJobs.push(j);
    }
  } else {
    targetJobs = Array.from(jobs.values()).filter((j) => j.status === "running");
    if (targetJobs.length === 0) {
      return {
        done: true,
        mode,
        timed_out_waiting: false,
        summary: { total: 0, running: 0, completed: 0, failed: 0, timed_out: 0, cancelled: 0 },
        jobs: [],
        message: "No running background jobs.",
      };
    }
  }

  const runningJobs = targetJobs.filter((j) => j.status === "running" && j.donePromise);
  if (params.extend_seconds !== undefined) {
    for (const rj of runningJobs) {
      renewJobLease(rj, { extend_seconds: params.extend_seconds }, "manual");
    }
  }
  let timedOutWaiting = false;

  if (runningJobs.length > 0) {
    const onProgress = createProgressReporter(ctx.progressToken);
    const heartbeat = setInterval(() => {
      const stillRunning = targetJobs.filter((j) => j.status === "running").length;
      onProgress(`waiting (${mode}): ${targetJobs.length - stillRunning}/${targetJobs.length} finished`);
    }, 5000);

    try {
      const waiter =
        mode === "any"
          ? Promise.race(runningJobs.map((j) => j.donePromise))
          : Promise.all(runningJobs.map((j) => j.donePromise));

      const outcome = await Promise.race([
        waiter.then(() => "settled"),
        sleep(waitSeconds * 1000, ctx.signal).then(() => "timeout"),
      ]);
      if (outcome === "timeout") {
        timedOutWaiting = true;
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  const summary = {
    total: targetJobs.length,
    running: 0,
    completed: 0,
    failed: 0,
    timed_out: 0,
    cancelled: 0,
    other: 0,
  };
  for (const j of targetJobs) {
    if (j.status in summary) summary[j.status] += 1;
    else summary.other += 1;
  }

  const done =
    mode === "any"
      ? summary.running < targetJobs.length
      : summary.running === 0;

  return {
    done,
    mode,
    timed_out_waiting: timedOutWaiting && !done,
    summary,
    jobs: targetJobs.map((j) => formatJobSnapshot(j, { detail })),
  };
}

async function handleJobRenew(params) {
  const jobId = String(params.job_id || "").trim();
  if (!jobId) throw new Error("`job_id` is required");
  const job = jobs.get(jobId);
  if (!job) {
    const diskJob = getJobById(jobId);
    if (diskJob) {
      throw new Error(
        `Job ${jobId} is not active in this server instance (status=${diskJob.status}).`
      );
    }
    throw new Error(`Job not found: ${jobId}`);
  }

  const lease = renewJobLease(job, params, "manual");
  return {
    renewed: true,
    job_id: job.id,
    status: job.status,
    thread_id: job.threadId,
    lease,
  };
}

async function handleJobCancel(params) {
  const jobId = String(params.job_id || "");
  const job = jobs.get(jobId);
  if (!job) {
    const diskJob = getJobById(jobId);
    if (diskJob) {
      return {
        job_id: jobId,
        status: diskJob.status,
        message: "Job is not running in this server instance.",
      };
    }
    throw new Error(`Job not found: ${jobId}`);
  }

  if (job.status !== "running") {
    return { job_id: jobId, status: job.status, message: "Job is already finished." };
  }

  job.status = "cancelled";
  job.error = "Cancelled by caller";
  killChildProcess(job.child);
  await Promise.race([job.donePromise, sleep(3000)]);
  return {
    job_id: jobId,
    status: job.status,
    thread_id: job.threadId,
    message: "Cancellation signal sent.",
  };
}

async function handleSessions(params) {
  const limit = clamp(params.limit, 1, 100, 20);
  const includeArchived = params.include_archived === true;
  const cwdFilter = params.cwd ? resolve(String(params.cwd)) : null;
  const query = params.query ? String(params.query).trim().toLowerCase() : null;
  const parentSessionId = params.parent_session_id ? String(params.parent_session_id).trim() : null;
  const recursive = params.recursive !== false;
  const onlySubagents = params.only_subagents === true;
  const includeSubagents = params.include_subagents !== false;

  const dbPath = join(CODEX_HOME, "state_5.sqlite");
  if (!existsSync(dbPath)) {
    return {
      total: 0,
      sessions: [],
      note: `Codex state DB not found at ${dbPath}`,
    };
  }

  // Direct parent -> subagent tree lookup
  if (parentSessionId) {
    let children = querySubagentTree(parentSessionId, {
      recursive,
      maxNodes: limit,
      includeArchived,
    });
    if (cwdFilter) {
      children = children.filter(
        (s) => s.cwd === cwdFilter || s.cwd.startsWith(`${cwdFilter}/`)
      );
    }
    if (query) {
      children = children.filter((s) => {
        const hay = [
          s.session_id,
          s.title_preview,
          s.cwd,
          s.agent_path,
          s.agent_role,
          s.agent_nickname,
          s.model,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(query);
      });
    }
    const stripped = children.map(({ rollout_path: _rp, ...rest }) => rest);
    return {
      parent_session_id: parentSessionId,
      recursive,
      total: stripped.length,
      summary: summarizeSubagents(children),
      sessions: stripped,
    };
  }

  const DatabaseSync = DatabaseSyncClass || (await import("node:sqlite")).DatabaseSync;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const where = [];
    const bindings = [];

    if (!includeArchived) {
      where.push("archived = 0");
    }
    if (onlySubagents) {
      where.push("source LIKE '%subagent%'");
    } else if (!includeSubagents) {
      where.push("source NOT LIKE '%subagent%'");
    }
    if (cwdFilter) {
      where.push("(cwd = ? OR cwd LIKE ?)");
      bindings.push(cwdFilter, `${cwdFilter}/%`);
    }
    if (query) {
      where.push(
        "(lower(title) LIKE ? OR lower(id) LIKE ? OR lower(cwd) LIKE ? OR lower(coalesce(agent_path,'')) LIKE ? OR lower(coalesce(agent_role,'')) LIKE ? OR lower(coalesce(agent_nickname,'')) LIKE ?)"
      );
      const like = `%${query}%`;
      bindings.push(like, like, like, like, like, like);
    }

    const sql = `
      SELECT id, name, title, cwd, model, reasoning_effort, tokens_used, git_branch,
             updated_at, archived, source, agent_path, agent_role, agent_nickname,
             attached_thread_parent_id
      FROM threads
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY updated_at DESC
      LIMIT ?
    `;
    bindings.push(limit);

    const rows = db.prepare(sql).all(...bindings);
    const sessions = rows.map((r) => {
      const formatted = formatThreadRow(r);
      delete formatted.rollout_path;
      return formatted;
    });

    return {
      total: sessions.length,
      sessions,
    };
  } finally {
    db.close();
  }
}

async function handleThreadRead(params) {
  const sessionId = String(params.session_id || "").trim();
  if (!sessionId) throw new Error("`session_id` is required");

  const dbPath = join(CODEX_HOME, "state_5.sqlite");
  if (!existsSync(dbPath)) {
    throw new Error(`Codex state DB not found at ${dbPath}`);
  }

  const DatabaseSync = DatabaseSyncClass || (await import("node:sqlite")).DatabaseSync;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let row;
  try {
    row = db
      .prepare(
        `
        SELECT id, name, title, cwd, model, reasoning_effort, tokens_used, git_branch,
               created_at, updated_at, archived, source, agent_path, agent_role, agent_nickname,
               rollout_path, attached_thread_parent_id
        FROM threads
        WHERE id = ?
      `
      )
      .get(sessionId);
  } finally {
    db.close();
  }

  if (!row) {
    throw new Error(`Codex thread not found in state DB: ${sessionId}`);
  }

  const meta = formatThreadRow(row);
  const rollout = readRolloutSummary(row.rollout_path, {
    tailMessages: params.tail_messages ?? 6,
    messageOffset: params.message_offset ?? 0,
    messageLimit: params.message_limit ?? 16000,
    includeToolCalls: params.include_tool_calls !== false,
  });

  const includeChildren = params.include_children !== false;
  const children = includeChildren
    ? querySubagentTree(sessionId, {
        recursive: params.recursive_children !== false,
        maxNodes: clamp(params.max_children, 1, 100, 50),
        includeArchived: true,
      })
    : [];

  return {
    ...meta,
    ...rollout,
    ...(includeChildren
      ? {
          children_summary: summarizeSubagents(children),
          children: children.map(({ rollout_path: _rp, ...rest }) => rest),
        }
      : {}),
  };
}

async function handleQueue(params) {
  const sessionId = String(params.session_id || "").trim();
  const message = String(params.message || "").trim();
  if (!sessionId) throw new Error("`session_id` is required");
  if (!message) throw new Error("`message` is required");

  const cwd = resolveCwd(params.cwd);
  const args = ["queue", "--thread", sessionId, "--message", message, "-C", cwd];
  if (params.resume === true) {
    args.push("--resume");
  }
  if (params.profile) {
    args.push("-p", String(params.profile));
  }

  try {
    const { stdout, stderr } = await execFileAsync(CODEX_BIN, args, {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      maxBuffer: 2 * 1024 * 1024,
      timeout: 30000,
    });
    return {
      queued: true,
      session_id: sessionId,
      resumed: params.resume === true,
      stdout: stdout.trim(),
      ...(stderr.trim() ? { stderr: stderr.trim() } : {}),
    };
  } catch (err) {
    throw new Error(
      `codex queue failed: ${(err.stderr || err.stdout || err.message || "").trim()}`
    );
  }
}

async function handleInteractiveStart(params, ctx) {
  const cwd = resolveCwd(params.cwd);
  const sessionName = normalizeTmuxName(params.session_name);
  const cols = clamp(params.cols, 80, 300, 140);
  const rows = clamp(params.rows, 24, 120, 45);
  const shouldStripAnsi = params.strip_ansi !== false;

  const codexCmd = [CODEX_BIN, "--no-alt-screen", "-C", cwd];
  appendInteractiveFlags(codexCmd, params);
  if (params.prompt) {
    codexCmd.push(String(params.prompt));
  }

  const shellCmd = codexCmd.map(shellQuote).join(" ");
  const startRes = await runTmux([
    "new-session",
    "-d",
    "-s",
    sessionName,
    "-x",
    String(cols),
    "-y",
    String(rows),
    "-c",
    cwd,
    shellCmd,
  ]);
  if (!startRes.ok) {
    throw new Error(`Failed to start tmux session '${sessionName}': ${startRes.stderr.trim()}`);
  }

  const waitMs = clamp(params.wait_ms, 200, 15000, 3000);
  let screen = "";
  if (params.wait_for_stable !== false) {
    screen = await waitForPaneSettle(sessionName, {
      beforeScreen: null,
      maxWaitMs: waitMs,
      stableMs: 600,
      captureLines: 80,
      shouldStripAnsi,
      signal: ctx.signal,
    });
  } else {
    await sleep(waitMs, ctx.signal);
    try {
      screen = await captureTmuxPane(sessionName, 80, shouldStripAnsi);
    } catch {
      screen = "(session started; pane not yet readable)";
    }
  }

  return {
    session_name: sessionName,
    cwd,
    tmux_attach_cmd: `tmux attach -t ${sessionName}`,
    screen: truncateText(screen, 8000),
  };
}

async function handleInteractiveSend(params, ctx) {
  if (!params.session_name) throw new Error("`session_name` is required");
  const sessionName = normalizeTmuxName(params.session_name);
  const shouldStripAnsi = params.strip_ansi !== false;
  const captureLines = clamp(params.capture_lines, 20, 2000, 120);

  let beforeScreen = null;
  if (params.wait_for_stable !== false) {
    try {
      beforeScreen = await captureTmuxPane(sessionName, captureLines, shouldStripAnsi);
    } catch {
      beforeScreen = null;
    }
  }

  if (typeof params.text === "string" && params.text.length > 0) {
    const sendText = await runTmux(["send-keys", "-t", sessionName, "-l", params.text]);
    if (!sendText.ok) {
      throw new Error(`Failed to send text to '${sessionName}': ${sendText.stderr.trim()}`);
    }
    if (params.press_enter !== false) {
      await runTmux(["send-keys", "-t", sessionName, "Enter"]);
    }
  }

  if (Array.isArray(params.keys)) {
    for (const key of params.keys) {
      if (key) {
        const res = await runTmux(["send-keys", "-t", sessionName, String(key)]);
        if (!res.ok) {
          throw new Error(`Failed to send key '${key}' to '${sessionName}': ${res.stderr.trim()}`);
        }
      }
    }
  }

  const waitMs = clamp(params.wait_ms, 100, 30000, 3500);
  let screen;
  if (params.wait_for_stable !== false) {
    screen = await waitForPaneSettle(sessionName, {
      beforeScreen,
      maxWaitMs: waitMs,
      stableMs: clamp(params.stable_ms, 200, 5000, 700),
      captureLines,
      shouldStripAnsi,
      signal: ctx.signal,
    });
  } else {
    await sleep(waitMs, ctx.signal);
    screen = await captureTmuxPane(sessionName, captureLines, shouldStripAnsi);
  }

  return {
    session_name: sessionName,
    screen: truncateText(screen, 10000),
  };
}

async function handleInteractiveRead(params) {
  if (!params.session_name) {
    const ls = await runTmux([
      "list-sessions",
      "-F",
      "#{session_name}\t#{session_created_string}\t#{session_attached}",
    ]);
    if (!ls.ok) {
      return { sessions: [] };
    }
    const sessions = ls.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith(TMUX_PREFIX))
      .map((l) => {
        const [name, created, attached] = l.split("\t");
        return {
          session_name: name,
          created,
          attached: attached === "1",
          tmux_attach_cmd: `tmux attach -t ${name}`,
        };
      });
    return { sessions };
  }

  const sessionName = normalizeTmuxName(params.session_name);
  const screen = await captureTmuxPane(
    sessionName,
    params.capture_lines ?? 120,
    params.strip_ansi !== false
  );
  return {
    session_name: sessionName,
    screen: truncateText(screen, 12000),
  };
}

async function handleInteractiveStop(params) {
  if (!params.session_name) throw new Error("`session_name` is required");
  const sessionName = normalizeTmuxName(params.session_name);
  const res = await runTmux(["kill-session", "-t", sessionName]);
  if (!res.ok) {
    throw new Error(`Failed to stop session '${sessionName}': ${res.stderr.trim()}`);
  }
  return { session_name: sessionName, stopped: true };
}

async function handleHealth() {
  let version = "unknown";
  try {
    const { stdout } = await execFileAsync(CODEX_BIN, ["--version"]);
    version = stdout.trim();
  } catch (err) {
    version = `error: ${err.message}`;
  }

  const tmuxSessions = await handleInteractiveRead({});
  const runningJobs = Array.from(jobs.values()).filter((j) => j.status === "running").length;
  const persistedCount = existsSync(LOG_DIR)
    ? readdirSync(LOG_DIR).filter((f) => f.startsWith("job_") && f.endsWith(".json")).length
    : 0;

  return {
    server: `${SERVER_NAME}@${SERVER_VERSION}`,
    codex_bin: CODEX_BIN,
    codex_version: version,
    config_defaults: readCodexConfigDefaults(),
    available_models: readAvailableModels(),
    defaults: {
      timeout_seconds: DEFAULT_TIMEOUT_SECONDS,
      auto_renew: true,
      renew_step_seconds: DEFAULT_RENEW_STEP_SECONDS,
      max_timeout_seconds: DEFAULT_MAX_TIMEOUT_SECONDS,
      idle_timeout_seconds: DEFAULT_IDLE_TIMEOUT_SECONDS,
      active_command_idle_multiplier: 2,
      sandbox: "inherits ~/.codex/config.toml unless explicitly set",
    },
    jobs_in_memory: jobs.size,
    jobs_running: runningJobs,
    jobs_persisted_on_disk: persistedCount,
    interactive_sessions: tmuxSessions.sessions,
    log_dir: LOG_DIR,
  };
}

function waitAbort(signal) {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((res) => signal.addEventListener("abort", res, { once: true }));
}

// ---------------------------------------------------------------------------
// Shared schema snippets
// ---------------------------------------------------------------------------

const REASONING_EFFORT_SCHEMA = {
  type: "string",
  enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  description:
    "Native `--effort` override (inherits config.toml if omitted; check `codex_health.available_models` for per-model levels).",
};

const SUBAGENT_ROLE_SCHEMA = {
  type: "object",
  properties: {
    model: { type: "string", description: "Model override for this subagent role." },
    reasoning_effort: REASONING_EFFORT_SCHEMA,
    service_tier: { type: "string", description: "Service tier for this role (e.g. 'fast', 'flex')." },
    sandbox: {
      type: "string",
      enum: ["read-only", "workspace-write", "danger-full-access"],
      description: "Sandbox mode for this role.",
    },
    verbosity: { type: "string", enum: ["low", "medium", "high"] },
    web_search: { type: "string", enum: ["disabled", "cached", "indexed", "live"] },
    description: { type: "string", description: "Role description exposed to the parent agent." },
    instructions: { type: "string", description: "Developer instructions specific to this role." },
    nickname_candidates: {
      type: "array",
      items: { type: "string" },
      description: "Optional nickname pool for spawned agents of this role.",
    },
    config_file: {
      type: "string",
      description:
        "Optional path to an existing TOML config file (if omitted, inline fields above are auto-materialized into a temp role TOML).",
    },
  },
};

const SUBAGENT_CONFIG_PROPS = {
  subagents: {
    type: "boolean",
    description:
      "Enable (`true` -> --subagents / agents.enabled=true) or disable (`false` -> --no-subagents / agents.enabled=false) Codex subagents.",
  },
  subagent_model: {
    type: "string",
    description:
      "Default model for spawned Codex subagents (`agents.default_subagent_model`), independent of the parent model (e.g. parent `gpt-6.3-astra`, subagents `gpt-6.2-sol`).",
  },
  subagent_reasoning_effort: {
    ...REASONING_EFFORT_SCHEMA,
    description:
      "Default reasoning effort for spawned Codex subagents (`agents.default_subagent_reasoning_effort`).",
  },
  allow_subagent_model_override: {
    type: "boolean",
    description:
      "Expose per-call `model` & reasoning overrides on Codex's `spawn_agent` tool (`features.multi_agent_v2.expose_spawn_agent_model_overrides`), allowing the parent agent to pick different models per subagent dynamically.",
  },
  allow_subagent_service_tier_override: {
    type: "boolean",
    description:
      "Experimental: expose `service_tier` override on Codex's `spawn_agent` tool (`features.multi_agent_v2.expose_spawn_agent_service_tier`). Note: some models (e.g. gpt-6.3-astra) reject modifying the reserved `collaboration.spawn_agent` schema with `service_tier`; prefer `subagent_roles.<role>.service_tier` instead.",
  },
  subagent_max_threads: {
    type: "number",
    description: "Max total subagent threads allowed (`agents.max_threads`).",
  },
  subagent_max_concurrent: {
    type: "number",
    description:
      "Max concurrent subagent threads per session (`agents.max_concurrent_threads_per_session`).",
  },
  subagent_max_depth: {
    type: "number",
    description: "Max subagent nesting depth (`agents.max_depth`; e.g. 1 prevents nested sub-subagents).",
  },
  subagent_max_runtime_seconds: {
    type: "number",
    description: "Max runtime in seconds per subagent job (`agents.job_max_runtime_seconds`).",
  },
  subagent_instructions: {
    type: "string",
    description:
      "Additional developer instructions injected into all spawned subagents (`features.multi_agent_v2.subagent_developer_instructions`).",
  },
  subagent_roles: {
    type: "object",
    additionalProperties: SUBAGENT_ROLE_SCHEMA,
    description:
      "Named custom subagent roles (e.g. `{ researcher: { model: 'gpt-6.2-sol', reasoning_effort: 'medium', sandbox: 'read-only', description: '...' } }`). Auto-materializes role TOML configs and passes `agents.<role>.*` to Codex.",
  },
};

const APPROVALS_REVIEWER_SCHEMA = {
  type: "string",
  enum: ["user", "auto-review", "auto_review"],
  description: "Optional `--approvals-reviewer` for on-request/granular approvals.",
};

const DETAIL_SCHEMA = {
  type: "string",
  enum: ["compact", "standard", "full"],
  description:
    "Response verbosity: 'compact' (lean summary), 'standard' (default, up to 16k chars + files/commands summary), 'full' (full message/slice + recent items).",
};

const COMMON_EXEC_PROPS = {
  model: { type: "string", description: "Optional Codex model override (-m)." },
  reasoning_effort: REASONING_EFFORT_SCHEMA,
  service_tier: {
    type: "string",
    description: "Optional `--service-tier` (e.g. 'fast', 'flex', 'default').",
  },
  verbosity: {
    type: "string",
    enum: ["low", "medium", "high"],
    description: "Optional `--verbosity` response detail level.",
  },
  reasoning_summary: {
    type: "string",
    enum: ["auto", "concise", "detailed", "none"],
    description: "Optional `--reasoning-summary` mode.",
  },
  bypass_sandbox: {
    type: "boolean",
    description: "Skip approvals and sandbox (--dangerously-bypass-approvals-and-sandbox).",
  },
  ephemeral: {
    type: "boolean",
    description: "Do not persist session to disk (default false so codex_resume works).",
  },
  skip_git_repo_check: {
    type: "boolean",
    description: "Allow running outside a Git repo (default true).",
  },
  trust: {
    type: "boolean",
    description: "Pass `--trust` to allow project-local config/MCP in this workspace.",
  },
  enable_features: {
    type: "array",
    items: { type: "string" },
    description: "Optional `--enable <FEATURE>` flags.",
  },
  disable_features: {
    type: "array",
    items: { type: "string" },
    description: "Optional `--disable <FEATURE>` flags.",
  },
  extra_config: {
    type: "array",
    items: { type: "string" },
    description: "Optional legacy `-c key=value` TOML overrides.",
  },
  background: {
    type: "boolean",
    description: "Run asynchronously and return `job_id` immediately (default false).",
  },
  timeout_seconds: {
    type: "number",
    description: `Initial lease duration in seconds (default ${DEFAULT_TIMEOUT_SECONDS}, 0 = unlimited). Automatically renewed while active unless auto_renew=false.`,
  },
  auto_renew: {
    type: "boolean",
    description: "Automatically extend lease while job emits activity/events (default true).",
  },
  renew_step_seconds: {
    type: "number",
    description: `Seconds added on each automatic activity renewal (default ${DEFAULT_RENEW_STEP_SECONDS}).`,
  },
  max_timeout_seconds: {
    type: "number",
    description: `Hard ceiling for auto-renewed jobs in seconds (default ${DEFAULT_MAX_TIMEOUT_SECONDS} = 4h; 0 = unlimited while active).`,
  },
  idle_timeout_seconds: {
    type: "number",
    description: `Kill job if no events/output for this many seconds (default ${DEFAULT_IDLE_TIMEOUT_SECONDS}, 2x during active commands/tools/subagents, 0 disables).`,
  },
  output_path: {
    type: "string",
    description:
      "Optional file path (absolute or relative to cwd) where the full untruncated final_message will be saved automatically (ideal for long audit reports).",
  },
  include_git_summary: {
    type: "boolean",
    description:
      "Capture before/after git diff summary (newly_changed_files, untracked_files, diff_stat, head_before/after). Defaults to true for write-capable exec/resume/fork inside Git repos, false for read-only and review.",
  },
  detail: DETAIL_SCHEMA,
};

// ---------------------------------------------------------------------------
// MCP Tool Definitions (16 tools; 100% backward-compatible with v1/v2)
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "codex_run",
    description:
      "Start a new Codex CLI task (`codex exec --json`). Honors ~/.codex/config.toml defaults unless overridden (sandbox, model, effort, service_tier). Supports full subagent penetration (`subagent_model`, `subagent_reasoning_effort`, `allow_subagent_model_override`, `subagent_roles`, quotas) and automatically surfaces spawned `subagents` in the result. Returns `thread_id`, final answer (plus `output_file`), `files_changed`, compact command summary, and token usage.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Instructions / task for Codex." },
        cwd: { type: "string", description: "Working directory path (defaults to current directory)." },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Optional `-s` sandbox override. Omit to inherit ~/.codex/config.toml.",
        },
        approve_for_me: {
          type: "boolean",
          description: "Route approvals through automatic review (`--approve-for-me`).",
        },
        approvals_reviewer: APPROVALS_REVIEWER_SCHEMA,
        worktree: {
          type: "boolean",
          description: "Run inside a new managed Git worktree (great for parallel coding tasks).",
        },
        web_search: {
          type: "string",
          enum: ["disabled", "cached", "indexed", "live"],
          description: "Optional `--web-search` mode.",
        },
        read_memories: {
          type: "boolean",
          description: "Enable (`--read-memories`) or skip (`--no-read-memories`) saved memories.",
        },
        profile: {
          type: "string",
          description: "Optional config profile (`-p <name>`).",
        },
        output_schema: {
          type: "string",
          description: "Optional JSON Schema file path (`--output-schema`) for structured output.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Additional writable directories (`--add-dir`).",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Image file paths to attach to the prompt (`-i`).",
        },
        ...SUBAGENT_CONFIG_PROPS,
        ...COMMON_EXEC_PROPS,
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_resume",
    description:
      "Continue an existing Codex conversation (`codex exec resume --json`) for multi-turn collaboration (works on both root threads and individual subagent `session_id`s). Pass `session_id` or omit it for `--last`.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Follow-up message or instruction." },
        session_id: { type: "string", description: "Codex thread_id to resume (omit for --last)." },
        cwd: { type: "string", description: "Working directory." },
        approvals_reviewer: APPROVALS_REVIEWER_SCHEMA,
        web_search: {
          type: "string",
          enum: ["disabled", "cached", "indexed", "live"],
        },
        output_schema: { type: "string" },
        images: { type: "array", items: { type: "string" } },
        ...SUBAGENT_CONFIG_PROPS,
        ...COMMON_EXEC_PROPS,
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_fork",
    description:
      "Fork an existing Codex session (`codex exec fork --json`) into a new independent branch with a new prompt.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Existing thread_id to fork from." },
        prompt: { type: "string", description: "Prompt for the forked branch." },
        cwd: { type: "string" },
        approvals_reviewer: APPROVALS_REVIEWER_SCHEMA,
        worktree: { type: "boolean" },
        web_search: {
          type: "string",
          enum: ["disabled", "cached", "indexed", "live"],
        },
        output_schema: { type: "string" },
        images: { type: "array", items: { type: "string" } },
        ...SUBAGENT_CONFIG_PROPS,
        ...COMMON_EXEC_PROPS,
      },
      required: ["session_id", "prompt"],
    },
  },
  {
    name: "codex_review",
    description:
      "Run Codex non-interactive code review (`codex exec review --json`) on uncommitted changes, a base branch diff, a specific commit, or custom instructions. Safely combines `mode` with custom `prompt` (avoids CLI flag conflict) and returns structured `thread_id`, `final_message`, and token usage.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Git repository path." },
        mode: {
          type: "string",
          enum: ["uncommitted", "base", "commit", "custom"],
          description: "What to review (default: uncommitted, or custom if only prompt is given).",
        },
        base: { type: "string", description: "Base branch name (when mode='base')." },
        commit: { type: "string", description: "Commit SHA (when mode='commit')." },
        title: { type: "string", description: "Optional review summary title." },
        prompt: {
          type: "string",
          description: "Optional custom or adversarial review instructions (works cleanly with any mode).",
        },
        read_memories: { type: "boolean" },
        ...COMMON_EXEC_PROPS,
      },
    },
  },
  {
    name: "codex_job_status",
    description:
      "Inspect a Codex job (`job_id`, including persisted jobs from previous server runs) with optional wait up to 300s, or omit `job_id` to list recent jobs. Running jobs return a lean progress snapshot to save context; pass `detail: 'full'` or `message_offset`/`message_limit` to inspect full output and items.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID to inspect (omit to list recent jobs)." },
        wait_seconds: {
          type: "number",
          description: "Optional seconds (0-300) to wait for a running job to finish.",
        },
        extend_seconds: {
          type: "number",
          description: "Optional: extend a running job's lease by this many seconds (0 = unlimited) while checking status.",
        },
        detail: DETAIL_SCHEMA,
        message_offset: {
          type: "number",
          description: "Character offset into `final_message` when `detail='full'`.",
        },
        message_limit: {
          type: "number",
          description: "Max characters to return from `final_message` when `detail='full'` (default 60000).",
        },
        items_limit: {
          type: "number",
          description: "Max recent items to return when `detail='full'` (default 30).",
        },
        limit: {
          type: "number",
          description: "Max jobs to list when `job_id` is omitted (default 20).",
        },
        include_history: {
          type: "boolean",
          description: "Include persisted jobs from disk when listing (default true).",
        },
      },
    },
  },
  {
    name: "codex_job_wait",
    description:
      "Wait for multiple background Codex jobs in a single call instead of polling one by one. Supports `mode: 'all'` (default) or `mode: 'any'` (returns as soon as any job completes), up to 300s, returning compact summaries for all watched jobs.",
    inputSchema: {
      type: "object",
      properties: {
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "List of job IDs to wait on (omit to wait on all currently running jobs).",
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          description: "'all' waits until every job finishes; 'any' returns as soon as one finishes (default 'all').",
        },
        wait_seconds: {
          type: "number",
          description: "Max seconds to wait (default 90, max 300).",
        },
        extend_seconds: {
          type: "number",
          description: "Optional: extend all watched running jobs' leases by this many seconds (0 = unlimited).",
        },
        detail: DETAIL_SCHEMA,
      },
    },
  },
  {
    name: "codex_job_renew",
    description:
      "Dynamically extend or reconfigure the lease and timeouts of a running Codex job on the fly (e.g. add more time, raise/remove max_timeout_seconds ceiling, or adjust idle_timeout_seconds).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Running job ID to renew." },
        extend_seconds: {
          type: "number",
          description: `Seconds to add to current deadline (default ${DEFAULT_TIMEOUT_SECONDS} if no other fields set; 0 = remove lease deadline / unlimited).`,
        },
        max_timeout_seconds: {
          type: "number",
          description: "Update hard ceiling from job start in seconds (0 = unlimited while active).",
        },
        idle_timeout_seconds: {
          type: "number",
          description: "Update idle inactivity timeout in seconds (0 = disable idle timeout).",
        },
        auto_renew: {
          type: "boolean",
          description: "Enable or disable automatic activity-based lease renewal.",
        },
        renew_step_seconds: {
          type: "number",
          description: "Seconds added per automatic renewal.",
        },
      },
      required: ["job_id"],
    },
  },
  {
    name: "codex_job_cancel",
    description: "Cancel / terminate a running background Codex job (returns its thread_id if available for later resume).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Running job ID to cancel." },
      },
      required: ["job_id"],
    },
  },
  {
    name: "codex_sessions",
    description:
      "List or search recent local Codex CLI sessions (including subagent threads) from ~/.codex. Pass `parent_session_id` to inspect the full subagent tree spawned by a parent thread (with each child's model, effort, role, agent_path, and token usage).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Filter sessions under this working directory." },
        query: {
          type: "string",
          description: "Case-insensitive substring filter on title, session_id, cwd, agent_path, agent_role, or nickname.",
        },
        parent_session_id: {
          type: "string",
          description: "List subagent threads spawned under this parent `session_id` (`thread_id`).",
        },
        recursive: {
          type: "boolean",
          description: "When `parent_session_id` is set, traverse nested sub-subagents recursively (default true).",
        },
        include_subagents: {
          type: "boolean",
          description: "Include subagent threads in general listing (default true; set false for root sessions only).",
        },
        only_subagents: {
          type: "boolean",
          description: "Return only subagent threads (default false).",
        },
        include_archived: { type: "boolean", description: "Include archived sessions (default false)." },
        limit: { type: "number", description: "Max sessions to return (default 20, max 100)." },
      },
    },
  },
  {
    name: "codex_thread_read",
    description:
      "Penetrate and inspect any local Codex thread (root OR subagent) by `session_id` directly from ~/.codex without launching Codex. Returns metadata (model, effort, tokens, agent_path/role, parent_session_id), final_message, recent messages, tool-call summary, and child subagents.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Target Codex thread/session UUID (root thread or subagent `session_id`).",
        },
        include_children: {
          type: "boolean",
          description: "Include spawned child subagents of this thread (default true).",
        },
        recursive_children: {
          type: "boolean",
          description: "Traverse nested subagent descendants recursively (default true).",
        },
        max_children: {
          type: "number",
          description: "Max child subagent entries to return (default 50, max 100).",
        },
        tail_messages: {
          type: "number",
          description: "Number of recent user/assistant messages to include from the rollout (default 6, max 50).",
        },
        message_offset: {
          type: "number",
          description: "Character offset into `final_message` for slicing long outputs (default 0).",
        },
        message_limit: {
          type: "number",
          description: "Max characters to return from `final_message` (default 16000, max 200000).",
        },
        include_tool_calls: {
          type: "boolean",
          description: "Include tool-call counts and recent calls summary from the rollout (default true).",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "codex_queue",
    description:
      "Queue a follow-up message for an existing Codex session (`codex queue --thread <id> --message <text>`), optionally resuming it on the local daemon.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Target Codex session UUID or exact name." },
        message: { type: "string", description: "Message text to queue." },
        cwd: { type: "string", description: "Working directory." },
        resume: { type: "boolean", description: "Attempt to resume the thread after queueing (`--resume`)." },
        profile: { type: "string", description: "Optional config profile (`-p`)." },
      },
      required: ["session_id", "message"],
    },
  },
  {
    name: "codex_interactive_start",
    description:
      "Start a persistent interactive Codex TUI session inside a managed tmux session. Returns `session_name`, `tmux_attach_cmd`, and clean ANSI-stripped initial screen output.",
    inputSchema: {
      type: "object",
      properties: {
        session_name: { type: "string", description: "Optional session name (auto-prefixed with codex-ctrl-)." },
        cwd: { type: "string", description: "Working directory." },
        prompt: { type: "string", description: "Optional initial prompt." },
        model: { type: "string" },
        reasoning_effort: REASONING_EFFORT_SCHEMA,
        service_tier: { type: "string" },
        profile: { type: "string" },
        sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
        approve_for_me: { type: "boolean" },
        bypass_sandbox: { type: "boolean" },
        worktree: { type: "boolean" },
        search: { type: "boolean", description: "Enable live web search (`--search`)." },
        add_dirs: { type: "array", items: { type: "string" } },
        images: { type: "array", items: { type: "string" } },
        enable_features: { type: "array", items: { type: "string" } },
        disable_features: { type: "array", items: { type: "string" } },
        extra_config: { type: "array", items: { type: "string" } },
        ...SUBAGENT_CONFIG_PROPS,
        cols: { type: "number" },
        rows: { type: "number" },
        wait_ms: { type: "number", description: "Max wait before capturing initial screen (default 3000)." },
        wait_for_stable: {
          type: "boolean",
          description: "Wait until terminal output settles instead of fixed sleep (default true).",
        },
        strip_ansi: { type: "boolean", description: "Strip ANSI escape codes (default true)." },
      },
    },
  },
  {
    name: "codex_interactive_send",
    description:
      "Send text and/or special keys (e.g. Enter, Escape, C-c, Down) to an interactive Codex tmux session and return the settled, ANSI-cleaned terminal screen.",
    inputSchema: {
      type: "object",
      properties: {
        session_name: { type: "string", description: "Interactive session name." },
        text: { type: "string", description: "Literal text to type." },
        press_enter: { type: "boolean", description: "Press Enter after typing `text` (default true)." },
        keys: {
          type: "array",
          items: { type: "string" },
          description: "Optional tmux key names to send (e.g. ['C-c'], ['Escape'], ['Down', 'Enter']).",
        },
        wait_ms: { type: "number", description: "Max milliseconds to wait for output to settle (default 3500)." },
        stable_ms: { type: "number", description: "Quiet window to consider screen settled (default 700)." },
        wait_for_stable: { type: "boolean", description: "Return once output settles (default true)." },
        capture_lines: { type: "number", description: "Scrollback lines to capture (default 120)." },
        strip_ansi: { type: "boolean", description: "Strip ANSI escape codes (default true)." },
      },
      required: ["session_name"],
    },
  },
  {
    name: "codex_interactive_read",
    description:
      "Read the ANSI-cleaned terminal screen of an interactive Codex tmux session, or list all active managed Codex TUI sessions when `session_name` is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        session_name: { type: "string", description: "Session name (omit to list all sessions)." },
        capture_lines: { type: "number", description: "Scrollback lines to capture (default 120)." },
        strip_ansi: { type: "boolean", description: "Strip ANSI escape codes (default true)." },
      },
    },
  },
  {
    name: "codex_interactive_stop",
    description: "Stop and remove an interactive Codex tmux session.",
    inputSchema: {
      type: "object",
      properties: {
        session_name: { type: "string", description: "Session name to stop." },
      },
      required: ["session_name"],
    },
  },
  {
    name: "codex_health",
    description:
      "Check Codex CLI version, inherited ~/.codex/config.toml defaults, running/persisted jobs, and active interactive tmux sessions.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

const HANDLERS = {
  codex_run: handleCodexRun,
  codex_resume: handleCodexResume,
  codex_fork: handleCodexFork,
  codex_review: handleCodexReview,
  codex_job_status: handleJobStatus,
  codex_job_wait: handleJobWait,
  codex_job_renew: handleJobRenew,
  codex_job_cancel: handleJobCancel,
  codex_sessions: handleSessions,
  codex_thread_read: handleThreadRead,
  codex_queue: handleQueue,
  codex_interactive_start: handleInteractiveStart,
  codex_interactive_send: handleInteractiveSend,
  codex_interactive_read: handleInteractiveRead,
  codex_interactive_stop: handleInteractiveStop,
  codex_health: handleHealth,
};

// ---------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 MCP Transport
// ---------------------------------------------------------------------------

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendMessage({ jsonrpc: "2.0", id, error });
}

async function handleRequest(req) {
  const { id, method, params } = req;

  // Handle client notifications
  if (id === undefined || id === null) {
    if (method === "notifications/cancelled" && params?.requestId !== undefined) {
      const controller = activeRequests.get(params.requestId);
      if (controller) controller.abort();
    }
    return;
  }

  try {
    if (method === "initialize") {
      const clientVersion = params?.protocolVersion || "2024-11-05";
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "resources/list") {
      sendResult(id, { resources: [] });
      return;
    }

    if (method === "prompts/list") {
      sendResult(id, { prompts: [] });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const progressToken = params?._meta?.progressToken ?? null;
      const handler = HANDLERS[toolName];
      if (!handler) {
        sendError(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }

      const controller = new AbortController();
      activeRequests.set(id, controller);
      try {
        const result = await handler(toolArgs, {
          progressToken,
          signal: controller.signal,
        });
        sendResult(id, {
          content: [
            {
              type: "text",
              text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
            },
          ],
          isError: false,
        });
      } catch (toolErr) {
        sendResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: toolErr?.message || String(toolErr) }, null, 2),
            },
          ],
          isError: true,
        });
      } finally {
        activeRequests.delete(id);
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message || "Internal server error");
  }
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[${SERVER_NAME}] Invalid JSON input: ${err.message}\n`);
    return;
  }
  handleRequest(parsed).catch((err) => {
    process.stderr.write(`[${SERVER_NAME}] Unhandled error: ${err?.stack || err}\n`);
  });
});

function shutdown() {
  for (const job of jobs.values()) {
    if (job.status === "running") {
      killChildProcess(job.child);
    }
  }
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
