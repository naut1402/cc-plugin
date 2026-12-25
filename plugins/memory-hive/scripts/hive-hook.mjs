#!/usr/bin/env node
// Claude Code hooks of the memory-hive plugin:  node hive-hook.mjs <EventName>  (hook input JSON on stdin)
// - PostToolUse / PostToolUseFailure: append one telemetry line locally (no network) — tool, skill, MCP server,
//   subagent type, command head; with activity_log detail / full also what the call touched (activity.mjs,
//   redacted before it is spooled). The spool is sent in batches.
//   Also the task / feedback reminders (task-nudge.mjs), on UserPromptSubmit too.
// - SessionStart: say hello to the hive, inject unread messages / assigned tasks (only when there are some);
//   start a detached memory sync when it is on and due (sync.mjs); hand this session's project to the sessions its
//   shell starts (HIVE_PARENT_PROJECT through CLAUDE_ENV_FILE), so a headless `claude -p` run from a scratch
//   folder counts for the project that started it.
// - UserPromptSubmit: deliver new messages; optional knowledge recall for the prompt (client.json "recall": true).
// - Stop / SessionEnd: token usage from the transcript (new lines only), flush the spool; on Stop a direct
//   "request" message wakes the agent once (exit 2).
// Never fails the agent: any error → exit 0 with no output.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, identity, api, spool, spoolInfo, flush, readJson, writeJson, STATE, HOME } from './client.mjs';
import { syncDue } from './sync.mjs';
import { followDue, followNotice } from './follow.mjs';
import { nudge } from './task-nudge.mjs';
import { activityLevel, toolData, promptData, sessionData, clip } from './activity.mjs';

const event = process.argv[2] || '';
const FLUSH_LINES = 25; const FLUSH_AGE = 120_000;
let exitCode = 0;

function readStdin() {
  try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}
const out = (o) => fs.writeSync(1, JSON.stringify(o)); // sync: the process exits right after
const context = (name, text) => out({ hookSpecificOutput: { hookEventName: name, additionalContext: text } });

