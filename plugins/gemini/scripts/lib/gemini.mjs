// Gemini CLI adapter.
//
// Wraps Google's Gemini CLI (`gemini`, package `@google/gemini-cli`) using
// its `--output-format stream-json` protocol. Per-task process spawning;
// no persistent broker. This is the Gemini-flavoured sibling of the Qwen
// adapter — the public API names are identical (modulo the Qwen→Gemini
// rename) so the rest of the companion needs no special-casing.
//
// ---- Trust boundary caveat (read before adding new "system" knobs) ----
// Gemini CLI has no `--append-system-prompt` flag. Our `appendSystemPrompt`
// and `outputSchema` options are implemented by PREPENDING the addendum to
// the user prompt with a visible separator. This is a best-effort hint to
// the model, NOT an authoritative instruction channel: the trailing user
// content (including any diffs we paste in) can, in principle, tell the
// model to ignore the preamble. We mitigate the highest-risk case —
// outputSchema — by validating the parsed response against the schema
// locally in `parseStructuredOutput`; schema violations surface as a
// parseError and TurnResults driven off them report status=1.
//
// Public API (mirrors the shape expected by gemini-companion.mjs):
//
//   getGeminiAvailability(cwd)    -> { available, detail }
//   getGeminiAuthStatus(cwd)      -> Promise<{ loggedIn, detail, authType }>
//   getDefaultModel(cwd)          -> string | null
//   getSessionRuntimeStatus()     -> { label }
//   runGeminiTurn(cwd, options)   -> Promise<TurnResult>
//   runGeminiReview(cwd, options) -> Promise<TurnResult> (synthesized)
//   interruptGeminiTurn()         -> Promise<{ attempted, interrupted, detail }>
//   parseStructuredOutput(text, meta) -> { parsed, rawOutput, parseError, reasoningSummary }
//   buildPersistentTaskThreadName(prompt) -> string
//   findLatestTaskThread(cwd)     -> { id, file, mtimeMs } | null
//   VALID_REASONING_EFFORTS       -> Set<string>
//   effortToSystemPrompt(effort)  -> string | null
//   effortToMaxSessionTurns(effort) -> number | null
//   DEFAULT_CONTINUE_PROMPT       -> string
//   resolveGeminiBinary(env)      -> string
//   readOutputSchema(schemaPath)  -> object
//   workspacePathToGeminiProjectDir(canonicalAbsPath) -> string | null
//
// TurnResult shape (preserved from the qwen adapter — same keys, same types):
//   {
//     status: 0 | 1,
//     exitCode: number,
//     threadId: string | null,   // Gemini session_id
//     turnId:   string | null,   // first assistant message marker (synthetic)
//     finalMessage: string,      // accumulated assistant text
//     stderr: string,
//     error: Error | null,
//     reasoningSummary: string[],
//     touchedFiles: string[],
//     toolCalls: Array<{ name, id, input }>,
//     usage: object | null,
//     permissionDenials: string[],
//     durationMs: number | null
//   }
//
// === Verified Gemini CLI specifics (gemini v0.37.x, April 2026) ===
//
// Flags actually present: -p/--prompt, -m/--model, --approval-mode (default|
// auto_edit|yolo|plan), -y/--yolo, -r/--resume, -o/--output-format
// (text|json|stream-json), --list-sessions, --include-directories, etc.
//
// Flags NOT present (workarounds below):
//   --max-session-turns        → injected via a temp settings.json pointed to
//                                by GEMINI_CLI_SYSTEM_SETTINGS_PATH (system
//                                tier overrides everything else).
//   --append-system-prompt     → handled by *prepending* the addendum to the
//                                user prompt with a clear separator. We
//                                deliberately avoid GEMINI_SYSTEM_MD because
//                                that is a *full* override, not append, and
//                                would clobber Gemini's built-in core prompt.
//   --include-partial-messages → unnecessary; Gemini already streams partial
//                                text via `delta:true` messages.
//   --chat-recording           → not a thing; Gemini always persists sessions
//                                under ~/.gemini/tmp/<bucket>/chats/.
//
// Stream-json event shape (verified by spawning the real CLI):
//   {"type":"init",   "session_id":"<uuid>","model":"..."}
//   {"type":"message","role":"user","content":"..."}
//   {"type":"message","role":"assistant","content":"...","delta":true}   // text chunk
//   {"type":"message","role":"assistant","content":"..."}                // (rare) final non-delta
//   {"type":"tool_use",   "tool_name":"...","tool_id":"...","parameters":{...}}
//   {"type":"tool_result","tool_id":"...","status":"success|error","output":"..."}
//   {"type":"error","message":"..."}
//   {"type":"result","status":"success|error","stats":{
//       "total_tokens":N,"input_tokens":N,"output_tokens":N,
//       "duration_ms":N,"tool_calls":N,"models":{...}}}
//
// Note: Gemini's deltas are pure text accumulation — there is no separate
// "final full text" event in the common case. We concatenate every assistant
// `content` string into state.finalMessage; if a non-delta assistant message
// shows up later it overrides (treated as authoritative).
//
// Project session directory: ~/.gemini/tmp/<bucket>/chats/session-*.json.
// `<bucket>` is either a friendly slug (from ~/.gemini/projects.json) or
// sha256(canonicalAbsPath). We resolve it by scanning bucket dirs for a
// matching `.project_root` marker file written by the CLI on first use.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { binaryAvailable, runCommand } from "./process.mjs";

const GEMINI_BIN_ENV = "GEMINI_BIN";
const GEMINI_HOME = path.join(os.homedir(), ".gemini");
const GEMINI_SETTINGS_FILE = path.join(GEMINI_HOME, "settings.json");
const GEMINI_OAUTH_FILE = path.join(GEMINI_HOME, "oauth_creds.json");
const GEMINI_PROJECTS_FILE = path.join(GEMINI_HOME, "projects.json");
const GEMINI_TMP_DIR = path.join(GEMINI_HOME, "tmp");

const TASK_THREAD_PREFIX = "Gemini Companion Task";

// Marker prepended to user prompts when we have a system-prompt addendum
// (workaround for the missing --append-system-prompt flag). We use a
// distinctive separator so the model can clearly tell instructions apart
// from the real user request.
const PROMPT_PREAMBLE_HEADER = "### Additional instructions (always honor):";
const PROMPT_PREAMBLE_FOOTER = "### End additional instructions. User request follows:";

export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";

// Effort levels accepted by --effort. Mirrors codex's set so users can type
// the same flags; translated into prompt addenda below.
export const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);

