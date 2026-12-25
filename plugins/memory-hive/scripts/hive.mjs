#!/usr/bin/env node
// memory-hive CLI on an agent machine.
//   node hive.mjs doctor                         where the hive is, token ok?, this agent's identity, spool
//   node hive.mjs config --url <url> [--token <t>] [--recall on|off] [--wake on|off] [--off|--on]
//                        [--sync off|on|all] [--sync-interval <min>] [--sync-sources a,b] [--sync-exclude <regex,…>]
//                        [--activity-log basic|detail|full]   how much of each action the hooks send (redacted)
//                        [--task-nudge on|off]                reminder to start a task for real work (on by default)
//   node hive.mjs flush                          send spooled telemetry now
//   node hive.mjs sync [--dry-run] [--force] [--auto]   publish this machine's memories to the hive (only what changed);
//                                                a memory deleted here is marked stale in the hive (hub >= 0.9.0)
//   node hive.mjs follow [--dry-run] [--auto]    keep the hive's followed rules / skills in sync both ways (follow.mjs)
//   node hive.mjs guide [show|install|remove] [--force]   user-scope rule: use the hive for task / project knowledge
//   node hive.mjs worker [--name n] [--cwd dir] [--command "claude -p --output-format json"] [--once] [--dry-run]
//                                                join as a remote worker: claim runnable tasks of this project and run them headless
//   node hive.mjs task start "<title>" [--id=<ID>] [--todo "<item>"]... | task end <H-n|n|ID> [--result "<text>"] [--outputs=<n> --kind=<type>]
//                                                one command: estimate + hive task + todos, then actual vs estimate (task-start.mjs)
//   node hive.mjs task calibrate [--days=30] [--project=<repo>] [--by=project|task] [--dry-run] [--json]
//                                                refresh the token rate and the size defaults from finished tasks (calibrate.mjs)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config, identity, api, flush, spoolInfo, readJson, writeJson, STATE } from './client.mjs';
import { guideStatus, installGuide, removeGuide } from './guide.mjs';
import { runFollow, followDue } from './follow.mjs';
import { runSync, syncStatus, syncDue, SYNC_MODES, SOURCES } from './sync.mjs';
import { activityLevel, ACTIVITY_LEVELS } from './activity.mjs';

const args = (() => {
  const a = { _: [] }; const v = process.argv.slice(2);
  for (let i = 0; i < v.length; i++) {
    if (v[i].startsWith('--')) { const k = v[i].slice(2); a[k] = v[i + 1] && !v[i + 1].startsWith('--') ? v[++i] : true; } else a._.push(v[i]);
  }
  return a;
})();
const cmd = args._[0] || 'doctor';
const log = (...m) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...m);

async function doctor() {
  const cfg = config(); const id = identity(process.cwd());
  console.log(`hive url   ${cfg.url}\ntoken      ${cfg.token ? `set (${cfg.token.slice(0, 4)}…)` : 'missing'}\nagent      ${id.agent}  (project ${id.project}, machine ${id.machine})`);
  console.log(`options    recall=${!!cfg.recall} wakeOnRequest=${cfg.wakeOnRequest !== false}${cfg.disabled ? ' DISABLED' : ''}`);
  const s = spoolInfo(); console.log(`spool      ${s.lines} event(s) waiting`);
  const lvl = activityLevel(cfg); const fromEnv = activityLevel({}) !== 'basic';
  console.log(`activity   ${lvl}${fromEnv ? ' (plugin option / env)' : ''}${lvl === 'basic' ? ' — names only (hive.mjs config --activity-log detail|full)' : lvl === 'detail' ? ' — + paths, commands, URLs, args, errors (redacted)' : ' — + tool input and prompt text (redacted)'}`);
  const y = syncStatus();
  console.log(`mem sync   ${y.mode}${y.mode === 'off' ? ' (hive.mjs config --sync on|all)' : ` · every ${y.intervalMin} min · ${y.tracked} tracked · last ${y.last || 'never'}`}${y.lastResult?.failed?.length ? ` · ${y.lastResult.failed.length} failed last run` : ''}${y.lastResult?.denied?.length ? ` · ${y.lastResult.denied.length} not allowed for this token (retried daily)` : ''}`);
  const g = guideStatus();
  console.log(`guide      ${!g.exists ? 'not installed (hive.mjs guide install)' : !g.ours ? `${g.file} exists, not ours` : g.upToDate ? `installed v${g.installed} · ${g.file}` : `v${g.installed} installed, v${g.current} available (hive.mjs guide install)`}`);
  try {
    const b = await api('POST', '/api/hive/hello', { mode: id.mode }, { id, cfg, timeout: 4000 });
    console.log(`hub        reachable · ${b.online} other agent(s) online · ${b.unread.length} unread · ${b.tasks.length} open task(s) for you`);
  } catch (e) { console.log(`hub        NOT reachable: ${e.message}`); process.exitCode = 1; }
}

