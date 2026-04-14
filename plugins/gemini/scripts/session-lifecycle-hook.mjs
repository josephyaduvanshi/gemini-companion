#!/usr/bin/env node

// Session lifecycle hook for gemini-companion.
//
// Much simpler than the codex equivalent because we have no shared
// app-server broker to shut down. Responsibilities:
//
//   SessionStart — export GEMINI_COMPANION_SESSION_ID into the session env
//                  file so that child processes can scope jobs.
//   SessionEnd   — terminate any queued/running jobs that belong to this
//                  session and prune them from state.

import fs from "node:fs";
import process from "node:process";

import { terminateProcessTree } from "./lib/process.mjs";
import { loadState, resolveStateFile, saveState } from "./lib/state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

export const SESSION_ID_ENV = "GEMINI_COMPANION_SESSION_ID";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

function readHookInput() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ${name}=${shellEscape(value)}\n`, "utf8");
}

async function waitForProcessExit(pid, { timeoutMs = 2000, pollMs = 100 } = {}) {
  if (!pid || !Number.isFinite(pid)) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      // ESRCH means the process is gone.
      if (err && typeof err === "object" && err.code === "ESRCH") return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function cleanupSessionJobs(cwd, sessionId) {
  if (!cwd || !sessionId) return;

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) return;

  const state = loadState(workspaceRoot);
  const ownedJobs = state.jobs.filter((job) => job.sessionId === sessionId);
  if (ownedJobs.length === 0) return;

  for (const job of ownedJobs) {
    if (job.status === "queued" || job.status === "running") {
      const pid = job.pid ?? Number.NaN;
      try {
        terminateProcessTree(pid);
      } catch {
        // Ignore teardown failures during session shutdown.
      }
      // Wait for the child process tree to actually exit before moving
      // on — returning while children are still alive leaves orphans.
      await waitForProcessExit(pid, { timeoutMs: 2000, pollMs: 100 });
    }
  }

  saveState(workspaceRoot, {
    ...state,
    jobs: state.jobs.filter((job) => job.sessionId !== sessionId)
  });
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  await cleanupSessionJobs(cwd, input.session_id || process.env[SESSION_ID_ENV]);
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
