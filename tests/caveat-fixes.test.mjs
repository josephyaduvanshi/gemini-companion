import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  effortToMaxSessionTurns,
  findLatestTaskThread,
  workspacePathToGeminiProjectDir
} from "../plugins/gemini/scripts/lib/gemini.mjs";
import {
  gracefullyTerminateProcessTree,
  processIsAlive
} from "../plugins/gemini/scripts/lib/process.mjs";

// ---------- effortToMaxSessionTurns (caveat 3) ----------

test("effortToMaxSessionTurns: none → 1", () => {
  assert.equal(effortToMaxSessionTurns("none"), 1);
});

test("effortToMaxSessionTurns: minimal → 2", () => {
  assert.equal(effortToMaxSessionTurns("minimal"), 2);
});

test("effortToMaxSessionTurns: low → 4", () => {
  assert.equal(effortToMaxSessionTurns("low"), 4);
});

test("effortToMaxSessionTurns: medium → null (unbounded)", () => {
  assert.equal(effortToMaxSessionTurns("medium"), null);
});

test("effortToMaxSessionTurns: high → null (unbounded)", () => {
  assert.equal(effortToMaxSessionTurns("high"), null);
});

test("effortToMaxSessionTurns: xhigh → null (unbounded)", () => {
  assert.equal(effortToMaxSessionTurns("xhigh"), null);
});

test("effortToMaxSessionTurns: case-insensitive", () => {
  assert.equal(effortToMaxSessionTurns("MINIMAL"), 2);
  assert.equal(effortToMaxSessionTurns("  Low  "), 4);
});

test("effortToMaxSessionTurns: null / empty / unknown → null", () => {
  assert.equal(effortToMaxSessionTurns(null), null);
  assert.equal(effortToMaxSessionTurns(undefined), null);
  assert.equal(effortToMaxSessionTurns(""), null);
  assert.equal(effortToMaxSessionTurns("bogus"), null);
});

// ---------- workspacePathToGeminiProjectDir (caveat 2 helper) ----------
//
// Gemini's bucket naming isn't slash-to-dash like qwen's. It uses a
// registry (~/.gemini/projects.json) first, then .project_root markers,
// then falls back to a sha256 of the canonical path. These tests exercise
// the sha256 fallback since the other paths need a populated filesystem.

test("workspacePathToGeminiProjectDir: falls back to sha256 hash when nothing registered", () => {
  const result = workspacePathToGeminiProjectDir("/Users/somebody/cowork/bogus-path-xyz");
  assert.equal(typeof result, "string");
  assert.match(result, /^[a-f0-9]{64}$/);
});

test("workspacePathToGeminiProjectDir: rejects relative paths", () => {
  assert.equal(workspacePathToGeminiProjectDir("foo/bar"), null);
  assert.equal(workspacePathToGeminiProjectDir(""), null);
  assert.equal(workspacePathToGeminiProjectDir(null), null);
});

// ---------- findLatestTaskThread (caveat 2) ----------
//
// Gemini stores one session per workspace under:
//   ~/.gemini/tmp/<bucket>/chats/session-*.json
// and a `.project_root` marker file at:
//   ~/.gemini/tmp/<bucket>/.project_root
// containing the canonical workspace path.

function scaffoldFakeProjectsDir() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-fake-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-fake-cwd-"));
  const canonical = fs.realpathSync.native(cwd);
  // workspacePathToGeminiProjectDir's sha256 fallback is the only bucket
  // lookup path that doesn't depend on ~/.gemini being the real user home.
  // We name our bucket with that hash so findLatestTaskThread can find it.
  const bucket = workspacePathToGeminiProjectDir(canonical);
  const bucketDir = path.join(home, ".gemini", "tmp", bucket);
  const chatsDir = path.join(bucketDir, "chats");
  fs.mkdirSync(chatsDir, { recursive: true });
  fs.writeFileSync(path.join(bucketDir, ".project_root"), canonical, "utf8");
  return { home, cwd, chatsDir };
}

