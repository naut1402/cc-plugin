---
name: weekly-report
description: Builds the weekly review page in the user's SilverBullet space from the week's journal summary lines and their axis tags — work per project (bugs fixed, features, backlog, new projects and tools), per topic (new / read / applied), goals (milestones, open tasks, progress) and last week's commitments — following the user's report guide page. Use when the user says /weekly-report, "tổng kết tuần", "báo cáo tuần", "weekly review", or asks what was done this week.
user-invocable: true
argument-hint: "[YYYY-Www | YYYY-MM-DD]"
---

# SilverBullet weekly report

Same CLI and scope rule as silverbullet:notes. The report reads only the day pages; detail pages are opened per block, never whole.

```bash
SB="node ${CLAUDE_PLUGIN_ROOT}/scripts/sb.mjs"
$SB week 2026-W49 --tasks --tag <goal-root>   # header, lines with tags + detail link, counts, checks, open tasks
                                              # <goal-root>: the goal root tag named in the report guide
$SB get "<detail page>" --block <id>          # one detail block, never the whole page
$SB links Report/2026/week-49                 # every [[page]] exists, every [[page$id]] has exactly one $id (exit 7 if not)
$SB links --file draft.md                     # same check on a local draft
```

## Two kinds of rules

| Kind | Lives in | Who changes it |
|---|---|---|
| Correctness and speed rules that hold for every user | this skill | plugin maintainers |
| The user's own conventions: which projects are work or personal, where PR / issue state can be checked, counting choices, layout tweaks, goal deadlines, example prompts for changing the guide | the **report guide page** named by `# guide` in the `week` header (config `weeklyReportGuide`) | the user, via the example prompts on that page |

The guide page is **required reading on every run**, before drafting. It may refine anything below; on a conflict with a correctness rule (C1–C11), follow the rule here and name the conflict to the user. When the header says `(not set …)` or `(missing)`, tell the user and offer to create the page from what this run learns; do not invent conventions.

When the user states a lasting convention during a run ("from now on count…", "always check…"), update the guide page (its own section, with `block`) after the run, not this skill.

## Inputs

| Source | Gives |
|---|---|
| `week --tasks --tag <goal-root>` | `# report`, `# previous`, `# guide` pages; one row per summary line (`date time tags link text`, link = `<detail page>$<id>`); lines per tag / root tag; checks; open tasks per root tag |
| Report guide page (`# guide`) | the user's conventions (above) and the tag guide link |
| Tag guide page (linked from the report guide, else search "hashtag") | root tags (project / topic / goal), work-type tags, merged tag names |
| Goal pages (`tagged <goal-root> --scope page`) | goal sections, milestones, "next steps" tasks, deadlines |
| Previous report (`get <previous>`) | its "next week" commitments and counts |
| One detail block, only when a line is unclear | `get <link page> --block <id>` |

## Correctness rules

| # | Rule |
|---|---|
| C1 | Count from tags. A line without one tag per axis of the tag guide is classified from its text, marked as a judgement call in the report, and the number of such lines is stated. Units (per line, per PR, per bug code) follow the guide; where it defines none, count per summary line and say so. |
| C2 | A tag outside the tag guide (or an old name the guide merged) is counted under the guide's tag and listed under data issues. |
| C3 | `checks` lists ids on several lines: the same work logged twice counts once (latest status); a generic id on different work counts per line and is listed under data issues. |
| C4 | Done means the line or block states the result the guide defines as done for that project; without a definition: PR opened / merged, released, deployed, on prod. Words such as waiting, not published, not pushed, dev / staging only make it backlog. A done item with a leftover step (e.g. deployed but not committed) counts as done and the leftover goes to backlog. |
| C5 | State claims (PR merged, issue closed, release) come from the source of record when the guide says where (e.g. `gh pr view`). When it cannot be reached, write "per journal" next to the claim and name the gap in the report header; never infer a merge. |
| C6 | Goal progress comes from the live goal pages (`get`). When `week --tasks` and a page disagree, use the page. When a child goal page and its parent disagree, progress comes from the parent, the child is shown on its own line, and the mismatch is listed. Checkboxes ticked on an earlier report page (not on the goal page) are listed as a question to the user. |
| C7 | Compare with the previous report only on the same scope; when it counted differently, give both numbers. |
| C8 | Backlog = open tasks of the project's root tag first, then lines or blocks that say what the work waits for. Tasks tagged under the wrong root (e.g. a topic instead of the project) are listed under data issues. |
| C9 | Before `put`, `links --file <draft>` must report 0 broken; after `put`, `links <report page>`. |
| C10 | No task checkboxes (`- [ ]`, `- [x]`) in the report: SilverBullet indexes them as tasks, so they show up in task lists and get ticked on the report instead of the goal page. Show goal tasks as plain bullets with ☐ / ☑. |
| C11 | Summary lines about producing this week's report (the report tag, logged during the report run) are not work of the week: skip them; they may carry numbers of an earlier draft. |

Never tick, move or edit tasks, journal lines or tags while reporting; list the problems in a **data issues** list in section 1 instead (the user can ask for a fix afterwards).

## Speed rules

- Read `week` once; open detail blocks only for lines that C1 / C4 cannot settle from the summary text, with `get … --block`.
- One `gh` call per PR or repo listed in the guide; skip sources the guide marks as unreachable on this machine (`hostname` tells which machine this is).
- Draft in one local file; check it with `links --file` before publishing.

## Page layout

Write in the user's language, headings as below (translated) unless the guide says otherwise. Each item ends with a link to its detail block: `[[<detail page>$<id>|<label>]]`. In tables escape the link pipe as `\|`.

1. **Summary** — 3 lines (main result, main risk, focus next week) + a table of counts: bugs fixed, features done, new projects, new tools, items read; with the change against the previous report (C7). Then **data issues** (C1–C8, C6 questions), one line each.
2. **Last week's commitments → result** — one row per commitment from the previous report: done / partly / not done + why. Skip when there is no previous report.
3. **Per project** — work projects first, personal after (keep the user's personal marker). One overview table `project | bugs | features | backlog | status`, then per project: fixed bugs, finished features, backlog with what each item waits for (C8). Then a table of new projects and one of new tools.
4. **Per topic** — per topic root tag: **Applied** first (with result), then **Read** (count + up to 3 takeaways), then **New** (one line). Put a long reading list on a child page `<report>/reading` and link it.
5. **Goals** — per goal page: milestones reached this week; open tasks with progress `done/total ▓▓░░░` and time left to the goal's deadline (C6).
6. **Next week** — up to 3 commitments; the next report checks them in section 2.

## Workflow

1. Run `week` (with `--tasks --tag <goal-root>`); read the report guide page, the tag guide and the goal pages.
2. Draft the page in a local file following C1–C11; mark judgement calls.
3. `links --file <draft>` (C9).
4. If the report page exists, show the diff and ask before `put <page> <file> --force`; else `put <page> <file>`. Frontmatter: the report tag from the tag guide, `week: <YYYY-Www>`.
5. `links <report page>` (C9).
6. Log the work in the journal (silverbullet:journal) with the tags the guide gives for reports.
