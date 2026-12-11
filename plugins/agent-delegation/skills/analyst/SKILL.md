---
name: analyst
description: Analyses feedback on delegated work per task type and per worker · tier — how often the orchestrating Claude session had to push back on the worker (retries inside the hand-off, follow-up messages, re-delegating a similar task) and how the human reacted after the result reached the session (negative / positive / next request / interrupt / no reply) — and lists the hand-offs that drew feedback. Use when the user asks "phân tích feedback delegate", "agent điều phối phải sửa worker bao nhiêu", "human feedback cho từng loại task", "loại task nào không nên giao", or when stats shows a low first-pass rate.
argument-hint: "[--days N | --since YYYY-MM-DD] [--task ID] [--type T] [--worker codex|agy] [--examples N] [--all] [--json]"
user-invocable: true
---

# Delegation analyst

`DS` = `node ~/.agent-delegation/bin/delegation-stats.mjs` (fallback `node ${CLAUDE_PLUGIN_ROOT}/scripts/delegation-stats.mjs`).

1. Run `DS analyst <args>` (default 8 examples).
2. Show both feedback tables and the example list as printed.
3. Read the examples before concluding: the human reply judges the whole turn, not only the worker's part. For an
   example that matters, open the run log named in `DS episodes --task <ID>` (`runs/<id>.log`) or the session
   transcript to confirm what the feedback was about.
4. Conclude with a short verdict per task type that has ≥ 3 hand-offs:

| Verdict | Signal |
|---------|--------|
| Keep delegating | First pass ≥ 70 %, no negative human replies |
| Raise the tier / sharpen the brief | Orchestrator feedback ≥ 1 per hand-off, mostly retries / tier-ups |
| Keep in Claude | Negative or interrupting human replies on several hand-offs, or redo after a tier-up |

5. Optional, with the user's OK: record agreed verdicts as feedback memory ("do not delegate X") so later sessions follow them.

## Signals

| Signal | Source |
|--------|--------|
| Retries | More than one delegate.mjs run inside one worker subagent |
| Follow-ups | `SendMessage` from the orchestrating session to that worker after it started |
| Redo | The same session hands a similar task (label / description words, Jaccard ≥ 0.5) to the same worker within 90 min |
| Human reply | First user message after the worker's answer reached the session (≤ 3 h): `negative` (correction words such as "sai", "làm lại", "thiếu", "wrong", "違う"), `positive` ("ok", "cảm ơn", "lgtm"), `neutral` (next request), `interrupt` (stopped or rejected the hand-off), `none` |
| Log only | Runs with no transcript (deleted or another machine): counted in `stats`, no feedback data |

Hand-offs launched by a subagent (not the main session) may show `unknown` feedback: their result never reached a human directly.
