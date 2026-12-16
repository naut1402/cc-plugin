// node --test plugins/memory-hive/test/   (no dependencies, no hub)
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactValue, clip, toolTarget, toolData, promptData, sessionData, activityLevel, relPath, argSummary } from '../scripts/activity.mjs';
import { toolEvents } from '../scripts/hive-hook.mjs';

const R = '[redacted]';
const CWD = 'C:\\work\\repo';
const HOME = 'C:\\Users\\me';

// Fake secrets are assembled at runtime (F) so the repo's gitleaks pre-commit scan does not flag the test itself.
const F = (...p) => p.join('');
const AZ = 'abcdefghijklmnopqrstuvwxyz';
// [input, expected output] — secrets masked
const SECRETS = [
  [F('curl -H "Authorization: Bea', 'rer abc.def.ghi123" https://x.io'), `curl -H "Authorization: ${R}" https://x.io`],
  [F('authorization=Ba', 'sic dXNlcjpwYXNz'), `authorization=${R}`],
  [F('token is Bea', 'rer ', AZ.slice(0, 12), '0123'), `token is Bearer ${R}`],
  [F('key sk-', 'ant-api03-', 'AbCdEfGhIjKlMnOpQrSt'), `key ${R}`],
  [F('OPENAI sk-', 'proj-', AZ.slice(0, 16), '1234'), `OPENAI ${R}`],
  [F('stripe sk', '_live_', AZ.slice(0, 16), '1234'), `stripe ${R}`],
  [F('git clone https://gh', 'p_', AZ, '0123@github.com/a/b'), `git clone https://${R}@github.com/a/b`],
  [F('github', '_pat_', '11ABCDEFG0123456789_', AZ.slice(0, 16)), R],
  [F('gl', 'pat-', AZ.slice(0, 10), '0123456789'), R],
  [F('xo', 'xb-', '1234567890-', AZ.slice(0, 10)), R],
  [F('AI', 'za', 'SyA1234567890', AZ.slice(0, 21)), R],
  [F('aws AK', 'IAIOSFODNN7EXAMPLE here'), `aws ${R} here`],
  [F('jwt ey', 'JhbGciOiJIUzI1NiJ9.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'), `jwt ${R}`],
  [F('-----BEGIN RSA PRI', 'VATE KEY-----\nMIIEow\nabc\n-----END RSA PRI', 'VATE KEY-----\nrest'), `${R}\nrest`],
  [F('-----BEGIN OPENSSH PRI', 'VATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA'), R], // clipped inside the block
  [F('psql postgres://admin:', 's3cr3tP@db.local:5432/app'), `psql postgres://admin:${R}@db.local:5432/app`],
  ['https://api.x.io/v1?user=a&access_token=abc123xyz&page=2', `https://api.x.io/v1?user=a&access_token=${R}&page=2`],
  ['https://s3.aws/o?X-Amz-Signature=deadbeef&X-Amz-Date=1', `https://s3.aws/o?X-Amz-Signature=${R}&X-Amz-Date=1`],
  ['https://maps.x/api?key=AbCd1234&q=hanoi', `https://maps.x/api?key=${R}&q=hanoi`],
  ['https://x/hook?sig=abc&id=1', `https://x/hook?sig=${R}&id=1`],
  [F('mysql --pass', 'word=hunter22 -u root'), `mysql --password=${R} -u root`],
  [F('pass', 'word: "correct horse battery"'), `password: "${R}"`],
  [F('sec', "ret='abcd efgh'"), `secret='${R}'`],
  [F('export HIVE_TO', 'KEN=abcdef123456'), `export HIVE_TOKEN=${R}`],
  [F('AWS_SECRET_ACCESS', '_KEY=', 'abcd/1234', 'abcd'), `AWS_SECRET_ACCESS_KEY=${R}`],
  [F('{"api', 'Key": "zzzz-1111"}'), `{"apiKey": "${R}"}`],
  [F('x-api', '-key: abcd1234'), `x-api-key: ${R}`],
  [F('tool --to', 'ken abcd1234 --verbose'), `tool --token ${R} --verbose`],
  [F('curl -u admin:', 'hunter22 https://x'), `curl -u admin:${R} https://x`],
];
// left as they are (false-positive-safe)
const SAFE = [
  'git push origin feat/E0001/memory-hive-activity-log',
  'max_tokens: 100, tokens_in=5, token_count=3',
  'grep -rn "secret" src/',
  'export HIVE_TOKEN=$HIVE_TOKEN && echo ${API_KEY}',
  'password=<your password>',
  'token: ${{ secrets.GH_TOKEN }}',
  'secret=true',
  'https://github.com/a/b/pull/12?tab=files&monkey=1&keyword=x',
  'https://user@example.com/path',
  'sk-short',
  'The task-ask page lists 12 skills.',
  'node C:/Users/me/.agent-tools/x.mjs --dry-run',
  'author: tttuan, oauth flow docs',
];

