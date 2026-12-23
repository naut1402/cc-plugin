#!/usr/bin/env node
// Start / end a task in one command: estimate + hive task + todos, then the actual and the error.
//   node task-start.mjs "<title>" [--id=V-019] [--todo "<item>"]... [--done "<criteria>"] [--project=<repo>]
//        [--level=低|中|高|極高] [--size=S|M|L] [--like=ID,ID] [--start=HH:MM|ISO] [--dry-run] [--json]
//   node task-start.mjs end <H-n|n|ID> [--result "<text>"] [--since=HH:MM|ISO] [--sid=<session>] [--dry-run]
// Same as  node hive.mjs task start … / task end …
// Project = git repo of the current folder (any repo, work or personal; a worktree counts for the main repo).
// No task ID → the hive task number (H-<n>). An open task with the same ID / title is reused.
// Estimate, first that works: usage.mjs estimate --like · done hive tasks with a similar title (their recorded actual)
// · V-ID level · S/M/L from the number of todos ("thô, không có mẫu").
// usage.mjs (~/.daily-assistant, plugin daily-assistant) is optional: without it default rates, no --like, and `end`
// records the minutes only (tokens unknown).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config, identity, projectOf, remoteJson, HOME } from './client.mjs';
import { markStarted, TASK_START } from './task-nudge.mjs';

const USAGE = path.join(HOME, '.daily-assistant', 'bin', 'usage.mjs');
const DEFAULT_RATES = { h5: 640000, wk: 2220000 }; // weighted tokens per 1% of the 5-hour / weekly limit
const LEVEL = { '低': { tokens: 11.4e6, minutes: 17.8 * 60 }, '中': { tokens: 25.9e6, minutes: 19.5 * 60 }, '高': { tokens: 44.4e6, minutes: 20.6 * 60 }, '極高': { tokens: 37.6e6, minutes: 20.6 * 60 } }; // per V-ID median, whole life of the V-ID
const SIZE = { S: { tokens: 0.8e6, minutes: 30 }, M: { tokens: 3e6, minutes: 80 }, L: { tokens: 8e6, minutes: 200 } };
const OPEN = 'todo,claimed,running,blocked';
const HELP = 'usage: task-start.mjs "<title>" [--id=ID] [--todo "<item>"]... | end <H-n|n|ID> [--result "<text>"]';

export function parseArgs(argv) {
  const flags = { todo: [] };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(argv[i]);
    if (!m) { pos.push(argv[i]); continue; }
    const [, k, v0] = m;
    const takesValue = !['dry-run', 'json'].includes(k);
    const v = v0 !== undefined ? v0 : takesValue && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    if (k === 'todo') flags.todo.push(v); else flags[k] = v;
  }
  return { flags, pos };
}
const str = (v) => (v && v !== true ? String(v) : '');