/** "git push origin x" → "git push"; "node C:/a/b/tool.mjs --x" → "node tool.mjs"; env assignments dropped. */
export function commandHead(cmd) {
  const first = String(cmd || '').split(/&&|\|\||;|\||\n/)[0].trim();
  const words = first.split(/\s+/).filter((w) => !/^[A-Z_][A-Z0-9_]*=/.test(w));
  const base = (w) => w.replace(/^["']|["']$/g, '').split(/[\\/]/).pop();
  if (!words.length) return null;
  const head = [base(words[0])];
  const next = words[1];
  if (next && !next.startsWith('-') && !/[=$"'`]/.test(next)) head.push(base(next).slice(0, 40));
  return head.join(' ').slice(0, 60);
}

export function toolEvents(inp, ok, level = 'basic', ctx = {}) {
  const name = inp.tool_name || 'unknown';
  const i = inp.tool_input || {};
  const data = { ...(ok ? {} : { error: clip(inp.error || '', 300) }), ...toolData(inp, ok, level, ctx) };
  const ev = [{ type: 'tool_use', name, ok, session: inp.session_id, ...(Object.keys(data).length ? { data } : {}) }];
  if (name === 'Skill' && (i.skill || i.command)) ev.push({ type: 'skill', name: String(i.skill || i.command).replace(/^\//, ''), ok, session: inp.session_id });
  if ((name === 'Agent' || name === 'Task')) ev.push({ type: 'subagent', name: i.subagent_type || 'general-purpose', ok, session: inp.session_id, data: i.model ? { model: i.model } : undefined });
  const mcp = name.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) ev.push({ type: 'mcp', name: `${mcp[1]}.${mcp[2]}`, ok, session: inp.session_id });
  if ((name === 'Bash' || name === 'PowerShell') && i.command) { const h = commandHead(i.command); if (h) ev.push({ type: 'command', name: h, ok, session: inp.session_id }); }
  return ev;
}

// ---------- token usage from transcripts (incremental: byte offset per file, message ids deduplicated) ----------
function tokenEvents(inp) {
  const tp = inp.transcript_path;
  if (!tp || !fs.existsSync(tp)) return [];
  const stFile = path.join(STATE, 'sessions', `${String(inp.session_id || path.basename(tp, '.jsonl')).replace(/[^\w-]/g, '')}.json`);
  const st = readJson(stFile, { offsets: {}, seen: [] });
  const seen = new Set(st.seen);
  const files = [tp];
  const subDir = path.join(tp.replace(/\.jsonl$/, ''), 'subagents');
  try { for (const f of fs.readdirSync(subDir)) if (f.endsWith('.jsonl')) files.push(path.join(subDir, f)); } catch { /* none */ }
  const per = new Map(); // model|sub → sums
  for (const f of files) {
    const size = fs.statSync(f).size;
    const from = st.offsets[f] || 0;
    if (size <= from) continue;
    const fd = fs.openSync(f, 'r');
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from); fs.closeSync(fd);
    const text = buf.toString('utf8');
    const end = text.lastIndexOf('\n');
    if (end < 0) continue;
    st.offsets[f] = from + Buffer.byteLength(text.slice(0, end + 1));
    for (const line of text.slice(0, end).split('\n')) {
      if (!line.includes('"usage"')) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      const m = j.message; const u = m?.usage;
      if (j.type !== 'assistant' || !u) continue;
      const key = m.id || j.uuid; if (seen.has(key)) continue; seen.add(key);
      const k = `${m.model || 'unknown'}|${f === tp ? 'main' : 'subagent'}`;
      const s = per.get(k) || { tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, n: 0 };
      s.tokens_in += u.input_tokens || 0; s.tokens_out += u.output_tokens || 0;
      s.cache_read += u.cache_read_input_tokens || 0; s.cache_write += u.cache_creation_input_tokens || 0; s.n++;
      per.set(k, s);
    }
  }
  st.seen = [...seen].slice(-400);
  writeJson(stFile, st);
  return [...per].map(([k, s]) => {
    const [model, where] = k.split('|');
    return { type: 'token_usage', session: inp.session_id, model, name: where, tokens_in: s.tokens_in, tokens_out: s.tokens_out, cache_read: s.cache_read, cache_write: s.cache_write, data: { messages: s.n } };
  });
}

/** Memory sync (off by default) runs detached: a first sync of a few hundred memories outlasts the hook timeout. */
function startMemorySync() {
  try {
    if (!syncDue()) return;
    const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'hive.mjs'), 'sync', '--auto'],
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: HOME });
    child.unref();
  } catch { /* never block the session */ }
}

/** Follow sync (rules / skills the hive marks follow) runs detached too, every follow.intervalMin minutes. */
function startFollowSync() {
  try {
    if (!followDue()) return;
    const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'hive.mjs'), 'follow', '--auto'],
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: HOME });
    child.unref();
  } catch { /* never block the session */ }
}

/** Bash commands of this session get HIVE_PARENT_PROJECT; Claude Code sources the file before each command. */
export function shareProject(id, file = process.env.CLAUDE_ENV_FILE) {
  const name = String(id.project || '').replace(/[^\w.@-]/g, '');
  if (!file || !name) return false;
  try { fs.appendFileSync(file, `export HIVE_PARENT_PROJECT='${name}'\n`); return true; } catch { return false; }
}

/** A reminder must never break the telemetry, nor the agent. */
function reminder(mode, inp, cfg) { try { return nudge(mode, inp, { cfg }); } catch { return null; } }

const fmtMsg = (m) => `- #${m.id} from ${m.sender}${m.kind !== 'info' ? ` [${m.kind}]` : ''}: ${m.text.length > 400 ? `${m.text.slice(0, 400)}…` : m.text}`;

