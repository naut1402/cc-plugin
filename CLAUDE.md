# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Repo Is

A plugin collection for Claude Code and Cursor. Plugins are **pure Markdown** — no build step, no tests, no package manager. Each plugin is a directory under `plugins/` with skills defined as `SKILL.md` files.

Quy ước git, PR, commit, và xuất tài liệu: xem [`AGENTS.md`](AGENTS.md).

## Plugin Structure

```
plugins/<plugin-name>/
  .claude-plugin/plugin.json     # Claude Code plugin manifest
  .cursor-plugin/plugin.json     # Cursor plugin manifest
  skills/<skill-name>/SKILL.md   # Skill definition
  hooks/hooks.json               # Optional: Claude Code hooks
  agents/<agent-name>.md         # Optional: agent definitions
```

### plugin.json fields

```json
{
  "name": "plugin-name",
  "description": "...",
  "version": "0.0.1",
  "author": { "name": "tttuan" },
  "license": "Apache-2.0",
  "skills": ["./skills/"],
  "userConfig": {
    "key": {
      "type": "string",
      "title": "Display title",
      "description": "Shown to user when enabling plugin",
      "default": "optional-default",
      "sensitive": true,
      "required": true
    }
  }
}
```

`userConfig` values are referenced in `.mcp.json` as `${user_config.key}`. Mark secrets with `sensitive: true` — Claude Code will mask input and store securely.

### .mcp.json

Plugins that need an MCP server include a `.mcp.json` at plugin root:

```json
{
  "mcpServers": {
    "server-name": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${PLUGIN_MCP_URL}", "--transport", "http-only",
               "--header", "Authorization:Bearer ${PLUGIN_MCP_TOKEN}"]
    }
  }
}
```

Two ways to inject runtime values:

- **`${user_config.<key>}`** — substituted from the `userConfig` block in `plugin.json` (Claude Code prompts for these on install). This is the preferred mechanism. A `userConfig` field accepts `type`, `title`, `description`, `default`, `sensitive`, `required` — **no `env` key** (the manifest validator rejects unrecognized keys like `"env"`).
- **`${ENV_VAR}`** — expanded from the process environment; users set the var in their shell or under `env` in Claude Code `settings.json`.

`.cursor-plugin/plugin.json` does **not** carry `userConfig` — Cursor reads its values from env vars instead, so keep the Cursor manifest minimal.

### SKILL.md frontmatter

```yaml
---
name: skill-name
description: One-line description (used for triggering)
argument-hint: "[optional hint shown in UI]"
user-invocable: true   # false = contract skill, only called by other skills
---
```

Skill body (`SKILL.md`) is written in **English** (see `.cursor/rules/cc-plugin-skill-authoring.mdc`, glob-scoped to skill files). Runtime artifacts (issue/PR text) still follow project language rules.
## Marketplace Registration

All plugins are registered in `.claude-plugin/marketplace.json`. When adding a new plugin, add an entry:

```json
{
  "name": "plugin-name",
  "description": "...",
  "source": "./plugins/plugin-name"
}
```

## Plugin Overview

