---
name: hive-setup
description: Connects this machine to a memory-hub hive and optionally starts it as a remote worker — sets the hub URL and token, checks the connection, installs the user-scope rule that makes every session use the hive for task / project knowledge, tunes options (knowledge recall at prompt, wake on request, telemetry off, memory sync of this machine's memories to the hive), and runs the worker loop that claims runnable hive tasks of a repo and executes them headless with Claude Code. Use when the user says "connect to the hive", "join hive", "hive setup", "hive token", "make this machine a worker", "remote worker", "sync memory to the hive", "memory sync", or when hive tools report the hub unreachable / 401.
user-invocable: true
argument-hint: "[doctor | connect <url> | guide | sync on|all|off | worker <repo dir>]"
---

# Hive setup

Scripts: `node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs <command>`. Client state: `~/.memory-hive/` (`client.json`, spool, installed assets).

## 1. Check

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs doctor
```

| doctor says | Fix |
|---|---|
| `hub NOT reachable` (connection refused) | hub not running: on the hub machine `pnpm start` in the memory-hub repo (or `node bin/hub.mjs serve`) |
| `401` | token missing / wrong → step 2 |
| reachable from the hub machine but not from others | hub listens on 127.0.0.1: start it with `node bin/hub.mjs serve --host 0.0.0.0` (LAN / VPN only) |

## 2. Connect (machine other than the hub)

1. On the hub machine the user runs `node bin/hub.mjs hive token` and passes the token over a private channel.
   Never ask the user to paste the token into chat if the plugin option can hold it.
2. Preferred: plugin options `hive_url` / `hive_token` (Claude Code asks for them when the plugin is enabled).
   Without options: the user runs `node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs config --url http://<hub>:4747 --token <token>`.
3. Run `doctor` again. On the hub machine itself no token is needed (read from `~/.memory-hub/hive.json`).

## 3. User-scope guidance (after `doctor` says reachable)

Offer it at the end of every setup: it writes `~/.claude/rules/memory-hive.md`, which Claude Code loads in every
session of every project, telling the agent to look task / project knowledge up with `hive_query`, save it with
`hive_remember` (project + task id in tags), track follow-ups as hive tasks, and never put secrets or personal data in
the hive. Ask first (it changes every session on the machine), then:

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs guide install     # show = status, remove = take it out
```

| Result | Meaning |
|---|---|
| `installed` / `updated` | written; takes effect in new sessions |
| `unchanged` | already the current version |
| `… was not written by memory-hive` | the user has their own file with that name: show it, use `--force` only if they agree (a `.bak` copy is kept) |

`doctor` reports whether the guide is installed and up to date; after a plugin update with a newer guide, run
`guide install` again. Uninstalling the plugin does not delete the file: run `guide remove` first.

## 4. Options (`hive.mjs config`)

| Flag | Effect |
|---|---|
| `--recall on` | at each prompt, top hive knowledge for the prompt is injected (prompt text goes to the hub; off by default) |
| `--wake off` | a direct `request` message no longer resumes the agent at stop |
| `--off` / `--on` | pause / resume all hooks (telemetry and message delivery) |
| `--sync off\|on\|all` | memory sync (next section) |

## 5. Memory sync

Publishes this machine's memories to the hive as assets, so agents elsewhere (and a hub that cannot read this disk)
find them with `hive_query`. One-way, incremental (only changed memories), off by default.

| Mode | Sends |
|---|---|
| `off` | nothing |
| `on` | Claude Code auto memory (not `user` type), daily-assistant approved knowledge, project `CLAUDE.md` / `AGENTS.md` sections, artifact-layout settings |
| `all` | `on` + personal: `user` memories, `~/.claude/CLAUDE.md` / `RTK.md`, daily-assistant profile |

- Set it: plugin option `memory_sync` (wins when set) or `hive.mjs config --sync on|all`. `all` sends personal data
  to every agent with the token: confirm with the user first.
- Runs detached at session start when the last run is older than the interval (`--sync-interval <min>`, default 30).
- Narrow it: `--sync-sources claude-memory,daily-assistant` · `--sync-exclude "^hanbai-,secret"` (regexes on asset names).
- By hand: `hive.mjs sync --dry-run` (what would go) · `hive.mjs sync` · `--force` re-sends everything.
- The hub refuses content that looks like a secret; `doctor` shows the mode, last run and failures. A memory deleted
  locally stays in the hive at its last version.

## 6. Remote worker

A worker claims `runnable` tasks of its project (or tasks without a project) and runs each one headless:

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs worker --cwd <repo dir> [--name <n>] [--command "claude -p --output-format json"] [--dry-run] [--once]
```

- Confirm with the user before starting: it runs Claude Code unattended in that folder. Start with `--dry-run --once`.
- The default command runs with the folder's normal permission settings: tools needing approval fail in headless mode.
  Extra flags (allowed tools, permission mode) are the user's decision — put them in `--command` or `client.json` `worker.command`.
- Results, tokens and failures go back to the task; the task creator gets a message. Stop with Ctrl+C.
- Long-running: run it in a separate terminal or as a background task, not inside this session.

## Telemetry sent by the hooks

Tool / skill / MCP / subagent names with success, the first words of shell commands (paths reduced to file names),
prompt length (not the text), and token counts per model from the transcript. Nothing else leaves the machine.