function setConfig() {
  const cur = readJson(path.join(STATE, 'client.json'), {});
  const onOff = (v) => (v === undefined ? undefined : !/^(off|false|0|no)$/i.test(String(v)));
  if (args.url) cur.url = args.url;
  if (args.token) cur.token = args.token;
  if (args.recall !== undefined) cur.recall = onOff(args.recall);
  if (args.wake !== undefined) cur.wakeOnRequest = onOff(args.wake);
  if (args.sync !== undefined) {
    const mode = String(args.sync).toLowerCase();
    if (!SYNC_MODES.includes(mode)) throw new Error(`--sync: ${SYNC_MODES.join(' | ')}`);
    cur.memorySync = mode;
  }
  if (args['sync-interval'] !== undefined) (cur.sync ||= {}).intervalMin = Math.max(5, +args['sync-interval'] || 30);
  if (args['sync-sources'] !== undefined) {
    const list = String(args['sync-sources']).split(',').map((x) => x.trim()).filter(Boolean);
    if (list.some((x) => !SOURCES.includes(x))) throw new Error(`--sync-sources: ${SOURCES.join(', ')}`);
    (cur.sync ||= {}).sources = list;
  }
  if (args['activity-log'] !== undefined) {
    const lvl = String(args['activity-log']).toLowerCase();
    if (!ACTIVITY_LEVELS.includes(lvl)) throw new Error(`--activity-log: ${ACTIVITY_LEVELS.join(' | ')}`);
    cur.activityLog = lvl;
  }
  if (args['sync-exclude'] !== undefined) (cur.sync ||= {}).exclude = String(args['sync-exclude']).split(',').map((x) => x.trim()).filter(Boolean);
  if (args['task-nudge'] !== undefined) (cur.taskNudge ||= {}).mode = onOff(args['task-nudge']) ? 'on' : 'off';
  if (args.off) cur.disabled = true;
  if (args.on) delete cur.disabled;
  writeJson(path.join(STATE, 'client.json'), cur);
  console.log(JSON.stringify({ ...cur, token: cur.token ? `${cur.token.slice(0, 4)}…` : undefined }, null, 2));
}

// ---------- remote worker ----------
function splitCommand(s) {
  const out = []; let cur = ''; let q = null;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; } else if (ch === '"' || ch === "'") q = ch; else if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const promptOf = (t, id) => `You are a remote worker of the memory-hive (agent ${id.agent}, project ${id.project}).
Hive task #${t.id}: ${t.title}
Priority: ${t.priority}${t.due ? ` · due ${t.due}` : ''} · created by ${t.created_by}

${t.detail || '(no further detail)'}

Rules: do only this task. Before guessing a convention, use hive_query. Post progress with hive_task_update (id ${t.id}, note).
If you are blocked or the task needs a human decision, stop and finish with hive_task_update status=blocked and the reason.
End with a short summary of what you did and where the result is.`;

async function runTask(t, id, cfg) {
  const command = args.command || cfg.worker?.command || 'claude -p --output-format json';
  const [bin, ...argv] = splitCommand(command);
  const timeoutMin = +(args.timeout || cfg.worker?.timeoutMin || 30);
  await api('POST', `/api/hive/tasks/${t.id}`, { status: 'running', note: `started on ${id.machine}` }, { id, cfg });
  log(`task #${t.id} "${t.title}" → ${command}`);
  if (args['dry-run']) {
    await api('POST', `/api/hive/tasks/${t.id}`, { status: 'todo', assignee: null, note: 'dry run: released' }, { id, cfg });
    return log(`dry run — prompt:\n${promptOf(t, id)}`);
  }
  const env = { ...process.env, HIVE_AGENT_ID: id.agent, HIVE_AGENT_MODE: 'worker', HIVE_TASK_ID: String(t.id), AI_AGENT: '', CLAUDECODE: '' };
  const child = spawn(bin, argv, { cwd: id.cwd, env, shell: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; if (stderr.length > 1e5) stderr = stderr.slice(-5e4); });
  child.stdin.end(promptOf(t, id));
  const timer = setTimeout(() => child.kill(), timeoutMin * 60_000);
  const code = await new Promise((r) => child.on('close', r));
  clearTimeout(timer);
  let result = stdout.trim(); let tokens = 0; let failed = code !== 0;
  const jsonLine = stdout.split('\n').reverse().find((l) => l.trim().startsWith('{') && l.includes('"result"'));
  if (jsonLine) {
    try {
      const j = JSON.parse(jsonLine);
      result = j.result ?? result; failed = failed || !!j.is_error;
      tokens = (j.usage?.input_tokens || 0) + (j.usage?.output_tokens || 0);
    } catch { /* plain text output */ }
  }
  const cur = await api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hive_tasks', arguments: { id: t.id } } }, { id, cfg })
    .then((r) => JSON.parse(r.result.content[0].text)).catch(() => null);
  if (cur && ['blocked', 'done', 'failed', 'cancelled'].includes(cur.status)) { // the session already closed it
    await api('POST', `/api/hive/tasks/${t.id}`, { tokens, note: 'worker run finished', result: cur.result || String(result).slice(0, 20000) }, { id, cfg });
  } else {
    await api('POST', `/api/hive/tasks/${t.id}`, {
      status: failed ? 'failed' : 'done', tokens, result: String(result || stderr).slice(0, 20000),
      note: failed ? `exit ${code}${code === null ? ' (killed: timeout)' : ''}` : 'finished',
    }, { id, cfg });
  }
  log(`task #${t.id} ${failed ? 'FAILED' : 'done'} (exit ${code}, ${tokens} tokens)`);
}