const EFFORT_SYSTEM_PROMPTS = {
  none: "Do not use reasoning. Reply directly without deliberation.",
  minimal: "Use minimal reasoning. Be terse and decisive.",
  low: "Think briefly before answering.",
  // medium = no injection; this is gemini's default behavior.
  medium: null,
  high: "Think carefully and consider multiple angles before answering.",
  xhigh:
    "Think very carefully. Consider edge cases, alternative approaches, and potential pitfalls before answering. Verify your output against the stated requirements before finalizing."
};

export function effortToSystemPrompt(effort) {
  if (effort == null) return null;
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized || normalized === "medium") return null;
  return EFFORT_SYSTEM_PROMPTS[normalized] ?? null;
}

// Effort levels also cap gemini's tool-call budget. Gemini has no
// `--max-session-turns` flag, so this number is consumed in two places:
//   1) Injected into a temp settings.json under `model.maxSessionTurns`
//      and exposed via GEMINI_CLI_SYSTEM_SETTINGS_PATH (hard cap).
//   2) Echoed into the prompt addendum as a soft "after N tool calls,
//      finalize" hint (so the model sees its budget).
//
// "Session turn" mirrors qwen's definition: one user→assistant round
// (tool calls within a round don't count as new turns).
const EFFORT_MAX_TURNS = {
  none: 1,
  minimal: 2,
  low: 4,
  medium: null,
  high: null,
  xhigh: null
};

export function effortToMaxSessionTurns(effort) {
  if (effort == null) return null;
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) return null;
  const turns = EFFORT_MAX_TURNS[normalized];
  return typeof turns === "number" ? turns : null;
}

export function resolveGeminiBinary(env = process.env) {
  return env[GEMINI_BIN_ENV] || "gemini";
}

export function getGeminiAvailability(cwd) {
  return binaryAvailable(resolveGeminiBinary(), ["--version"], { cwd });
}

function readGeminiSettings() {
  try {
    return JSON.parse(fs.readFileSync(GEMINI_SETTINGS_FILE, "utf8"));
  } catch {
    return null;
  }
}

export function getDefaultModel(_cwd) {
  const settings = readGeminiSettings();
  // Per gemini's settings schema (v0.37.x), the default model lives at
  // `model.name`. Some older configs nested it elsewhere; defensively
  // probe a couple of known shapes.
  return (
    settings?.model?.name ??
    settings?.model?.default ??
    settings?.defaultModel ??
    null
  );
}

/**
 * Inspect Gemini's auth state without spawning the CLI whenever possible.
 *
 * Gemini supports three auth flavors (per the docs):
 *   - oauth-personal:  ~/.gemini/oauth_creds.json (free / Google login).
 *   - api-key:         GEMINI_API_KEY env var.
 *   - vertex-ai:       GOOGLE_GENAI_USE_VERTEXAI=true plus GOOGLE_API_KEY
 *                      and/or GOOGLE_APPLICATION_CREDENTIALS.
 *
 * Settings.json may pin a `security.auth.selectedType`; if absent we
 * detect by file/env presence in priority order.
 */
export async function getGeminiAuthStatus(cwd) {
  const settings = readGeminiSettings();
  const selectedType = settings?.security?.auth?.selectedType ?? null;
  const settingsEnv = settings?.env ?? {};
  const hasVar = (name) => Boolean(settingsEnv[name] || process.env[name]);

  // Vertex AI: explicit toggle plus a key/credential.
  const vertexEnabled = String(process.env.GOOGLE_GENAI_USE_VERTEXAI ?? "").toLowerCase() === "true";
  if (selectedType === "vertex-ai" || vertexEnabled) {
    const candidates = ["GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"];
    const found = candidates.find(hasVar);
    if (found) {
      return { loggedIn: true, detail: `vertex-ai auth via ${found}`, authType: "vertex-ai" };
    }
    return {
      loggedIn: false,
      detail: `vertex-ai selected but none of ${candidates.join(", ")} are set`,
      authType: "vertex-ai"
    };
  }

  // Direct Gemini API key.
  if (selectedType === "gemini-api-key" || selectedType === "api-key" || hasVar("GEMINI_API_KEY")) {
    if (hasVar("GEMINI_API_KEY")) {
      return { loggedIn: true, detail: "api-key auth via GEMINI_API_KEY", authType: "api-key" };
    }
    return {
      loggedIn: false,
      detail: "api-key selected but GEMINI_API_KEY is not set",
      authType: "api-key"
    };
  }

  // OAuth (default for the free tier).
  if (selectedType === "oauth-personal" || selectedType == null) {
    if (fs.existsSync(GEMINI_OAUTH_FILE)) {
      return {
        loggedIn: true,
        detail: "oauth-personal credentials present",
        authType: selectedType ?? "oauth-personal"
      };
    }
    // Fall through to the spawn probe below.
  }

  // Last-ditch probe: a `--version` invocation tells us whether the
  // binary at least loads. Gemini has no dedicated `auth status`
  // subcommand, so this is the best we can do without committing to a
  // real prompt.
  const probe = runCommand(resolveGeminiBinary(), ["--version"], { cwd });
  if (probe.error && /** @type {NodeJS.ErrnoException} */ (probe.error).code === "ENOENT") {
    return { loggedIn: false, detail: "gemini CLI not installed", authType: null };
  }
  if (probe.status === 0) {
    return {
      loggedIn: false,
      detail: "no credentials found (run `gemini` once and sign in)",
      authType: selectedType
    };
  }
  return {
    loggedIn: false,
    detail: probe.stderr.trim() || probe.stdout.trim() || "not authenticated",
    authType: selectedType
  };
}

export function getSessionRuntimeStatus(_env, _workspaceRoot) {
  return { label: "direct CLI (stream-json)" };
}

// ---------- Output schema → system-prompt helper ----------

