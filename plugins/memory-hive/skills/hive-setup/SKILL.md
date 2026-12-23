---
name: hive-setup
description: Connects this machine to a memory-hub hive and optionally starts it as a remote worker — sets the hub URL and token, checks the connection, installs the user-scope rule that makes every session use the hive for task / project knowledge, tunes options (knowledge recall at prompt, wake on request, telemetry off, task-start reminder off, activity log detail level, memory sync of this machine's memories to the hive), and runs the worker loop that claims runnable hive tasks of a repo and executes them headless with Claude Code. Use when the user says "connect to the hive", "join hive", "hive setup", "hive token", "make this machine a worker", "remote worker", "sync memory to the hive", "memory sync", "activity log", "detailed activity", or when hive tools report the hub unreachable / 401.
user-invocable: true
argument-hint: "[doctor | connect <url> | guide | sync on|all|off | activity basic|detail|full | worker <repo dir>]"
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
| `--task-nudge off` / `on` | the hook that reminds the session to run `task start` for real work (on by default; `"taskNudge": { "mode": "off" }` in `client.json`) |
| `--activity-log basic\|detail\|full` | how much of each action the hooks send to the hub's activity log (last section) |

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
  locally (or moved to an archive / into a skill) is marked **stale** in the hive (hub 0.9.0+): agents stop finding it,
  sync never brings it back, the hub deletes it after a week nobody opens it; restore it on the dashboard (Chia sẻ → Stale).

### Follow sync (on by default)

Rules / skills the hive marks `follow` are installed on this machine and kept in sync both ways at session start
(`hive.mjs follow`, every 30 min at most): hive newer → taken; changed here → published (refused if someone published
meanwhile); both → a conflict reported at session start. Turn off: `"follow": { "mode": "off" }` in
`~/.memory-hive/client.json`; `hive.mjs follow --dry-run` shows what it would do.
- A memory the token may not write (a project outside its projects, a kind outside its kinds) is listed under
  `denied`, not as a failure: the rest go on, and it is retried once a day or when it changes. A token without
  `memory:write` stops the run. General knowledge (no project) needs only `memory:write` on hub 0.5.0 or later.

### Scope: what other machines see

| Scope | Who finds it | Asset name |
|---|---|---|
| `shared` | every agent | `<project>-<file>`, `claude-md-<project>-<section>`… |
| `machine` | agents on this machine | `<name>--<machine>` |
| `agent` | the agent of that project folder | `<name>--<project>-<hash>` |

- Set it in a memory's frontmatter: `scope: machine` (or `metadata.scope`); in a CLAUDE.md / AGENTS.md section, a
  line `<!-- hive: machine -->`. Aliases: `local` / `private` → machine.
- Without it: `user`-type memories, text that names this machine (its host name, "this machine", "máy này",
  "このマシン") and artifact-layout settings are `machine`; the rest `shared`. A home path alone (`C:\Users\…`,
  `/home/…`) keeps a memory shared (usually an example) and lists it under `notes`: add `scope: machine` when it is only
  true here. `scope: shared` on a text that names this machine is kept shared and listed under `warnings`.
- When a memory's scope changes, the copy this machine published under the old name is retired (`retired`): shared →
  private needs hub 0.4.0, private → shared hub 0.4.1 (until then the old name is retried each run). Two
  machines with different `shared` copies of one name: the second becomes `<name>--<machine>` (`forks`), nothing is
  overwritten.
- Needs hub 0.4.0 or later (checked on `/healthz`); an older hub gets only the shared ones, the rest wait (`kept`).
- `sync --dry-run` lists each private one as `name [scope: why]`.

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

## Which project an agent counts for

Taken from the session's project folder (`CLAUDE_PROJECT_DIR`, not the current shell folder), first hit wins:

| Source | When |
|---|---|
| `env` | `HIVE_PROJECT` is set (workers: `--project`) |
| `git` / `git-root` | the folder is in a repo: name of remote `origin`, else the repo folder's name |
| `parent` | not a repo, started from another Claude Code session's shell (`claude -p` in a scratch folder): that session's project, handed on as `HIVE_PARENT_PROJECT` by the SessionStart hook through `CLAUDE_ENV_FILE` (Bash tool only) |
| unclassified | the home folder, a temp / scratch folder, a folder holding several repos: project empty, the hub groups these agents as "(chưa phân loại)" |
| `folder` | any other folder: its name |

Answers per folder are cached a day in `~/.memory-hive/project-cache.json`.

## Telemetry sent by the hooks

Set the level with plugin option `activity_log` (wins when set), env `HIVE_ACTIVITY_LOG`, or
`hive.mjs config --activity-log basic|detail|full`; `doctor` prints it. Every level also sends token counts per model
from the transcript and session start / end.

| Level | Adds to each event's `data` |
|---|---|
| `basic` (default) | nothing: tool / skill / MCP / subagent names with success, the first words of shell commands (paths reduced to file names), prompt length (not the text), error text of failed tools |
| `detail` | `target`: file path (relative to the session folder, else `~/…`) for Read / Edit / Write / NotebookEdit, pattern + path for Glob / Grep, full shell command (≤500 chars), URL / search query, skill args (≤200), subagent type; MCP and other tools: argument names + short values (≤200). Also `desc` + `model` of subagents, `result_chars`, `error` (≤500), `ms` when the hook input has a duration, `cwd` (folder name) + `project` on tool, prompt and session-start events, `model` at session start |
| `full` | `detail` + `input` (tool input JSON, ≤2000 chars) and `prompt` (prompt text, ≤2000 chars) |

- `detail` and `full` mask secrets before anything is spooled (`scripts/activity.mjs`): bearer / Authorization
  headers, `sk-…` / `ghp_…` / `github_pat_…` / `glpat-…` / Slack / Google / AWS keys, JWTs, private key blocks,
  `password=` / `token=` / `secret=` / `api_key=` assignments, `user:pass@` in URLs, query params such as
  `token` / `key` / `sig`, secret-named JSON fields. The hub redacts again on ingest. Masking is pattern based:
  an unusual secret format can slip through.
- `full` sends prompt text and file contents written by Write / Edit to every agent with the hub token: confirm with the
  user first. Events go to `~/.memory-hive/spool.jsonl` and are sent in batches (every 25 events / 2 min, at Stop / SessionEnd).
