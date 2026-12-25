#!/usr/bin/env node
// Start / end a task in one command: estimate + hive task + todos, then the actual and the error.
//   node task-start.mjs "<title>" [--id=V-019] [--todo "<item>"]... [--done "<criteria>"] [--project=<repo>]
//        [--level=低|中|高|極高] [--size=S|M|L] [--start=HH:MM|ISO] [--dry-run] [--json]
//   node task-start.mjs end <H-n|n|ID> [--result "<text>"] [--outputs=N] [--kind="<PR|Issue|…>"]
//        [--since=HH:MM|ISO] [--sid=<session>] [--dry-run]
// Same as  node hive.mjs task start … / task end …
// Project = git repo of the current folder (any repo, work or personal; a worktree counts for the main repo).
// No task ID → the hive task number (H-<n>). An open task with the same ID / title is reused.
// Size defaults: built in, or the ones `hive.mjs task calibrate` saved (calibrate.mjs, once a week).
// Estimate = mean of the project's finished tasks of the same difficulty (--level, else S/M/L from --size or the number
// of todos), blended with the default of that size, which counts as PRIOR_WEIGHT tasks: (Σ actual + k × default) / (n + k).
// Actual (end) = the session's tokens since the start; a response made while other tasks of the same session were open
// is split between them. Minutes leave out every gap over IDLE_MIN minutes without a response (waiting for a person).
// usage.mjs (~/.daily-assistant, plugin daily-assistant) is optional: without it `end` records the wall-clock minutes
// only (tokens unknown).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config, identity, projectOf, readJson, remoteJson, writeJson, HOME, STATE } from './client.mjs';
import { markStarted, TASK_START } from './task-nudge.mjs';

const USAGE = path.join(HOME, '.daily-assistant', 'bin', 'usage.mjs');
const DEFAULT_RATES = { h5: 640000, wk: 2220000 }; // weighted tokens per 1% of the 5-hour / weekly limit
export const LEVELS = ['低', '中', '高', '極高'];
export const SIZE = { S: { tokens: 0.4e6, minutes: 5 }, M: { tokens: 1e6, minutes: 15 }, L: { tokens: 3e6, minutes: 45 } };
const CALIBRATION = path.join(STATE, 'estimate.json');
const CALIBRATE_DAYS = 7;
export const PRIOR_WEIGHT = 2; // the size default weighs as much as this many finished tasks
export const IDLE_MIN = 10; // a longer gap between two responses is waiting, not work
const OPEN = 'todo,claimed,running,blocked';
const HELP = 'usage: task-start.mjs "<title>" [--id=ID] [--todo "<item>"]... | end <H-n|n|ID> [--result "<text>"] [--outputs=N] [--kind=<type>]';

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
const mean = (xs) => xs.reduce((a, x) => a + x, 0) / xs.length;

/** What a finished task cost: the `actual:` line `end` writes, else its token total and the time in its text. */
export function actualOf(t) {
  const m = /actual: tokens=(\d+) minutes=(\d+)/.exec(t.result || '');
  if (m) return { tokens: +m[1], minutes: +m[2] };
  const min = /(\d+)\s*h\s*(\d+)?|~?(\d+)\s*phút/.exec(t.result || '');
  let minutes = null;
  if (min) minutes = min[3] ? +min[3] : (+min[1]) * 60 + (+(min[2] || 0));
  return t.tokens > 0 ? { tokens: t.tokens, minutes } : null;
}

export const sizeOf = (todos, size) => { const s = String(size || '').toUpperCase(); return SIZE[s] ? s : todos <= 2 ? 'S' : todos <= 5 ? 'M' : 'L'; };

/** What `task calibrate` saved: { computed, sizes: { S: { tokens, minutes }, … } }. */
export const calibration = () => readJson(CALIBRATION, null);
export const saveCalibration = (c) => writeJson(CALIBRATION, c);
/** Default cost per size: the calibrated values over the built-in ones. */
export function sizeDefaults(c = calibration()) {
  return Object.fromEntries(Object.entries(SIZE).map(([k, d]) => {
    const own = c?.sizes?.[k] || {};
    return [k, { tokens: own.tokens > 0 ? own.tokens : d.tokens, minutes: own.minutes > 0 ? own.minutes : d.minutes }];
  }));
}

