#!/usr/bin/env node
/**
 * End-to-end test suite for codex-controller MCP server v2.3.0.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER_PATH = fileURLToPath(new URL("./codex-mcp-server.mjs", import.meta.url));

function spawnServer() {
  const child = spawn("node", ["--no-warnings", SERVER_PATH], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrLines = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => {
    stderrLines.push(d);
    process.stderr.write(`[server stderr] ${d}`);
  });

  const pending = new Map();
  const progressEvents = [];
  let nextId = 1;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.method === "notifications/progress") {
      progressEvents.push(msg.params);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 180000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function parseToolResult(resp) {
    assert.ok(!resp.error, `RPC error: ${JSON.stringify(resp.error)}`);
    assert.equal(resp.result.isError, false, `Tool error: ${resp.result.content?.[0]?.text}`);
    return JSON.parse(resp.result.content[0].text);
  }

  return { child, rpc, parseToolResult, progressEvents, stderrLines };
}

const tempRepo = join(tmpdir(), `codex-ctrl-review-test-${Date.now()}`);
mkdirSync(tempRepo, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: tempRepo });
execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempRepo });
execFileSync("git", ["config", "user.name", "Test"], { cwd: tempRepo });
writeFileSync(join(tempRepo, "app.js"), "export function add(a, b) { return a + b; }\n");
execFileSync("git", ["add", "app.js"], { cwd: tempRepo });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tempRepo });
// Introduce an obvious uncommitted bug for review
writeFileSync(join(tempRepo, "app.js"), "export function add(a, b) { return a - b; }\n");

const srv = spawnServer();
let persistedJobId = null;

try {
  // 1. Handshake & tool discovery
  const init = await srv.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "2.0.0" },
  });
  assert.equal(init.result.serverInfo.name, "codex-controller");
  assert.equal(init.result.serverInfo.version, "2.3.0");
  srv.child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
  );

  const list = await srv.rpc("tools/list");
  assert.equal(list.result.tools.length, 16, `Expected 16 tools, got ${list.result.tools.length}`);
  const runTool = list.result.tools.find((t) => t.name === "codex_run");
  assert.ok(runTool.inputSchema.properties.subagent_model, "Expected subagent_model on codex_run");
  assert.ok(
    runTool.inputSchema.properties.allow_subagent_model_override,
    "Expected allow_subagent_model_override on codex_run"
  );
  assert.ok(runTool.inputSchema.properties.subagent_roles, "Expected subagent_roles on codex_run");
  assert.ok(
    runTool.inputSchema.properties.reasoning_effort.enum.includes("max"),
    "Expected 'max' in reasoning_effort enum"
  );
  assert.ok(
    list.result.tools.some((t) => t.name === "codex_thread_read"),
    "Expected codex_thread_read tool"
  );
  console.log("PASS 1: MCP initialize & tools/list (16 tools, v2.3.0, subagent schemas verified)");

  // 2. Health check + config.toml awareness + available_models + lease defaults
  const health = srv.parseToolResult(
    await srv.rpc("tools/call", { name: "codex_health", arguments: {} })
  );
  assert.ok(health.codex_version.includes("codex-cli"), `Unexpected version: ${health.codex_version}`);
  assert.equal(health.defaults.timeout_seconds, 1800);
  assert.equal(health.defaults.auto_renew, true);
  assert.equal(health.defaults.max_timeout_seconds, 14400);
  assert.equal(health.defaults.idle_timeout_seconds, 600);
  assert.equal(health.config_defaults?.service_tier, "fast");
  assert.ok(
    Array.isArray(health.available_models) && health.available_models.length > 0,
    `Expected non-empty available_models, got: ${JSON.stringify(health.available_models)}`
  );
  console.log(
    `PASS 2: codex_health (${health.codex_version}, model=${health.config_defaults?.model}, available_models=${health.available_models.length}, multi_agent_v2=${health.config_defaults?.multi_agent_v2?.enabled})`
  );

  // 3. Turn 1: codex_run with native --effort low + progress token + output_file verification
  const run1 = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_run",
      arguments: {
        cwd: "/tmp",
        sandbox: "read-only",
        reasoning_effort: "low",
        prompt: "Remember the code word AURORA-88. Reply with exactly: STORED",
      },
      _meta: { progressToken: "tok-run1" },
    })
  );
  assert.equal(run1.status, "completed");
  assert.equal(run1.service_tier, "fast");
  assert.equal(run1.reasoning_effort, "low");
  assert.ok(run1.thread_id, "Expected thread_id from codex_run");
  assert.ok(run1.final_message.includes("STORED"), `Unexpected reply: ${run1.final_message}`);
  assert.ok(
    !(run1.stderr_tail || "").includes("deprecated"),
    `Found deprecation warning in stderr: ${run1.stderr_tail}`
  );
  assert.ok(run1.output_file && existsSync(run1.output_file), "Expected output_file on disk");
  assert.ok(readFileSync(run1.output_file, "utf8").includes("STORED"));
  assert.ok(
    srv.progressEvents.some((e) => e.progressToken === "tok-run1"),
    "Expected MCP progress notifications for sync codex_run"
  );
  persistedJobId = run1.job_id;
  console.log(
    `PASS 3: codex_run native --effort, no deprecation warning, output_file, progress (${run1.thread_id})`
  );

  // 4. Turn 2: codex_resume (multi-turn memory verification + invalid worktree guard)
  const badResume = await srv.rpc("tools/call", {
    name: "codex_resume",
    arguments: {
      cwd: "/tmp",
      session_id: run1.thread_id,
      worktree: true,
      prompt: "should fail fast",
    },
  });
  assert.equal(badResume.result.isError, true, "Expected codex_resume(worktree:true) to fail fast");
  assert.ok(
    badResume.result.content[0].text.includes("codex_fork"),
    `Expected helpful codex_fork hint, got: ${badResume.result.content[0].text}`
  );

  const run2 = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_resume",
      arguments: {
        cwd: "/tmp",
        session_id: run1.thread_id,
        reasoning_effort: "low",
        prompt: "What was the code word I just gave you? Reply with ONLY the code word.",
      },
    })
  );
  assert.equal(run2.status, "completed");
  assert.ok(run2.final_message.includes("AURORA-88"), `Expected AURORA-88, got: ${run2.final_message}`);
  console.log(`PASS 4: codex_resume multi-turn memory + worktree guard (${run2.final_message.trim()})`);

  // 5. codex_fork (branching memory verification)
  const fork1 = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_fork",
      arguments: {
        cwd: "/tmp",
        session_id: run1.thread_id,
        reasoning_effort: "low",
        ephemeral: true,
        prompt: "Confirm the code word from earlier by replying: FORK:<CODEWORD>",
      },
    })
  );
  assert.equal(fork1.status, "completed");
  assert.ok(fork1.thread_id && fork1.thread_id !== run1.thread_id, "Expected new forked thread_id");
  assert.ok(fork1.final_message.includes("AURORA-88"), `Unexpected fork reply: ${fork1.final_message}`);
  console.log(`PASS 5: codex_fork (${fork1.thread_id} -> ${fork1.final_message.trim()})`);

  // 6. codex_review with BOTH mode='uncommitted' AND custom prompt (previously crashed exit 2!)
  const review1 = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_review",
      arguments: {
        cwd: tempRepo,
        mode: "uncommitted",
        reasoning_effort: "low",
        ephemeral: true,
        prompt: "Check app.js for arithmetic bugs. Be very brief (1-2 sentences).",
      },
    })
  );
  assert.equal(review1.status, "completed", `Review failed: ${JSON.stringify(review1)}`);
  assert.ok(review1.thread_id, "Expected thread_id from JSONL codex_review");
  assert.ok(review1.final_message.length > 0, "Expected non-empty review final_message");
  console.log(`PASS 6: codex_review mode='uncommitted' + prompt JSONL (${review1.thread_id})`);

  // 7. Parallel background workers + codex_job_wait (mode: 'all')
  const [bg1, bg2] = await Promise.all([
    srv
      .rpc("tools/call", {
        name: "codex_run",
        arguments: {
          cwd: "/tmp",
          sandbox: "read-only",
          reasoning_effort: "low",
          ephemeral: true,
          background: true,
          prompt: "Reply with exactly: WORKER_ONE",
        },
      })
      .then(srv.parseToolResult),
    srv
      .rpc("tools/call", {
        name: "codex_run",
        arguments: {
          cwd: "/tmp",
          sandbox: "read-only",
          reasoning_effort: "low",
          ephemeral: true,
          background: true,
          prompt: "Reply with exactly: WORKER_TWO",
        },
      })
      .then(srv.parseToolResult),
  ]);
  assert.equal(bg1.started, true);
  assert.equal(bg2.started, true);

  const waitRes = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_job_wait",
      arguments: {
        job_ids: [bg1.job_id, bg2.job_id],
        mode: "all",
        wait_seconds: 120,
        detail: "compact",
      },
    })
  );
  assert.equal(waitRes.done, true);
  assert.equal(waitRes.summary.completed, 2);
  const combined = waitRes.jobs.map((j) => j.final_message).join(" ");
  assert.ok(combined.includes("WORKER_ONE") && combined.includes("WORKER_TWO"));
  console.log(`PASS 7: parallel workers + codex_job_wait(all) (${bg1.job_id}, ${bg2.job_id})`);

  // 8. codex_job_status detail='full' slicing
  const fullSlice = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_job_status",
      arguments: {
        job_id: run1.job_id,
        detail: "full",
        message_offset: 0,
        message_limit: 500,
      },
    })
  );
  assert.ok(fullSlice.final_message.includes("STORED"));
  assert.ok(Array.isArray(fullSlice.recent_items));
  console.log("PASS 8: codex_job_status detail='full'");

  // 9. codex_sessions local SQLite lookup
  const sessions = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_sessions",
      arguments: { limit: 5 },
    })
  );
  assert.ok(Array.isArray(sessions.sessions) && sessions.sessions.length > 0);
  console.log(`PASS 9: codex_sessions (returned ${sessions.sessions.length} recent threads)`);

  // 10. Interactive tmux session lifecycle + ANSI stripping
  const tui = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_interactive_start",
      arguments: {
        session_name: "selftest-v2",
        cwd: "/tmp",
        sandbox: "read-only",
        wait_ms: 2500,
      },
    })
  );
  assert.equal(tui.session_name, "codex-ctrl-selftest-v2");
  assert.ok(!/\x1B\[/.test(tui.screen), "Expected ANSI-stripped screen output");
  const listTui = srv.parseToolResult(
    await srv.rpc("tools/call", { name: "codex_interactive_read", arguments: {} })
  );
  assert.ok(listTui.sessions.some((s) => s.session_name === "codex-ctrl-selftest-v2"));
  const stopTui = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_interactive_stop",
      arguments: { session_name: "codex-ctrl-selftest-v2" },
    })
  );
  assert.equal(stopTui.stopped, true);
  console.log("PASS 10: interactive tmux start/read/stop with ANSI stripping");

  // 11. Automatic dynamic lease renewal on an active job whose runtime exceeds initial timeout_seconds
  const autoRenewRun = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_run",
      arguments: {
        cwd: "/tmp",
        sandbox: "read-only",
        reasoning_effort: "low",
        ephemeral: true,
        timeout_seconds: 5,
        renew_step_seconds: 15,
        max_timeout_seconds: 90,
        auto_renew: true,
        prompt:
          "Run the shell command `sleep 6 && echo AUTO_RENEW_OK` and once it finishes reply with exactly: AUTO_RENEW_OK",
      },
    })
  );
  assert.equal(
    autoRenewRun.status,
    "completed",
    `Expected auto-renewed job to complete, got: ${JSON.stringify(autoRenewRun)}`
  );
  assert.ok(
    (autoRenewRun.renew_count || 0) >= 1,
    `Expected renew_count >= 1, got: ${JSON.stringify(autoRenewRun)}`
  );
  assert.ok(autoRenewRun.final_message.includes("AUTO_RENEW_OK"));
  console.log(
    `PASS 11: automatic activity-based lease renewal (duration=${autoRenewRun.duration_seconds}s > initial 5s, renew_count=${autoRenewRun.renew_count})`
  );

  // 12. Manual dynamic renewal via codex_job_renew
  const bgRenew = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_run",
      arguments: {
        cwd: "/tmp",
        sandbox: "read-only",
        reasoning_effort: "low",
        ephemeral: true,
        background: true,
        timeout_seconds: 30,
        prompt: "Run `sleep 3 && echo MANUAL_RENEW_OK` and reply MANUAL_RENEW_OK",
      },
    })
  );
  assert.equal(bgRenew.started, true);
  assert.ok(bgRenew.lease && bgRenew.lease.auto_renew === true);

  const renewed = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_job_renew",
      arguments: {
        job_id: bgRenew.job_id,
        extend_seconds: 600,
        idle_timeout_seconds: 600,
      },
    })
  );
  assert.equal(renewed.renewed, true);
  assert.ok(renewed.lease.renew_count >= 1);
  assert.ok(
    renewed.lease.remaining_seconds >= 550,
    `Expected remaining >= 550s, got ${renewed.lease.remaining_seconds}`
  );
  assert.equal(renewed.lease.idle_timeout_seconds, 600);

  const bgRenewDone = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_job_status",
      arguments: { job_id: bgRenew.job_id, wait_seconds: 90 },
    })
  );
  assert.equal(bgRenewDone.status, "completed");
  assert.ok(bgRenewDone.final_message.includes("MANUAL_RENEW_OK"));
  console.log(
    `PASS 12: manual codex_job_renew (+600s, remaining=${renewed.lease.remaining_seconds}s, idle=600s)`
  );

  // 13. output_path direct report delivery (read-only audit)
  const auditRelPath = "reports/audit-selftest.md";
  const auditRun = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_run",
      arguments: {
        cwd: tempRepo,
        sandbox: "read-only",
        reasoning_effort: "low",
        ephemeral: true,
        detail: "compact",
        output_path: auditRelPath,
        prompt: "Write a 2-line markdown audit note containing the token AUDIT_SAVED_OK.",
      },
    })
  );
  assert.equal(auditRun.status, "completed");
  const expectedAuditAbs = join(tempRepo, auditRelPath);
  assert.equal(auditRun.output_path, expectedAuditAbs);
  assert.ok(existsSync(expectedAuditAbs), `Expected audit file at ${expectedAuditAbs}`);
  assert.ok(readFileSync(expectedAuditAbs, "utf8").includes("AUDIT_SAVED_OK"));
  assert.equal(auditRun.git_summary, undefined, "read-only job should omit git_summary by default");
  console.log(`PASS 13: output_path direct file write (${auditRun.output_path_bytes} bytes)`);

  // 14. Automatic before/after git_summary (filters pre-existing dirty app.js, detects new edits)
  const editRun = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_run",
      arguments: {
        cwd: tempRepo,
        sandbox: "workspace-write",
        reasoning_effort: "low",
        ephemeral: true,
        prompt:
          "Create a new file `notes.txt` containing `hello-git-summary`. Do NOT modify `app.js` and do NOT git commit. Reply DONE.",
      },
    })
  );
  assert.equal(editRun.status, "completed");
  assert.ok(editRun.git_summary, "Expected automatic git_summary for write-capable job");
  assert.ok(
    editRun.git_summary.newly_changed_files.includes("notes.txt"),
    `Expected notes.txt in newly_changed_files, got: ${JSON.stringify(editRun.git_summary)}`
  );
  assert.ok(
    !editRun.git_summary.newly_changed_files.includes("app.js"),
    `Pre-existing untouched dirty app.js should not appear in newly_changed_files: ${JSON.stringify(editRun.git_summary)}`
  );
  assert.equal(editRun.git_summary.committed, false);
  console.log(
    `PASS 14: automatic git_summary (newly_changed=${JSON.stringify(editRun.git_summary.newly_changed_files)})`
  );

  // 15. worktree: true automatic path detection + worktree-scoped git_summary
  let createdWorktreePath = null;
  const wtRun = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_run",
      arguments: {
        cwd: tempRepo,
        sandbox: "workspace-write",
        reasoning_effort: "low",
        worktree: true,
        prompt: "Create `wt_marker.txt` containing `IN_WORKTREE` and reply WT_OK. Do not git commit.",
      },
    })
  );
  assert.equal(wtRun.status, "completed", `worktree job failed: ${JSON.stringify(wtRun)}`);
  assert.ok(wtRun.worktree && wtRun.worktree.path, `Expected worktree info: ${JSON.stringify(wtRun)}`);
  createdWorktreePath = wtRun.worktree.path;
  assert.notEqual(createdWorktreePath, tempRepo);
  assert.ok(existsSync(join(createdWorktreePath, "wt_marker.txt")));
  assert.ok(
    wtRun.git_summary && wtRun.git_summary.repo_root === createdWorktreePath,
    `Expected git_summary scoped to worktree, got: ${JSON.stringify(wtRun.git_summary)}`
  );
  assert.ok(wtRun.git_summary.newly_changed_files.includes("wt_marker.txt"));
  // Clean up test worktree
  try {
    execFileSync("git", ["worktree", "remove", "--force", createdWorktreePath], { cwd: tempRepo });
  } catch {
    rmSync(createdWorktreePath, { recursive: true, force: true });
  }
  console.log(`PASS 15: worktree path & scoped git_summary (${createdWorktreePath})`);

  // 16. Real subagent penetration: different subagent_model + inline subagent_roles + tree inspection + codex_thread_read
  const availSlugs = (health.available_models || []).map((m) => m.slug);
  const parentModel =
    process.env.TEST_PARENT_MODEL || health.config_defaults?.model || availSlugs[0] || "gpt-6.3-astra";
  const subagentModel =
    process.env.TEST_SUBAGENT_MODEL ||
    availSlugs.find((s) => s !== parentModel && /sol|mini|flash|nano/i.test(s)) ||
    availSlugs.find((s) => s !== parentModel) ||
    parentModel;
  const subRun = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_run",
      arguments: {
        cwd: "/tmp",
        sandbox: "read-only",
        model: parentModel,
        reasoning_effort: "low",
        subagents: true,
        subagent_model: subagentModel,
        subagent_reasoning_effort: "low",
        allow_subagent_model_override: true,
        subagent_max_threads: 4,
        subagent_max_depth: 1,
        subagent_instructions: "Be ultra-concise.",
        subagent_roles: {
          scout: {
            model: subagentModel,
            reasoning_effort: "low",
            service_tier: "fast",
            sandbox: "read-only",
            description: "Fast lightweight echo scout",
            nickname_candidates: ["ScoutOne"],
          },
        },
        prompt:
          "You MUST call spawn_agent once (do NOT answer directly without spawning a subagent) with a tiny task asking the subagent to reply with the exact token SUBAGENT_PENETRATION_OK. Wait for the subagent's reply, then reply with: PARENT_GOT:<token>",
      },
    })
  );
  assert.equal(subRun.status, "completed", `Subagent run failed: ${JSON.stringify(subRun)}`);
  assert.equal(subRun.model, parentModel);
  assert.equal(subRun.subagent_config?.default_model, subagentModel);
  assert.equal(subRun.subagent_config?.allow_model_override, true);
  assert.ok(
    Array.isArray(subRun.subagents) && subRun.subagents.length >= 1,
    `Expected >=1 spawned subagent in result, got: ${JSON.stringify(subRun)}`
  );
  const childAgent = subRun.subagents[0];
  assert.equal(
    childAgent.model,
    subagentModel,
    `Expected subagent to run on ${subagentModel} (different from parent ${parentModel}), got: ${JSON.stringify(childAgent)}`
  );
  assert.equal(childAgent.parent_session_id, subRun.thread_id);
  console.log(
    `PASS 16: subagent model penetration (parent=${subRun.model} -> child=${childAgent.model}, path=${childAgent.agent_path}, id=${childAgent.session_id})`
  );

  // 17. codex_sessions(parent_session_id) & codex_thread_read penetration into the child subagent
  const childTree = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_sessions",
      arguments: {
        parent_session_id: subRun.thread_id,
        recursive: true,
      },
    })
  );
  assert.ok(
    childTree.total >= 1 && childTree.sessions.some((s) => s.session_id === childAgent.session_id),
    `Expected child thread in codex_sessions(parent_session_id), got: ${JSON.stringify(childTree)}`
  );
  assert.ok(childTree.summary?.models_used?.includes(subagentModel));

  const childRead = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_thread_read",
      arguments: {
        session_id: childAgent.session_id,
        tail_messages: 5,
      },
    })
  );
  assert.equal(childRead.session_id, childAgent.session_id);
  assert.equal(childRead.parent_session_id, subRun.thread_id);
  assert.equal(childRead.model, subagentModel);
  assert.equal(childRead.rollout_available, true);
  assert.ok(
    childRead.final_message.includes("SUBAGENT_PENETRATION_OK"),
    `Expected SUBAGENT_PENETRATION_OK in child final_message, got: ${JSON.stringify(childRead)}`
  );

  const parentRead = srv.parseToolResult(
    await srv.rpc("tools/call", {
      name: "codex_thread_read",
      arguments: {
        session_id: subRun.thread_id,
        include_children: true,
      },
    })
  );
  assert.ok(
    Array.isArray(parentRead.children) &&
      parentRead.children.some((c) => c.session_id === childAgent.session_id),
    `Expected child in parent codex_thread_read.children, got: ${JSON.stringify(parentRead)}`
  );
  console.log(
    `PASS 17: codex_sessions(parent_session_id) + codex_thread_read penetrated child transcript (${childRead.final_message.trim()})`
  );
} finally {
  srv.child.kill("SIGTERM");
}

// 18. Persistence across MCP server restart
const srv2 = spawnServer();
try {
  await srv2.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client-restart", version: "2.3.0" },
  });
  const reloaded = srv2.parseToolResult(
    await srv2.rpc("tools/call", {
      name: "codex_job_status",
      arguments: { job_id: persistedJobId },
    })
  );
  assert.equal(reloaded.job_id, persistedJobId);
  assert.equal(reloaded.status, "completed");
  assert.ok(reloaded.final_message.includes("STORED"));
  console.log(`PASS 18: disk persistence across MCP server restart (${persistedJobId})`);
  console.log("\nALL 18 E2E TESTS PASSED!");
} finally {
  srv2.child.kill("SIGTERM");
  rmSync(tempRepo, { recursive: true, force: true });
}
