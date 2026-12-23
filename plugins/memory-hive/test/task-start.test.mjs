// node --test plugins/memory-hive/test/*.test.mjs   (no dependencies, no hub: the hive calls are injected)
// task-start: estimate order, start / end; task-nudge: what counts as work and the hook end to end.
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
const { estimate, actualOf, minutesPerM, similarity, parseLikeEstimate, parseArgs, taskCli, usageTool } = await import('../scripts/task-start.mjs');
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
  assert.equal(minutesPerM([done(1, 'a', 1e6, 10), done(2, 'b', 2e6, 40)]), 15);
  assert.equal(minutesPerM([]), 25);
});

test('estimate: --like, then similar done tasks, then V-ID level, then S/M/L', () => {
  const list = [done(1, 'H-1 chung hoá hook nhắc plugin', 2e6, 20), done(2, 'TEST-chung hoá hook nhắc plugin', 9e9, 1), done(3, '#1 › chung hoá hook', 9e9, 1), done(4, 'viết báo cáo tuần', 5e6, 50)];
  const q = { title: 'chung hoá hook nhắc', project: 'p', level: '高', todos: ['a', 'b', 'c'], like: 'V-001' };
  assert.equal(estimate(q, { liked: { tokens: 7, minutes: null }, done: list }).tokens, 7);
  const s = estimate(q, { done: list });
  assert.equal(s.tokens, 2e6); assert.equal(s.minutes, 20); assert.match(s.basis, /hive task tương tự: #1 /);
  assert.match(estimate(q, { done: [list[3]] }).basis, /V-ID mức 高/);
  const rough = estimate({ ...q, level: '' }, { done: [] });
  assert.equal(rough.rough, true); assert.match(rough.basis, /cỡ M theo 3 việc/);
  assert.match(estimate({ ...q, level: '', size: 'l' }).basis, /cỡ L theo --size/);
  assert.ok(similarity('sửa hook nhắc', 'hook nhắc ở plugin') > similarity('sửa hook nhắc', 'báo cáo tuần'));
});

test('usage answers and arguments', () => {
  assert.deepEqual(parseLikeEstimate('{"median":1200000}'), { tokens: 1200000, minutes: null });
  assert.deepEqual(parseLikeEstimate('{"total":{"w":500,"active":12}}'), { tokens: 500, minutes: 12 });
  assert.equal(parseLikeEstimate('none of these tasks has recorded usage'), null);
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
  assert.match(t.detail, /^est: tokens=\d+ minutes=\d+ basis=thô$/m); assert.match(t.detail, /^sid: sess-1$/m);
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

const hook = (mode, input, env = {}) => {
  const r = spawnSync(process.execPath, [path.join(HERE, '..', 'scripts', 'task-nudge.mjs'), mode], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, ...env } });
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

test('hooks.json runs task-nudge with the shim banner off', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'hooks', 'hooks.json'), 'utf8'));
  for (const [event, mode] of [['UserPromptSubmit', 'prompt'], ['PostToolUse', 'post']]) {
    const h = hooks[event].flatMap((g) => g.hooks).find((x) => x.command.includes('task-nudge.mjs'));
    assert.equal(h.command, `PROTO_REPORTER=text node "\${CLAUDE_PLUGIN_ROOT}/scripts/task-nudge.mjs" ${mode}`);
    assert.equal(h.shell, 'bash');
  }
});
