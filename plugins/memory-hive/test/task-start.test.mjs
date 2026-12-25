// node --test plugins/memory-hive/test/*.test.mjs   (no dependencies, no hub: the hive calls are injected)
// task-start: estimate order, start / end; calibrate; task-nudge: what counts as work, end to end through hive-hook.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = path.join(HERE, '.fixture-task');
fs.rmSync(FX, { recursive: true, force: true });
const HOME = path.join(FX, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HIVE_CLIENT_HOME = HOME;
process.env.GIT_CEILING_DIRECTORIES = FX;
for (const k of ['HIVE_PROJECT', 'HIVE_PARENT_PROJECT', 'HIVE_TASK_ID', 'HIVE_AGENT_MODE', 'CLAUDE_PROJECT_DIR']) delete process.env[k];

const { classifyPrompt, isWorkPrompt, nudge, TASK_START } = await import('../scripts/task-nudge.mjs');
const { estimate, actualOf, samplesOf, measure, sizeOf, parseArgs, taskCli, usageTool, rates, sizeDefaults, SIZE } = await import('../scripts/task-start.mjs');
const { calibrateCli, newDefaults, deviation } = await import('../scripts/calibrate.mjs');
test.after(() => fs.rmSync(FX, { recursive: true, force: true }));

test('questions are not work', () => {
  for (const p of [
    'sao session mới không tự estimate và tạo task và todo cho việc sửa hook của máy này nhỉ',
    'bạn đã kiểm tra lại toàn bộ test của plugin memory-hive sau khi sửa hook chưa hay là không',
    'làm sao để chạy toàn bộ test của plugin memory-hive trên máy khác được?',
    'ok', '', '/weekly-report tạo giúp báo cáo tuần này với đầy đủ các mục như tuần trước nhé',
    '<task-notification>fix V-019</task-notification>',
  ]) assert.equal(isWorkPrompt(p), false, p);
});

test('a task ID, 2+ list items or a long imperative request is work', () => {
  assert.equal(classifyPrompt('làm V-019').id, 'V-019');
  for (const p of ['làm V-019', 'U00344 còn item này', 'xử lý ABC-12 giúp']) assert.equal(isWorkPrompt(p), true, p);
  assert.equal(classifyPrompt('việc hôm nay:\n- sửa hook\n- viết test').items, 2);
  assert.equal(isWorkPrompt('1. sửa hook\n2) viết test'), true);
  assert.equal(isWorkPrompt('hãy sửa lại hook nhắc để nó chạy được trên mọi máy và mọi repo cá nhân'), true);
  assert.equal(isWorkPrompt('hãy sửa lại hook nhắc'.normalize('NFD')), false, 'short imperative');
});

const done = (id, title, tokens, minutes, project = 'p') => ({ id, title, project, status: 'done', tokens: 0, result: `actual: tokens=${tokens} minutes=${minutes}` });

test('actualOf: the actual line, else the total and the time in the text; unknown tokens give no sample', () => {
  assert.deepEqual(actualOf({ result: 'x\nactual: tokens=794000 minutes=25 est_tokens=1' }), { tokens: 794000, minutes: 25 });
  assert.deepEqual(actualOf({ result: 'xong sau 1h 5', tokens: 9 }), { tokens: 9, minutes: 65 });
  assert.equal(actualOf({ result: 'Thực tế: token không rõ, 4 phút\nactual: tokens=unknown minutes=4', tokens: 0 }), null);
});

test('estimate: project mean of the same difficulty, blended with the size default (weight 2)', () => {
  const todos = ['a', 'b', 'c'];
  const none = estimate({ project: 'p', todos }, { done: [] });
  assert.deepEqual([none.tokens, none.minutes, none.difficulty, none.samples], [1e6, 15, 'M', 0]);
  assert.match(none.basis, /cỡ M theo 3 việc: mức mặc định/);
  const m = (id, tokens, minutes, project = 'p', extra = '') => ({ ...done(id, `việc ${id}`, tokens, minutes, project), detail: `est: tokens=1 minutes=1 basis=mặc-định ${extra || 'size=M'}` });
  const list = [m(1, 4e6, 30), m(2, 2e6, 60), m(3, 9e9, 9, 'other'), m(4, 9e9, 9, 'p', 'size=L'), m(5, 6e6, 45, 'p', 'size=M level=高')];
  const est = estimate({ project: 'p', todos }, { done: list });
  assert.equal(est.tokens, (4e6 + 2e6 + 2 * 1e6) / 4); assert.equal(est.minutes, (30 + 60 + 2 * 15) / 4); assert.equal(est.samples, 2);
  assert.match(est.basis, /trung bình 2 task đã xong của p \(3M, từ 2M tới 4M\)/);
  const hard = estimate({ project: 'p', todos, level: '高' }, { done: list });
  assert.equal(hard.samples, 1); assert.equal(hard.tokens, (6e6 + 2e6) / 3); assert.match(hard.basis, /^mức 高: /);
  assert.match(estimate({ project: 'q', todos, size: 'l' }).basis, /cỡ L theo --size/);
  assert.deepEqual([1, 2, 3, 5, 6].map((n) => sizeOf(n)), ['S', 'S', 'M', 'M', 'L']);
});

test('samples: no test / sub tasks; tasks side by side in one session only once their tokens are split', () => {
  const at = (h) => new Date(Date.UTC(2026, 0, 1, h)).toISOString();
  const t = (id, sid, from, to, extra = '', title = `việc ${id}`) => ({ id, title, project: 'p', status: 'done', detail: `start: ${at(from)}\nsid: ${sid}`, updated: at(to), result: `actual: tokens=${id}000 minutes=5${extra}` });
  const list = [t(1, 's', 1, 3), t(2, 's', 2, 4), t(3, 's', 5, 6), t(4, 'other', 1, 9), t(5, 's', 2, 3, ' wall=5 shared=2'), t(6, 'z', 1, 2, '', 'TEST-x'), t(7, 'z', 3, 4, '', '#1 › x')];
  assert.deepEqual(samplesOf(list).map((s) => s.tokens), [3000, 4000, 5000]);
});

test('measure: responses shared by the open tasks are split, long gaps are not work', () => {
  const min = 60000;
  const rows = [[1 * min, 100], [5 * min, 100], [40 * min, 100], [45 * min, 100], [99 * min, 100]];
  assert.deepEqual(measure(rows, { from: 0, to: 46 * min }), { tokens: 400, minutes: 11 }); // 0–5 and 40–46
  assert.deepEqual(measure(rows, { from: 0, to: 46 * min, others: [{ from: 30 * min, to: 42 * min }] }), { tokens: 350, minutes: 11 });
  assert.deepEqual(measure([], { from: 0, to: 60 * min }), { tokens: 0, minutes: 1 });
});

test('arguments', () => {
  assert.equal(usageTool(path.join(FX, 'no-usage.mjs')).available, false);
  const a = parseArgs(['--dry-run', 'title', '--todo', 'x', '--todo=y', '--id', 'V-019']);
  assert.deepEqual(a.pos, ['title']); assert.deepEqual(a.flags.todo, ['x', 'y']); assert.equal(a.flags.id, 'V-019');
});

/** A hive in memory, enough for task-start. */
function fakeHive(tasks = []) {
  const calls = [];
  const call = async (tool, args) => {
    calls.push([tool, args]);
    if (tool === 'hive_tasks') return args.id ? tasks.find((t) => t.id === args.id) : tasks.filter((t) => args.status.split(',').includes(t.status));
    if (tool === 'hive_task_create') { const t = { id: tasks.length + 1, status: 'todo', tokens: 0, todos: [], created: new Date().toISOString(), ...args }; tasks.push(t); return { ...t }; }
    const t = tasks.find((x) => x.id === args.id);
    if (tool === 'hive_task_todos') {
      if (args.add && !Array.isArray(args.add)) throw new Error('add: array of { content, status, activeForm }');
      t.todos = args.todos || [...t.todos, ...args.add];
    } else Object.assign(t, { ...args, tokens: t.tokens + (args.tokens || 0) });
    return { ...t };
  };
  return { call, calls, tasks };
}
const noUsage = { available: false, run: () => '' };
async function run(argv, hive, usage = noUsage, env = { CLAUDE_CODE_SESSION_ID: 'sess-1' }) {
  const lines = [];
  const code = await taskCli(argv, { call: hive.call, usage, env, cwd: HOME, print: (l) => lines.push(l), printErr: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}

test('start: no ID → H-<n>, todos, running; dry run writes nothing', async () => {
  const hive = fakeHive();
  const dry = await run(['thử', '--todo', 'a', '--project', 'p', '--dry-run'], hive);
  assert.equal(dry.code, 0); assert.match(dry.text, /dry-run.*mã H-<n>/);
  assert.deepEqual(hive.calls.map((c) => c[0]).filter((n) => n !== 'hive_tasks'), []);
  const r = await run(['sửa hook', '--todo', 'a', '--todo', 'b', '--project', 'p'], hive);
  assert.equal(r.code, 0); assert.match(r.text, /mã H-1 · project p · 2 todo/); assert.ok(r.text.includes(`node "${TASK_START}" end H-1`));
  const [t] = hive.tasks;
  assert.equal(t.title, 'H-1 sửa hook'); assert.equal(t.status, 'running');
  assert.deepEqual(t.todos.map((x) => x.status), ['in_progress', 'pending']);
  assert.match(t.detail, /^est: tokens=\d+ minutes=\d+ basis=mặc-định size=S samples=0$/m); assert.match(t.detail, /^sid: sess-1$/m);
  const again = await run(['sửa hook', '--todo', 'b', '--todo', 'c', '--project', 'p'], hive);
  assert.match(again.text, /Dùng lại hive task #1 /); assert.equal(hive.tasks.length, 1);
  assert.deepEqual(t.todos.map((x) => x.content), ['a', 'b', 'c']);
});

test('end without usage.mjs: minutes only, no tokens sent', async () => {
  const hive = fakeHive();
  await run(['việc', '--id', 'V-019', '--project', 'p', '--start', new Date(Date.now() - 6e5).toISOString()], hive);
  const r = await run(['end', 'V-019', '--result', 'xong'], hive);
  assert.equal(r.code, 0); assert.match(r.text, /token không rõ/); assert.match(r.text, /không có usage\.mjs/);
  const update = hive.calls.at(-1)[1];
  assert.equal(update.status, 'done'); assert.equal('tokens' in update, false);
  assert.match(update.result, /^xong\n/); assert.match(update.result, /actual: tokens=unknown minutes=10 est_tokens=\d+ est_minutes=\d+ err_minutes=/);
  assert.equal((await run(['end', 'H-99'], hive)).code, 1);
  assert.equal((await run([], hive)).code, 2);
});

test('end with usage.mjs: tokens of this session, only the new ones added', async () => {
  const hive = fakeHive();
  await run(['việc', '--project', 'p'], hive);
  hive.tasks[0].tokens = 1000;
  const usage = { available: true, run: (a) => (a[0] === 'spent' ? '{"total":{"w":5000.4}}' : '') };
  const r = await run(['end', 'H-1'], hive, usage);
  assert.equal(r.code, 0); assert.match(r.text, /Thực tế: 5k weighted/);
  assert.equal(hive.calls.at(-1)[1].tokens, 4000);
});

test('end with responses: split with the other task of the session, waiting left out, outputs recorded', async () => {
  const hive = fakeHive();
  const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
  await run(['một', '--project', 'p', '--start', ago(60)], hive);
  await run(['hai', '--project', 'p', '--start', ago(8)], hive);
  const rows = [[Date.now() - 55 * 60000, 1000], [Date.now() - 5 * 60000, 1000]];
  const usage = { available: true, run: (a) => { if (a[0] !== 'spent') return ''; assert.ok(a.includes('--rows')); return JSON.stringify({ sid: 'sess-1', total: { w: 2000 }, rows }); } };
  assert.equal((await run(['end', 'H-1', '--outputs', 'x'], hive, usage)).code, 2);
  const r = await run(['end', 'H-1', '--outputs=3', '--kind', 'Tài liệu'], hive, usage);
  assert.equal(r.code, 0); assert.match(r.text, /1 task chạy cùng lúc/); assert.match(r.text, /\/ output \(3 Tài-liệu\)/);
  assert.match(hive.tasks[0].result, /actual: tokens=1500 minutes=10 .* wall=60 shared=1 outputs=3 kind=Tài-liệu$/);
  assert.match((await run(['end', 'H-2'], hive, usage)).text, /chưa ghi số output/);
  assert.match((await run(['ba', '--project', 'p', '--like', 'V-001', '--dry-run'], hive)).text, /--like không còn dùng/);
});

const hook = (mode, input, env = {}) => {
  // port 9 (discard): the telemetry half of the hook finds no hub
  const r = spawnSync(process.execPath, [path.join(HERE, '..', 'scripts', 'hive-hook.mjs'), { prompt: 'UserPromptSubmit', post: 'PostToolUse' }[mode]], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, HIVE_URL: 'http://127.0.0.1:9', HIVE_TOKEN: 'x', ...env } });
  assert.equal(r.status, 0); assert.equal(r.stderr, '');
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
};
const prompt = (session_id, extra = {}) => ({ session_id, prompt: 'làm V-019 giúp', ...extra });
const tool = (session_id, tool_name, command, extra = {}) => ({ session_id, tool_name, tool_input: { command }, ...extra });

test('hook: a work prompt gets the command once; after task-start no more reminders', () => {
  const o = hook('prompt', prompt('s1'));
  assert.equal(o.hookEventName, 'UserPromptSubmit');
  assert.ok(path.isAbsolute(TASK_START) && fs.existsSync(TASK_START));
  assert.ok(o.additionalContext.includes(`node "${TASK_START}"`), 'absolute path of the plugin script');
  assert.doesNotMatch(o.additionalContext, /CLAUDE_PLUGIN_ROOT|agent-tools/);
  assert.equal(hook('post', tool('s1', 'Bash', `node "${TASK_START}" "x" --todo a`)), null);
  assert.equal(hook('prompt', prompt('s1')), null);
  for (const [sid, name, cmd] of [['s2', 'PowerShell', 'node "C:/x/scripts/hive.mjs" task start "x"'], ['s3', 'mcp__plugin_memory-hive_hive__hive_task_create', '']]) {
    hook('post', tool(sid, name, cmd));
    assert.equal(hook('prompt', prompt(sid)), null, name);
  }
});

test('hook: 15 tool calls on work without a task → one reminder', () => {
  hook('prompt', prompt('s4'));
  for (let i = 1; i < 15; i++) assert.equal(nudge('post', tool('s4', 'Read')), null);
  assert.match(hook('post', tool('s4', 'Read')).additionalContext, /15 lần gọi tool/);
  assert.equal(hook('post', tool('s4', 'Read')), null);
});

test('hook: a hive_query without feedback → one reminder after 5 calls; feedback clears it', () => {
  const q = (sid, id) => nudge('post', { ...tool(sid, 'mcp__plugin_memory-hive_hive__hive_query'), tool_response: [{ type: 'text', text: JSON.stringify({ query_id: id }) }] });
  q('q1', 79);
  for (let i = 1; i < 5; i++) assert.equal(nudge('post', tool('q1', 'Read')), null);
  assert.match(nudge('post', tool('q1', 'Read')), /Truy vấn #79 .*hive_feedback/);
  for (let i = 0; i < 8; i++) assert.equal(nudge('post', tool('q1', 'Read')), null);
  q('q1', 80); nudge('post', tool('q1', 'mcp__plugin_memory-hive_hive__hive_feedback'));
  for (let i = 0; i < 8; i++) assert.equal(nudge('post', tool('q1', 'Read')), null);
});

test('hook: subagents, workers, bad input and the opt-out are silent', () => {
  assert.equal(hook('prompt', prompt('s5', { agent_id: 'a1' })), null);
  assert.equal(hook('prompt', prompt('s5'), { HIVE_TASK_ID: '3' }), null);
  assert.equal(hook('prompt', 'not json'), null);
  const cfg = path.join(HOME, '.memory-hive', 'client.json');
  fs.writeFileSync(cfg, JSON.stringify({ taskNudge: { mode: 'off' } }));
  assert.equal(hook('prompt', prompt('s6')), null);
  fs.writeFileSync(cfg, JSON.stringify({}));
  assert.ok(hook('prompt', prompt('s6')));
});

test('hook: old sessions are dropped from the state file; task-start marks its session', async () => {
  const f = path.join(HOME, '.memory-hive', 'task-nudge.json');
  fs.writeFileSync(f, JSON.stringify({ sessions: { old: { at: Date.now() - 4 * 864e5 } } }));
  await run(['việc', '--project', 'p'], fakeHive(), noUsage, { CLAUDE_CODE_SESSION_ID: 's7' });
  assert.equal(hook('prompt', prompt('s7')), null);
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(st.sessions.old, undefined); assert.equal(st.sessions.s7.started, 'H-1');
});

test('hook: one process does the reminder and the telemetry', () => {
  const spool = path.join(HOME, '.memory-hive', 'spool.jsonl');
  fs.rmSync(spool, { force: true });
  hook('post', tool('s8', 'Read'));
  assert.match(fs.readFileSync(spool, 'utf8'), /"tool_use".*"Read"/);
  const { hooks } = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'hooks', 'hooks.json'), 'utf8'));
  for (const [event, groups] of Object.entries(hooks)) {
    const list = groups.flatMap((g) => g.hooks);
    assert.equal(list.length, 1, event);
    assert.equal(list[0].command, `PROTO_REPORTER=text node "\${CLAUDE_PLUGIN_ROOT}/scripts/hive-hook.mjs" ${event}`);
    assert.equal(list[0].shell, 'bash');
  }
});