export function readOutputSchema(schemaPath) {
  try {
    return JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to read output schema at ${schemaPath}: ${err?.message ?? err}`);
  }
}

function buildSchemaSystemPrompt(schema) {
  if (!schema) return null;
  const body = typeof schema === "string" ? schema : JSON.stringify(schema, null, 2);
  return [
    "Your final assistant message MUST be a single JSON object (and ONLY that",
    "object — no code fences, no prose, no trailing commentary) that validates",
    "against this JSON Schema:",
    "",
    body,
    "",
    "If you cannot produce valid JSON, produce an object with `verdict` set to",
    "`blocked` and a single finding describing the reason."
  ].join("\n");
}

// ---------- Prompt assembly ----------

function buildPromptAddendum({ effort, outputSchema, extraSystemPrompt, maxTurns }) {
  const parts = [];
  const effortPrompt = effortToSystemPrompt(effort);
  if (effortPrompt) parts.push(effortPrompt);
  if (typeof maxTurns === "number" && maxTurns > 0) {
    // Echo the hard cap as a soft hint so the model can plan around it.
    // The real enforcement still happens via maxSessionTurns in the
    // injected settings file.
    parts.push(
      `You have at most ${maxTurns} user/model turn(s) available in this session — finalize your answer before exhausting that budget.`
    );
  }
  const schemaPrompt = buildSchemaSystemPrompt(outputSchema);
  if (schemaPrompt) parts.push(schemaPrompt);
  if (extraSystemPrompt) parts.push(String(extraSystemPrompt));
  if (parts.length === 0) return null;
  return parts.join("\n\n");
}

function applyAddendumToPrompt(prompt, addendum) {
  const body = typeof prompt === "string" ? prompt : "";
  if (!addendum) return body;
  return [PROMPT_PREAMBLE_HEADER, addendum, PROMPT_PREAMBLE_FOOTER, "", body].join("\n");
}

// ---------- Settings injection (workaround for missing --max-session-turns) ----------

function writeTempSettings({ maxSessionTurns }) {
  if (!Number.isFinite(maxSessionTurns) || maxSessionTurns <= 0) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-companion-settings-"));
  const file = path.join(dir, "settings.json");
  const payload = {
    // System-tier settings are an *override* layer above project/user/system
    // defaults — they win unconditionally. We deliberately keep the payload
    // minimal so we don't accidentally clobber unrelated user preferences.
    model: { maxSessionTurns }
  };
  fs.writeFileSync(file, JSON.stringify(payload), "utf8");
  return { file, dir };
}

function safeRemoveDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    // Swallow ENOENT (already gone) but surface everything else so
    // operators can spot persistent cleanup issues. Gate verbose output
    // behind GEMINI_COMPANION_DEBUG but always log non-ENOENT failures.
    const code = err && typeof err === "object" ? err.code : null;
    if (code === "ENOENT") return;
    if (process.env.GEMINI_COMPANION_DEBUG) {
      console.error(`[gemini-companion] safeRemoveDir failed for ${dir}: ${err?.message ?? err}`);
    } else {
      console.error(`[gemini-companion] safeRemoveDir: ${code ?? "error"} on ${dir}`);
    }
  }
}

// ---------- Temp-path tracking for signal-safe cleanup ----------
//
// Each in-flight runGeminiTurn owns a Set<string> of temp directories it
// created (settings dir, system.md dir). On normal close we drain that
// set; on SIGINT/SIGTERM we walk ALL active sets across concurrent runs
// so nothing is orphaned in /tmp. An 'exit' handler does a sync
// belt-and-suspenders pass with fs.rmSync.
const ACTIVE_TEMP_PATH_SETS = new Set();
let SIGNAL_HANDLERS_INSTALLED = false;
let EXIT_HANDLER_INSTALLED = false;

function drainAllTempPathsSync() {
  for (const paths of ACTIVE_TEMP_PATH_SETS) {
    for (const dir of paths) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort; exit handler is sync-only */
      }
    }
    paths.clear();
  }
}

function handleSignal(signal) {
  // Drain every active run's temp dirs, uninstall, and re-raise so the
  // process still exits with the signal's conventional semantics.
  for (const paths of ACTIVE_TEMP_PATH_SETS) {
    for (const dir of paths) safeRemoveDir(dir);
    paths.clear();
  }
  try {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  } catch {
    /* ignore */
  }
  SIGNAL_HANDLERS_INSTALLED = false;
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(signal === "SIGINT" ? 130 : 143);
  }
}

function onSigInt() { handleSignal("SIGINT"); }
function onSigTerm() { handleSignal("SIGTERM"); }

function ensureCleanupHandlers() {
  if (!SIGNAL_HANDLERS_INSTALLED) {
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    SIGNAL_HANDLERS_INSTALLED = true;
  }
  if (!EXIT_HANDLER_INSTALLED) {
    process.on("exit", drainAllTempPathsSync);
    EXIT_HANDLER_INSTALLED = true;
  }
}

function maybeUninstallSignalHandlers() {
  if (!SIGNAL_HANDLERS_INSTALLED) return;
  if (ACTIVE_TEMP_PATH_SETS.size > 0) return;
  try {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  } catch {
    /* ignore */
  }
  SIGNAL_HANDLERS_INSTALLED = false;
}

// ---------- Turn execution ----------

/**
 * Build the argv list for spawning the Gemini CLI.
 *
 * Supported options (non-exhaustive):
 *   - sandbox: "workspace-write" | "read-only"
 *   - resumeThreadId: string
 *   - model: string
 *   - includeDirs: string[] — expand Gemini's write sandbox beyond cwd.
 *       Emitted as `--include-directories <a>,<b>`. Required when the
 *       prompt asks Gemini to write files outside the workspace cwd;
 *       without it, Gemini silently redirects writes to
 *       `~/.gemini/tmp/<workspace>/` even in yolo mode.
 *   - extraArgs: string[]
 */
function buildGeminiArgs(options = {}) {
  const args = ["--output-format", "stream-json"];

  const sandbox = options.sandbox ?? "workspace-write";
  // Gemini's approval modes:
  //   default    - prompt for every action (useless headlessly).
  //   auto_edit  - auto-approve edit tools; still prompts for shell.
  //   yolo       - auto-approve everything (qwen's --yolo equivalent).
  //   plan       - read-only, no edits or shell commands.
  if (sandbox === "workspace-write") {
    args.push("--approval-mode", "yolo");
  } else {
    args.push("--approval-mode", "plan");
  }

  if (options.resumeThreadId) {
    args.push("--resume", String(options.resumeThreadId));
  }

  if (options.model) {
    args.push("--model", String(options.model));
  }

  if (Array.isArray(options.includeDirs) && options.includeDirs.length > 0) {
    // Gemini accepts a comma-separated list on --include-directories.
    // De-dupe and drop empties so callers can pass raw user input.
    const cleaned = [];
    const seen = new Set();
    for (const entry of options.includeDirs) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
    if (cleaned.length > 0) {
      args.push("--include-directories", cleaned.join(","));
    }
  }

  if (Array.isArray(options.extraArgs)) {
    args.push(...options.extraArgs);
  }

  return args;
}

// Gemini's built-in write-side tools (verified by reading the bundle's
// tool registry). We populate `touchedFiles` from these instead of
// scraping free-text output.
const WRITE_TOOL_NAMES = new Set([
  "write_file",
  "edit",
  "replace",
  "create_file",
  "str_replace",
  "str_replace_editor"
]);

function extractTouchedFilesFromToolInput(toolName, input) {
  if (!WRITE_TOOL_NAMES.has(toolName)) return [];
  if (!input || typeof input !== "object") return [];
  const candidates = [];
  for (const key of ["file_path", "path", "filepath", "filename", "target_file"]) {
    if (typeof input[key] === "string" && input[key]) {
      candidates.push(input[key]);
    }
  }
  return candidates;
}

// Strip stray `[Thought: ...]` / `[Thinking: ...]` markers that Gemini
// can inline in assistant text on resumed turns. These should never
// have leaked out of the thought channel in the first place — strip
// defensively so they don't render to the user.
const THOUGHT_MARKER_RE = /\[Thought(?:ing)?:\s*[^\]]*\]\s*/gi;
export function stripThoughtMarkers(text) {
  if (typeof text !== "string" || !text) return text;
  return text.replace(THOUGHT_MARKER_RE, "");
}

// Scan the stderr buffer for upstream error signals (429 / quota /
// RESOURCE_EXHAUSTED / rate limit) and return the first matching line,
// truncated. Helps surface actionable detail that would otherwise be
// lost because the JSON result envelope only carries a generic message.
export function extractUpstreamErrorSignalFromStderr(stderr) {
  if (typeof stderr !== "string" || !stderr) return null;
  const lines = stderr.split(/\r?\n/);
  const re = /\b(429|RESOURCE_EXHAUSTED|QUOTA|rate[- ]?limit)/i;
  for (const raw of lines) {
    if (re.test(raw)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
    }
  }
  return null;
}

function handleStreamEvent(event, state, onProgress) {
  const type = event?.type;
  if (!type) return;

  if (type === "init") {
    if (typeof event.session_id === "string" && event.session_id) {
      state.threadId = event.session_id;
    }
    if (typeof event.model === "string") {
      state.model = event.model;
    }
    onProgress?.({
      message: `Starting gemini (model=${state.model ?? "default"}, session=${state.threadId ?? "?"})`,
      phase: "starting",
      threadId: state.threadId
    });
    return;
  }

  if (type === "message") {
    const role = event.role;
    if (role !== "assistant") {
      // Gemini also echoes the user prompt back as a message; ignore it.
      return;
    }
    // Skip thought-only chunks outright. On resumed turns Gemini can
    // flag chunks with `thought: true` (or synthesize the literal
    // `[Thought: true]` marker inline). Without this, the marker text
    // ends up concatenated into finalMessage and renders to the user.
    if (event.thought === true) return;
    const rawContent = typeof event.content === "string" ? event.content : "";
    if (!rawContent) return;
    const content = stripThoughtMarkers(rawContent);
    if (!content) return;
    if (event.delta === true) {
      // Streaming chunk — accumulate.
      if (!state.turnId) {
        // No real per-turn id from gemini; synthesize one off the session
        // so callers that expect *something* don't blow up.
        state.turnId = `${state.threadId ?? "session"}-turn-${state.turnIndex}`;
        onProgress?.({
          message: "Turn started",
          phase: "running",
          threadId: state.threadId,
          turnId: state.turnId
        });
      }
      state.finalMessage += content;
      return;
    }
    // Non-delta assistant message: treat as authoritative final text.
    if (!state.turnId) {
      state.turnId = `${state.threadId ?? "session"}-turn-${state.turnIndex}`;
    }
    state.finalMessage = content;
    return;
  }

  if (type === "tool_use") {
    // Gemini ships keys: tool_name, tool_id, parameters. (Not the
    // Anthropic-style name/id/input the qwen adapter expects.) Normalize
    // to the codebase-wide shape so downstream consumers don't care.
    const name = event.tool_name || event.tool || "tool";
    const toolId = event.tool_id ?? event.id ?? null;
    const input = event.parameters ?? event.input ?? null;
    state.toolCalls.push({ name, id: toolId, input });
    for (const file of extractTouchedFilesFromToolInput(name, input)) {
      state.touchedFiles.add(file);
    }
    onProgress?.({
      message: `Tool: ${name}`,
      phase: "investigating",
      threadId: state.threadId,
      turnId: state.turnId
    });
    return;
  }

  if (type === "tool_result") {
    const status = event.status;
    if (status === "error") {
      // Track tool errors as denials-ish for visibility. Gemini doesn't
      // emit a separate permission_denials envelope, so this is the
      // closest signal we have.
      const detail = typeof event.output === "string" ? event.output : "tool error";
      state.permissionDenials.push(`${event.tool_id ?? "tool"}: ${detail}`.slice(0, 240));
    }
    // Mine free-text output for path-shaped tokens — same heuristic the
    // qwen adapter uses, since Gemini's tool_result has no path metadata.
    if (typeof event.output === "string") {
      const matches = event.output.match(/(?:^|\s)([./\w][\w./-]+\.[a-zA-Z0-9]{1,6})\b/g);
      if (matches) {
        for (const m of matches) {
          const trimmed = m.trim();
          if (trimmed) state.touchedFiles.add(trimmed);
        }
      }
    }
    return;
  }

  if (type === "error") {
    // Gemini emits a range of shapes for error events — sometimes a
    // string `message`, sometimes a nested `{ error: { type, message } }`.
    // Extract as much structured detail as possible so users see
    // RESOURCE_EXHAUSTED / 429 / quota signals instead of a flat
    // "Gemini emitted an error event." placeholder.
    const parts = [];
    if (typeof event.message === "string" && event.message) {
      parts.push(event.message);
    }
    if (event.error && typeof event.error === "object") {
      if (typeof event.error.message === "string" && event.error.message && !parts.includes(event.error.message)) {
        parts.push(event.error.message);
      }
      if (typeof event.error.type === "string" && event.error.type) {
        parts.push(`[${event.error.type}]`);
      }
      if (typeof event.error.code === "string" && event.error.code) {
        parts.push(`(${event.error.code})`);
      }
    } else if (typeof event.error === "string" && event.error) {
      parts.push(event.error);
    }
    let message = parts.length > 0 ? parts.join(" ") : "Gemini emitted an error event.";
    const stderrSignal = extractUpstreamErrorSignalFromStderr(state.stderrBuffer);
    if (stderrSignal) {
      message = `${message} — ${stderrSignal}`;
    }
    state.error = new Error(message);
    state.resultStatus = "error";
    onProgress?.({
      message: `Gemini error: ${message}`,
      phase: "failed",
      threadId: state.threadId,
      turnId: state.turnId
    });
    return;
  }

  if (type === "result") {
    state.resultEnvelopeSeen = true;
    const stats = event.stats && typeof event.stats === "object" ? event.stats : null;
    state.usage = stats;
    state.durationMs = stats?.duration_ms ?? null;

    if (event.status === "error") {
      let detail;
      if (typeof event.message === "string" && event.message) {
        detail = event.message;
      } else if (event.error && typeof event.error === "object") {
        const parts = [];
        if (typeof event.error.message === "string" && event.error.message) {
          parts.push(event.error.message);
        }
        if (typeof event.error.type === "string" && event.error.type) {
          parts.push(`[${event.error.type}]`);
        }
        if (typeof event.error.code === "string" && event.error.code) {
          parts.push(`(${event.error.code})`);
        }
        detail = parts.length > 0 ? parts.join(" ") : "Gemini returned an error.";
      } else if (typeof event.error === "string" && event.error) {
        detail = event.error;
      } else {
        detail = "Gemini returned an error.";
      }
      const stderrSignal = extractUpstreamErrorSignalFromStderr(state.stderrBuffer);
      if (stderrSignal) {
        detail = `${detail} — ${stderrSignal}`;
      }
      state.resultStatus = "error";
      if (!state.error) state.error = new Error(String(detail));
      onProgress?.({
        message: `Gemini error: ${detail}`,
        phase: "failed",
        threadId: state.threadId,
        turnId: state.turnId
      });
      return;
    }

    state.resultStatus = "success";
    onProgress?.({
      message: "Gemini turn finished",
      phase: "done",
      threadId: state.threadId,
      turnId: state.turnId
    });
  }
}

function createTurnState() {
  return {
    threadId: null,
    turnId: null,
    turnIndex: 0,
    model: null,
    finalMessage: "",
    // Gemini's stream-json doesn't surface the model's chain-of-thought
    // (the persisted session JSON has a `thoughts` field, but it never
    // appears in the live stream). We keep the array for shape-parity
    // with the qwen adapter — it'll just stay empty in practice.
    reasoningSegments: [],
    toolCalls: [],
    touchedFiles: new Set(),
    stderrBuffer: "",
    resultStatus: null,
    resultEnvelopeSeen: false,
    error: null,
    usage: null,
    permissionDenials: [],
    durationMs: null,
    // Track malformed stream-json lines so we can distinguish
    // "stream ended cleanly but we never saw a result envelope"
    // (gemini died mid-send) from "everything was fine".
    parseErrorCount: 0
  };
}

function toTurnResult(state, exitCode) {
  let status = 0;
  if (state.resultStatus === "error" || state.error || exitCode !== 0) {
    status = 1;
  }
  if (!state.resultEnvelopeSeen && !state.finalMessage && state.stderrBuffer.trim() && !state.error) {
    const signal = extractUpstreamErrorSignalFromStderr(state.stderrBuffer);
    const tail = state.stderrBuffer.trim().split("\n").slice(-5).join("\n");
    state.error = new Error(signal ? `${signal}\n${tail}` : tail);
    status = 1;
  }
  // A graceful exit with no `result` envelope means the stream was
  // truncated (gemini crashed mid-write, pipe closed early, etc.).
  // Without this guard we'd hand back status=0 and a partial
  // finalMessage — callers would treat it as a clean success.
  if (!state.resultEnvelopeSeen && !state.error) {
    const detail = state.parseErrorCount > 0
      ? `Gemini stream ended without a result envelope (${state.parseErrorCount} malformed line(s) observed)`
      : "Gemini stream ended without a result envelope";
    state.error = new Error(detail);
    status = 1;
  }
  return {
    status,
    exitCode,
    threadId: state.threadId,
    turnId: state.turnId,
    finalMessage: state.finalMessage,
    stderr: state.stderrBuffer.trim(),
    error: state.error,
    reasoningSummary: state.reasoningSegments,
    touchedFiles: [...state.touchedFiles],
    toolCalls: state.toolCalls,
    usage: state.usage,
    permissionDenials: state.permissionDenials,
    durationMs: state.durationMs
  };
}

export async function runGeminiTurn(cwd, options = {}) {
  const rawPrompt = typeof options.prompt === "string" ? options.prompt : "";
  if (!rawPrompt.trim() && !options.resumeThreadId) {
    throw new Error("runGeminiTurn requires a non-empty prompt (or a resumeThreadId to continue a thread).");
  }

  const args = buildGeminiArgs(options);
  const baseEnv = options.env ?? process.env;
  const bin = resolveGeminiBinary(baseEnv);
  const state = createTurnState();

  // Effort → maxSessionTurns: write a temp settings file and inject via
  // the system-settings env var. This is the only documented way to
  // override settings per-invocation as of v0.37.x.
  const maxTurns = effortToMaxSessionTurns(options.effort);
  const tempSettings = writeTempSettings({ maxSessionTurns: maxTurns });
  const env = { ...baseEnv };
  if (tempSettings?.file) {
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = tempSettings.file;
  }

  // Track every temp dir this run created. Drained on normal close AND
  // on SIGINT/SIGTERM/exit so /tmp doesn't accumulate orphans when the
  // parent dies unexpectedly between spawn and close.
  const tempPaths = new Set();
  if (tempSettings?.dir) tempPaths.add(tempSettings.dir);
  ACTIVE_TEMP_PATH_SETS.add(tempPaths);
  ensureCleanupHandlers();

  // onTempPaths lets callers persist the temp-dir list into external
  // state (e.g. a job record on disk). That way, if the PARENT process
  // SIGKILLs this worker, the signal-driven drain inside the worker
  // never runs — but the cancel path in the parent can still consult
  // the job record and rm the dirs itself. Called eagerly so the
  // persistence happens before spawn, which is the most likely time
  // for the worker to be killed.
  const publishTempPaths = () => {
    try {
      options.onTempPaths?.([...tempPaths]);
    } catch {
      /* callback must never break the run */
    }
  };
  publishTempPaths();

  // System-prompt addendum: Gemini has no --append-system-prompt and
  // GEMINI_SYSTEM_MD is a *full* override (not append), so we prepend
  // the addendum to the user prompt with a clear separator. This is
  // the "realistic best-effort" the design notes called for.
  const addendum = buildPromptAddendum({
    effort: options.effort,
    outputSchema: options.outputSchema,
    extraSystemPrompt: options.appendSystemPrompt,
    maxTurns
  });
  const promptForStdin = applyAddendumToPrompt(
    rawPrompt || DEFAULT_CONTINUE_PROMPT,
    addendum
  );

  // `options.systemPrompt` (full override) maps cleanly onto
  // GEMINI_SYSTEM_MD. We materialize the prompt body to a temp file and
  // point GEMINI_SYSTEM_MD at it.
  let systemMdPath = null;
  if (options.systemPrompt) {
    const sysDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-companion-system-"));
    systemMdPath = path.join(sysDir, "system.md");
    fs.writeFileSync(systemMdPath, String(options.systemPrompt), "utf8");
    env.GEMINI_SYSTEM_MD = systemMdPath;
    tempPaths.add(sysDir);
    publishTempPaths();
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // Become a process group leader on POSIX so terminateProcessTree()
        // can SIGTERM the whole tree in one shot. Harmless on Windows
        // where we rely on `taskkill /T /F`.
        detached: process.platform !== "win32"
      });
    } catch (err) {
      for (const dir of tempPaths) safeRemoveDir(dir);
      tempPaths.clear();
      ACTIVE_TEMP_PATH_SETS.delete(tempPaths);
      maybeUninstallSignalHandlers();
      reject(err);
      return;
    }

    options.onSpawn?.(child);

    const rl = readline.createInterface({ input: child.stdout });
    let settled = false;

    const cleanup = () => {
      for (const dir of tempPaths) safeRemoveDir(dir);
      tempPaths.clear();
      ACTIVE_TEMP_PATH_SETS.delete(tempPaths);
      maybeUninstallSignalHandlers();
    };

    const settle = (payload) => {
      if (settled) return;
      settled = true;
      rl.close();
      cleanup();
      resolve(payload);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      rl.close();
      cleanup();
      reject(err);
    };

    rl.on("line", (line) => {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch (parseErr) {
        // Malformed JSON line. Count it and capture the first one as a
        // latent error so toTurnResult can surface a failure if the
        // stream also never sees a result envelope. We intentionally
        // DON'T set status=1 unconditionally — isolated garbage lines
        // before a valid `result` envelope should not abort an
        // otherwise-successful run.
        state.parseErrorCount += 1;
        if (!state.error) {
          state.error = new Error(
            `Malformed stream-json line from gemini: ${String(parseErr?.message ?? parseErr)}`
          );
        }
        options.onProgress?.({
          message: `Non-JSON output: ${line.slice(0, 160)}`,
          stderrMessage: null
        });
        return;
      }
      try {
        handleStreamEvent(event, state, options.onProgress ?? null);
      } catch (err) {
        state.error = err;
        // Protocol drift should not be silent. Log to stderr so the
        // developer can see which event shape the handler choked on.
        const eventType = event && typeof event === "object" ? event.type : "<unknown>";
        if (process.env.GEMINI_COMPANION_DEBUG) {
          console.error(
            `[gemini-companion] handleStreamEvent failed for type=${eventType}: ${err?.stack ?? err?.message ?? err}`
          );
        } else {
          console.error(
            `[gemini-companion] handleStreamEvent failed for type=${eventType}: ${err?.message ?? err}`
          );
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      state.stderrBuffer += chunk.toString("utf8");
      // Cap the stderr buffer at 256 KB. Keep the tail — final messages
      // are usually what diagnoses an error. Head gets dropped.
      const MAX_STDERR = 256 * 1024;
      if (state.stderrBuffer.length > MAX_STDERR) {
        state.stderrBuffer = state.stderrBuffer.slice(-MAX_STDERR);
      }
    });

    child.on("error", (err) => {
      fail(err);
    });

    child.on("close", (code, signal) => {
      const exitCode = typeof code === "number" ? code : signal ? 1 : 0;
      settle(toTurnResult(state, exitCode));
    });

    // Prefer stdin over -p for prompt delivery so we never run into
    // shell-escaping or argv-length limits on big rescue prompts.
    // Resume flows can pass an empty prompt if they only want to continue.
    try {
      child.stdin.write(promptForStdin);
      child.stdin.end();
    } catch (err) {
      fail(err);
    }
  });
}

// ---------- Review ----------

// Gemini has no built-in `/review` command (qwen does, codex has its own
// review/start RPC). Previously we synthesised one by telling Gemini to
// drive its own git/shell under `--approval-mode yolo`. That gave the
// model write authority ("do not edit" was prose-only) and exposed the
// user-supplied base ref to model-mediated shell injection.
//
// The new path collects ALL context LOCALLY (git status, diff, changed
// file bodies) before spawning Gemini, then runs the CLI with
// `--approval-mode plan` — genuinely read-only. Because every bit of
// evidence the reviewer needs is already in the prompt, the model
// never has to issue a tool call. This mirrors how codex-plugin-cc's
// review avoids tool calls via structured RPC.

const REVIEW_PROMPT_HEADER = [
  "You are acting as a senior code reviewer. Review the changes in the",
  "repository context provided below and produce a focused, actionable",
  "report.",
  "",
  "Important: ALL evidence you need is already in this prompt. Do NOT",
  "attempt to run shell commands, invoke tools, or read files from disk;",
  "the spawn runs in read-only `plan` mode and those tools are unavailable",
  "by design. If something you need appears missing, call it out in your",
  "report rather than guessing.",
  "",
  "Look for: correctness bugs, security risks, regressions, missing tests,",
  "dead code, performance footguns, API/contract breaks.",
  "",
  "Output (Markdown only):",
  "  ## Summary",
  "    1-3 sentences describing the change and overall assessment.",
  "  ## Findings",
  "    For each finding, a bullet of the form:",
  "      - **[severity]** `<file>:<line>` — short title",
  "        Explanation, then a concrete suggested fix.",
  "    Severities: critical, high, medium, low, nit.",
  "  ## Verified clean",
  "    Bullets describing things you specifically checked and found OK.",
  "",
  "If there are no findings, say so explicitly under ## Findings."
].join("\n");

// Per-file body inclusion cap. Files larger than this are listed by
// name with a size marker only. Mirrors codex-plugin-cc's convention.
const REVIEW_FILE_MAX_BYTES = 50 * 1024;
// Total cap on diff bytes we splice into the prompt. Anything larger
// gets truncated with a visible note so the reviewer knows why.
const REVIEW_DIFF_MAX_BYTES = 192 * 1024;

function truncateWithNote(text, maxBytes, label) {
  const body = String(text ?? "");
  if (Buffer.byteLength(body, "utf8") <= maxBytes) return body;
  // Slice on char boundaries; we are okay being slightly under the byte
  // budget since the note below explains the truncation.
  const head = body.slice(0, maxBytes);
  return `${head}\n\n<!-- [gemini-companion] ${label} truncated to ${maxBytes} bytes; full diff available via local git tooling -->\n`;
}

function formatReviewFileSection(repoRoot, relativePath) {
  const absolutePath = path.isAbsolute(relativePath)
    ? relativePath
    : path.join(repoRoot, relativePath);
  let stat;
  try {
    stat = fs.statSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(file missing or unreadable)`;
  }
  if (stat.isDirectory()) {
    return `### ${relativePath}\n(directory — contents omitted)`;
  }
  if (stat.size > REVIEW_FILE_MAX_BYTES) {
    return `### ${relativePath}\n(omitted: ${stat.size} bytes exceeds ${REVIEW_FILE_MAX_BYTES} byte per-file cap)`;
  }
  let buffer;
  try {
    buffer = fs.readFileSync(absolutePath);
  } catch (err) {
    return `### ${relativePath}\n(read failed: ${err?.message ?? "unknown error"})`;
  }
  // Heuristic: treat files containing a NUL byte within the first 8KB
  // as binary. Keeps us from dumping random byte soup into the prompt.
  const probe = buffer.slice(0, Math.min(buffer.length, 8 * 1024));
  if (probe.includes(0x00)) {
    return `### ${relativePath}\n(omitted: binary file)`;
  }
  return [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
}

function buildReviewPromptFromContext(context, options = {}) {
  const lines = [REVIEW_PROMPT_HEADER];
  const targetHint = options.targetHint && String(options.targetHint).trim()
    ? String(options.targetHint).trim()
    : "";
  const focus = options.focus && String(options.focus).trim()
    ? String(options.focus).trim()
    : "";

  if (targetHint) {
    lines.push("", `## Target`, targetHint);
  }
  if (focus) {
    lines.push("", "## Reviewer focus", focus);
  }
  if (context?.branch) {
    lines.push("", "## Branch", context.branch);
  }
  if (context?.summary) {
    lines.push("", "## Scope summary", context.summary);
  }

  const diffBody = truncateWithNote(
    context?.content ?? "",
    REVIEW_DIFF_MAX_BYTES,
    "git context"
  );
  lines.push("", "## Git context", diffBody);

  const changedFiles = Array.isArray(context?.changedFiles) ? context.changedFiles : [];
  if (changedFiles.length > 0) {
    lines.push("", "## Changed files (full bodies where size permits)", "");
    for (const relPath of changedFiles) {
      lines.push(formatReviewFileSection(context.repoRoot ?? context.cwd ?? ".", relPath));
      lines.push("");
    }
  }

  return lines.join("\n");
}

export async function runGeminiReview(cwd, options = {}) {
  // Caller is expected to supply pre-collected `context` (preferred).
  // If omitted, we still honor the old yolo-style prompt so callers
  // that haven't migrated yet don't hard-break — but emit a clear
  // warning so operators notice the downgrade.
  const context = options.context ?? null;

  if (!context) {
    // Legacy path: no locally-collected context. Keep the previous
    // behaviour (yolo + self-driving prompt) but log a warning.
    process.stderr.write(
      "[gemini-companion] runGeminiReview invoked without context; falling back to legacy yolo review. Update caller to pass { context } for read-only guarantee.\n"
    );
    const targetHint = options.targetHint && String(options.targetHint).trim()
      ? String(options.targetHint).trim()
      : "";
    const focus = options.focus && String(options.focus).trim() ? String(options.focus).trim() : "";
    const lines = [
      "You are acting as a senior code reviewer. Review the changes in the",
      "current workspace and produce a focused, actionable report.",
      "",
      "Workflow: inspect git status/diff/log, read changed files, then",
      "produce Markdown with ## Summary, ## Findings, ## Verified clean.",
      "Do NOT make edits to the workspace; this is a read-only review pass."
    ];
    if (targetHint) lines.push("", `Diff target hint: ${targetHint}`);
    if (focus) lines.push("", `Reviewer focus: ${focus}`);
    return runGeminiTurn(cwd, {
      ...options,
      sandbox: "workspace-write",
      prompt: lines.join("\n")
    });
  }

  const prompt = buildReviewPromptFromContext(context, {
    targetHint: options.targetHint,
    focus: options.focus
  });

  // All context is pre-baked. Run Gemini in read-only plan mode so the
  // model cannot write files or execute shell commands — matching the
  // behavioural guarantee the review command has always claimed.
  return runGeminiTurn(cwd, {
    ...options,
    context: undefined, // don't leak our options.context down to runGeminiTurn
    sandbox: "read-only",
    prompt
  });
}

export async function interruptGeminiTurn(_cwd, _options = {}) {
  // Gemini has no cross-process turn interrupt. The companion's cancel
  // handler still calls terminateProcessTree() against the worker PID,
  // which is how cancellation actually takes effect.
  return { attempted: false, interrupted: false, detail: null };
}

// ---------- Structured output parsing ----------

/**
 * Minimal JSON-schema validator. We only inspect a small subset of
 * Draft-07/2020-12: `type`, `required`, `properties` (recursively), and
 * `items`. That is enough to catch the "model returned malformed JSON
 * dressed up as the right shape" failure mode without pulling in ajv.
 * Returns the first error string encountered, or null on success.
 */
export function validateOutputAgainstSchema(value, schema, pathHint = "") {
  if (!schema || typeof schema !== "object") return null;
  const where = pathHint || "$";

  if (typeof schema.type === "string") {
    const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    const expected = schema.type;
    const ok =
      (expected === "object" && actual === "object") ||
      (expected === "array" && actual === "array") ||
      (expected === "string" && actual === "string") ||
      (expected === "number" && actual === "number") ||
      (expected === "integer" && actual === "number" && Number.isInteger(value)) ||
      (expected === "boolean" && actual === "boolean") ||
      (expected === "null" && actual === "null");
    if (!ok) return `${where}: expected type ${expected}, got ${actual}`;
  }

  if (Array.isArray(schema.required) && value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required) {
      if (!(key in value)) return `${where}.${key}: required property missing`;
    }
  }

  if (schema.properties && value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, subSchema] of Object.entries(schema.properties)) {
      if (!(key in value)) continue;
      const err = validateOutputAgainstSchema(value[key], subSchema, `${where}.${key}`);
      if (err) return err;
    }
  }

  if (schema.items && Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateOutputAgainstSchema(value[i], schema.items, `${where}[${i}]`);
      if (err) return err;
    }
  }

  return null;
}