const field = (re, t) => re.exec(t.detail || '')?.[1];
/** Session and time span of a task; open tasks run until now. */
export function spanOf(t, now = Date.now()) {
  return { sid: field(/^sid: (\S+)/m, t), from: Date.parse(field(/^start: (\S+)/m, t) || t.created), to: t.status === 'done' ? Date.parse(t.updated) : now };
}
const together = (a, b) => a.sid && a.sid !== '-' && a.sid === b.sid && a.from < b.to && b.from < a.to;

/** Finished tasks usable as samples: { task, project, difficulty, size, tokens, minutes, est, active }; `est` = what was
 *  estimated, `active` = the minutes leave out waiting (`wall=` recorded). Left out: test and sub tasks, tasks without
 *  measured tokens, tasks that ran beside others in one session before their tokens were split (no `shared=`). */
export function samplesOf(done) {
  const spans = done.map((t) => spanOf(t));
  return done.flatMap((t, i) => {
    const a = actualOf(t);
    if (!a || /^TEST-/i.test(t.title) || /^#\d+\s*›/.test(t.title)) return [];
    if (!/ shared=\d+/.test(t.result || '') && spans.some((s, j) => j !== i && together(spans[i], s))) return [];
    const size = field(/^est: .*\bsize=([SML])\b/m, t) || field(/cỡ ([SML]) theo/, t) || (t.todos?.length ? sizeOf(t.todos.length) : 'M');
    const e = /^est: tokens=(\d+) minutes=(\d+)/m.exec(t.detail || '');
    return [{ task: t, project: t.project || '', difficulty: field(/^est: .*\blevel=(\S+)/m, t) || size, size, ...a, est: e ? { tokens: +e[1], minutes: +e[2] } : null, active: / wall=\d+/.test(t.result || '') }];
  });
}

/** Estimate = (Σ actual of the project's tasks of this difficulty + k × size default) / (n + k). */
export function estimate({ project = '', todos = [], level, size }, { done = [], sizes = SIZE } = {}) {
  const pick = sizeOf(todos.length, size);
  const difficulty = LEVELS.includes(level) ? level : pick;
  const same = samplesOf(done).filter((s) => s.project === project && s.difficulty === difficulty);
  const blend = (key) => {
    const xs = same.map((s) => s[key]).filter((x) => x > 0);
    return (xs.reduce((a, x) => a + x, 0) + PRIOR_WEIGHT * sizes[pick][key]) / (xs.length + PRIOR_WEIGHT);
  };
  const name = LEVELS.includes(level) ? `mức ${level}` : `cỡ ${pick}`;
  const why = LEVELS.includes(level) ? '' : SIZE[String(size || '').toUpperCase()] ? ' theo --size' : ` theo ${todos.length} việc`;
  const xs = same.map((s) => s.tokens);
  const basis = same.length
    ? `${name}${why}: trung bình ${same.length} task đã xong của ${project || '(chung)'} (${fmtM(mean(xs))}, từ ${fmtM(Math.min(...xs))} tới ${fmtM(Math.max(...xs))}) gộp mức mặc định ${fmtM(sizes[pick].tokens)}`
    : `${name}${why}: mức mặc định, project chưa có task cùng độ khó`;
  return { tokens: blend('tokens'), minutes: blend('minutes'), difficulty, size: pick, level: LEVELS.includes(level) ? level : '', samples: same.length, basis };
}

/** Tokens and working minutes of a task from the session's responses [[ms, weighted tokens], …]: a response is split
 *  between the tasks open at that moment, gaps over IDLE_MIN minutes are left out. */
export function measure(rows, { from, to, others = [] }) {
  const mine = rows.filter(([ms]) => ms >= from && ms <= to).sort((a, b) => a[0] - b[0]);
  const tokens = mine.reduce((a, [ms, w]) => a + w / (1 + others.filter((o) => o.from <= ms && ms <= o.to).length), 0);
  let work = 0, at = from;
  for (const ms of [...mine.map((r) => r[0]), to]) { if (ms - at <= IDLE_MIN * 60000) work += ms - at; at = ms; }
  return { tokens: Math.round(tokens), minutes: Math.max(1, Math.round(work / 60000)) };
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

const json = (text) => { try { return JSON.parse(text); } catch { return null; } };
/** Weighted tokens per 1% of the limits: the saved rate (`usage.mjs rate` rescans weeks of transcripts), computed only
 *  when there is none. A usage folder moved by the daily-assistant config is asked through `budget`. */
export function rates(usage) {
  let j = readJson(path.join(HOME, '.daily-assistant', 'usage', 'rate.json'), null);
  if (!j?.five_hour && !j?.seven_day && usage.available) {
    const saved = (w) => json(usage.run(['budget', '1', `--window=${w}`, '--json']))?.rate;
    const five_hour = saved('5h');
    j = five_hour ? { five_hour, seven_day: saved('week') } : json(usage.run(['rate', '--json']));
  }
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

  const warnings = [];
  if (flags.like) warnings.push('(--like không còn dùng: ước lượng lấy trung bình theo độ khó của project)');
  const level = str(flags.level);
  if (level && !LEVELS.includes(level)) warnings.push(`(--level: ${LEVELS.join(' | ')}, bỏ qua "${level}")`);
  const done = await listTasks(call, { status: 'done', limit: 500 });
  const cal = calibration();
  const est = estimate({ project, todos, level, size: str(flags.size) }, { done, sizes: sizeDefaults(cal) });
  if (!(Date.now() - Date.parse(cal?.computed) < CALIBRATE_DAYS * 864e5)) warnings.push(`(${cal ? `hiệu chỉnh lần cuối ${cal.computed.slice(0, 10)}` : 'chưa hiệu chỉnh lần nào'}: mỗi tuần chạy một lần node "${path.posix.join(path.posix.dirname(TASK_START), 'hive.mjs')}" task calibrate)`);
  const r = rates(usage);
  const pct5 = (est.tokens / r.h5).toFixed(1), pctW = (est.tokens / r.wk).toFixed(1);
  const estLine = `est: tokens=${Math.round(est.tokens)} minutes=${Math.round(est.minutes)} basis=${est.samples ? 'trung-bình' : 'mặc-định'} size=${est.size}${est.level ? ` level=${est.level}` : ''} samples=${est.samples}`;
  const human = `Ước lượng: ~${fmtM(est.tokens)} weighted (~${pct5}% 5h · ~${pctW}% tuần), ~${fmtMin(est.minutes)} — ${est.basis}`;

  let task = existing; let code;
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
    print(JSON.stringify({ code, hiveTask: task?.id ?? null, project, reused: !!existing, estimate: { tokens: Math.round(est.tokens), minutes: Math.round(est.minutes), pct5h: +pct5, pctWeek: +pctW, difficulty: est.difficulty, samples: est.samples, basis: est.basis }, todos: todos.length, dryRun: dry, ...(warnings.length ? { warnings } : {}) }));
    return 0;
  }
  const head = dry ? `(dry-run) Sẽ ${existing ? 'dùng lại' : 'tạo'}` : existing ? 'Dùng lại' : 'Đã tạo';
  print(`${head} hive task ${task?.id ? `#${task.id}` : ''} · mã ${code} · project ${project || '(chung)'}${todos.length ? ` · ${todos.length} todo` : ''}`);
  print(human);
  for (const w of warnings) print(w);
  print(`Báo user dòng ước lượng trên. Tiến độ: hive_task_todos set (id ${task?.id ?? '<n>'}); mốc phase ghi [phase:<p>:start|end] kèm mã ${code}.`);
  print(`Xong việc: node "${TASK_START}" end ${code} --result "<kết quả>" --outputs=<số output> --kind=<loại>`);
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
  const outputs = flags.outputs === undefined ? null : Number(str(flags.outputs) || NaN);
  if (outputs !== null && !(Number.isInteger(outputs) && outputs >= 0)) { printErr('--outputs: số nguyên ≥ 0'); return 2; }
  const kind = str(flags.kind).trim().replace(/\s+/g, '-');

  const startIso = /^start: (\S+)/m.exec(t.detail || '')?.[1];
  const est = /^est: tokens=(\d+) minutes=(\d+) basis=(\S+)/m.exec(t.detail || '');
  const since = str(flags.since) || startIso || t.created;
  const sid0 = /^sid: (\S+)/m.exec(t.detail || '')?.[1];
  const sid = str(flags.sid) || (sid0 && sid0 !== '-' ? sid0 : env.CLAUDE_CODE_SESSION_ID);
  let spent = null;
  try { spent = JSON.parse(usage.run(['spent', `--since=${since}`, ...(sid ? [`--sid=${sid}`] : [`--cwd=${cwd}`]), '--rows', '--json'])); } catch { /* not measurable here */ }
  const from = /^\d{1,2}:\d{2}$/.test(since) ? startTime(since, new Date()).getTime() : Date.parse(since);
  const now = Date.now();
  const wall = Math.max(0, Math.round((now - from) / 60000)) || 0;
  let tokens = spent?.total?.w > 0 ? Math.round(spent.total.w) : null;
  let minutes = wall, shared = null;
  if (tokens !== null && spent.rows?.length) {
    const me = { sid: sid || spent.sid, from, to: now };
    const all = [...await listTasks(call, { status: OPEN }), ...await listTasks(call, { status: 'done', limit: 500 })];
    const others = [...new Map(all.map((x) => [x.id, x])).values()].filter((x) => x.id !== t.id).map((x) => spanOf(x, now)).filter((s) => together(me, s));
    ({ tokens, minutes } = measure(spent.rows, { from, to: now, others }));
    shared = others.length;
  }

  // `shared=` tells samplesOf that these tokens are already split between the tasks of the session.
  const extra = `${shared === null ? '' : ` wall=${wall} shared=${shared}`}${outputs === null ? '' : ` outputs=${outputs}`}${kind ? ` kind=${kind}` : ''}`;
  const err = (a, e) => (e ? `${Math.round((a - e) / e * 100)}%` : '-');
  const known = tokens !== null;
  const r = rates(usage);
  const line = `actual: tokens=${known ? tokens : 'unknown'} minutes=${minutes}${est ? ` est_tokens=${est[1]} est_minutes=${est[2]}${known ? ` err_tokens=${err(tokens, +est[1])}` : ''} err_minutes=${err(minutes, +est[2])} basis=${est[3]}` : ''}${extra}`;
  const cost = known ? `${fmtM(tokens)} weighted (${(tokens / r.h5).toFixed(1)}% 5h · ${(tokens / r.wk).toFixed(1)}% tuần), ${fmtMin(minutes)}${wall > minutes ? ` làm (đồng hồ ${fmtMin(wall)})` : ''}` : `token không rõ, ${fmtMin(minutes)}`;
  const diff = est ? ` · lệch ${known ? `token ${err(tokens, +est[1])}, ` : ''}thời gian ${err(minutes, +est[2])} so với ước lượng ${fmtM(+est[1])} / ${fmtMin(+est[2])}` : '';
  const per = known && outputs ? ` · ${fmtM(tokens / outputs)} / output (${outputs}${kind ? ` ${kind}` : ''})` : '';
  const human = `Thực tế: ${cost}${diff}${per}`;
  const result = [str(flags.result), human, line].filter(Boolean).join('\n');
  if (!dry) await call('hive_task_update', { id: t.id, status: 'done', result, ...(known ? { tokens: Math.max(0, tokens - (t.tokens || 0)) } : {}) });
  print(`${dry ? '(dry-run) ' : ''}Đóng hive task #${t.id} ${t.title}`);
  print(human);
  if (shared) print(`(phiên này còn ${shared} task chạy cùng lúc: token của các lượt trùng giờ được chia đều)`);
  if (outputs === null) print('(chưa ghi số output: thêm --outputs=<n> --kind=<loại> để tính token / output)');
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
