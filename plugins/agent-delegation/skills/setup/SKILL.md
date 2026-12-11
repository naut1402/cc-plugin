---
name: setup
description: Installs and checks the Codex CLI and Antigravity CLI (agy) as delegation workers on this machine — installs a missing CLI, walks the user through signing in (the user completes the browser step), writes the config the workers need, and smoke-tests one tiny task per worker. Idempotent; `doctor` only reports. Use when the user asks in any language to install delegation, set up Codex or Antigravity, or configure workers on a new machine. Also use when delegate.mjs is missing or a worker reports that setup or sign-in is required.
argument-hint: "[doctor | install | configure | login | smoke]"
user-invocable: true
---

# Setup — Codex & Antigravity workers

`SU` = `node "${AGENT_DELEGATION_HOME:-$HOME/.agent-delegation}/bin/setup.mjs"` (fallback `node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.mjs"`).
Scripts do the checks and file edits; the model only runs them, asks for approval and relays.

Never read, print, copy or move credential files (`~/.codex/auth.json`, agy sign-in data, tokens). Each person signs in
with their own account.

## Flow (no argument = the whole flow; stop at the first step the user declines)

| Step | Command | Notes |
|------|---------|-------|
| 1. Sync scripts | `node "${CLAUDE_PLUGIN_ROOT}/scripts/sync-bin.mjs" --verbose` | Copies the scripts to the data home’s `bin/` directory (the session-start hook keeps them in step later) |
| 2. Check | `SU doctor` | Table ✅ / ❌ with the fix per row; exit 1 when anything is missing |
| 3. Install | `SU install-commands` → show the commands for the missing CLI, ask once, then run them | Downloads and runs the vendor's official installer — needs the user's OK. On non-Windows, give the vendor page instead of guessing a command |
| 4. Sign in | Per worker not signed in: run `codex login` / `agy login` in the background, tell the user to finish in the browser, then rerun `SU doctor` | Browser can't open (remote shell): `codex login --device-auth` prints a URL + code; agy: ask the user to type `! agy login` |
| 5. Configure | `SU configure --dry-run` → show the planned changes → OK → `SU configure` | Codex sandbox `network_access = true`; "Delegated runs" rule in `~/.codex/AGENTS.md`; `~/.agent-delegation/config.json`. Backup `*.bak-agent-delegation-<date>` next to each changed file |
| 6. Smoke test | `SU doctor --smoke` | One `light` task per signed-in worker (label `setup-smoke-test`, left out of the stats) |
| 7. Routing rule (optional) | Offer to add to `~/.claude/CLAUDE.md`: `Before delegating to codex-worker / agy-worker, load skill agent-delegation:delegate.` | Only with the user's OK; skip if a delegation rule is already there |

End with the final `SU doctor` table and one line per ❌ that is still open (who does what).

## Arguments

| Argument | Runs |
|----------|------|
| `doctor` | Steps 1–2 only (report) |
| `install` | Steps 1–3 |
| `login` | Step 4 |
| `configure` | Step 5 |
| `smoke` | Step 6 |

## Config — `~/.agent-delegation/config.json` (all keys optional)

| Key | Meaning |
|-----|---------|
| `tiers` | `{ "codex": { "light": { "model", "effort" }, … }, "agy": { "light": { "level": "Low" }, … } }`. agy has no version-free alias, so its tiers name a `level` (`Low` / `High` / `XHigh`): each run takes the newest model in `agy models` whose name ends with `(<level>)` (catalog cached a day, dropped when agy rejects the model). An explicit `model` wins. Codex tiers name a model slug (`~/.codex/models_cache.json`); `doctor` flags a tier whose model left the catalog |
| `scratch` | Working folder when a task names no `--cd` (default: system temp `agent-delegate`) |
| `codexMcp` | Codex MCP servers kept for delegated runs (others switched off to start faster); absent = keep all |
| `bins` | `{ "codex": "<path>", "agy": "<path>" }` when the CLI lives somewhere unusual (or env `CODEX_BIN` / `AGY_BIN`) |
| `traceModule` | ESM file exporting `sendTrace(trace, { signal })` — e.g. a Langfuse sender. Forward the signal to network requests; tracing stops after two seconds and failures are ignored |
| `runsDirs`, `taskTypes`, `taskIdPattern`, `excludeLabels` | Used by the `stats` / `analyst` skills |

Data home: `~/.agent-delegation/` (env `AGENT_DELEGATION_HOME`): `bin/`, `runs/delegations.jsonl`, `runs/<id>.log`.