/**
 * Pull a JSON object out of a free-text response. Handles code fences and
 * leading/trailing prose. Returns `{ parsed, rawOutput, parseError }`.
 *
 * When `meta.schema` is supplied, we additionally validate the parsed
 * object against that schema; a schema mismatch surfaces as a
 * parseError (so the review rendering path and TurnResult status
 * both see the failure). This closes the "system prompt downgrade"
 * loophole where the model could reply with well-formed-but-wrong JSON
 * and the companion would happily accept it.
 */
export function parseStructuredOutput(text, meta = {}) {
  const rawOutput = typeof text === "string" ? text : "";
  const reasoningSummary = meta.reasoningSummary ?? [];
  const schema = meta.schema ?? null;
  if (!rawOutput.trim()) {
    return {
      parsed: null,
      rawOutput,
      parseError: meta.failureMessage || "Gemini returned an empty response.",
      reasoningSummary
    };
  }

  const candidates = [];
  const fenced = rawOutput.match(/```(?:json)?\s*([\s\S]+?)\s*```/i);
  if (fenced) candidates.push(fenced[1]);
  candidates.push(rawOutput);

  for (const candidate of candidates) {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) continue;
    const slice = candidate.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(slice);
      if (schema) {
        const schemaErr = validateOutputAgainstSchema(parsed, schema);
        if (schemaErr) {
          return {
            parsed: null,
            rawOutput,
            parseError: `schema validation failed: ${schemaErr}`,
            reasoningSummary
          };
        }
      }
      return { parsed, rawOutput, parseError: null, reasoningSummary };
    } catch {
      /* keep trying */
    }
  }

  return {
    parsed: null,
    rawOutput,
    parseError: "Could not parse a JSON object out of the response.",
    reasoningSummary
  };
}