test('redact masks secrets', () => {
  for (const [input, want] of SECRETS) assert.equal(redact(input), want, input);
});
test('redact leaves ordinary text alone', () => {
  for (const input of SAFE) assert.equal(redact(input), input, input);
});
test('redactValue masks secret-named keys and nested strings, keeps numbers', () => {
  const v = redactValue({ hive_token: 'abc', githubToken: 'x', max_tokens: 100, author: 'me', nested: { password: 'p', cmd: F('curl -H "Authorization: Bea', 'rer abcdefghij"') }, list: [F('gh', 'p_', AZ)] });
  assert.deepEqual(v, { hive_token: R, githubToken: R, max_tokens: 100, author: 'me', nested: { password: R, cmd: `curl -H "Authorization: ${R}"` }, list: [R] });
});
test('clip redacts before cutting and marks the cut', () => {
  assert.equal(clip(`ghp_${'a'.repeat(30)} ${'x'.repeat(50)}`, 20), `${R} ${'x'.repeat(9)}…`);
  assert.equal(clip('short', 20), 'short');
});

test('activityLevel: env beats plugin option beats client.json; junk → basic', () => {
  assert.equal(activityLevel({}, {}), 'basic');
  assert.equal(activityLevel({ activityLog: 'full' }, {}), 'full');
  assert.equal(activityLevel({ activityLog: 'full' }, { CLAUDE_PLUGIN_OPTION_ACTIVITY_LOG: 'detail' }), 'detail');
  assert.equal(activityLevel({ activityLog: 'full' }, { HIVE_ACTIVITY_LOG: 'basic', CLAUDE_PLUGIN_OPTION_ACTIVITY_LOG: 'detail' }), 'basic');
  assert.equal(activityLevel({}, { HIVE_ACTIVITY_LOG: '${user_config.activity_log}' }), 'basic');
  assert.equal(activityLevel({ activityLog: 'everything' }, {}), 'basic');
  assert.equal(activityLevel({}, { HIVE_ACTIVITY_LOG: ' DETAIL ' }), 'detail');
});

test('relPath: inside cwd relative, under home as ~, else as is', () => {
  assert.equal(relPath('C:\\work\\repo\\src\\a.js', CWD, HOME), 'src/a.js');
  assert.equal(relPath('c:\\WORK\\repo\\b.md', CWD, HOME), 'b.md');
  assert.equal(relPath('C:\\Users\\me\\.claude\\CLAUDE.md', CWD, HOME), '~/.claude/CLAUDE.md');
  assert.equal(relPath('D:\\other\\x.txt', CWD, HOME), 'D:/other/x.txt');
  assert.equal(relPath('src/rel.js', CWD, HOME), 'src/rel.js');
});

test('toolTarget per tool', () => {
  const t = (name, i) => toolTarget(name, i, CWD, HOME);
  assert.equal(t('Read', { file_path: 'C:\\work\\repo\\README.md', offset: 10 }), 'README.md');
  assert.equal(t('Edit', { file_path: 'C:\\work\\repo\\a\\b.mjs', old_string: 'x', new_string: 'y' }), 'a/b.mjs');
  assert.equal(t('Write', { file_path: 'C:\\Users\\me\\notes.md', content: 'x' }), '~/notes.md');
  assert.equal(t('NotebookEdit', { notebook_path: 'C:\\work\\repo\\n.ipynb' }), 'n.ipynb');
  assert.equal(t('Glob', { pattern: '**/*.mjs', path: 'C:\\work\\repo\\plugins' }), '**/*.mjs in plugins');
  assert.equal(t('Grep', { pattern: 'activity', path: 'C:\\work\\repo', glob: '*.md' }), 'activity in . [*.md]');
  assert.equal(t('Bash', { command: 'git status && GH_TOKEN=abcd1234 gh pr list' }), `git status && GH_TOKEN=${R} gh pr list`);
  assert.equal(t('Bash', { command: 'x'.repeat(600) }).length, 501);
  assert.equal(t('PowerShell', { command: 'Get-ChildItem' }), 'Get-ChildItem');
  assert.equal(t('WebFetch', { url: 'https://a.io/x?token=abc&y=1', prompt: 'p' }), `https://a.io/x?token=${R}&y=1`);
  assert.equal(t('WebSearch', { query: 'node test runner' }), 'node test runner');
  assert.equal(t('Skill', { skill: 'hive-setup', args: 'doctor' }), 'hive-setup doctor');
  assert.equal(t('Skill', { command: '/review' }), 'review');
  assert.equal(t('Agent', { subagent_type: 'Explore', description: 'find x', prompt: 'long' }), 'Explore');
  assert.equal(t('Task', { description: 'd', prompt: 'p' }), 'general-purpose');
  assert.equal(t('mcp__hive__hive_query', { query: 'deploy steps', limit: 3, tags: ['a'], token: 'zzz' }), `query="deploy steps" limit=3 tags token=${R}`);
  assert.equal(t('TodoWrite', { todos: [{ content: 'x' }] }), 'todos');
  assert.ok(argSummary({ q: 'y'.repeat(100), a: 1, b: 2, c: 'z'.repeat(100), d: 'w'.repeat(100), e: 'v'.repeat(100) }).length <= 201);
});