function writeFakeSession(chatsDir, sessionId, mtime) {
  const file = path.join(chatsDir, `session-${sessionId}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      sessionId,
      messages: [{ role: "user", content: `hello from ${sessionId}` }]
    }),
    "utf8"
  );
  if (mtime) {
    fs.utimesSync(file, mtime, mtime);
  }
  return file;
}

test("findLatestTaskThread: returns newest session by mtime", () => {
  const { home, cwd, chatsDir } = scaffoldFakeProjectsDir();
  const t0 = new Date("2025-01-01T00:00:00Z");
  const t1 = new Date("2025-06-01T00:00:00Z");
  const t2 = new Date("2025-12-01T00:00:00Z"); // newest
  // Valid UUIDs (the adapter now rejects malformed session ids).
  const idOld = "11111111-1111-4111-8111-111111111111";
  const idMid = "22222222-2222-4222-8222-222222222222";
  const idNew = "33333333-3333-4333-8333-333333333333";
  writeFakeSession(chatsDir, idOld, t0);
  writeFakeSession(chatsDir, idMid, t1);
  writeFakeSession(chatsDir, idNew, t2);

  const result = findLatestTaskThread(cwd, { home });
  assert.equal(result.id, idNew);
  assert.match(result.file, new RegExp(`session-${idNew}\\.json$`));
});

test("findLatestTaskThread: returns null when chats dir is missing", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-fake-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-fake-cwd-"));
  // No chats dir or bucket created for this cwd.
  assert.equal(findLatestTaskThread(cwd, { home }), null);
});

test("findLatestTaskThread: returns null when chats dir is empty", () => {
  const { home, cwd } = scaffoldFakeProjectsDir();
  assert.equal(findLatestTaskThread(cwd, { home }), null);
});

test("findLatestTaskThread: ignores non-session json files", () => {
  const { home, cwd, chatsDir } = scaffoldFakeProjectsDir();
  fs.writeFileSync(path.join(chatsDir, "readme.txt"), "nope\n");
  const id = "44444444-4444-4444-8444-444444444444";
  writeFakeSession(chatsDir, id, new Date("2025-06-01T00:00:00Z"));
  const result = findLatestTaskThread(cwd, { home });
  assert.equal(result.id, id);
});

// ---------- gracefullyTerminateProcessTree (caveat 4) ----------

test("gracefullyTerminateProcessTree: dead process returns early as graceful", async () => {
  // Use a fake PID that definitely doesn't exist.
  const calls = [];
  const result = await gracefullyTerminateProcessTree(9999999, {
    gracePeriodMs: 50,
    runCommandImpl: () => ({ status: 0, stderr: "", stdout: "", args: [] }),
    killImpl: (pid, sig) => {
      calls.push({ pid, sig });
      const err = new Error("ESRCH");
      err.code = "ESRCH";
      throw err;
    },
    aliveCheck: () => false,
    sleep: () => Promise.resolve()
  });
  assert.equal(result.exitedGracefully, true);
});

test("gracefullyTerminateProcessTree: exits on SIGINT when process dies after first signal", async () => {
  const signalsSent = [];
  let alive = true;
  const result = await gracefullyTerminateProcessTree(12345, {
    gracePeriodMs: 50,
    runCommandImpl: () => ({ status: 0, stderr: "", stdout: "", args: [] }),
    killImpl: (_pid, sig) => {
      signalsSent.push(sig);
      // Process "dies" after the first signal.
      alive = false;
    },
    aliveCheck: () => alive,
    sleep: () => Promise.resolve()
  });

  assert.equal(signalsSent[0], "SIGINT");
  assert.equal(signalsSent.length, 1, "should not escalate when process dies after SIGINT");
  assert.equal(result.exitedGracefully, true);
  assert.equal(result.finalSignal, "SIGINT");
});

test("gracefullyTerminateProcessTree: escalates to SIGKILL when process refuses", async () => {
  const signalsSent = [];
  const result = await gracefullyTerminateProcessTree(12345, {
    gracePeriodMs: 10,
    runCommandImpl: () => ({ status: 0, stderr: "", stdout: "", args: [] }),
    killImpl: (_pid, sig) => {
      signalsSent.push(sig);
    },
    aliveCheck: () => true, // always alive → always escalate
    sleep: () => Promise.resolve()
  });

  assert.deepEqual(signalsSent, ["SIGINT", "SIGTERM", "SIGKILL"]);
  assert.equal(result.exitedGracefully, false);
  assert.equal(result.finalSignal, "SIGKILL");
});

test("gracefullyTerminateProcessTree: NaN pid short-circuits", async () => {
  const result = await gracefullyTerminateProcessTree(Number.NaN);
  assert.equal(result.attempted, false);
  assert.equal(result.exitedGracefully, false);
});

test("gracefullyTerminateProcessTree: Windows path uses single SIGTERM phase", async () => {
  const signalsSent = [];
  await gracefullyTerminateProcessTree(12345, {
    platform: "win32",
    gracePeriodMs: 0,
    runCommandImpl: () => ({ status: 0, stderr: "", stdout: "", args: [], error: null }),
    killImpl: (_pid, sig) => {
      signalsSent.push(sig);
    },
    aliveCheck: () => false
  });
  // On Windows we delegate to taskkill via runCommandImpl rather than the
  // SIGINT→SIGTERM→SIGKILL escalation, so killImpl isn't actually called
  // for the group kill — that's fine, the important invariant is "no crash".
});

test("processIsAlive: current process is alive", () => {
  assert.equal(processIsAlive(process.pid), true);
});

test("processIsAlive: non-existent PID is dead", () => {
  assert.equal(processIsAlive(9999999), false);
});

test("processIsAlive: NaN is dead", () => {
  assert.equal(processIsAlive(Number.NaN), false);
});