export const fmtM = (t) => (t >= 1e6 ? `${(t / 1e6).toFixed(2).replace(/\.?0+$/, '')}M` : `${Math.round(t / 1e3)}k`);
export const fmtMin = (m) => (m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m)} phút`);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };
const words = (s) => new Set(String(s).toLowerCase().replace(/^#\d+\s*›\s*/, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !/^\d+$/.test(w)));
export function similarity(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}

/** What a finished task cost: the `actual:` line `end` writes, else its token total and the time in its text. */
export function actualOf(t) {
  const m = /actual: tokens=(\d+) minutes=(\d+)/.exec(t.result || '');
  if (m) return { tokens: +m[1], minutes: +m[2] };
  const min = /(\d+)\s*h\s*(\d+)?|~?(\d+)\s*phút/.exec(t.result || '');
  let minutes = null;
  if (min) minutes = min[3] ? +min[3] : (+min[1]) * 60 + (+(min[2] || 0));
  return t.tokens > 0 ? { tokens: t.tokens, minutes } : null;
}

/** Minutes per M token of the tasks that recorded both (fallback 25). */
export function minutesPerM(done) {
  const r = done.map(actualOf).filter((a) => a && a.minutes && a.tokens).map((a) => a.minutes / (a.tokens / 1e6));
  return r.length >= 2 ? median(r) : 25;
}

/** `usage.mjs estimate --like --json`: per-phase answer (total.w) or per-task history (median). */
export function parseLikeEstimate(text) {
  try {
    const j = JSON.parse(text);
    const tokens = j.total?.w ?? j.median;
    return tokens > 0 ? { tokens, minutes: j.total?.active || null } : null;
  } catch { return null; }
}

/** Estimate, first that works: --like · similar done tasks · V-ID level · S/M/L. minutes may be null. */
export function estimate({ title, id = '', project = '', todos = [], like, level, size }, { liked = null, done = [] } = {}) {
  if (liked) return { ...liked, basis: `usage.mjs estimate --like=${like}` };
  const cand = done.filter((t) => !/^TEST-/i.test(t.title) && !/^#\d+\s*›/.test(t.title))
    .map((t) => ({ t, a: actualOf(t), s: similarity(`${id} ${title}`, t.title) }))
    .map((x) => ({ ...x, s: x.s + (x.t.project === project ? 0.1 : 0) })) // same project weighs more
    .filter((x) => x.a && x.s >= 0.25).sort((a, b) => b.s - a.s).slice(0, 3);
  if (cand.length) {
    const mins = cand.map((x) => x.a.minutes).filter((m) => m);
    return { tokens: median(cand.map((x) => x.a.tokens)), minutes: mins.length ? median(mins) : null, basis: `hive task tương tự: ${cand.map((x) => `#${x.t.id} (${fmtM(x.a.tokens)}${x.a.minutes ? `, ${x.a.minutes}′` : ''})`).join(', ')}` };
  }
  if (level && LEVEL[level]) return { ...LEVEL[level], basis: `V-ID mức ${level} (trung vị cả vòng đời V-ID; giờ = giờ người cả 8 bước)` };
  const asked = String(size || '').toUpperCase();
  const pick = SIZE[asked] ? asked : todos.length <= 2 ? 'S' : todos.length <= 5 ? 'M' : 'L';
  return { ...SIZE[pick], basis: `thô, không có mẫu (cỡ ${pick} theo ${SIZE[asked] ? '--size' : `${todos.length} việc`})`, rough: true };
}

export function usageTool(file = USAGE) {
  const available = fs.existsSync(file);
  return {
    available,
    run(args) {
      if (!available) return '';
      try { return execFileSync(process.execPath, [file, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120000 }); } catch { return ''; }
    },
  };
}

function rates(usage) {
  let j = null;
  try { j = JSON.parse(usage.run(['rate', '--json'])); } catch { /* no usage.mjs / no rate yet */ }
  return { h5: j?.five_hour?.perPct || DEFAULT_RATES.h5, wk: j?.seven_day?.perPct || DEFAULT_RATES.wk };
}

const git = (dir, ...a) => { try { return execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

/** The hive's name of this folder's project; a repo without a remote → the main repo's folder, also from a worktree. */
export function projectName(cwd = process.cwd()) {
  const p = projectOf(cwd);
  if (p.source === 'git-root') {
    const common = git(cwd, 'rev-parse', '--git-common-dir');
    const dir = common && path.resolve(cwd, common);
    if (dir && path.basename(dir) === '.git') return path.basename(path.dirname(dir));
  }
  return p.name;
}

function hiveCall(cwd) {
  const id = identity(git(cwd, 'rev-parse', '--show-toplevel') || cwd);
  const cfg = config();
  return (tool, args) => remoteJson(tool, args, { id, cfg });
}

const listTasks = async (call, args) => { try { const r = await call('hive_tasks', args); return Array.isArray(r) ? r : []; } catch { return []; } };

function startTime(v, now) {
  const s = str(v);
  const d = !s ? now : /^\d{1,2}:\d{2}$/.test(s) ? new Date(`${now.toLocaleDateString('sv')}T${s.padStart(5, '0')}:00`) : new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`--start: HH:MM hoặc ISO, không phải "${s}"`);
  return d;
}

async function start({ flags, pos }, { call, usage, cwd, env, print }) {
  const title = pos.join(' ').trim();
  if (!title) return null;
  const dry = !!flags['dry-run'];
  const project = str(flags.project) || projectName(cwd);
  const id = str(flags.id);
  const todos = flags.todo.filter((x) => x && x !== true).map(String);
  const startAt = startTime(flags.start, new Date());

  const existing = (await listTasks(call, { ...(project ? { project } : {}), status: OPEN }))
    .find((t) => t.status !== 'done' && t.status !== 'cancelled' && (!t.project || t.project === project)
      && ((id && t.title.startsWith(`${id} `)) || t.title === (id ? `${id} ${title}` : title) || t.title === `H-${t.id} ${title}`));

  const like = str(flags.like);
  const liked = like ? parseLikeEstimate(usage.run(['estimate', `--like=${like}`, ...(project ? [`--project=${project}`] : []), '--json'])) : null;
  const done = await listTasks(call, { status: 'done' });
  const est = estimate({ title, id, project, todos, like, level: str(flags.level), size: str(flags.size) }, { liked, done });
  if (!est.minutes) est.minutes = est.tokens / 1e6 * minutesPerM(done);
  const r = rates(usage);
  const pct5 = (est.tokens / r.h5).toFixed(1), pctW = (est.tokens / r.wk).toFixed(1);
  const estLine = `est: tokens=${Math.round(est.tokens)} minutes=${Math.round(est.minutes)} basis=${est.rough ? 'thô' : 'mẫu'}`;
  const human = `Ước lượng: ~${fmtM(est.tokens)} weighted (~${pct5}% 5h · ~${pctW}% tuần), ~${fmtMin(est.minutes)} — ${est.basis}`;

  let task = existing; let code;
  const warnings = [];
  if (dry) code = id || (existing ? `H-${existing.id}` : 'H-<n>');
  else if (existing) {
    code = id || `H-${existing.id}`;
    await call('hive_task_update', { id: existing.id, note: `task-start lại: ${human}`, status: 'running' });
  } else {
    const detail = [`Xong khi: ${str(flags.done) || title}`, human, estLine, `start: ${startAt.toISOString()}`, `cwd: ${cwd}`, `sid: ${env.CLAUDE_CODE_SESSION_ID || '-'}`].join('\n');
    task = await call('hive_task_create', { project, title: id ? `${id} ${title}` : title, detail });
    code = id || `H-${task.id}`;
    if (!id) await call('hive_task_update', { id: task.id, title: `H-${task.id} ${title}` }).catch(() => {});
    await call('hive_task_update', { id: task.id, status: 'running' }).catch(() => {});
  }
  if (!dry && todos.length && task) {
    try {
      if (existing) {
        const have = new Set((existing.todos || []).map((t) => t.content));
        const add = todos.filter((t) => !have.has(t)).map((content) => ({ content }));
        if (add.length) await call('hive_task_todos', { id: task.id, add });
      } else await call('hive_task_todos', { id: task.id, todos: todos.map((content, i) => ({ content, status: i === 0 ? 'in_progress' : 'pending' })) });
    } catch (e) { warnings.push(`(chưa ghi được todo: ${e.message})`); }
  }
  if (!dry) markStarted(code, { sid: env.CLAUDE_CODE_SESSION_ID, cwd });

  if (flags.json) {
    print(JSON.stringify({ code, hiveTask: task?.id ?? null, project, reused: !!existing, estimate: { tokens: Math.round(est.tokens), minutes: Math.round(est.minutes), pct5h: +pct5, pctWeek: +pctW, basis: est.basis }, todos: todos.length, dryRun: dry, ...(warnings.length ? { warnings } : {}) }));
    return 0;
  }
  const head = dry ? `(dry-run) Sẽ ${existing ? 'dùng lại' : 'tạo'}` : existing ? 'Dùng lại' : 'Đã tạo';
  print(`${head} hive task ${task?.id ? `#${task.id}` : ''} · mã ${code} · project ${project || '(chung)'}${todos.length ? ` · ${todos.length} todo` : ''}`);
  print(human);
  for (const w of warnings) print(w);
  print(`Báo user dòng ước lượng trên. Tiến độ: hive_task_todos set (id ${task?.id ?? '<n>'}); mốc phase ghi [phase:<p>:start|end] kèm mã ${code}.`);
  print(`Xong việc: node "${TASK_START}" end ${code} --result "<kết quả>"`);
  return 0;
}

async function end({ flags, pos }, { call, usage, cwd, env, print, printErr }) {
  const key = pos[1];
  if (!key) return null;
  const dry = !!flags['dry-run'];
  const n = /^(?:H-|#)?(\d+)$/.exec(key);
  let t;
  if (n) t = await call('hive_tasks', { id: +n[1] });
  else {
    const hits = (await call('hive_tasks', { status: OPEN })).filter((x) => x.title.startsWith(`${key} `));
    const project = projectName(cwd);
    t = hits.find((x) => x.project === project) || hits[0];
  }
  if (!t?.id) { printErr(`không thấy hive task ${key}`); return 1; }

  const startIso = /^start: (\S+)/m.exec(t.detail || '')?.[1];
  const est = /^est: tokens=(\d+) minutes=(\d+) basis=(\S+)/m.exec(t.detail || '');
  const since = str(flags.since) || startIso || t.created;
  const sid0 = /^sid: (\S+)/m.exec(t.detail || '')?.[1];
  const sid = str(flags.sid) || (sid0 && sid0 !== '-' ? sid0 : env.CLAUDE_CODE_SESSION_ID);
  let spent = null;
  try { spent = JSON.parse(usage.run(['spent', `--since=${since}`, ...(sid ? [`--sid=${sid}`] : [`--cwd=${cwd}`]), '--json'])); } catch { /* not measurable here */ }
  const tokens = spent?.total?.w > 0 ? Math.round(spent.total.w) : null;
  const from = /^\d{1,2}:\d{2}$/.test(since) ? startTime(since, new Date()).getTime() : Date.parse(since);
  const minutes = Math.max(0, Math.round((Date.now() - from) / 60000)) || 0;

  const err = (a, e) => (e ? `${Math.round((a - e) / e * 100)}%` : '-');
  const known = tokens !== null;
  const r = rates(usage);
  const line = `actual: tokens=${known ? tokens : 'unknown'} minutes=${minutes}${est ? ` est_tokens=${est[1]} est_minutes=${est[2]}${known ? ` err_tokens=${err(tokens, +est[1])}` : ''} err_minutes=${err(minutes, +est[2])} basis=${est[3]}` : ''}`;
  const cost = known ? `${fmtM(tokens)} weighted (${(tokens / r.h5).toFixed(1)}% 5h · ${(tokens / r.wk).toFixed(1)}% tuần), ${fmtMin(minutes)}` : `token không rõ, ${fmtMin(minutes)}`;
  const diff = est ? ` · lệch ${known ? `token ${err(tokens, +est[1])}, ` : ''}thời gian ${err(minutes, +est[2])} so với ước lượng ${fmtM(+est[1])} / ${fmtMin(+est[2])}` : '';
  const human = `Thực tế: ${cost}${diff}`;
  const result = [str(flags.result), human, line].filter(Boolean).join('\n');
  if (!dry) await call('hive_task_update', { id: t.id, status: 'done', result, ...(known ? { tokens: Math.max(0, tokens - (t.tokens || 0)) } : {}) });
  print(`${dry ? '(dry-run) ' : ''}Đóng hive task #${t.id} ${t.title}`);
  print(human);
  if (!known) print(usage.available ? '(usage.mjs spent không đo được phiên này: không gửi token, ghi tay bằng hive_task_update tokens nếu cần)' : '(máy này không có usage.mjs của plugin daily-assistant: chỉ ghi thời gian, không gửi token)');
  return 0;
}

/** `<title> …` starts a task, `end <key> …` closes it. Returns the exit code; hub calls and output can be injected. */
export async function taskCli(argv, deps = {}) {
  const { cwd = process.cwd(), env = process.env, usage = usageTool(), print = console.log, printErr = console.error } = deps;
  const args = parseArgs(argv);
  try {
    const call = deps.call || hiveCall(cwd);
    const code = await (args.pos[0] === 'end' ? end : start)(args, { call, usage, cwd, env, print, printErr });
    if (code === null) { printErr(HELP); return 2; }
    return code;
  } catch (e) {
    printErr(`task-start: ${e.message} (hub: node "${path.posix.join(path.posix.dirname(TASK_START), 'hive.mjs')}" doctor)`);
    return 1;
  }
}

if (/task-start\.mjs$/.test(process.argv[1] || '')) process.exitCode = await taskCli(process.argv.slice(2));
