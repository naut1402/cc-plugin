---
name: weekly-report
description: Builds the weekly review page in the user's SilverBullet space from the week's journal summary lines and their axis tags — work per project (bugs fixed, features, backlog, new projects and tools), per topic (new / read / applied), goals (milestones, open tasks, progress) and last week's commitments. Use when the user says /weekly-report, "tổng kết tuần", "báo cáo tuần", "weekly review", or asks what was done this week.
user-invocable: true
argument-hint: "[YYYY-Www | YYYY-MM-DD]"
---

# SilverBullet weekly report

Same CLI and scope rule as silverbullet:notes. The report reads only the day pages; detail pages are opened per block, never whole.

```bash
SB="node ${CLAUDE_PLUGIN_ROOT}/scripts/sb.mjs"
$SB week                              # current ISO week: summary lines + tags, counts, report path
$SB week 2026-W49 --tasks --tag <goal-root>   # + open tasks of the week's root tags and the goal tag
```

## Inputs

| Source | Gives |
|---|---|
| `week --tasks --tag <goal-root>` | header (`# report <page>`, `# previous <page>`), one row per summary line (`date time tags anchor text`), lines per tag / root tag, open tasks per root tag |
| The user's tag guide page (search "hashtag") | which root tags are projects, topics, goals; the work-type tags; the user's language |
| Goal pages (`tagged <goal-root> --scope page`) | goal sections, milestones, "next steps" tasks |
| Previous report (`get <previous>`) | its "next week" commitments, to check against this week |
| One detail block, only when a line is unclear | `get <detail page>` piped through a filter that prints from `$<anchor>` to the next `---` line |

Untagged lines (the header counts them) are classified from their text; say how many in the report so the user sees what tagging would fix.

## Page layout

Write in the user's language, headings as below (translated). Each item ends with a link to its detail block: `[[<detail page>$<anchor>|<label>]]`. In tables escape the link pipe as `\|`.

1. **Summary** — 3 lines (main result, main risk, focus next week) + a table of counts: bugs fixed, features done, new projects, new tools, items read; with the change against the previous report when it exists.
2. **Last week's commitments → result** — one row per commitment from the previous report: done / partly / not done + why. Skip when there is no previous report.
3. **Per project** — work projects first, personal after (keep the user's personal marker). One overview table `project | bugs | features | backlog | status`, then per project: fixed bugs, finished features, backlog with what each item waits for (open tasks of the root tag first, then lines saying "waiting"). Then a table of new projects and one of new tools.
4. **Per topic** — per topic root tag: **Applied** first (with result), then **Read** (count + up to 3 takeaways), then **New** (one line). Put a long reading list on a child page `<report>/reading` and link it.
5. **Goals** — per goal page: milestones reached this week; open tasks with progress `done/total ▓▓░░░` and time left to the goal's deadline.
6. **Next week** — up to 3 commitments; the next report checks them in section 2.

## Workflow

1. Run `week` (with `--tasks --tag <goal-root>`), read the tag guide and goal pages.
2. Draft the page in a local file; count from tags, not guesses; mark judgement calls (e.g. bug vs feature for an untagged line).
3. If the report page exists, show the diff and ask before `put <page> <file> --force`; else `put <page> <file>`. Frontmatter: a report tag from the tag guide, `week: <YYYY-Www>`.
4. Read the page back and check every `$anchor` link resolves on its detail page.
5. Log the work in the journal (silverbullet:journal) with the tags the guide gives for reports.

Never tick, move or edit tasks or journal lines while reporting; list problems in the report instead.
