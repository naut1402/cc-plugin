---
name: stats
description: Reports how delegation to Codex / Antigravity performs per task ID, per task type and per worker · tier — hand-offs, runs, worker time, failed runs, retries and redos, tier-ups, worker tokens, Claude tokens spent on the relay, first-pass rate — from the delegate.mjs run logs joined with Claude Code transcripts. Use when the user asks "thống kê delegate", "hiệu quả giao việc cho codex / agy", "task V-009 giao worker bao nhiêu lần", "tier nào hay phải chạy lại", or before tuning tiers.
argument-hint: "[--days N | --since YYYY-MM-DD] [--task ID] [--type T] [--worker codex|agy] [--all] [--json]"
user-invocable: true
---

# Delegation stats

`DS` = `node ~/.agent-delegation/bin/delegation-stats.mjs` (fallback `node ${CLAUDE_PLUGIN_ROOT}/scripts/delegation-stats.mjs`).
All counting runs in the script; the model only picks filters and reads the tables.

1. Run `DS stats <args>` (no filter = all data). Run-log folders: `~/.agent-delegation/runs` plus config `runsDirs` /
   `--runs <dir>`; transcripts: `~/.claude/projects` (`--projects <dir>`).
2. Show the three tables (per task, per type, per worker · tier) as printed.
3. Add at most 3 observations, each tied to a number — e.g. a tier with a low first-pass rate and many tier-ups
   (→ start that type one tier higher), a type with high Claude relay tokens vs worker tokens (→ the relay or brief
   is too heavy), failed runs concentrated in one worker (→ check logs: `runs/<id>.log`).
4. Offer `analyst` for the feedback view when first pass is low.

## Columns

| Column | Meaning |
|--------|---------|
| Episodes | Hand-offs: one worker subagent (may run delegate.mjs several times) or one direct delegate.mjs call |
| Retries + redo | Extra runs inside one hand-off + similar tasks handed to the same worker again within 90 min |
| Tier up | Hand-offs whose rerun used a higher tier |
| Worker tokens | Codex's own total (agy prints none) |
| Claude relay tokens | Input + output + cache writes of the worker subagents (cache reads left out) |
| First pass | Share of hand-offs with a transcript that needed no retry / follow-up / redo, did not fail, drew no negative or interrupting reply |

Task ID: from the run label, the subagent description, the session's git branch, then the prompt (config
`taskIdPattern`). Task type: keyword rules over label + description, then the prompt (config `taskTypes`).
Trial runs (labels `ping`, `*-test`, `setup-smoke-test`; config `excludeLabels`) are left out unless `--all`.