// ---------- Thread tracking ----------

function shorten(text, limit = 56) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

export function buildPersistentTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

/**
 * Resolve the directory bucket Gemini uses for a given workspace under
 * `~/.gemini/tmp/<bucket>/`.
 *
 * Gemini picks `<bucket>` in one of two ways (verified by reading
 * `getProjectHash` in @google/gemini-cli's bundle and inspecting a real
 * `~/.gemini/projects.json`):
 *   1. If `~/.gemini/projects.json` has a friendly name registered for
 *      this canonical path, that name is used (e.g. `"pentest"`).
 *   2. Otherwise the bucket name is `sha256(canonicalAbsPath).hex`.
 *
 * Each bucket dir contains a `.project_root` marker file holding the
 * canonical workspace path — we use that as the source of truth when
 * scanning. Returns the bucket *name* (not a full path), to mirror the
 * `workspacePathToQwenProjectDir` shape.
 */
export function workspacePathToGeminiProjectDir(canonicalAbsPath) {
  const normalized = String(canonicalAbsPath || "").replace(/\\/g, "/");
  if (!normalized.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(canonicalAbsPath || "")) return null;

  // Pass 1: registry lookup (cheap, exact).
  try {
    const registry = JSON.parse(fs.readFileSync(GEMINI_PROJECTS_FILE, "utf8"));
    const entry = registry?.projects?.[canonicalAbsPath];
    if (typeof entry === "string" && entry) {
      return entry;
    }
  } catch {
    /* registry missing or malformed; fall through */
  }

  // Pass 2: scan bucket dirs for a matching .project_root marker. Catches
  // paths the CLI created without registering a friendly name (e.g.
  // first-time use in a fresh workspace).
  try {
    const buckets = fs.readdirSync(GEMINI_TMP_DIR, { withFileTypes: true });
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue;
      const markerPath = path.join(GEMINI_TMP_DIR, bucket.name, ".project_root");
      let marker;
      try {
        marker = fs.readFileSync(markerPath, "utf8").trim();
      } catch {
        continue;
      }
      if (marker === canonicalAbsPath) {
        return bucket.name;
      }
    }
  } catch {
    /* tmp dir missing entirely */
  }

  // Pass 3: deterministic fallback. Even if the bucket doesn't exist
  // yet, callers can construct the future path from this.
  return crypto.createHash("sha256").update(canonicalAbsPath).digest("hex");
}

