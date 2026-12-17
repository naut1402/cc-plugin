// Shared client of the memory-hive plugin: where the hive is, who this agent is, HTTP calls, local event spool.
// No dependencies. State lives in ~/.memory-hive (HIVE_CLIENT_HOME overrides the home, for tests).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const HOME = process.env.HIVE_CLIENT_HOME || os.homedir();
export const STATE = path.join(HOME, '.memory-hive');
const CONFIG = path.join(STATE, 'client.json');
const SPOOL = path.join(STATE, 'spool.jsonl');
export const VERSION = '0.1.0';

const readJson = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2), { mode: 0o600 }); };
export { readJson, writeJson };
// unset plugin options arrive as "" or as the literal placeholder
const val = (v) => (v && !String(v).startsWith('${') ? String(v).trim() : '');

/** url / token / options: env → plugin options → ~/.memory-hive/client.json → the local hub's own token. */
export function config() {
  const file = readJson(CONFIG, {});
  const url = val(process.env.HIVE_URL) || val(process.env.CLAUDE_PLUGIN_OPTION_HIVE_URL) || file.url || 'http://127.0.0.1:4747';
  let token = val(process.env.HIVE_TOKEN) || val(process.env.CLAUDE_PLUGIN_OPTION_HIVE_TOKEN) || file.token || '';
  if (!token) { // same machine as the hub: use its token directly
    const hub = process.env.MEMORY_HUB_HOME || path.join(HOME, '.memory-hub');
    token = readJson(path.join(hub, 'hive.json'), {})?.token || '';
  }
  return { ...file, url: url.replace(/\/+$/, ''), token };
}
/** Persist values given through env (plugin options reach the MCP bridge, maybe not the hooks). */
export function rememberConfig(patch) {
  const cur = readJson(CONFIG, {});
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch)) if (val(v) && cur[k] !== v) next[k] = v;
  if (JSON.stringify(next) !== JSON.stringify(cur)) writeJson(CONFIG, next);
  return next;
}

// ---------- which project an agent works on ----------
// Sources, first hit wins (the hub reads the source from header x-hive-project-source):
//   env      HIVE_PROJECT
//   git      the repo the folder is in: name of remote "origin", else the repo folder's name ("git-root")
//   parent   HIVE_PARENT_PROJECT: the project of the Claude Code session whose shell started this one
//            (a headless `claude -p` or a worker run from a scratch folder); written by our SessionStart hook
//   ''       unclassified: the home folder, a temp / scratch folder, a folder holding several repos — sessions there
//            belong to no one project, the hub groups them as "unclassified" instead of one project per folder
//   folder   the folder's name (a plain folder that is not a repo)
const lower = (p) => path.resolve(p).toLowerCase();
const under = (d, root) => d === root || d.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const cleanName = (v) => String(v || '').trim().replace(/[^\w.@-]/g, '').slice(0, 80);

function gitProject(dir) {
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let top = '';
  try { top = git('rev-parse', '--show-toplevel'); } catch { return null; } // not a repo (or no git)
  if (!top) return null;
  try {
    const remote = git('config', '--get', 'remote.origin.url');
    const name = remote.replace(/\.git$/, '').split(/[/:\\]/).pop();
    if (name) return { name, source: 'git' };
  } catch { /* no remote */ }
  return { name: path.basename(top), source: 'git-root' };
}

/** Why a folder that is not a repo belongs to no single project ('' = it is a plain folder). */
export function unclassifiedWhy(dir, { home = os.homedir(), tmp = [os.tmpdir(), process.env.TEMP, process.env.TMP, '/tmp', '/var/tmp', '/var/folders', '/private/var/folders'] } = {}) {
  const d = lower(dir);
  if (d === lower(home) || d === lower(HOME) || d === path.parse(d).root.toLowerCase()) return 'home';
  if (tmp.filter(Boolean).some((t) => under(d, lower(t))) || /[\\/](scratchpad|scratch|tmp|temp)(?=[\\/]|$)/i.test(d)) return 'temp';
  try {
    const repos = fs.readdirSync(dir, { withFileTypes: true }).slice(0, 300)
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && fs.existsSync(path.join(dir, e.name, '.git'))).length;
    if (repos) return 'repos';
  } catch { /* unreadable */ }
  return '';
}

