import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  parseStructuredOutput,
  runGeminiReview,
  validateOutputAgainstSchema
} from "../plugins/gemini/scripts/lib/gemini.mjs";
import { validateBaseRef } from "../plugins/gemini/scripts/lib/git.mjs";
import { loadState, saveState } from "../plugins/gemini/scripts/lib/state.mjs";
import { installFakeGemini } from "./fake-gemini-fixture.mjs";

function freshCwd() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gemini-newfix-"));
}

function newDumpPath() {
  return path.join(os.tmpdir(), `gemini-dump-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
}

function readDump(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function freshDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gemini-state-fix-"));
}

// ---------- State: corruption quarantine + .bak recovery ----------

test("loadState: recovers from .bak when primary file is corrupt", () => {
  const data = freshDataDir();
  process.env.CLAUDE_PLUGIN_DATA = data;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cwd-fix-"));

  // Seed a known-good state, then simulate torn write.
  saveState(cwd, { config: { foo: "bar" }, jobs: [{ id: "j1", status: "completed" }] });
  // Saving a second time copies current good file to .bak before writing.
  saveState(cwd, { config: { foo: "baz" }, jobs: [{ id: "j2", status: "completed" }] });

  // Find the state.json, corrupt it mid-write.
  const stateFile = fs.readdirSync(path.join(data, "state")).flatMap((slug) =>
    fs
      .readdirSync(path.join(data, "state", slug))
      .map((f) => path.join(data, "state", slug, f))
  ).find((p) => p.endsWith("state.json"));
  assert.ok(stateFile, "expected state.json to exist");
  fs.writeFileSync(stateFile, "{not valid json", "utf8");

  // loadState should fall back to the .bak backup, which snapshots the
  // PRIOR good state.json — i.e. the value before the most recent save.
  const recovered = loadState(cwd);
  assert.equal(recovered._integrity, "recovered-from-bak");
  assert.equal(recovered.config.foo, "bar");
});

test("loadState: quarantines unrecoverable corrupt state", () => {
  const data = freshDataDir();
  process.env.CLAUDE_PLUGIN_DATA = data;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cwd-fix-"));

  saveState(cwd, { config: {}, jobs: [] });
  const stateDir = fs.readdirSync(path.join(data, "state"))[0];
  const stateFile = path.join(data, "state", stateDir, "state.json");
  fs.writeFileSync(stateFile, "garbage", "utf8");
  // No .bak exists yet (only one save), so loadState should quarantine.
  const recovered = loadState(cwd);
  assert.equal(recovered._integrity, "quarantined");

  // Quarantine file should exist alongside.
  const siblings = fs.readdirSync(path.dirname(stateFile));
  assert.ok(siblings.some((f) => f.startsWith("state.json.corrupt-")), `expected quarantine file, saw ${siblings.join(",")}`);
});

// ---------- validateBaseRef ----------

test("validateBaseRef: rejects refs with shell metacharacters", () => {
  const cwd = freshCwd();
  assert.throws(() => validateBaseRef(cwd, "main; rm -rf /"), /forbidden characters/);
  assert.throws(() => validateBaseRef(cwd, "$(whoami)"), /forbidden characters/);
  assert.throws(() => validateBaseRef(cwd, "foo`bar`"), /forbidden characters/);
});

test("validateBaseRef: accepts normal branch names", () => {
  const cwd = freshCwd();
  // Need a git repo for check-ref-format to run without error; an empty
  // dir works because check-ref-format doesn't require a repo.
  assert.equal(validateBaseRef(cwd, "main"), "main");
  assert.equal(validateBaseRef(cwd, "feature/foo-bar"), "feature/foo-bar");
});

// ---------- Schema enforcement in parseStructuredOutput ----------

test("parseStructuredOutput: flags schema mismatch as parseError", () => {
  const schema = {
    type: "object",
    required: ["verdict", "summary", "findings"],
    properties: {
      verdict: { type: "string" },
      summary: { type: "string" },
      findings: { type: "array" }
    }
  };
  const res = parseStructuredOutput('{"verdict":"ok"}', { schema });
  assert.equal(res.parsed, null);
  assert.match(res.parseError, /schema validation failed/);
});

test("parseStructuredOutput: accepts a schema-valid payload", () => {
  const schema = {
    type: "object",
    required: ["verdict"],
    properties: { verdict: { type: "string" } }
  };
  const res = parseStructuredOutput('{"verdict":"approve"}', { schema });
  assert.equal(res.parsed.verdict, "approve");
  assert.equal(res.parseError, null);
});

test("validateOutputAgainstSchema: type mismatch", () => {
  const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
  assert.match(
    validateOutputAgainstSchema({ n: "not an int" }, schema),
    /expected type integer/
  );
});

// ---------- runGeminiReview with precollected context uses plan mode ----------

test("runGeminiReview: with context, spawns in --approval-mode plan (read-only)", async () => {
  const { binPath } = installFakeGemini();
  const dump = newDumpPath();
  const cwd = freshCwd();
  const context = {
    repoRoot: cwd,
    branch: "main",
    summary: "test summary",
    changedFiles: [],
    content: "## Git status\nnothing"
  };
  const result = await runGeminiReview(cwd, {
    context,
    env: {
      ...process.env,
      GEMINI_BIN: binPath,
      FAKE_GEMINI_MODE: "review",
      FAKE_GEMINI_DUMP_ARGS: dump
    }
  });
  assert.equal(result.status, 0);
  const dumped = readDump(dump);
  const idx = dumped.args.indexOf("--approval-mode");
  assert.notEqual(idx, -1);
  assert.equal(dumped.args[idx + 1], "plan");
});

// ---------- onTempPaths callback fires ----------

test("runGeminiTurn: onTempPaths publishes temp dir list for settings injection", async () => {
  const { binPath } = installFakeGemini();
  const cwd = freshCwd();
  const { runGeminiTurn } = await import("../plugins/gemini/scripts/lib/gemini.mjs");
  const tempPathsSeen = [];
  await runGeminiTurn(cwd, {
    prompt: "hi",
    effort: "low", // forces a temp settings dir
    env: { ...process.env, GEMINI_BIN: binPath },
    onTempPaths: (paths) => tempPathsSeen.push([...paths])
  });
  // Should have been called at least once with a non-empty list.
  assert.ok(tempPathsSeen.length >= 1, "expected at least one publish");
  assert.ok(tempPathsSeen.some((arr) => arr.length > 0), "expected a non-empty temp path list");
});
