import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  runGeminiTurn,
  runGeminiReview
} from "../plugins/gemini/scripts/lib/gemini.mjs";
import { installFakeGemini } from "./fake-gemini-fixture.mjs";

function freshCwd() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gemini-runtime-"));
}

function newDumpPath() {
  const f = path.join(os.tmpdir(), `gemini-dump-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  return f;
}

function readDump(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

test("runGeminiTurn: default success scenario streams text deltas + final message", async () => {
  const { binPath } = installFakeGemini();
  const events = [];
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "say hi",
    env: { ...process.env, GEMINI_BIN: binPath },
    onProgress: (event) => events.push(event)
  });

  assert.equal(result.status, 0, `expected success, got stderr=${result.stderr}`);
  assert.equal(result.finalMessage, "hello world");
  assert.equal(result.threadId, "fake-session-00000000");
  assert.ok(result.usage, "usage stats should be populated");
  assert.equal(result.usage.total_tokens, 7);
  assert.ok(result.durationMs > 0);

  const phases = events.map((e) => e.phase).filter(Boolean);
  assert.ok(phases.includes("starting"), `missing starting phase, got ${phases.join(",")}`);
  assert.ok(phases.includes("done"), `missing done phase, got ${phases.join(",")}`);
});

test("runGeminiTurn: partial-only deltas accumulate when no final non-delta message", async () => {
  const { binPath } = installFakeGemini();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "stream",
    env: { ...process.env, GEMINI_BIN: binPath, FAKE_GEMINI_MODE: "partial-only" }
  });

  assert.equal(result.status, 0);
  assert.equal(result.finalMessage, "hello world");
});

test("runGeminiTurn: tool_use events populate toolCalls + write tools populate touchedFiles", async () => {
  const { binPath } = installFakeGemini();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "write something",
    env: { ...process.env, GEMINI_BIN: binPath, FAKE_GEMINI_MODE: "tool-call" }
  });

  assert.equal(result.status, 0);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, "write_file");
  assert.equal(result.toolCalls[0].id, "tool-1");
  assert.deepEqual(result.toolCalls[0].input, { file_path: "src/foo.js", content: "export const x = 1;\n" });
  assert.ok(result.touchedFiles.includes("src/foo.js"), `touchedFiles=${JSON.stringify(result.touchedFiles)}`);
});

test("runGeminiTurn: error scenario returns status 1 with surfaced message", async () => {
  const { binPath } = installFakeGemini();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "break",
    env: { ...process.env, GEMINI_BIN: binPath, FAKE_GEMINI_MODE: "error" }
  });

  assert.equal(result.status, 1);
  assert.ok(result.error);
  assert.match(result.error.message, /Simulated gemini failure/);
});

test("runGeminiTurn: empty stdout + stderr produces a meaningful Error", async () => {
  const { binPath } = installFakeGemini();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "die",
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_MODE: "empty",
      FAKE_GEMINI_STDERR: "boom: fatal init error"
    }
  });

  assert.equal(result.status, 1);
  assert.ok(result.error, "expected an Error to be synthesized from stderr");
  assert.match(result.error.message, /boom: fatal init error/);
});

test("runGeminiTurn: empty prompt throws (no resume)", async () => {
  const { binPath } = installFakeGemini();
  await assert.rejects(
    () =>
      runGeminiTurn(freshCwd(), {
        prompt: "",
        env: { ...process.env, GEMINI_BIN: binPath }
      }),
    /non-empty prompt/
  );
});

test("runGeminiTurn: resumeThreadId adds --resume to spawn args and threads through session_id", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "continue",
    resumeThreadId: "abc-123",
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_MODE: "resume",
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  assert.equal(result.status, 0);
  assert.equal(result.threadId, "abc-123", "fixture echoes the resumed session id");

  const dumped = readDump(dump);
  const idx = dumped.args.indexOf("--resume");
  assert.notEqual(idx, -1, `expected --resume in args, got ${dumped.args.join(" ")}`);
  assert.equal(dumped.args[idx + 1], "abc-123");
});

test("runGeminiTurn: effort=low translates into a max-session-turns budget (temp settings.json)", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "do something cheap",
    effort: "low",
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  assert.equal(result.status, 0);
  const dumped = readDump(dump);
  // The adapter writes a temp settings.json and points
  // GEMINI_CLI_SYSTEM_SETTINGS_PATH at it (the documented per-invocation
  // override mechanism on Gemini v0.37.x). The fixture snapshots the file
  // contents before the adapter's post-exit cleanup removes it.
  const settingsPath = dumped.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  assert.ok(
    settingsPath,
    `expected GEMINI_CLI_SYSTEM_SETTINGS_PATH in spawn env; env=${JSON.stringify(dumped.env)}`
  );
  const settingsBody = dumped.files?.systemSettings;
  assert.ok(settingsBody, `expected settings file contents in dump for ${settingsPath}`);
  assert.match(settingsBody, /maxSessionTurns/, `expected maxSessionTurns in settings, got ${settingsBody}`);
});

test("runGeminiTurn: appendSystemPrompt is prepended to the user prompt (Gemini has no append-system flag)", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  const addendum = "Always speak in haiku.";
  const result = await runGeminiTurn(cwd, {
    prompt: "hello there",
    appendSystemPrompt: addendum,
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  assert.equal(result.status, 0);
  const dumped = readDump(dump);
  // Gemini doesn't expose --append-system-prompt and GEMINI_SYSTEM_MD is a
  // full override (not append). So the adapter prepends the addendum to
  // the user prompt, which we feed via stdin.
  assert.match(
    dumped.stdin,
    /Always speak in haiku/,
    `expected addendum in stdin, got ${JSON.stringify(dumped.stdin)}`
  );
  assert.match(dumped.stdin, /hello there/, "original prompt must still be present");
});

test("runGeminiTurn: systemPrompt (full override) goes through GEMINI_SYSTEM_MD env var", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  const sys = "You are a strict reviewer.";
  const result = await runGeminiTurn(cwd, {
    prompt: "review this",
    systemPrompt: sys,
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  assert.equal(result.status, 0);
  const dumped = readDump(dump);
  const sysPath = dumped.env.GEMINI_SYSTEM_MD;
  assert.ok(sysPath, "expected GEMINI_SYSTEM_MD to be set when systemPrompt is provided");
  const body = dumped.files?.systemMd;
  assert.ok(body, `expected GEMINI_SYSTEM_MD file contents in dump for ${sysPath}`);
  assert.match(body, /strict reviewer/);
});

test("runGeminiTurn: model option flows through to --model arg", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  await runGeminiTurn(cwd, {
    prompt: "hi",
    model: "gemini-2.5-pro",
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  const dumped = readDump(dump);
  const idx = dumped.args.indexOf("--model");
  assert.notEqual(idx, -1, `expected --model in args, got ${dumped.args.join(" ")}`);
  assert.equal(dumped.args[idx + 1], "gemini-2.5-pro");
});

test("runGeminiReview: spawns with --approval-mode yolo and a /review-style prompt", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  const result = await runGeminiReview(cwd, {
    focus: "security",
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_MODE: "review",
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  assert.equal(result.status, 0);
  assert.match(result.finalMessage, /Review findings/);

  const dumped = readDump(dump);
  const approvalIdx = dumped.args.indexOf("--approval-mode");
  assert.notEqual(approvalIdx, -1, `expected --approval-mode in review args, got ${dumped.args.join(" ")}`);
  assert.equal(dumped.args[approvalIdx + 1], "yolo");
});

test("runGeminiTurn: cancellation via onSpawn killing the child resolves with status 1", async () => {
  const { binPath } = installFakeGemini();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "hang",
    env: { ...process.env, GEMINI_BIN: binPath, FAKE_GEMINI_MODE: "stall" },
    onSpawn: (child) => {
      // Give the child a moment to start, then kill it.
      setTimeout(() => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }, 100);
    }
  });

  assert.equal(result.status, 1, `expected cancelled run to surface as status=1, stderr=${result.stderr}`);
});

test("runGeminiTurn: includeDirs flows through to --include-directories arg (single path)", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  await runGeminiTurn(cwd, {
    prompt: "write /tmp/foo.md",
    includeDirs: ["/tmp"],
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  const dumped = readDump(dump);
  const idx = dumped.args.indexOf("--include-directories");
  assert.notEqual(
    idx,
    -1,
    `expected --include-directories in args, got ${dumped.args.join(" ")}`
  );
  assert.equal(dumped.args[idx + 1], "/tmp");
});

test("runGeminiTurn: includeDirs with multiple paths joins as comma-separated list", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  await runGeminiTurn(cwd, {
    prompt: "write files",
    includeDirs: ["/tmp", "/var/log", "/tmp"], // duplicate to verify de-dupe
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  const dumped = readDump(dump);
  const idx = dumped.args.indexOf("--include-directories");
  assert.notEqual(idx, -1, `expected --include-directories in args, got ${dumped.args.join(" ")}`);
  assert.equal(dumped.args[idx + 1], "/tmp,/var/log");
});

test("runGeminiTurn: empty includeDirs list does NOT emit --include-directories", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  await runGeminiTurn(cwd, {
    prompt: "no extra dirs",
    includeDirs: [],
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });

  const dumped = readDump(dump);
  assert.equal(
    dumped.args.indexOf("--include-directories"),
    -1,
    `did not expect --include-directories in args, got ${dumped.args.join(" ")}`
  );
});

test("runGeminiTurn: stats parsing populates durationMs and usage", async () => {
  const { binPath } = installFakeGemini();
  const cwd = freshCwd();
  const result = await runGeminiTurn(cwd, {
    prompt: "stats please",
    env: { ...process.env, GEMINI_BIN: binPath, FAKE_GEMINI_MODE: "tool-call" }
  });

  assert.equal(result.status, 0);
  assert.equal(result.durationMs, 80);
  assert.ok(result.usage, "usage should be populated from stats");
  assert.equal(result.usage.total_tokens, 42);
  assert.equal(result.usage.input_tokens, 30);
  assert.equal(result.usage.output_tokens, 12);
});