test('rates: the saved rate is read, not recomputed; without one budget, then rate', () => {
  const asked = [];
  const usage = (answer) => ({ available: true, run: (a) => { asked.push(a[0]); return answer(a) || ''; } });
  assert.deepEqual(rates(usage((a) => (a[0] === 'budget' ? JSON.stringify({ rate: { perPct: a[2] === '--window=5h' ? 5 : 7 } }) : ''))), { h5: 5, wk: 7 });
  assert.deepEqual(asked.splice(0), ['budget', 'budget']);
  assert.equal(rates(usage((a) => (a[0] === 'rate' ? '{"five_hour":{"perPct":8}}' : ''))).h5, 8);
  assert.deepEqual(asked.splice(0), ['budget', 'rate']);
  const f = path.join(HOME, '.daily-assistant', 'usage', 'rate.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{"five_hour":{"perPct":11},"seven_day":{"perPct":22}}');
  assert.deepEqual(rates(usage(() => '')), { h5: 11, wk: 22 });
  assert.deepEqual(asked, []);
  fs.rmSync(f);
});

const NOW = Date.UTC(2026, 0, 31);
const sized = (id, size, tokens, minutes, { project = 'p', wall = true, ago = 1 } = {}) => ({ id, title: `việc ${id}`, project, status: 'done', updated: new Date(NOW - ago * 864e5).toISOString(),
  detail: `est: tokens=1000000 minutes=10 basis=mặc-định size=${size} samples=0`, result: `actual: tokens=${tokens} minutes=${minutes}${wall ? ` wall=${minutes} shared=0` : ''}` });