/** { name, source } of the project a folder belongs to; name '' = unclassified. Git and folder answers are cached. */
export function projectOf(dir, env = process.env) {
  const forced = val(env.HIVE_PROJECT);
  if (forced) return { name: forced, source: 'env' };
  const file = path.join(STATE, 'project-cache.json');
  const cache = readJson(file, {});
  const key = lower(dir);
  let hit = cache[key];
  if (!hit || typeof hit !== 'object' || !(Date.now() - hit.at < 864e5)) { // a day: a folder may become a repo
    hit = { ...(gitProject(dir) || { name: '', source: unclassifiedWhy(dir) || 'folder' }), at: Date.now() };
    cache[key] = hit;
    try { writeJson(file, cache); } catch { /* read-only home */ }
  }
  if (hit.source === 'git' || hit.source === 'git-root') return { name: hit.name, source: hit.source };
  const parent = cleanName(val(env.HIVE_PARENT_PROJECT));
  if (parent) return { name: parent, source: 'parent' };
  if (hit.source === 'folder') return { name: path.basename(path.resolve(dir)) || 'home', source: 'folder' };
  return { name: '', source: hit.source };
}

/**
 * This agent: one id per machine + folder (all sessions in a folder share it); env HIVE_AGENT_ID overrides (workers).
 * The folder is the session's project folder (CLAUDE_PROJECT_DIR, given to hooks), not the shell's current folder, so a
 * `cd` during the session does not move the agent to another project.
 */
export function identity(cwd = process.cwd(), extra = {}) {
  const machine = os.hostname();
  const root = path.resolve(val(process.env.CLAUDE_PROJECT_DIR) || cwd); // resolved: forward and back slashes give one id
  const { name: project, source } = projectOf(root);
  const label = project || path.basename(root) || 'home';
  const short = crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 4);
  return {
    agent: process.env.HIVE_AGENT_ID || `${machine}/${label}-${short}`,
    name: process.env.HIVE_AGENT_NAME || `${label} @ ${machine}`,
    machine, project, projectSource: source, cwd: root, client: extra.client || 'claude-code', mode: process.env.HIVE_AGENT_MODE || extra.mode || 'interactive',
    session: extra.session || '', version: VERSION,
  };
}

export function headers(id, token) {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = `Bearer ${token}`;
  for (const k of ['agent', 'name', 'machine', 'project', 'cwd', 'client', 'mode', 'session', 'version']) if (id[k]) h[`x-hive-${k}`] = encodeURIComponent(id[k]);
  if (id.projectSource) h['x-hive-project-source'] = id.projectSource;
  return h;
}

/** JSON call to the hub. Throws on network error / non-2xx (message includes the status). */
export async function api(method, route, body, { id, timeout = 5000, cfg = config() } = {}) {
  const r = await fetch(cfg.url + route, {
    method, headers: headers(id || {}, cfg.token), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  });
  const text = await r.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) throw Object.assign(new Error(`${r.status} ${data?.error || text || r.statusText}`), { status: r.status });
  return data;
}

/** One MCP tools/call against the hub's /mcp endpoint. Returns the tool's text and isError. */
export async function remoteTool(name, args, opts) {
  const r = await api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { timeout: 30000, ...opts });
  if (r.error) throw new Error(r.error.message);
  return { text: r.result.content.map((c) => c.text).join('\n'), isError: !!r.result.isError };
}
export async function remoteJson(name, args, opts) {
  const r = await remoteTool(name, args, opts);
  if (r.isError) throw new Error(r.text.replace(/^Error:\s*/, ''));
  return JSON.parse(r.text);
}

// ---------- event spool: hooks append (fast, no network), and flush in batches ----------
export function spool(events) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.appendFileSync(SPOOL, events.map((e) => JSON.stringify({ ts: new Date().toISOString(), ...e })).join('\n') + '\n');
}
export function spoolInfo() {
  try {
    const st = fs.statSync(SPOOL);
    const lines = fs.readFileSync(SPOOL, 'utf8').split('\n').filter(Boolean);
    const first = lines[0] ? Date.parse(JSON.parse(lines[0]).ts) : Date.now();
    return { lines: lines.length, ageMs: Date.now() - first, size: st.size };
  } catch { return { lines: 0, ageMs: 0, size: 0 }; }
}
/** Send spooled events. The file is renamed first, so hooks appending meanwhile never lose a line. */
export async function flush(id, { timeout = 2500 } = {}) {
  const sending = `${SPOOL}.${process.pid}.sending`;
  try { fs.renameSync(SPOOL, sending); } catch { return 0; }
  const events = fs.readFileSync(sending, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  try {
    for (let i = 0; i < events.length; i += 500) await api('POST', '/api/hive/events', { events: events.slice(i, i + 500) }, { id, timeout });
    fs.rmSync(sending, { force: true });
    return events.length;
  } catch (e) {
    // hub unreachable: put the events back (bounded, so an offline machine does not grow the file forever)
    const keep = events.slice(-5000).map((x) => JSON.stringify(x)).join('\n') + '\n';
    fs.appendFileSync(SPOOL, keep); fs.rmSync(sending, { force: true });
    throw e;
  }
}

export const expandHome = (p) => (p.startsWith('~') ? path.join(HOME, p.slice(1)) : p);