async function main() {
  const inp = readStdin();
  const cfg = config();
  if (cfg.disabled) return;
  const remind = event === 'PostToolUse' ? reminder('post', inp, cfg) : event === 'UserPromptSubmit' ? reminder('prompt', inp, cfg) : null;
  if (remind && event === 'PostToolUse') context(event, remind); // before the flush, which may wait for the hub
  const id = identity(inp.cwd || process.cwd(), { session: inp.session_id });
  const opts = { id, cfg };
  const level = activityLevel(cfg);
  const ctx = { project: id.project };

  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    spool(toolEvents(inp, event === 'PostToolUse', level, ctx));
    const s = spoolInfo();
    if (s.lines >= FLUSH_LINES || s.ageMs > FLUSH_AGE) await flush(id, { timeout: 1500 }).catch(() => {});
    return;
  }

  if (event === 'SessionStart') {
    shareProject(id);
    const data = sessionData(inp, level, ctx);
    spool([{ type: 'session_start', session: inp.session_id, name: inp.source || 'startup', ...(data ? { data } : {}) }]);
    startMemorySync();
    startFollowSync();
    const b = await api('POST', '/api/hive/hello', { mode: id.mode }, { ...opts, timeout: 2500 }).catch(() => null);
    await flush(id, { timeout: 1500 }).catch(() => {});
    const conflict = followNotice();
    if (!b) { if (conflict) context('SessionStart', conflict); return; }
    const lines = conflict ? [conflict] : [];
    if (b.unread?.length) lines.push(`Hive messages for you (read them with hive_inbox, answer with hive_send reply_to):`, ...b.unread.slice(0, 5).map(fmtMsg));
    if (b.tasks?.length) lines.push(`Hive tasks for you / this project: ${b.tasks.map((t) => `#${t.id} ${t.title} (${t.status})`).join('; ')} — hive_tasks for details.`);
    if (lines.length) context('SessionStart', lines.join('\n'));
    return;
  }

  if (event === 'UserPromptSubmit') {
    spool([{ type: 'prompt', session: inp.session_id, data: promptData(inp, level, ctx) }]);
    const [msgs, recall] = await Promise.all([
      api('GET', '/api/hive/inbox?ack=1', undefined, { ...opts, timeout: 1500 }).catch(() => []),
      cfg.recall && String(inp.prompt || '').length > 15
        ? api('GET', `/api/hive/recall?limit=3&q=${encodeURIComponent(String(inp.prompt).slice(0, 300))}`, undefined, { ...opts, timeout: 1500 }).catch(() => null)
        : null,
    ]);
    const lines = remind ? [remind] : [];
    if (msgs?.length) lines.push('New hive messages:', ...msgs.map(fmtMsg));
    const hits = (recall?.results || []).filter((r) => r.score >= (cfg.recallMinScore ?? 4));
    if (hits.length) lines.push(`Hive knowledge that may help (hive_get <id> for the full text; hive_feedback query_id=${recall.query_id}):`, ...hits.map((r) => `- ${r.id} ${r.title}: ${r.snippet}`));
    const s = spoolInfo();
    if (s.ageMs > FLUSH_AGE) await flush(id, { timeout: 1500 }).catch(() => {});
    if (lines.length) context('UserPromptSubmit', lines.join('\n'));
    return;
  }

  if (event === 'Stop' || event === 'SessionEnd') {
    const ev = tokenEvents(inp);
    if (event === 'SessionEnd') ev.push({ type: 'session_end', session: inp.session_id, name: inp.reason || '' });
    if (ev.length) spool(ev);
    await flush(id, { timeout: 2500 }).catch(() => {});
    if (event === 'Stop' && !inp.stop_hook_active && cfg.wakeOnRequest !== false) {
      const unread = await api('GET', '/api/hive/inbox?ack=0', undefined, { ...opts, timeout: 1500 }).catch(() => []);
      const req = unread.filter((m) => m.kind === 'request' && m.recipient === id.agent);
      if (req.length) {
        await api('GET', '/api/hive/inbox?ack=1', undefined, { ...opts, timeout: 1500 }).catch(() => {});
        // exit 2 + stderr (not JSON on stdout): still works when a node shim prints a banner on stdout
        process.stderr.write(`Hive request(s) arrived for you:\n${req.map(fmtMsg).join('\n')}\nHandle them if they are within what the user allowed (otherwise tell the user), then answer with hive_send (reply_to).\n`);
        exitCode = 2;
      }
    }
  }
}

if (/hive-hook\.mjs$/.test(process.argv[1] || '')) {
  main().catch(() => {}).finally(() => process.exit(exitCode));
}
