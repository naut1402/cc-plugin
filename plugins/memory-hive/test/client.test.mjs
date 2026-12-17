// node --test plugins/memory-hive/test/   (no dependencies, no hub; needs git on PATH)
// Which project an agent counts for: env > git (remote, else repo folder) > the parent session > unclassified > folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), '.fixture-client');
fs.rmSync(FX, { recursive: true, force: true });
const HOME = path.join(FX, 'home');
for (const d of ['home', 'plain', 'scratchpad/run1', 'ws/repo-a', 'ws/repo-b', 'named', 'bare']) fs.mkdirSync(path.join(FX, d), { recursive: true });
process.env.HIVE_CLIENT_HOME = HOME;
process.env.GIT_CEILING_DIRECTORIES = FX; // the fixture sits inside this repo: git must not find it
delete process.env.HIVE_PROJECT; delete process.env.HIVE_PARENT_PROJECT; // a session running the tests hands its own project
const git = (dir, ...a) => execFileSync('git', ['-C', path.join(FX, dir), ...a], { stdio: 'ignore' });
git('named', 'init', '-q'); git('named', 'remote', 'add', 'origin', 'https://example.com/team/zeta-app.git');
git('bare', 'init', '-q');
fs.mkdirSync(path.join(FX, 'ws', 'repo-a', '.git')); fs.mkdirSync(path.join(FX, 'ws', 'repo-b', '.git'));
fs.mkdirSync(path.join(FX, 'named', 'src'));

const { projectOf, identity, unclassifiedWhy, headers } = await import('../scripts/client.mjs');
const { shareProject } = await import('../scripts/hive-hook.mjs');
const at = (d) => path.join(FX, d);
test.after(() => fs.rmSync(FX, { recursive: true, force: true }));
const env = (o = {}) => ({ ...o });

test('git: remote name, from any subfolder; a repo without remote → its folder', () => {
  assert.deepEqual(projectOf(at('named'), env()), { name: 'zeta-app', source: 'git' });
  assert.deepEqual(projectOf(at('named/src'), env()), { name: 'zeta-app', source: 'git' });
  assert.deepEqual(projectOf(at('bare'), env()), { name: 'bare', source: 'git-root' });
});

test('HIVE_PROJECT wins; git wins over the parent session', () => {
  assert.deepEqual(projectOf(at('named'), env({ HIVE_PROJECT: 'forced' })), { name: 'forced', source: 'env' });
  assert.deepEqual(projectOf(at('named'), env({ HIVE_PARENT_PROJECT: 'memory-hub' })), { name: 'zeta-app', source: 'git' });
});

test('home, temp / scratch folders and folders holding repos are unclassified, unless a parent session hands its project', () => {
  assert.equal(unclassifiedWhy(at('home')), 'home');
  assert.equal(unclassifiedWhy(at('scratchpad/run1')), 'temp');
  assert.equal(unclassifiedWhy(at('plain'), { tmp: [at('plain')] }), 'temp');
  assert.equal(unclassifiedWhy(at('ws')), 'repos');
  assert.equal(unclassifiedWhy(at('plain')), '');
  assert.deepEqual(projectOf(at('scratchpad/run1'), env()), { name: '', source: 'temp' });
  assert.deepEqual(projectOf(at('ws'), env()), { name: '', source: 'repos' });
  assert.deepEqual(projectOf(at('scratchpad/run1'), env({ HIVE_PARENT_PROJECT: 'memory-hub' })), { name: 'memory-hub', source: 'parent' });
  assert.deepEqual(projectOf(at('scratchpad/run1'), env({ HIVE_PARENT_PROJECT: "x'; rm -r /" })), { name: 'xrm-r', source: 'parent' }, 'only name characters');
});

test('a plain folder keeps its name (parent first)', () => {
  assert.deepEqual(projectOf(at('plain'), env()), { name: 'plain', source: 'folder' });
  assert.deepEqual(projectOf(at('plain'), env({ HIVE_PARENT_PROJECT: 'memory-hub' })), { name: 'memory-hub', source: 'parent' });
});

test('identity: session folder (CLAUDE_PROJECT_DIR) over the current folder; unclassified agent keeps a folder id, sends its source', () => {
  const keep = process.env.CLAUDE_PROJECT_DIR;
  try {
    process.env.CLAUDE_PROJECT_DIR = at('named');
    const a = identity(at('plain'));
    assert.equal(a.project, 'zeta-app'); assert.equal(a.cwd, at('named')); assert.match(a.agent, /\/zeta-app-[0-9a-f]{4}$/);
    delete process.env.CLAUDE_PROJECT_DIR;
    const u = identity(at('scratchpad/run1'));
    assert.equal(u.project, ''); assert.equal(u.projectSource, 'temp'); assert.match(u.agent, /\/run1-[0-9a-f]{4}$/);
    const h = headers(u, 't');
    assert.equal(h['x-hive-project'], undefined); assert.equal(h['x-hive-project-source'], 'temp');
  } finally { if (keep === undefined) delete process.env.CLAUDE_PROJECT_DIR; else process.env.CLAUDE_PROJECT_DIR = keep; }
});

test('SessionStart hands the project to the shell through CLAUDE_ENV_FILE', () => {
  const f = at('env.sh');
  assert.equal(shareProject({ project: 'zeta-app' }, f), true);
  assert.equal(shareProject({ project: '' }, f), false, 'unclassified: nothing to hand on');
  assert.equal(shareProject({ project: 'x' }, ''), false, 'no env file (old Claude Code, other client)');
  assert.equal(fs.readFileSync(f, 'utf8'), "export HIVE_PARENT_PROJECT='zeta-app'\n");
});