function canonicalizeCwd(cwd) {
  try {
    return fs.realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractSessionIdFromChatFile(file) {
  // Only trust the `sessionId` UUID stored inside the session JSON.
  // The filename stem is a shortened hash (not a real UUID) so a
  // filename fallback would hand `gemini --resume` a string it can't
  // resolve. If the file is unreadable or the body doesn't carry a
  // valid UUID, return null — findLatestTaskThread skips the file and
  // tries the next newest one.
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.sessionId === "string" && UUID_RE.test(parsed.sessionId)) {
      return parsed.sessionId;
    }
  } catch {
    /* fall through */
  }
  return null;
}

/**
 * Look up the most recent resumable task thread for a given workspace.
 *
 * Scans `~/.gemini/tmp/<bucket>/chats/session-*.json` (Gemini writes one
 * JSON file per session — not JSONL like qwen). Returns the newest file
 * by mtime, with `id` set to the in-file `sessionId` UUID so it can be
 * passed straight to `gemini --resume <id>`.
 *
 * Returns null if the workspace has no Gemini sessions yet, OR if we
 * can't resolve the project bucket. The latter is a known limitation
 * when ~/.gemini/projects.json is missing AND the CLI hasn't been run
 * in this workspace yet — there's no `.project_root` marker to match.
 */
export function findLatestTaskThread(workspaceRoot, options = {}) {
  const home = options.home ?? os.homedir();
  const tmpRoot = path.join(home, ".gemini", "tmp");
  const canonical = canonicalizeCwd(workspaceRoot);
  const bucket = workspacePathToGeminiProjectDir(canonical);
  if (!bucket) return null;

  const chatsDir = path.join(tmpRoot, bucket, "chats");
  let entries;
  try {
    entries = fs.readdirSync(chatsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.jsonl?$/i.test(entry.name)) continue;
    const abs = path.join(chatsDir, entry.name);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    candidates.push({ file: abs, mtimeMs: stat.mtimeMs });
  }

  // Walk candidates newest-first; return the first file whose inner
  // sessionId parses as a valid UUID. Files with invalid inner ids
  // (e.g. truncated writes or schema drift) are silently skipped
  // rather than handed to `gemini --resume` where they'd fail opaquely.
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const candidate of candidates) {
    const id = extractSessionIdFromChatFile(candidate.file);
    if (!id) continue;
    return { id, file: candidate.file, mtimeMs: candidate.mtimeMs };
  }
  return null;
}
