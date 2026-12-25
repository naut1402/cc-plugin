// Refresh the numbers `task start` estimates with, from the newest work:  node hive.mjs task calibrate [options]
//   1. weighted tokens per 1% of the plan limits (`usage.mjs rate`, plugin daily-assistant; skipped without it)
//   2. the S / M / L defaults: median actual cost of the tasks finished in the last --days days (30), all projects;
//      a size with fewer than MIN_SAMPLES tasks keeps its value; so does everything when S ≤ M ≤ L would break
// and print how far the estimates were off, per project and difficulty.
//   --days=N            window of finished tasks and plan samples
//   --project=<repo>    show one project only (the defaults still use every project)
//   --by=task           one row per task instead of per project
//   --dry-run           show, save nothing (the token rate is not refreshed either)
//   --json
// Saved in ~/.memory-hive/estimate.json; delete the file to go back to the built-in defaults.
import { config, identity, remoteJson } from './client.mjs';
import { calibration, fmtM, fmtMin, parseArgs, rates, samplesOf, saveCalibration, SIZE, sizeDefaults, usageTool } from './task-start.mjs';

export const MIN_SAMPLES = 5;
const CLOSE = 0.3; // an estimate within ±30% counts as right
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const round = (x, step) => Math.max(step, Math.round(x / step) * step);

/** New defaults per size: { S: { tokens, minutes, n, nMinutes }, … }. Minutes only from tasks measured without waiting. */
export function newDefaults(samples, current) {
  const next = {};
  for (const k of Object.keys(SIZE)) {
    const own = samples.filter((s) => s.size === k);
    const mins = own.filter((s) => s.active && s.minutes > 0).map((s) => s.minutes);
    next[k] = {
      tokens: own.length >= MIN_SAMPLES ? round(median(own.map((s) => s.tokens)), 50000) : current[k].tokens,
      minutes: mins.length >= MIN_SAMPLES ? round(median(mins), 1) : current[k].minutes,
      n: own.length, nMinutes: mins.length,
    };
  }
  const kept = [];
  for (const key of ['tokens', 'minutes']) {
    if (next.S[key] <= next.M[key] && next.M[key] <= next.L[key]) continue;
    for (const k of Object.keys(SIZE)) next[k][key] = current[k][key];
    kept.push(key);
  }
  return { next, kept };
}

/** Actual / estimate of the tasks that had an estimate, grouped by `keyOf`. */
export function deviation(samples, keyOf) {
  const groups = new Map();
  for (const s of samples) if (s.est?.tokens > 0) { const k = keyOf(s); groups.set(k, [...(groups.get(k) || []), s]); }
  return [...groups].map(([key, xs]) => {
    const tok = xs.map((s) => s.tokens / s.est.tokens);
    const min = xs.filter((s) => s.minutes > 0 && s.est.minutes > 0).map((s) => s.minutes / s.est.minutes);
    const close = (rs) => rs.filter((r) => Math.abs(r - 1) <= CLOSE).length;
    return { key, n: xs.length, tokens: median(tok), closeTokens: close(tok), nMinutes: min.length, minutes: median(min), closeMinutes: close(min) };
  }).sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
}

const x = (r) => (r === null ? '-' : `${r.toFixed(2).replace('.', ',')}×`);

export async function calibrateCli(argv, deps = {}) {
  const { usage = usageTool(), print = console.log, printErr = console.error, now = Date.now(), cwd = process.cwd() } = deps;
  const { flags } = parseArgs(argv);
  const days = flags.days === undefined ? 30 : Number(flags.days);
  if (!(days > 0)) { printErr('--days: số ngày > 0'); return 2; }
  if (flags.by !== undefined && !['project', 'task'].includes(flags.by)) { printErr('--by: project | task'); return 2; }
  const dry = !!flags['dry-run'];
  const call = deps.call || ((tool, args) => remoteJson(tool, args, { id: identity(cwd), cfg: config() }));

  let done;
  try { done = await call('hive_tasks', { status: 'done', limit: 500 }); if (!Array.isArray(done)) throw new Error('hive_tasks không trả danh sách'); }
  catch (e) { printErr(`task calibrate: ${e.message}`); return 1; }

  const before = rates(usage);
  const fresh = !dry && usage.available ? usage.run(['rate', `--days=${Math.max(1, Math.round(days))}`, '--json']) : '';
  const refreshed = /^\s*\{/.test(fresh);
  const after = refreshed ? rates(usage) : before;

  const samples = samplesOf(done).filter((s) => now - Date.parse(s.task.updated) <= days * 864e5);
  const current = sizeDefaults(calibration());
  const { next, kept } = newDefaults(samples, current);
  if (!dry) saveCalibration({ computed: new Date(now).toISOString(), days, samples: samples.length, sizes: next });

  const shown = flags.project ? samples.filter((s) => s.project === flags.project) : samples;
  const rows = deviation(shown, flags.by === 'task' ? (s) => `#${s.task.id} ${s.task.title}`.slice(0, 60) : (s) => `${s.project || '(chung)'} · ${s.difficulty}`);
  if (flags.json) {
    print(JSON.stringify({ days, samples: samples.length, dryRun: dry, rate: { before, after, refreshed }, sizes: { before: current, after: next, kept }, deviation: rows }));
    return 0;
  }
  print(`${dry ? '(dry-run, không ghi) ' : ''}Hiệu chỉnh từ ${samples.length} task xong trong ${days} ngày`);
  const why = refreshed ? '' : dry ? ' (dry-run: không tính lại)' : usage.available ? ' (giữ: chưa đủ mẫu hạn mức)' : ' (giữ: máy này không có usage.mjs)';
  print(`1% hạn mức 5h: ${fmtM(before.h5)} → ${fmtM(after.h5)} · 1% tuần: ${fmtM(before.wk)} → ${fmtM(after.wk)}${why}`);
  print('\n| Cỡ | Token cũ → mới | Thời gian cũ → mới | Số task (token / thời gian) |\n|---|---|---|---|');
  for (const k of Object.keys(SIZE)) print(`| ${k} | ${fmtM(current[k].tokens)} → ${fmtM(next[k].tokens)} | ${fmtMin(current[k].minutes)} → ${fmtMin(next[k].minutes)} | ${next[k].n} / ${next[k].nMinutes} |`);
  print(`Cỡ có dưới ${MIN_SAMPLES} task thì giữ mức cũ.${kept.length ? ` Giữ ${kept.map((k) => (k === 'tokens' ? 'token' : 'thời gian')).join(', ')} của cả ba cỡ: số mới không tăng dần theo S, M, L.` : ''}`);
  if (!rows.length) { print('\nKhông có task nào có ước lượng để so.'); return 0; }
  print(`\n| ${flags.by === 'task' ? 'Task' : 'Dự án · độ khó'} | Số task | Token thực tế / ước | Lệch ≤ 30% | Thời gian thực tế / ước | Lệch ≤ 30% |\n|---|---|---|---|---|---|`);
  for (const r of rows) print(`| ${r.key.replace(/\|/g, '\\|')} | ${r.n} | ${x(r.tokens)} | ${r.closeTokens}/${r.n} | ${x(r.minutes)} | ${r.closeMinutes}/${r.nMinutes} |`);
  return 0;
}