test('toolData: detail adds target / size / place; full adds input; basic adds nothing', () => {
  const inp = { tool_name: 'Bash', cwd: CWD, tool_input: { command: 'npm_config_token=abcd1234 pnpm i', description: 'install' }, tool_response: { stdout: 'ok', stderr: '' }, session_id: 's' };
  assert.deepEqual(toolData(inp, true, 'basic', { project: 'repo', home: HOME }), {});
  const d = toolData(inp, true, 'detail', { project: 'repo', home: HOME });
  assert.deepEqual(d, { target: `npm_config_token=${R} pnpm i`, result_chars: JSON.stringify(inp.tool_response).length, cwd: 'repo', project: 'repo' });
  const f = toolData(inp, true, 'full', { project: 'repo', home: HOME });
  assert.equal(f.input, JSON.stringify({ command: `npm_config_token=${R} pnpm i`, description: 'install' }));
  assert.ok(!f.input.includes('abcd1234'));
  const big = toolData({ ...inp, tool_input: { content: 'a'.repeat(10000) }, tool_name: 'Write' }, true, 'full', { home: HOME });
  assert.ok(big.input.length <= 2001);
});
test('toolData: subagent desc + model, failure error, duration', () => {
  const a = toolData({ tool_name: 'Agent', cwd: CWD, tool_input: { subagent_type: 'Plan', description: 'plan the change', model: 'sonnet', prompt: 'x' }, tool_response: 'done', duration_ms: 1234.4 }, true, 'detail', { home: HOME });
  assert.deepEqual(a, { target: 'Plan', desc: 'plan the change', model: 'sonnet', result_chars: 4, ms: 1234, cwd: 'repo' });
  const e = toolData({ tool_name: 'Read', cwd: CWD, tool_input: { file_path: 'C:\\work\\repo\\.env' }, error: 'EACCES password=hunter22' }, false, 'detail', { home: HOME });
  assert.deepEqual(e, { target: '.env', error: `EACCES password=${R}`, cwd: 'repo' });
});

test('promptData / sessionData per level', () => {
  const p = { prompt: 'deploy with token=abcd1234 please', cwd: CWD };
  assert.deepEqual(promptData(p, 'basic'), { chars: p.prompt.length });
  assert.deepEqual(promptData(p, 'detail', { project: 'repo' }), { chars: p.prompt.length, cwd: 'repo', project: 'repo' });
  assert.deepEqual(promptData(p, 'full', { project: 'repo' }), { chars: p.prompt.length, cwd: 'repo', project: 'repo', prompt: `deploy with token=${R} please` });
  assert.equal(sessionData({ source: 'startup', model: 'claude-opus-5-5', cwd: CWD }, 'basic'), undefined);
  assert.deepEqual(sessionData({ source: 'startup', model: 'claude-opus-5-5', cwd: CWD }, 'detail', { project: 'repo' }), { model: 'claude-opus-5-5', cwd: 'repo', project: 'repo' });
  assert.deepEqual(sessionData({ model: { id: 'm1', display_name: 'M' }, cwd: CWD }, 'full'), { model: 'm1', cwd: 'repo' });
});

test('toolEvents at basic: same events as before (nothing new)', () => {
  const inp = { tool_name: 'Bash', session_id: 's', cwd: CWD, tool_input: { command: 'git push origin main' }, tool_response: { stdout: 'x' } };
  assert.deepEqual(toolEvents(inp, true), [
    { type: 'tool_use', name: 'Bash', ok: true, session: 's' },
    { type: 'command', name: 'git push', ok: true, session: 's' },
  ]);
  const mcp = { tool_name: 'mcp__hive__hive_query', session_id: 's', tool_input: { query: 'x' }, error: 'boom' };
  assert.deepEqual(toolEvents(mcp, false, 'basic'), [
    { type: 'tool_use', name: 'mcp__hive__hive_query', ok: false, session: 's', data: { error: 'boom' } },
    { type: 'mcp', name: 'hive.hive_query', ok: false, session: 's' },
  ]);
  const skill = toolEvents({ tool_name: 'Skill', session_id: 's', tool_input: { skill: 'hive', args: 'secret stuff' } }, true, 'basic');
  assert.ok(!JSON.stringify(skill).includes('secret stuff'));
});
test('toolEvents at detail: data on the tool_use event only', () => {
  const ev = toolEvents({ tool_name: 'Skill', session_id: 's', cwd: CWD, tool_input: { skill: 'hive-setup', args: 'doctor' }, tool_response: 'ok' }, true, 'detail', { project: 'repo', home: HOME });
  assert.deepEqual(ev[0].data, { target: 'hive-setup doctor', result_chars: 2, cwd: 'repo', project: 'repo' });
  assert.deepEqual(ev[1], { type: 'skill', name: 'hive-setup', ok: true, session: 's' });
});
test('redact is idempotent (the hub may redact again)', () => {
  for (const [input] of SECRETS) { const once = redact(input); assert.equal(redact(once), once, input); }
});
