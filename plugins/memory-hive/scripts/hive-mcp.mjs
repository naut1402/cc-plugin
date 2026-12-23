#!/usr/bin/env node
// stdio MCP server of the memory-hive plugin. Forwards the hive's tools to the hub (/mcp, with this agent's
// identity) and adds tools that need this machine's disk: hive_share_local, hive_install, hive_sync_check.
// Works offline too: tools/list falls back to the last list the hub gave; calls then report the hub unreachable.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { config, rememberConfig, identity, api, remoteTool, remoteJson, readJson, writeJson, STATE, HOME, expandHome, VERSION } from './client.mjs';
import { ACTIVITY_LEVELS } from './activity.mjs';

const activityOpt = String(process.env.HIVE_ACTIVITY_LOG || process.env.CLAUDE_PLUGIN_OPTION_ACTIVITY_LOG || '').trim().toLowerCase();
rememberConfig({ url: process.env.HIVE_URL, token: process.env.HIVE_TOKEN, memorySync: process.env.HIVE_MEMORY_SYNC?.toLowerCase(),
  activityLog: ACTIVITY_LEVELS.includes(activityOpt) ? activityOpt : undefined });
const cfg = config();
const me = identity(process.env.HIVE_CWD || process.cwd());
const INSTALLED = path.join(STATE, 'installed.json');
const TOOLS_CACHE = path.join(STATE, 'tools-cache.json');

// ---------- local tools ----------
const KINDS = ['memory', 'rule', 'skill', 'script', 'agent', 'plugin', 'pipeline'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'dist', 'out']);
const TARGET = {
  skill: (n) => path.join(HOME, '.claude', 'skills', n),
  agent: () => path.join(HOME, '.claude', 'agents'),
  rule: () => path.join(HOME, '.claude', 'rules', 'hive'),
  script: (n) => path.join(HOME, '.agent-tools', 'hive', n),
  pipeline: (n) => path.join(STATE, 'pipelines', n),
  memory: () => path.join(STATE, 'memory'),
};
const shareRoots = () => [
  path.join(HOME, '.claude', 'skills'), path.join(HOME, '.claude', 'agents'), path.join(HOME, '.claude', 'rules'),
  path.join(HOME, '.agent-tools'), me.cwd, ...(cfg.shareRoots || []).map(expandHome),
].map((p) => path.resolve(p));
const within = (p, root) => { const r = path.relative(root, p); return !r.startsWith('..') && !path.isAbsolute(r); };
const slug = (s) => String(s).toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const sha = (files) => crypto.createHash('sha256').update(JSON.stringify([...files].sort((a, b) => a.path.localeCompare(b.path)))).digest('hex').slice(0, 16);

function collect(abs) {
  const out = []; let size = 0; const skipped = [];
  const walk = (p, rel) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(p)) if (!SKIP_DIRS.has(f)) walk(path.join(p, f), rel ? `${rel}/${f}` : f);
      return;
    }
    const buf = fs.readFileSync(p);
    if (buf.includes(0)) { skipped.push(`${rel} (binary)`); return; }
    size += buf.length;
    if (out.length >= 100 || size > 2 * 1024 * 1024) throw new Error('Too big to share: at most 100 text files, 2 MB in all');
    out.push({ path: rel, content: buf.toString('utf8') });
  };
  const st = fs.statSync(abs);
  if (st.isDirectory()) walk(abs, ''); else walk(abs, path.basename(abs));
  return { files: out, skipped };
}

async function shareLocal(a) {
  if (!KINDS.includes(a.kind)) throw new Error(`kind: ${KINDS.join(' | ')}`);
  let abs = path.resolve(me.cwd, expandHome(a.path));
  if (!fs.existsSync(abs)) throw new Error(`No such file or folder: ${abs}`);
  if (!shareRoots().some((r) => within(abs, r))) throw new Error(`Only files under ${shareRoots().join(', ')} can be shared (add more with "shareRoots" in ${path.join(STATE, 'client.json')})`);
  if (a.kind === 'skill' && path.basename(abs).toLowerCase() === 'skill.md') abs = path.dirname(abs);
  const { files, skipped } = collect(abs);
  if (!files.length) throw new Error('Nothing to share (no text files)');
  const name = slug(a.name || path.basename(abs));
  const r = await remoteJson('hive_publish', {
    kind: a.kind, name, description: a.description, files, domain: a.domain, topic: a.topic, project: a.project ?? '', tags: a.tags, note: a.note,
    ...(a.visibility ? { visibility: a.visibility } : {}), ...(a.follow != null ? { follow: !!a.follow } : {}),
  }, { id: me, cfg });
  const inst = readJson(INSTALLED, {});
  const prev = inst[`${a.kind}/${name}`] || {};
  inst[`${a.kind}/${name}`] = { version: r.version, sha: sha(files), source: abs, files: files.map((f) => ({ path: f.path })), at: new Date().toISOString(), origin: true,
    follow: a.follow != null ? !!a.follow : !!(r.follow ?? prev.follow) };
  writeJson(INSTALLED, inst);
  return { ...r, skipped, hint: `Others install it with hive_install kind=${a.kind} name=${name}` };
}

