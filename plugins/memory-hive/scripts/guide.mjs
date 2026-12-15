// User-scope guidance: a rule file that tells every Claude Code session on this machine to use the hive as the
// store for task and project knowledge. Claude Code loads every ~/.claude/rules/*.md in every project.
//   install  write / update ~/.claude/rules/memory-hive.md (a file not written by this plugin needs --force)
//   remove   delete it (only if this plugin wrote it)
//   show     where it is, installed version vs this plugin's
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './client.mjs';

export const GUIDE_VERSION = 1;
const MARK = 'memory-hive:guide';
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
export const GUIDE_FILE = path.join(CLAUDE_DIR, 'rules', 'memory-hive.md');

export const GUIDE_TEXT = `<!-- ${MARK} v${GUIDE_VERSION} — written by the memory-hive plugin (\`hive.mjs guide install\`); \`hive.mjs guide remove\` deletes it. Reinstalling replaces this file. -->
# Hive: where task and project knowledge lives

The memory-hive MCP tools (\`hive_*\`) are the shared store for task and project knowledge, across machines and agents.

- **Look up first.** Before guessing a project convention, a task's background or how a recurring chore is done, call
  \`hive_query\` (your current project ranks first); open a hit with \`hive_get\`, rate the search with \`hive_feedback\`.
- **Save what the next agent needs.** A project fact, decision, convention or how-to learned while working →
  \`hive_remember\`: \`project\` = repo name (empty = applies everywhere), task id in \`tags\` when there is one,
  \`kind: rule\` for a do / do-not with **Why:** and **How to apply:** lines, otherwise \`kind: memory\`.
  One fact per call; the same \`name\` again makes a new version, so update instead of duplicating.
- **Track work as hive tasks.** Work to follow up or hand off → \`hive_task_create\` (project, detail with the acceptance
  criteria; \`runnable: true\` only for work a headless worker may do alone). Progress and results → \`hive_task_update\`;
  open items → \`hive_tasks\`.
- **Everything in the hive is visible to every connected agent.** Never save secrets, credentials, tokens, customer
  data or personal details. Preferences about the user stay in local auto memory, not in the hive.
- **Hub unreachable** → carry on, keep the note locally (auto memory or the repo), say so once; no retry loops.
`;

const installedVersion = (text) => {
  const m = text?.match(new RegExp(`<!-- ${MARK} v(\\d+)`));
  return m ? +m[1] : null;
};
const readOr = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

export function guideStatus() {
  const cur = readOr(GUIDE_FILE);
  const v = installedVersion(cur);
  return { file: GUIDE_FILE, exists: cur != null, ours: v != null, installed: v, current: GUIDE_VERSION,
    upToDate: v === GUIDE_VERSION && cur === GUIDE_TEXT };
}

export function installGuide({ force = false } = {}) {
  const s = guideStatus();
  if (s.exists && !s.ours && !force) {
    throw new Error(`${GUIDE_FILE} exists and was not written by memory-hive — rerun with --force to replace it`);
  }
  if (s.upToDate) return { ...s, action: 'unchanged' };
  fs.mkdirSync(path.dirname(GUIDE_FILE), { recursive: true });
  if (s.exists && !s.ours) fs.copyFileSync(GUIDE_FILE, `${GUIDE_FILE}.bak`);
  fs.writeFileSync(GUIDE_FILE, GUIDE_TEXT);
  return { ...guideStatus(), action: s.exists ? 'updated' : 'installed' };
}

export function removeGuide() {
  const s = guideStatus();
  if (!s.exists) return { ...s, action: 'absent' };
  if (!s.ours) throw new Error(`${GUIDE_FILE} was not written by memory-hive — left as is`);
  fs.unlinkSync(GUIDE_FILE);
  return { ...guideStatus(), action: 'removed' };
}
