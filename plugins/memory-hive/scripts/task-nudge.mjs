#!/usr/bin/env node
// Claude Code hook of the memory-hive plugin: remind the main session to start a task (task-start.mjs: estimate +
// hive task + todos) for real work, in any repo.
//   node task-nudge.mjs prompt   UserPromptSubmit: a prompt that looks like work (task ID, 2+ list items, an imperative
//                                request) and no task started in this session → one line of context with the command.
//   node task-nudge.mjs post     PostToolUse: marks the session started when task-start / hive_task_create runs; after
//                                15 tool calls on work without it, one reminder. Also: hive_query without a
//                                hive_feedback after 5 more tool calls → one reminder per query.
// Silent for subagents (agent_id), headless hive workers (they already have their task), with the plugin's hooks paused
// (client.json "disabled") or with client.json "taskNudge": { "mode": "off" }.
// State: ~/.memory-hive/task-nudge.json (per session, pruned after 3 days). Never fails the agent: any error → exit 0.
// stdout is the hook's JSON and nothing else (hooks.json sets PROTO_REPORTER=text: a proto node shim prints a banner).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, readJson, STATE } from './client.mjs';

export const NUDGE_STATE = path.join(STATE, 'task-nudge.json');
const KEEP_MS = 3 * 864e5;
const POST_CALLS = 15;
const MAX_PROMPT_NUDGES = 3;
const FEEDBACK_CALLS = 5;

/** Absolute path, forward slashes: the Bash tool does not expand ${CLAUDE_PLUGIN_ROOT}. */
export const TASK_START = path.join(path.dirname(fileURLToPath(import.meta.url)), 'task-start.mjs').replace(/\\/g, '/');

// ---------- state ----------
export function readState(now = Date.now()) {
  const st = readJson(NUDGE_STATE, {}) || {};
  st.sessions = st.sessions || {};
  for (const [k, v] of Object.entries(st.sessions)) if (now - (v.at || 0) > KEEP_MS) delete st.sessions[k];
  return st;
}
export function writeState(st) {
  try {
    fs.mkdirSync(STATE, { recursive: true });
    fs.writeFileSync(NUDGE_STATE, JSON.stringify(st));
  } catch { /* read-only home: at worst one reminder too many */ }
}
/** task-start calls this: the session has its task, no more reminders. */
export function markStarted(code, { sid = process.env.CLAUDE_CODE_SESSION_ID, cwd = process.cwd() } = {}) {
  const st = readState();
  st.lastStart = { code, cwd, at: new Date().toISOString() };
  if (sid) st.sessions[sid] = { ...(st.sessions[sid] || {}), started: code, at: Date.now() };
  writeState(st);
}

// ---------- what looks like work ----------
const TASK_ID = /\b(V-\d{3}|U\d{5}|[A-Z][A-Z0-9]+-\d+)\b/;
const VERB = /(?<![\p{L}\p{N}])(hãy|làm|sửa|tạo|thêm|viết|cập nhật|chuyển|đổi|xoá|xóa|dựng|triển khai|assign|fix|implement|add|build|update|refactor|review|điều tra|kiểm tra|tổng hợp|soạn|đo|chạy)(?![\p{L}\p{N}])/iu;
const QUESTION = /(\?|(?<![\p{L}])(nhỉ|không|chưa|à|hả|là gì|thế nào|như nào|ra sao|được không))\s*$/iu;

export function classifyPrompt(text) {
  const p = String(text || '').normalize('NFC').trim();
  if (!p || /^[\/<!]/.test(p)) return { work: false, id: '', items: 0 }; // slash command, shell line, injected block
  const id = TASK_ID.exec(p)?.[1] || '';
  const items = (p.match(/^\s*(?:[-*+•]|\d+[.)])\s+\S/gm) || []).length;
  const question = QUESTION.test(p) && items < 2;
  const work = !!id || items >= 2 || (VERB.test(p) && p.length >= 60 && !question) || p.length >= 400;
  return { work, id, items };
}
export const isWorkPrompt = (text) => classifyPrompt(text).work;