async function install(a) {
  if (!KINDS.includes(a.kind)) throw new Error(`kind: ${KINDS.join(' | ')}`);
  const asset = await remoteJson('hive_fetch', { kind: a.kind, name: a.name, version: a.version }, { id: me, cfg });
  if (a.kind === 'plugin') {
    return { kind: 'plugin', name: asset.name, version: asset.version, files: asset.files,
      note: 'Plugins are not copied. Install from its marketplace (see the files), e.g. `claude plugin install <name>@<marketplace>` — ask the user first.' };
  }
  const dir = TARGET[a.kind](asset.name);
  const inst = readJson(INSTALLED, {});
  const key = `${a.kind}/${asset.name}`;
  const prev = inst[key];
  const conflicts = [];
  for (const f of asset.files) {
    const target = path.join(dir, f.path);
    if (!within(path.resolve(target), path.resolve(dir))) throw new Error(`Bad path in asset: ${f.path}`);
    if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') !== f.content && !prev) conflicts.push(target);
  }
  if (conflicts.length && !a.force) {
    return { installed: false, conflicts, note: 'These files exist with other content and were not installed by the hive. Compare them, then call again with force=true (the old files are backed up).' };
  }
  const backup = path.join(STATE, 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
  const written = [];
  for (const f of asset.files) {
    if (f.binary) continue;
    const target = path.join(dir, f.path);
    if (fs.existsSync(target)) {
      if (fs.readFileSync(target, 'utf8') === f.content) continue;
      const b = path.join(backup, path.relative(HOME, target).replace(/^(\.\.[/\\])+/, ''));
      fs.mkdirSync(path.dirname(b), { recursive: true }); fs.copyFileSync(target, b);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content);
    written.push(target);
  }
  inst[key] = { ...(prev || {}), version: asset.version, sha: asset.sha, dir, files: asset.files.map((f) => ({ path: f.path })), at: new Date().toISOString(), ...(asset.follow ? { follow: true } : {}) };
  writeJson(INSTALLED, inst);
  await api('POST', '/api/hive/installs', { kind: a.kind, name: asset.name, version: asset.version }, { id: me, cfg }).catch(() => {});
  const where = { skill: 'available as a skill in new sessions', agent: 'available as a subagent in new sessions', rule: 'loaded by Claude Code from ~/.claude/rules in new sessions' }[a.kind] || '';
  return { installed: true, kind: a.kind, name: asset.name, version: asset.version, dir, written, unchanged: asset.files.length - written.length, ...(where ? { note: where } : {}), ...(written.length && fs.existsSync(backup) ? { backup } : {}) };
}

async function syncCheck() {
  const assets = await remoteJson('hive_assets', {}, { id: me, cfg });
  const inst = readJson(INSTALLED, {});
  const updates = []; const available = [];
  for (const a of assets) {
    const i = inst[`${a.kind}/${a.name}`];
    if (i && i.version < a.version) updates.push({ kind: a.kind, name: a.name, installed: i.version, latest: a.version, description: a.description });
    else if (!i && a.kind !== 'memory') available.push({ kind: a.kind, name: a.name, version: a.version, description: a.description, machines: a.machines });
  }
  // scripts this machine registered (~/.agent-tools/scripts.json) that the hive does not have yet
  const shared = new Set(assets.filter((a) => a.kind === 'script').map((a) => a.name));
  const reg = readJson(path.join(HOME, '.agent-tools', 'scripts.json'), {})?.scripts || [];
  const unshared = reg.filter((s) => s.name && !shared.has(slug(s.name))).map((s) => ({ name: s.name, path: s.path, purpose: s.purpose }));
  return { updates, available, unshared_scripts: unshared, hint: 'hive_install to take an update; hive_share_local kind=script path=… to share a local script' };
}

const LOCAL = [
  {
    name: 'hive_share_local',
    description: 'Share a file or folder from this machine with every agent in the hive (script, skill folder, agent .md, rule, pipeline). Reads the files itself; secrets and binaries are refused / skipped. Same name again = new version. Ask the user before sharing something that is not obviously theirs to share.',
    inputSchema: { type: 'object', properties: {
      kind: { type: 'string', enum: KINDS }, path: { type: 'string', description: 'File or folder (absolute, ~/…, or relative to the current folder)' },
      name: { type: 'string', description: 'Name in the hive (default: file / folder name)' },
      description: { type: 'string', description: 'What it does and WHEN to use it — this is what other agents search' },
      domain: { type: 'string' }, topic: { type: 'string' }, project: { type: 'string', description: 'Project it belongs to; empty = general' },
      tags: { type: 'array', items: { type: 'string' } }, note: { type: 'string', description: 'What changed in this version' },
      visibility: { type: 'string', enum: ['shared', 'machine', 'agent'], description: 'shared (default): every agent; machine: only agents on this machine (local paths, this machine\'s setup); agent: only this agent' },
      follow: { type: 'boolean', description: 'A rule / skill every agent acts on (e.g. how to estimate a task): every machine installs it and keeps it in sync both ways (plugin >= 0.6.0, hub >= 0.9.0)' },
    }, required: ['kind', 'path', 'description'], additionalProperties: false },
    run: shareLocal,
  },
  {
    name: 'hive_install',
    description: 'Install a shared asset on this machine: skill → ~/.claude/skills/<name>, agent → ~/.claude/agents, rule → ~/.claude/rules/hive, script → ~/.agent-tools/hive/<name>, pipeline / memory → ~/.memory-hive. Existing files are backed up; files not installed by the hive need force=true.',
    inputSchema: { type: 'object', properties: {
      kind: { type: 'string', enum: KINDS }, name: { type: 'string' }, version: { type: 'number' }, force: { type: 'boolean' },
    }, required: ['kind', 'name'], additionalProperties: false },
    run: install,
  },
  {
    name: 'hive_sync_check',
    description: 'Compare this machine with the hive: updates for installed assets, shared assets not installed here, and local registered scripts not shared yet.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: syncCheck,
  },
];
const localByName = new Map(LOCAL.map((t) => [t.name, t]));

// ---------- JSON-RPC over stdio ----------
const write = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
const text = (t, isError = false) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }], ...(isError ? { isError: true } : {}) });

