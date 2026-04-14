# Changelog

All notable changes to this project will be documented in this file. The
format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] — 2026-04-14

First release. gemini-companion is a port of
[qwen-companion](https://github.com/josephyaduvanshi/qwen-companion) (itself
derived from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc))
wired up to Google's [Gemini CLI](https://github.com/google-gemini/gemini-cli)
instead of Qwen Code.

### Added

- `/gemini:setup` — probes for `node`, `npm`, `gemini`, an authenticated
  session (OAuth free tier / `GEMINI_API_KEY` / Vertex AI), and lists the
  default model. Can toggle the stop-time review gate per repository.
- `/gemini:rescue [task]` — delegates to the `gemini:gemini-rescue`
  subagent which forwards a single `task` call to the companion runtime.
  Supports `--background` / `--wait`, `--resume` / `--fresh`, `--model`,
  and `--effort <none|minimal|low|medium|high|xhigh>`.
- `/gemini:review` — invokes Gemini CLI's built-in `/review` slash command
  and returns the Markdown review verbatim.
- `/gemini:adversarial-review [focus ...]` — builds an adversarial review
  prompt, enforces a JSON output schema, parses the response, and renders
  findings sorted by severity.
- `/gemini:status [job-id]` / `/gemini:result [job-id]` / `/gemini:cancel [job-id]`
  for managing queued and running background jobs.
- Gemini CLI adapter (`lib/gemini.mjs`) built on `--output-format stream-json`.
  Streams deltas live, captures tool calls / touched files / usage, and
  returns a qwen-compatible `TurnResult`.
- `--effort` budget implemented by writing a temp `settings.json` with a
  matching `maxSessionTurns` and pointing Gemini at it via
  `GEMINI_CLI_SYSTEM_SETTINGS_PATH`. System-prompt addendum is prepended
  to the user prompt because Gemini has no `--append-system-prompt` and
  `GEMINI_SYSTEM_MD` is a full override, not an append.
- `--background` — detached `task-worker` subprocess with job tracking,
  graceful two-phase cancel (`SIGINT` → `SIGTERM` → `SIGKILL`), and
  process-group teardown on POSIX.
- `--resume-last` / `--resume` — resumes the most recent Gemini session
  for this repository via `gemini --resume <session_id>`. Falls back to
  scanning `~/.gemini/tmp/<bucket>/chats/session-*.json` when a session
  was started outside the plugin.
- Stop-time review gate — when enabled, Claude's `Stop` hook runs a short
  Gemini task that returns `ALLOW:` or `BLOCK:` based on the previous
  turn's edits.
- Model aliases: `pro` → `gemini-2.5-pro`, `flash` → `gemini-2.5-flash`,
  `flash-lite` → `gemini-2.5-flash-lite`. Any other string passes through.
- `parseStructuredOutput` helper that strips Markdown code fences and
  extracts JSON from free-text responses.
- Touched-files tracking from Gemini `tool_use` events
  (`write_file`/`replace`/`edit`) instead of regex scraping.
- `scripts/bump-version.mjs` for keeping `package.json`, the marketplace
  manifest, and the plugin manifest in lockstep.
- Automated tests covering args, state, renderers, runtime (with a
  fake-gemini-fixture), stop-gate parsing, commands routing, process
  helpers, git helpers, and version bumping.

[1.0.0]: https://github.com/josephyaduvanshi/gemini-companion/releases/tag/v1.0.0
