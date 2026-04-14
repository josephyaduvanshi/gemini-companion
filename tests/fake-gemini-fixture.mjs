// Emits a small, controllable fake "gemini" binary for use in tests.
//
// The fake binary is a Node script that prints a canned stream-json
// transcript to stdout in Gemini CLI's actual flat event format
// (init/message/tool_use/tool_result/result/error). It honors the
// scenario label passed via FAKE_GEMINI_MODE env var and inspects a
// few CLI flags so tests can assert spawn-arg behavior (--resume,
// --model, --approval-mode).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const FAKE_GEMINI_SOURCE = String.raw`// Auto-generated fake gemini binary for gemini-companion tests.
// Invoked by the sibling shell shim (./gemini) via \`node gemini.mjs "$@"\`.
import process from "node:process";
import fs from "node:fs";

const mode = process.env.FAKE_GEMINI_MODE || "success";

function ts() {
  return new Date().toISOString();
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

// Handle --version eagerly.
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stdout.write("fake-gemini 0.0.1\n");
  process.exit(0);
}

// Handle --list-sessions / --help short-circuits.
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write("Usage: gemini [options]\n");
  process.exit(0);
}

// Optional stderr dump for tests that need to verify stderr capture.
if (process.env.FAKE_GEMINI_STDERR) {
  process.stderr.write(process.env.FAKE_GEMINI_STDERR + "\n");
}

// Parse a small subset of args. argv layout is: [node, script, ...flags].
const args = process.argv.slice(2);
function flagValue(name, short) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name || (short && args[i] === short)) {
      return args[i + 1];
    }
  }
  return null;
}
function hasFlag(name) {
  return args.includes(name);
}

const promptArg = flagValue("--prompt", "-p");
const resumeArg = flagValue("--resume", "-r");
const modelArg  = flagValue("--model", "-m");
const approvalArg = flagValue("--approval-mode");
const outputFormat = flagValue("--output-format", "-o");

// Drain stdin so the parent can call stdin.end() cleanly. Gemini accepts
// the prompt either via -p or appended to stdin.
let stdinBuffer = "";
process.stdin.on("data", (chunk) => { stdinBuffer += String(chunk); });