test('calibrate: medians per size from 5 tasks on; minutes only without waiting; order S ≤ M ≤ L kept', () => {
  const five = (size, tokens, o) => [1, 2, 3, 4, 5].map((i) => sized(`${size}${i}`, size, tokens * i, 4 * i, o));
  const at = (list) => newDefaults(samplesOf(list), SIZE);
  const a = at([...five('S', 1e5), ...five('M', 5e5, { wall: false }), ...five('L', 2e6).slice(1)]).next;
  assert.deepEqual([a.S.tokens, a.S.minutes], [3e5, 12]);
  assert.deepEqual([a.M.tokens, a.M.minutes, a.M.nMinutes], [1.5e6, SIZE.M.minutes, 0]);
  assert.deepEqual([a.L.tokens, a.L.n], [SIZE.L.tokens, 4]);
  const b = at(five('S', 1e6));
  assert.deepEqual(b.kept, ['tokens']); assert.equal(b.next.S.tokens, SIZE.S.tokens); assert.equal(b.next.S.minutes, 12);
  const d = deviation(samplesOf([sized(1, 'M', 1.2e6, 10), sized(2, 'M', 3e6, 30)]), (s) => s.project)[0];
  assert.deepEqual([d.n, d.tokens, d.closeTokens, d.minutes, d.closeMinutes], [2, 2.1, 1, 2, 1]);
});