async function worker() {
  const cfg = config();
  const cwd = path.resolve(args.cwd || process.cwd());
  process.env.HIVE_AGENT_ID ||= `${os.hostname()}/worker-${args.name || path.basename(cwd)}`;
  process.env.HIVE_AGENT_MODE = 'worker';
  if (args.project) process.env.HIVE_PROJECT = args.project;
  const id = identity(cwd, { mode: 'worker' });
  await api('POST', '/api/hive/hello', { mode: 'worker', capabilities: ['claude-code', 'headless'] }, { id, cfg });
  log(`worker ${id.agent} · project ${id.project} · ${cwd} · hub ${cfg.url}`);
  let busy = false; let stop = false;
  const tick = async () => {
    if (busy || stop) return;
    busy = true;
    try {
      for (;;) {
        const { task } = await api('POST', '/api/hive/claim', { project: id.project }, { id, cfg });
        if (!task) break;
        await runTask(task, id, cfg).catch((e) => log(`task #${task.id} error: ${e.message}`));
        if (args.once) break;
      }
    } catch (e) { log(`hub: ${e.message}`); } finally { busy = false; }
  };
  await tick();
  if (args.once) return;
  process.on('SIGINT', () => { stop = true; log('stopping'); process.exit(0); });
  setInterval(tick, +(args.interval || 30) * 1000);
  setInterval(() => api('POST', '/api/hive/hello', { mode: 'worker' }, { id, cfg }).catch(() => {}), 60_000);
  // live wake-up: the hub streams task events
  for (;;) {
    try {
      const r = await fetch(`${cfg.url}/api/hive/stream`, { headers: { authorization: `Bearer ${cfg.token}`, 'x-hive-agent': encodeURIComponent(id.agent), 'x-hive-mode': 'worker' } });
      if (!r.ok) throw new Error(`stream ${r.status}`);
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          if (/^event: task$/m.test(block)) {
            const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] || '{}');
            if (data.status === 'todo' && data.runnable) tick();
          }
        }
      }
    } catch (e) { log(`stream: ${e.message} — retry in 15 s`); }
    await new Promise((r) => setTimeout(r, 15000));
  }
}

try {
  if (cmd === 'doctor') await doctor();
  else if (cmd === 'config') setConfig();
  else if (cmd === 'flush') { const id = identity(process.cwd()); console.log(`sent ${await flush(id)} event(s)`); }
  else if (cmd === 'worker') await worker();
  else if (cmd === 'task') {
    // raw argv: task-start repeats flags (--todo), which the parser above would collapse
    const [verb, ...rest] = process.argv.slice(process.argv.indexOf('task') + 1);
    if (!['start', 'end', 'calibrate'].includes(verb)) throw new Error('task start "<title>" … | task end <H-n|n|ID> … | task calibrate …');
    if (verb === 'calibrate') process.exitCode = await (await import('./calibrate.mjs')).calibrateCli(rest);
    else process.exitCode = await (await import('./task-start.mjs')).taskCli(verb === 'end' ? [verb, ...rest] : rest);
  }
  else if (cmd === 'sync') {
    // --auto (started by the SessionStart hook): only when on and due, no output
    if (!args.auto || (!config().disabled && syncDue())) {
      const res = await runSync({ dryRun: !!args['dry-run'], force: !!args.force });
      if (!args.auto) console.log(JSON.stringify(res, null, 2));
    }
  }
  else if (cmd === 'follow') {
    // --auto (started by the SessionStart hook): only when due, no output
    if (!args.auto || followDue()) {
      const res = await runFollow({ dryRun: !!args['dry-run'] });
      if (!args.auto) console.log(JSON.stringify(res, null, 2));
    }
  }
  else if (cmd === 'guide') {
    const sub = args._[1] || 'show';
    const res = sub === 'install' ? installGuide({ force: !!args.force }) : sub === 'remove' ? removeGuide() : guideStatus();
    console.log(JSON.stringify(res, null, 2));
  }
  else { // help = the comment block at the top of this file
    const lines = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1);
    console.log(lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  }
} catch (e) { console.error(e.message); process.exitCode = 1; }