function readFileSafe(p) {
  if (!p) return null;
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function dumpArgsIfRequested() {
  if (!process.env.FAKE_GEMINI_DUMP_ARGS) return;
  // Snapshot the env-var-pointed temp files NOW (before the parent's
  // cleanup callback removes them after the child exits). We embed file
  // contents in the dump so tests don't race the cleanup.
  const sysMdPath      = process.env.GEMINI_SYSTEM_MD ?? null;
  const settingsPath   = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? null;
  try {
    fs.writeFileSync(process.env.FAKE_GEMINI_DUMP_ARGS, JSON.stringify({
      args,
      stdin: stdinBuffer,
      env: {
        GEMINI_SYSTEM_MD:                process.env.GEMINI_SYSTEM_MD ?? null,
        GEMINI_HOME:                     process.env.GEMINI_HOME ?? null,
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? null
      },
      files: {
        systemMd:      readFileSafe(sysMdPath),
        systemSettings: readFileSafe(settingsPath)
      },
      cwd: process.cwd()
    }));
  } catch { /* best effort */ }
}

async function run() {
  await new Promise((resolve) => {
    process.stdin.on("end", resolve);
    // If stdin is already closed (no piped input), resolve immediately.
    if (process.stdin.readableEnded) resolve();
  });

  // Dump args + stdin AFTER stdin is fully drained so tests can assert
  // what the adapter actually wrote.
  dumpArgsIfRequested();

  const sessionId = resumeArg && resumeArg !== "latest"
    ? String(resumeArg)
    : "fake-session-00000000";
  const model = modelArg || "fake-gemini-flash";

  // Stalling mode: emit init then hang forever. Used to test cancellation.
  if (mode === "stall") {
    emit({ type: "init", timestamp: ts(), session_id: sessionId, model });
    emit({ type: "message", timestamp: ts(), role: "user", content: promptArg || stdinBuffer || "" });
    // Keep stdin/stdout alive until parent kills us.
    setInterval(() => {}, 60_000);
    return;
  }

  emit({ type: "init", timestamp: ts(), session_id: sessionId, model });
  emit({ type: "message", timestamp: ts(), role: "user", content: promptArg || stdinBuffer || "" });

  if (mode === "error") {
    emit({ type: "error", timestamp: ts(), message: "Simulated gemini failure." });
    emit({
      type: "result",
      timestamp: ts(),
      status: "error",
      stats: {
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        duration_ms: 12,
        tool_calls: 0,
        models: {}
      }
    });
    process.exit(1);
  }

  if (mode === "turn-limit") {
    emit({ type: "error", timestamp: ts(), message: "Maximum session turns reached." });
    process.exit(53);
  }

  if (mode === "empty") {
    // No assistant output at all, no result envelope. Used to test the
    // adapter's "empty stdout + stderr → meaningful Error" path.
    process.exit(1);
  }

  if (mode === "tool-call") {
    // write_file tool call so adapters can populate touchedFiles.
    emit({
      type: "message",
      timestamp: ts(),
      role: "assistant",
      content: "I'll write the file. ",
      delta: true
    });
    emit({
      type: "tool_use",
      timestamp: ts(),
      tool: "write_file",
      input: { file_path: "src/foo.js", content: "export const x = 1;\n" },
      id: "tool-1"
    });
    emit({
      type: "tool_result",
      timestamp: ts(),
      tool: "write_file",
      output: "wrote 23 bytes",
      id: "tool-1"
    });
    emit({
      type: "message",
      timestamp: ts(),
      role: "assistant",
      content: "Wrote src/foo.js."
    });
    emit({
      type: "result",
      timestamp: ts(),
      status: "success",
      stats: {
        total_tokens: 42,
        input_tokens: 30,
        output_tokens: 12,
        duration_ms: 80,
        tool_calls: 1,
        models: { "gemini-2.5-flash": { total_tokens: 42, input_tokens: 30, output_tokens: 12 } }
      }
    });
    process.exit(0);
  }

  if (mode === "partial-only") {
    // Only delta chunks; no final non-delta message. The adapter should
    // accumulate the deltas as the final message.
    emit({ type: "message", timestamp: ts(), role: "assistant", content: "hello ", delta: true });
    emit({ type: "message", timestamp: ts(), role: "assistant", content: "world",  delta: true });
    emit({
      type: "result",
      timestamp: ts(),
      status: "success",
      stats: {
        total_tokens: 7,
        input_tokens: 5,
        output_tokens: 2,
        duration_ms: 25,
        tool_calls: 0,
        models: { "gemini-2.5-flash": { total_tokens: 7, input_tokens: 5, output_tokens: 2 } }
      }
    });
    process.exit(0);
  }

  if (mode === "resume") {
    // Echo the resumed session_id in the init event.
    // (Already done above.) Otherwise behaves like success.
  }

  if (mode === "review") {
    emit({
      type: "message",
      timestamp: ts(),
      role: "assistant",
      content: "## Review findings\nNo issues found."
    });
    emit({
      type: "result",
      timestamp: ts(),
      status: "success",
      stats: {
        total_tokens: 50,
        input_tokens: 40,
        output_tokens: 10,
        duration_ms: 60,
        tool_calls: 0,
        models: { "gemini-2.5-flash": { total_tokens: 50, input_tokens: 40, output_tokens: 10 } }
      }
    });
    process.exit(0);
  }

  // Default "success" scenario: streamed deltas + final full message.
  emit({ type: "message", timestamp: ts(), role: "assistant", content: "hello ", delta: true });
  emit({ type: "message", timestamp: ts(), role: "assistant", content: "world",  delta: true });
  emit({ type: "message", timestamp: ts(), role: "assistant", content: "hello world" });
  emit({
    type: "result",
    timestamp: ts(),
    status: "success",
    stats: {
      total_tokens: 7,
      input_tokens: 5,
      output_tokens: 2,
      duration_ms: 25,
      tool_calls: 0,
      models: { "gemini-2.5-flash": { total_tokens: 7, input_tokens: 5, output_tokens: 2 } }
    }
  });
  process.exit(0);
}

run().catch((err) => {
  process.stderr.write(String(err?.message ?? err) + "\n");
  process.exit(2);
});
`;

export function installFakeGemini(dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-companion-fake-"))) {
  // Write the ESM script as gemini.mjs so Node doesn't have to guess the
  // module type. The actual "gemini" binary is a thin shell/cmd shim that
  // execs `node gemini.mjs "$@"`. Without this two-file setup, spawning
  // a shebang script without a nearby package.json fails on Node 18/20
  // with "Cannot use import statement outside a module".
  const scriptPath = path.join(dir, "gemini.mjs");
  fs.writeFileSync(scriptPath, FAKE_GEMINI_SOURCE, "utf8");

  const binPath = path.join(dir, os.platform() === "win32" ? "gemini.cmd" : "gemini");
  if (os.platform() === "win32") {
    fs.writeFileSync(binPath, `@echo off\r\nnode "${scriptPath}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(
      binPath,
      `#!/bin/sh\nexec node "${scriptPath}" "$@"\n`,
      "utf8"
    );
    fs.chmodSync(binPath, 0o755);
  }
  return { dir, binPath, scriptPath };
}
