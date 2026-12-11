---
name: delegate
description: Rules for handing work from Claude Code to the Codex / Antigravity workers (agents codex-worker and agy-worker) — what to delegate and what stays in Claude, how to brief, which capability tier to name, how to react to a weak answer or a blocker. Load before spawning codex-worker / agy-worker or calling delegate.mjs, and when the user says "giao cho codex", "cho agy làm", "delegate", "tiết kiệm token Claude".
user-invocable: true
---

# Delegate to Codex / Antigravity

## What goes where

| Hand to a worker | Keep in Claude |
|------------------|----------------|
| Self-contained work with a clear spec: lookups, reading / summarizing documents, digests, web research, drafting, mechanical code edits with a precise spec, a second-opinion review | Decisions, ambiguous specs, design choices, risky changes |
| Independent pieces that can run in parallel (spawn them in one message, in the background) | Dialogue with the user |
| | Anything outward-facing: send, post, share, delete, push |
| | Secrets and credentials; the final check of every worker answer |

| Worker | Strengths | Limits |
|--------|-----------|--------|
| `codex-worker` | Edits files inside one folder (`--cd`), web search, Codex MCP servers / connectors | Sandbox: writes outside `--cd` are blocked |
| `agy-worker` | Web research, reading, drafting; cheap | Headless: only pre-approved tools; no code edits; web answers can be stale — check dates and versions |

## Brief checklist

1. The task is self-contained: paths, IDs, URLs, expected output format, language of the answer.
2. Name the tier — never rely on a CLI's default model:

| Tier | When |
|------|------|
| `light` | Lookup, read, short summary, reformat — easy to check |
| `standard` | Multi-source summary, long document, code edit with a precise spec, drafting |
| `heavy` | Debugging, multi-file change, diff review, reasoning-heavy analysis |

3. `--cd <repo>` when Codex must read or edit a repo; a label with the task ID (`v009-review`) so the stats can group it.
4. Spawn the relay with an explicit cheap model: `model: haiku`, `effort: low`.
5. Phase markers: the relay writes `[phase:delegate:start]` / `[phase:delegate:end]`.

## After the answer

- Check it like any untrusted draft before using or showing it. Say in the report which worker and tier ran.
- Weak or wrong → rerun one tier up (or send a follow-up to the same worker with what was missing); do not silently fix it in Claude. Needs more than `heavy` → do it in Claude.
- Blocker (sandbox, login, tool denied) → tell the user; never bypass with weaker safety flags.
- How well this works per task / type: skills `stats` and `analyst`.
