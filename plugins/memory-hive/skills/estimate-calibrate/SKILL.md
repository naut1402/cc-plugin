---
name: estimate-calibrate
description: Recalibrates the task estimates of memory-hive from the newest finished tasks — refreshes the tokens per 1% of the plan limits and the S / M / L defaults, and shows per project or per task how far estimates were off. Meant to run about once a week. Use when the user says "hiệu chỉnh ước lượng", "calibrate estimate", "lấy lại tỷ lệ token", "tính lại tỷ lệ", "ước lượng lệch bao nhiêu", during a weekly review, or when `task start` prints that the calibration is missing or older than a week.
user-invocable: true
argument-hint: "[--days=30] [--project=<repo>] [--by=project|task] [--dry-run]"
---

# Calibrate the estimates

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/hive.mjs task calibrate [options]
```

| Option | Effect |
|---|---|
| `--days=N` | use the tasks finished and the plan samples taken in the last N days (default 30) |
| `--project=<repo>` | show the deviation of one project; the defaults still come from every project |
| `--by=task` | one row per task, to find the ones that were far off |
| `--dry-run` | show the new numbers, save nothing |
| `--json` | the same data for a script or a report |

## Steps

1. Run it without `--dry-run` (it takes about 10 seconds: the token rate is recomputed from the transcripts). Asked only how
   far off the estimates are → `--dry-run`.
2. Tell the user: old → new token rate, old → new S / M / L defaults, the groups with the lowest share within 30%.
3. A ratio above 1 = the work cost more than estimated. A group with fewer than 5 tasks is a hint, not a conclusion.
4. A project far off → run again with `--project=<repo> --by=task` and name the tasks that caused it.

Saved in `~/.memory-hive/estimate.json` on this machine (delete the file → built-in defaults). The mean per project and
difficulty needs no calibration: `task start` reads it from the hive each time.