test('calibrate: dry run saves nothing; a run feeds the next task start; old tasks are left out', async () => {
  const list = [...[1, 2, 3, 4, 5].map((i) => sized(i, 'M', 2e6, 20)), sized(6, 'M', 9e9, 9, { ago: 40 }), sized(7, 'S', 1e5, 1, { project: 'q' })];
  const asked = [];
  const go = async (argv) => { const lines = []; const code = await calibrateCli(argv, { call: async () => list, usage: { available: true, run: (a) => { asked.push(a[0]); return ''; } }, now: NOW, print: (l) => lines.push(l), printErr: (l) => lines.push(l) }); return { code, text: lines.join('\n') }; };
  const f = path.join(HOME, '.memory-hive', 'estimate.json');
  const dry = await go(['--dry-run', '--project=q']);
  assert.equal(dry.code, 0); assert.match(dry.text, /từ 6 task/); assert.match(dry.text, /\| M \| 1M → 2M \| 15 phút → 20 phút \| 5 \/ 5 \|/);
  assert.match(dry.text, /q · S/); assert.doesNotMatch(dry.text, /p · M/); assert.equal(fs.existsSync(f), false);
  assert.match((await run(['x', '--project', 'z', '--dry-run'], fakeHive())).text, /chưa hiệu chỉnh lần nào.*task calibrate/);
  asked.length = 0;
  assert.match((await go(['--by=task'])).text, /#5 việc 5/); assert.ok(asked.includes('rate'));
  assert.deepEqual(sizeDefaults().M, { tokens: 2e6, minutes: 20 });
  assert.equal((await go(['--days=x'])).code, 2); assert.equal((await go(['--by=x'])).code, 2);
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), computed: new Date().toISOString() }));
  const r = await run(['x', '--project', 'z', '--size=M', '--dry-run'], fakeHive());
  assert.match(r.text, /~2M weighted/); assert.doesNotMatch(r.text, /calibrate/);
  fs.rmSync(f);
});
