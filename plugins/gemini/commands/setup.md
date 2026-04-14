---
description: Check whether the local Gemini CLI is ready and optionally toggle the stop-time review gate
allowed-tools: Bash(node:*), Bash(npm:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" setup --json $ARGUMENTS
```

If the result reports `gemini: not found` and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Gemini CLI now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Gemini CLI (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @google/gemini-cli
```

- Then rerun:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" setup --json $ARGUMENTS
```

If Gemini CLI is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user verbatim.
- If Gemini is installed but not authenticated, preserve the guidance to run `!gemini` interactively (for the Google OAuth free tier) or to set `GEMINI_API_KEY` in the environment / `~/.gemini/settings.json`.
- If installation was skipped, present the original setup output.
- Arguments like `--enable-review-gate` and `--disable-review-gate` toggle the optional stop-time review gate per repository.
