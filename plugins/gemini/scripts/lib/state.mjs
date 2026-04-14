import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const FALLBACK_STATE_ROOT_DIR = path.join(os.tmpdir(), "gemini-companion");
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;

// Atomic write helper: write to a pid/time-stamped temp file in the same
// directory, then rename into place. Rename is atomic on POSIX (and on
// Windows if the destination exists). This prevents torn writes when
// multiple Claude sessions persist state concurrently.
function writeAtomicSync(targetPath, data, encoding = "utf8") {
  const dir = path.dirname(targetPath);
  const tmp = path.join(dir, `${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, data, encoding);
  try {
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {},
    jobs: []
  };
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
  return path.join(stateRoot, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

function mergeLoadedState(parsed) {
  return {
    ...defaultState(),
    ...parsed,
    config: {
      ...defaultState().config,
      ...(parsed.config ?? {})
    },
    jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
  };
}

function tryReadStateFile(filePath) {
  if (!fs.existsSync(filePath)) return { ok: false, parsed: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, parsed: null };
    }
    return { ok: true, parsed };
  } catch {
    return { ok: false, parsed: null };
  }
}

// Load state from disk with a multi-step recovery path:
//   1. Read state.json. If it parses, return it.
//   2. If it doesn't parse, try state.json.bak (written on every
//      successful saveState).
//   3. If no valid backup either, quarantine the corrupt file as
//      state.json.corrupt-<timestamp>, log loudly to stderr, and
//      return defaultState. This is the only path that silently
//      degrades to empty — and we only hit it when both the live
//      file and the backup are unusable.
//
// The return value also carries an `_integrity` marker so saveState
// can refuse to overwrite a corrupt file without an explicit
// quarantine step. Callers outside this module don't need to read it.
export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return { ...defaultState(), _integrity: "fresh" };
  }

  const primary = tryReadStateFile(stateFile);
  if (primary.ok) {
    return { ...mergeLoadedState(primary.parsed), _integrity: "ok" };
  }

  // Primary parse failed. Try the .bak backup before anything destructive.
  const backupFile = `${stateFile}.bak`;
  const backup = tryReadStateFile(backupFile);
  if (backup.ok) {
    process.stderr.write(
      `[gemini-companion] state.json is corrupt; recovered from ${backupFile}\n`
    );
    return { ...mergeLoadedState(backup.parsed), _integrity: "recovered-from-bak" };
  }

  // No usable backup either. Quarantine the corrupt file so the next
  // saveState doesn't silently overwrite it with an empty state.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const quarantinePath = `${stateFile}.corrupt-${stamp}`;
  try {
    fs.renameSync(stateFile, quarantinePath);
    process.stderr.write(
      `[gemini-companion] state.json is corrupt AND no valid .bak present; quarantined at ${quarantinePath}. Starting from empty state.\n`
    );
  } catch (err) {
    process.stderr.write(
      `[gemini-companion] state.json is corrupt AND no valid .bak present; quarantine rename failed (${err?.message ?? err}). Starting from empty state.\n`
    );
  }
  return { ...defaultState(), _integrity: "quarantined" };
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function saveState(cwd, state) {
  const previous = loadState(cwd);
  const previousJobs = previous.jobs;
  ensureStateDir(cwd);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }

  // Before clobbering the live state.json, snapshot the current parsed
  // contents to state.json.bak so loadState has a recovery target if
  // a subsequent write is torn. We only back up when the *current*
  // file parses cleanly — we never promote a corrupt file to a backup.
  const stateFile = resolveStateFile(cwd);
  if (previous._integrity === "ok" && fs.existsSync(stateFile)) {
    try {
      fs.copyFileSync(stateFile, `${stateFile}.bak`);
    } catch {
      /* best-effort; a failed backup should not block the write */
    }
  }

  writeAtomicSync(stateFile, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
  return nextState;
}

export function updateState(cwd, mutate) {
  const state = loadState(cwd);
  mutate(state);
  return saveState(cwd, state);
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

// Reaping sweep: detached background workers spawned with `detached:true`
// + `stdio:"ignore"` can die silently if the parent Claude Code session
// goes away. On every read, probe each running job's PID with signal 0;
// if the process is gone, flip the job to "failed" so stale entries
// don't appear as "running" in /gemini:status forever.
function reapStaleRunningJobs(cwd, state) {
  if (!Array.isArray(state?.jobs) || state.jobs.length === 0) return state;
  let mutated = false;
  const timestamp = nowIso();
  const STALE_NOTE = "Worker process exited without recording result";
  const nextJobs = state.jobs.map((job) => {
    if (job?.status !== "running") return job;
    const pid = typeof job.pid === "number" && Number.isFinite(job.pid) ? job.pid : null;
    if (!pid) return job;
    try {
      process.kill(pid, 0);
      return job; // still alive
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : null;
      if (code !== "ESRCH") {
        // EPERM means it exists but we can't signal it — leave it alone.
        return job;
      }
      mutated = true;
      // Temp paths the worker registered but never got a chance to
      // clean up (e.g. SIGKILLed before its own exit handler ran).
      // Rm them here so /tmp doesn't accumulate orphans.
      if (Array.isArray(job.tempPaths)) {
        for (const p of job.tempPaths) {
          if (typeof p === "string" && p) {
            try {
              fs.rmSync(p, { recursive: true, force: true });
            } catch {
              /* best-effort */
            }
          }
        }
      }
      return {
        ...job,
        status: "failed",
        error: job.error ?? STALE_NOTE,
        note: job.note ?? STALE_NOTE,
        exitCode: typeof job.exitCode === "number" ? job.exitCode : null,
        completedAt: job.completedAt ?? timestamp,
        updatedAt: timestamp,
        tempPaths: []
      };
    }
  });
  if (!mutated) return state;
  const nextState = { ...state, jobs: nextJobs };
  // Persist the reaped state so subsequent reads don't re-scan.
  try {
    ensureStateDir(cwd);
    writeAtomicSync(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
  } catch {
    /* best-effort; return in-memory state either way */
  }
  return nextState;
}

export function listJobs(cwd) {
  const state = loadState(cwd);
  const reaped = reapStaleRunningJobs(cwd, state);
  return reaped.jobs;
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeAtomicSync(jobFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