| Plugin | Purpose |
|--------|---------|
| `task-memory` | Task context lifecycle: `/prepare-context`, `/init-task-memory`, `/load-domain-context`. Includes a `UserPromptSubmit` hook that auto-detects task IDs (pattern `B\d{4,5}`, `U\d{4,6}`, `F\d{3,5}`) and triggers `/prepare-context`. |
| `task-memory-serena` | Contract skills for working memory via **Serena MCP**: read/write/edit/search/delete. These are `user-invocable: false` — called internally by `task-memory`. |
| `task-memory-agentmemory` | Same contract skills as `task-memory-serena` but backed by **agentmemory MCP**. Drop-in alternative. |
| `task-memory-silverbullet` | Same contract skills backed by **SilverBullet MCP** (`silverbullet-mcp`). Notes stored as `working-memory/<key>.md`. Requires running [silverbullet-mcp](https://github.com/Ahmad-A0/silverbullet-mcp) server + `userConfig` (Claude Code) or env vars `SILVERBULLET_MCP_URL` / `SILVERBULLET_MCP_TOKEN` (Cursor). Drop-in alternative. |
| `silverbullet` | SilverBullet space over the `/.fs` HTTP API via a shared Node CLI (`scripts/sb.mjs`, no MCP server). Skills: `notes` (pages, quick notes, attachments; edits scoped to anchor-owned sections via `block`), `journal` (today’s journal + related open tasks; optional two-tier journal — `log` writes details to a detail page and one linked summary line per piece of work to the day’s journal), `tasks` (list/add/tick, one-line edits), `tags` (hashtag stats, scope rules, clean-up), `archive` (user-invoked snapshot into the journal), `weekly-report` (weekly review page from the week’s journal summary lines and their axis tags — per project, per topic, goals, last week’s commitments; `log --tags` writes the tags, `week [--tasks]` reads one ISO week from the day pages only and names the user's report guide page (`weeklyReportGuide`), read on every run; correctness rules C1–C11 live in the skill; `get --block` reads one detail block, `links` checks `[[page$id]]` links; `journalRequireTags` makes `log` refuse untagged lines). Credentials from env `SB_URL` / `SB_TOKEN` or `~/.config/silverbullet/config.json` (see `config.example.json`). |
| `document-writting` | Document generation skills for the 楽楽販売 PHP project: impact analysis, surveys, detail design, test matrices, document review. Uses Serena MCP to inspect a codebase at `C:\Users\tttuan\PhpstormProjects\hanbai-product`. |
| `dev-agent-teams` | Multi-agent development pipeline: investigate → design → implement → review → PR. **Config-driven** — the orchestrator reads `pipeline.yaml` (built-in default ← global `.dev-team-agent/pipeline.yaml` ← per-task `tasks/<id>/pipeline.yaml`) to decide steps, per-step agent/skill/rule-category, HITL gates and retry; no config falls back to a built-in 6-agent flow. `/init-dev-pipeline` scaffolds a dummy `pipeline.yaml` (global, or `--task=<id>` override). State + artifacts live under `.dev-team-agent/` (`.dev-state/<id>.json` + `tasks/<id>/`). Includes `/dev-dashboard` — the dashboard **app now lives in a separate repo** ([naut1402/agent-workflow](https://github.com/naut1402/agent-workflow), migrated to TS); the skill bootstraps project state (`setup.mjs`) then clones + runs that app (`$DEV_TEAM_DASHBOARD_APP`, default `~/.dev-team-dashboard/app`, run with **bun**) to read `.dev-team-agent/` and visualize pipeline state in realtime. The orchestrator's runner CLI and the `dev-team-dashboard` MCP server also resolve out of that clone. |
| `session-retrospective` | Post-task meta skills: `/distill-knowledge` (chắt lọc glossary/flow/domain, gợi ý human lưu memory) và `/analysis-working-pipeline` (phân tích session, sơ đồ suy luận, đề xuất cải tiến). Gọi thủ công — không tích hợp orchestrator. |
| `daily-assistant` | Small recurring chores driven by **one personal config** (`~/.daily-assistant/config.yaml`, override via `DAILY_ASSISTANT_CONFIG`; scaffold with `/init-daily-assistant`): `/end-of-day` (runs a checklist that calls the other skills), `/todo` (personal to-do on file / SilverBullet / Google Tasks), `/daily-report` (git + tracker + Slack → Slack draft / SilverBullet journal), `/my-tasks` (Google Sheets tracker: list, review, update status), `/check-logwork` (web portal via browser), `/quick-lookup` (task ID → tracker/GitHub/Slack/Drive/local), `/tidy-workspace` (inbox folders → per-task archive, merged branches/worktrees; locations from config or `--inbox`/`--dest`/`--repos`). `/learn` (self-learning habits + work knowledge, user-approved via `/learn review`), `/watch` (activity log + scheduled checks that the journal/report/logwork were written), `/sync-memory` (two-way sync of learned memory, `persona` and chosen config sections across assistants/machines via the hub in `sync.source` — SilverBullet or the task-memory working-memory backend; `/init-daily-assistant` offers to bootstrap a new machine from that hub), `/evolution` (capabilities added/changed/removed and what was learned per project / about the master → journal entry, generated SilverBullet profile page, per-tool integration guides). `/usage` (weighted tokens from Claude Code transcripts calibrated against plan usage % sampled by a status line wrapper → tokens per 1% of the 5-hour / weekly limit, per-task history and estimates from similar tasks — per phase (`phase scan` / `phase record` samples from markers / reported times of teammates) with S/M/L relative to past samples of the same project (git repo of the session) and time to finish incl. waiting for limit resets — `budget` % → tokens (split per subagent), `spent` per session / subagent; machines with a long-lived token take the rate from `usage.per_pct` or `rate --set`; shell-command stats from the activity log), `/human-handover` (runbook to run the routine by hand + handover note for the task in progress when tokens run out, local + SilverBullet; `resume <ID>` picks it back up). Agent `assistant` is the conversational entry point (name/personality from `persona.*`; optional alias agent in `~/.claude/agents/`) that routes natural-language requests to these skills. Hooks (`SessionStart`, `UserPromptSubmit`, `PostToolUse` Bash/PowerShell, `Stop`, `SessionEnd`) run `scripts/activity-log.mjs` (Node) to append JSONL (incl. every shell command verbatim) to `~/.daily-assistant/activity/`, sync the scripts to `~/.daily-assistant/bin/`, and inject context only when something needs attention. **Scripts first**: `scripts/daily-assistant.mjs` (`brief`, `check`, `today`, `mark`, `todo`, `commits`, `tidy-plan`/`tidy-apply`, `git-stale`, `schedule`), `scripts/memory-sync.mjs` (`status`/`plan`/`apply`/`commit`, per-machine base in `~/.daily-assistant/sync/`), `scripts/evolution.mjs` (`scan`/`diff`/`snapshot`/`page`, snapshots in `~/.daily-assistant/evolution/`), `scripts/usage.mjs` (`status`/`day`/`rate`/`budget`/`spent`/`phase`/`task`/`estimate`/`commands`/`facts`/`setup`, data in `~/.daily-assistant/usage/`) and `scripts/statusline.mjs` (status line wrapper sampling `rate_limits`, queues a handover reminder at `usage.handover_at` %) do deterministic observation and file chores with zero tokens; scheduled checks run from the OS scheduler and surface via desktop notification + `pending.json`. Config loading is the contract skill `assistant-config`. |
| `agent-delegation` | Hands work from Claude Code to the **Codex CLI** and **Antigravity CLI (agy)** to reduce the work Claude performs. The statistics script counts the Claude Haiku relay tokens. Agents `codex-worker` / `agy-worker` (Haiku relays) run `scripts/delegate.mjs` with a capability tier (`light` / `standard` / `heavy` → model + effort per worker; agy tiers name a level and take the newest matching model from `agy models`; overridable in `~/.agent-delegation/config.json`), a fixed preamble (do only the task, no outward-facing actions, report blockers) and one log line per run in `~/.agent-delegation/runs/`. `/setup` installs a missing CLI (official installer, user approves), walks the user through `codex login` / `agy login` (credentials never handled by Claude), writes the Codex sandbox network flag + a "Delegated runs" rule to `~/.codex/AGENTS.md` (backups next to each file) and smoke-tests both workers (`scripts/setup.mjs doctor\|configure\|install-commands`). `/delegate` holds the routing rules (what stays in Claude, brief checklist, tiers, rerun one tier up). `/stats` and `/analyst` join the run logs with Claude Code transcripts (`scripts/delegation-stats.mjs stats\|analyst\|episodes`): per task ID / task type / worker · tier — runs, time, failures, retries / redo / tier-ups, worker vs relay tokens, first-pass rate — and feedback from the orchestrating session (retries, `SendMessage` follow-ups, re-delegation) and from the human (first reply after the result: negative / positive / next request / interrupt). A `SessionStart` hook copies the scripts to `~/.agent-delegation/bin/` (stable path for the agents). |
| `memory-hive` | Client of the **memory-hub** hive (server in the separate `memory-hub` repo: `node bin/hub.mjs serve`). MCP server `hive` = stdio bridge `scripts/hive-mcp.mjs` that forwards the hub's tools (`/mcp`, with this agent's identity in `X-Hive-*` headers: machine + folder, project from git remote) — knowledge query / get / feedback, `hive_remember`, shared assets, messages, tasks, report — and adds local tools `hive_share_local` (publish a file / folder under `~/.claude/skills`, `~/.claude/agents`, `~/.claude/rules`, `~/.agent-tools`, the cwd or `shareRoots`), `hive_install` (skill → `~/.claude/skills`, agent → `~/.claude/agents`, rule → `~/.claude/rules/hive`, script → `~/.agent-tools/hive/<name>`; backups, conflicts need `force`), `hive_sync_check`. Hooks (`scripts/hive-hook.mjs`): `PostToolUse` / `PostToolUseFailure` spool tool / skill / MCP / subagent / command-head events locally (option `activity_log`: `basic` names only (default) / `detail` + file path, full command, URL / query, skill args, MCP arguments, result size, error, cwd / project / `full` + tool input and prompt text; `scripts/activity.mjs` redacts secrets before spooling, tests `node --test plugins/memory-hive/test/activity.test.mjs`); `SessionStart` / `UserPromptSubmit` deliver messages and tasks (optional knowledge recall); `Stop` / `SessionEnd` add token usage from the transcript and flush; a direct `request` message resumes the agent once at `Stop` (exit 2). `scripts/hive.mjs`: `doctor`, `config`, `flush`, `worker` (claims runnable tasks of its project, runs `claude -p`), `guide install|remove|show` (`scripts/guide.mjs`: user-scope rule `~/.claude/rules/memory-hive.md` — use the hive for task / project knowledge; versioned, a foreign file needs `--force`, `.bak` kept), `sync` (`scripts/sync.mjs`: publishes this machine's memories — Claude Code auto memory, daily-assistant approved entries, `CLAUDE.md` / `AGENTS.md` sections, artifact-layout settings — as hive assets, only what changed (`~/.memory-hive/sync-state.json`); mode `off` (default) / `on` / `all` (also personal); started detached by `SessionStart` when due). Hub URL / token / memory sync / activity log: `userConfig` `hive_url` / `hive_token` / `memory_sync` / `activity_log`, env `HIVE_URL` / `HIVE_TOKEN` / `HIVE_ACTIVITY_LOG`, or `~/.memory-hive/client.json`; on the hub machine the token is read from `~/.memory-hub/hive.json`. Skills: `hive`, `hive-setup`. |

## Architecture: task-memory call chain

```
/prepare-context <task-id>
  └─ /init-task-memory <task-id> <task-type>
       ├─ /load-domain-context          # reads domain-<key> memories from Serena
       └─ /read-working-memory task-<id>  # or /write-working-memory if new
```

The working memory contract (`read/write/edit/search/delete-working-memory`) is fulfilled by whichever backend plugin is installed (`task-memory-serena`, `task-memory-agentmemory`, or `task-memory-silverbullet`). Only one should be active at a time.

## Adding a New Plugin

1. Create `plugins/<name>/` with the structure above.
2. Add `plugin.json` in both `.claude-plugin/` and `.cursor-plugin/`.
3. Register in `.claude-plugin/marketplace.json`.
4. Each skill lives in its own subdirectory with a single `SKILL.md`.

## Installing Plugins (for testing locally)

```bash
# Add this repo as a marketplace source
claude plugin marketplace add naut1402/cc-plugin

# Install a plugin
claude plugin add task-memory@tttuan-plugins-official
```

<!-- dev-team-agent:rules -->
## Dev Team — Tham chiếu Rule & Cấu trúc

> Orchestrator nạp các rule này qua skill `read-project-rules` ở đầu pipeline.
> Điền đường dẫn / nội dung cụ thể bên dưới. Mục có ⚠ là **bắt buộc** — pipeline sẽ dừng nếu thiếu.

### Rule coding

- [AGENTS.md](AGENTS.md) — §3 Quy ước code

### Rule viết tài liệu (doc-writing) ⚠ Bắt buộc

- [.cursor/rules/cc-plugin-doc-writing.mdc](.cursor/rules/cc-plugin-doc-writing.mdc)

### Rule trình bày (presentation)

- Phi ngôn ngữ kỹ thuật khi trình bày tài liệu điều tra, thiết kế.

### Rule viết test case

- [AGENTS.md](AGENTS.md) — §4 Test

### Rule git/PR

- [AGENTS.md](AGENTS.md) — §6 Xuất tài liệu, §7 Git hygiene

### File cấu trúc dự án

- [CLAUDE.md](CLAUDE.md) — cấu trúc plugin, marketplace, SKILL.md format.
- [AGENTS.md](AGENTS.md) — §2 Cấu trúc dự án
- `plugins/dev-agent-teams/` — orchestrator, agents.