// ---------- the hook ----------
const queryId = (r) => /\\?"query_id\\?"\s*:\s*(\d+)/.exec(typeof r === 'string' ? r : JSON.stringify(r ?? ''))?.[1];

/** hive_query not rated yet: returns the query id when it is time to remind, once per query. */
function unrated(s, inp) {
  const tool = inp.tool_name || '';
  if (/hive_feedback$/.test(tool)) { delete s.query; return null; }
  if (/hive_query$/.test(tool)) { const id = queryId(inp.tool_response); if (id) s.query = { id, calls: 0 }; return null; }
  if (!s.query || ++s.query.calls < FEEDBACK_CALLS) return null;
  const { id } = s.query;
  delete s.query;
  return id;
}

const START = `node "${TASK_START}" "<tiêu đề>" [--id=<task ID>] --todo "<việc 1>" --todo "<việc 2>"`;
const context = (hookEventName, additionalContext) => ({ hookSpecificOutput: { hookEventName, additionalContext } });
const STARTED_CMD = /task-start\.mjs|hive\.mjs["']?\s+task\s+start\b/;

/** Hook input → hook output object, or null. */
export function nudge(mode, inp, { cfg = config(), env = process.env } = {}) {
  if (cfg.disabled || cfg.taskNudge?.mode === 'off') return null;
  if (env.HIVE_TASK_ID || env.HIVE_AGENT_MODE === 'worker') return null;
  const sid = inp?.session_id;
  if (!sid || inp.agent_id) return null;
  const st = readState();
  const s = st.sessions[sid] = { ...(st.sessions[sid] || {}), at: Date.now() };

  if (mode === 'prompt') {
    const c = classifyPrompt(inp.prompt);
    if (s.started || !c.work) { writeState(st); return null; }
    s.work = true;
    s.prompts = (s.prompts || 0) + 1;
    writeState(st);
    if (s.prompts > MAX_PROMPT_NUDGES) return null;
    const what = c.id ? ` (${c.id})` : c.items >= 2 ? ` (${c.items} mục)` : '';
    return context('UserPromptSubmit', `[task-estimate] Prompt này trông như một việc${what}. Nếu đúng là việc (không phải hỏi đáp, không phải một lệnh): trước lệnh điều tra đầu tiên chạy \`${START}\` — project tự lấy theo git repo (cả repo cá nhân), không có ID thì mã là H-<n>; báo user dòng "Ước lượng" nó in ra. Xong việc: \`node "${TASK_START}" end <mã> --result "<kết quả>" --outputs=<n> --kind=<loại>\`.`);
  }

  if (mode === 'post') {
    const tool = inp.tool_name || '';
    if ((tool === 'Bash' || tool === 'PowerShell') && STARTED_CMD.test(inp.tool_input?.command || '')) s.started = s.started || 'task-start';
    else if (/hive_task_create$/.test(tool)) s.started = s.started || 'hive_task_create';
    else s.calls = (s.calls || 0) + 1;
    const query = unrated(s, inp);
    const remind = !s.started && s.work && s.calls >= POST_CALLS && !s.postNudged;
    if (remind) s.postNudged = true;
    writeState(st);
    const rate = query ? `[memory-hive] Truy vấn #${query} chưa được đánh giá. Gọi hive_feedback (query_id ${query}, helpful true / false, used = id kết quả đã dùng) để hive chỉnh tìm kiếm.` : '';
    if (!remind) return rate ? context('PostToolUse', rate) : null;
    return context('PostToolUse', `${rate ? `${rate}\n` : ''}[task-estimate] Đã ${s.calls} lần gọi tool cho việc này mà chưa có hive task. Chạy \`${START}\` ngay (thêm --start=<HH:MM lúc bắt đầu>) rồi báo user ước lượng; nếu đây chỉ là hỏi đáp thì bỏ qua.`);
  }
  return null;
}

if (/task-nudge\.mjs$/.test(process.argv[1] || '')) {
  try {
    const out = nudge(process.argv[2], JSON.parse(fs.readFileSync(0, 'utf8')));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch { /* a reminder must never break the agent */ }
  process.exitCode = 0;
}
