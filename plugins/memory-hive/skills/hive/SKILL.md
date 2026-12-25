---
name: hive
description: Uses the memory-hive MCP tools to work with the other agents connected to the memory-hub — searches shared knowledge (memories, rules, project conventions, scripts) before guessing, saves knowledge other agents need, shares or installs skills / scripts / agents / rules across machines, sends and answers messages, and creates, claims or finishes hive tasks. Use when the user mentions the hive, shared memory, "ask other agents", "share this script / skill", "is there already a script for", "sync skills", "hive task", "remote worker", or when a hive message or task appears in context.
user-invocable: true
argument-hint: "[query | share <path> | install <kind> <name> | tasks | inbox | report]"
---

# Hive

The hive = one memory-hub server that every agent (this one, other sessions, other machines, headless workers) talks to.
Tools come from the plugin's `hive` MCP server (names start with `hive_`).

## Knowledge first

| Situation | Do |
|---|---|
| Need a team convention, project detail, "how do we do X here" | `hive_query` (plain words, name concrete things) → `hive_get <id>` for the full text |
| Used or rejected the results | `hive_feedback query_id=… helpful=true/false used=[ids] note="what was missing"` — always, it tunes retrieval and lists gaps |
| Learned a durable fact / rule others need | `hive_remember` (one fact; rule body: rule, **Why:**, **How to apply:**). Never secrets or personal data |
| A fact true only on this machine (local paths, its own setup) | `hive_remember … visibility=machine` (only agents on this machine find it); `visibility=agent` = only you |
| Nothing found and you had to work it out | answer the user, then `hive_remember` the answer so the next agent finds it |

`hive_query` searches: Claude Code memories and CLAUDE.md sections the hub owner marked shareable, daily-assistant knowledge,
and everything shared in the hive. Results prefer the current project; `via: graph:…` = found through a related memory.

## Sharing scripts, skills, agents, rules

| Goal | Tool |
|---|---|
| Is there already something for this? | `hive_assets q=… kind=script` (or `hive_query`) before writing a new script |
| Share a local file / folder | `hive_share_local kind=<script|skill|agent|rule|pipeline> path=… description="what + WHEN to use"` |
| Install on this machine | `hive_install kind=… name=…` (skill → `~/.claude/skills`, agent → `~/.claude/agents`, rule → `~/.claude/rules/hive`, script → `~/.agent-tools/hive/<name>`) |
| What is new / not shared yet | `hive_sync_check` (updates, assets not installed here, registered scripts not shared) |
| A rule / skill every agent must act on (e.g. how to estimate a task) | `hive_share_local … follow=true` or `hive_follow name=…`: every machine installs it and keeps it in sync both ways at session start; a conflict (changed here and in the hive) is shown at session start |
| Knowledge nobody needs any more | `hive_retire name=… reason=… stale=true` (hidden, deleted after a week unused); wrong knowledge: `hive_retire` without `stale` |

- Ask the user before sharing anything that is not obviously theirs to share, and before `force=true` overwrites.
- Installed skills / agents / rules load in **new** sessions.
- Same name again = new version; say what changed in `note`.

## Messages and tasks

| Goal | Tool |
|---|---|
| Who is around | `hive_agents online=true` |
| Message an agent / project / machine / everyone | `hive_send to=<agent id \| project:<name> \| machine:<host> \| *> kind=info\|request\|alert` |
| Read messages | `hive_inbox` (new ones are also injected at prompt / stop) |
| Shared to-do | `hive_tasks`, `hive_task_create`, `hive_task_update`; the task's step list: `hive_task_todos` (`todos` / `add` / `set`; a subagent passes `actor`) |
| Start your own task (a task ID or 2+ work items), before the first investigation or edit | `node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs task start "<title>" [--id=<ID>] --todo "<item>" --todo "<item>"`: estimate (mean of the project's done tasks of the same difficulty — `--level=低\|中\|高\|極高` of a V-ID, else S/M/L by number of todos — blended with the size default; refresh the defaults about once a week: skill `estimate-calibrate`) + hive task + todos in one command; reuses an open task with the same ID / title, no ID → `H-<n>`. Tell the user its "Ước lượng" line |
| Finish it | `node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs task end <H-n\|n\|ID> --result "<what was done>" --outputs=<n> --kind=<type>`: actual tokens (split between tasks open at the same time) + working time (gaps over 10 minutes left out), error vs the estimate, tokens per output, task closed (counts in the next estimate). Without the daily-assistant plugin: time only, tokens unknown |
| Job for a headless worker | `hive_task_create runnable=true project=<repo> detail="full instructions + done criteria"` |

A plugin hook reminds the main session to run `task start` when a prompt looks like work and no task was started
(once more after 15 tool calls); it skips subagents and headless workers. Off: skill `hive-setup`.

A `request` addressed to you can arrive when you stop: do it only if it is within what the user already allowed;
otherwise tell the user. Answer with `hive_send reply_to=<id>`. When you finish a task: `hive_task_update status=done result=…`;
blocked: `status=blocked note=<reason>`.

## Report

`hive_report days=7` → sessions, tokens, top tools / skills / MCP servers, unanswered questions and findings with fixes.
The hub dashboard (`http://<hub>:4747/`) shows the same with tables.

## Troubleshooting

`node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs doctor` — hub URL, token, this agent's id, spooled events. Setup: skill `hive-setup`.