async function remoteTools() {
  try {
    const r = await api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { id: me, cfg, timeout: 4000 });
    writeJson(TOOLS_CACHE, r.result.tools);
    return r.result.tools;
  } catch { return readJson(TOOLS_CACHE, []); }
}

let instructions = 'memory-hive: shared memory, tasks and messages of the agents connected to the hub. Query before guessing team conventions (hive_query); share what others need (hive_remember, hive_share_local).';
async function onMessage(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return; // notifications
  try {
    if (method === 'initialize') {
      api('POST', '/api/hive/hello', { mode: me.mode, capabilities: ['mcp'] }, { id: me, cfg, timeout: 3000 }).catch(() => {});
      return reply(id, {
        protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'memory-hive', version: VERSION }, instructions,
      });
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: [...(await remoteTools()), ...LOCAL.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))] });
    if (method === 'tools/call') {
      const local = localByName.get(params.name);
      if (local) {
        try { return reply(id, text(await local.run(params.arguments || {}))); } catch (e) { return reply(id, text(`Error: ${e.message}`, true)); }
      }
      try {
        const r = await remoteTool(params.name, params.arguments || {}, { id: me, cfg });
        return reply(id, text(r.text, r.isError));
      } catch (e) {
        return reply(id, text(`Error: hive at ${cfg.url} — ${e.message}${e.status === 401 ? ' (set the hive token: plugin option hive_token or HIVE_TOKEN)' : ''}`, true));
      }
    }
    if (method === 'resources/list') return reply(id, { resources: [] });
    if (method === 'prompts/list') return reply(id, { prompts: [] });
    return fail(id, -32601, `Method not found: ${method}`);
  } catch (e) { return fail(id, -32603, e.message); }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
  for (const m of Array.isArray(msg) ? msg : [msg]) onMessage(m);
});
