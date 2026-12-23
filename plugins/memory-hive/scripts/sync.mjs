// Memory sync: publish this machine's memory stores to the hive as assets, so agents on other machines (and a hub
// that cannot read this disk) find them with hive_query. One-way (machine → hive), incremental (only what changed
// since the last run), off by default.
//   mode "off" | "on" (shareable only) | "all" (also personal: user-type memories, ~/.claude/CLAUDE.md, daily-assistant profile)
// Sources: Claude Code auto memory, daily-assistant approved entries, CLAUDE.md / AGENTS.md sections, artifact-layout settings.
// Asset names match what the memory-hub inventory push uses, so a later run updates the same assets.
// Scope (who in the hive finds it): shared (every agent), machine (agents on this machine), agent (the agent of that
// project folder). Frontmatter `scope:` (or `metadata.scope`) / a `<!-- hive: machine -->` line in a CLAUDE.md section
// sets it; otherwise user-type memories and text that names this machine ("this machine", "máy này", its host name) are
// `machine`, the rest `shared`. A home path alone (C:\Users\me\workspace\repo) does not make a memory private: it
// is usually an example; such memories are listed under `notes`. Machine / agent memories go to
// `<name>--<machine | folder agent>` (hub >= 0.4.0 hides them from the others); when a memory's scope changes, the
// copy published under its old name is retired (hub >= 0.4.1).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { config, identity, remoteJson, readJson, writeJson, STATE, HOME } from './client.mjs';

const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const DA = path.join(HOME, '.daily-assistant');
const STATE_FILE = path.join(STATE, 'sync-state.json');
const LOCK = path.join(STATE, 'sync.lock');
export const SYNC_MODES = ['off', 'on', 'all'];
export const SOURCES = ['claude-memory', 'daily-assistant', 'instructions', 'artifact-layout'];

const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const sha1 = (s, n = 8) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
const rel = (p) => path.relative(HOME, p).split(path.sep).join('/');
const slug = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd')
  .toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').replace(/-{2,}/g, '-');
const cap = (s, n = 80) => s.slice(0, n).replace(/[-._]+$/, '');

// ---------- scope ----------
export const SCOPES = ['shared', 'machine', 'agent'];
const SCOPE_ALIAS = { local: 'machine', private: 'machine', host: 'machine', personal: 'machine', public: 'shared', team: 'shared' };
export const normScope = (v) => { const s = String(v ?? '').trim().toLowerCase(); return SCOPES.includes(s) ? s : SCOPE_ALIAS[s] || null; };
const HOST = os.hostname();
const machineSlug = (m) => String(m || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'machine';
// an absolute user-home path (Windows, macOS, Linux) or a WSL share: noted, not enough to make a memory private
const LOCAL_RE = [/\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'`]+/i, /\\\\wsl(?:\.localhost|\$)/i,
  /(?:^|[\s"'`(=])\/home\/[a-z_][\w.-]*\//m, /(?:^|[\s"'`(=])\/Users\/[^/\s"'`]+\//m];
const HOST_RE = HOST.length >= 3 ? new RegExp(`(?<![\\w-])${HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i') : null;
// says it is about this machine (English, Vietnamese, Japanese)
const THIS_MACHINE_RE = /\bthis (?:machine|computer|host|laptop|pc)\b|\bon this box\b|máy này|このマシン|この端末|このPC/i;
/** Why a text is about this machine only ('machine name BOX', 'says "máy này"'), or null. */
export function machineHint(text) {
  const s = String(text || '');
  if (HOST_RE?.test(s)) return `machine name ${HOST}`;
  const m = s.match(THIS_MACHINE_RE);
  return m ? `says "${m[0]}"` : null;
}
/** A home path in the text ('local path C:\\Users\\me'), or null: a note, not a reason to keep it private. */
export function localHint(text) {
  const s = String(text || '');
  for (const re of LOCAL_RE) { const m = s.match(re); if (m) return `local path ${m[0].trim().replace(/^[\s"'`(=]+/, '').slice(0, 40)}`; }
  return null;
}
const sectionScope = (body) => normScope(String(body).match(/<!--\s*hive:\s*([a-z]+)\s*-->/i)?.[1]);

/** Sync settings: plugin option memory_sync (env) → client.json memorySync / sync.* → off. */
export function syncSettings(cfg = config()) {
  const opt = String(process.env.HIVE_MEMORY_SYNC || process.env.CLAUDE_PLUGIN_OPTION_MEMORY_SYNC || '').trim().toLowerCase();
  const raw = (opt && !opt.startsWith('${') ? opt : '') || String(cfg.memorySync || 'off').toLowerCase();
  const mode = SYNC_MODES.includes(raw) ? raw : (/^(true|yes|1)$/.test(raw) ? 'on' : 'off');
  const s = cfg.sync || {};
  return {
    mode, intervalMin: +(s.intervalMin ?? 30),
    sources: (Array.isArray(s.sources) && s.sources.length ? s.sources : SOURCES).filter((x) => SOURCES.includes(x)),
    exclude: (s.exclude || []).map((x) => new RegExp(x, 'i')), // regexes on asset names
  };
}

// ---------- project detection (same rules as the hub inventory) ----------
function sessionCwd(projDir) {
  const files = ls(projDir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(projDir, f))
    .map((f) => { try { return [f, fs.statSync(f).mtimeMs]; } catch { return [f, 0]; } })
    .sort((a, b) => b[1] - a[1]).map(([f]) => f);
  for (const f of files.slice(0, 5)) {
    try {
      const fd = fs.openSync(f, 'r'); const buf = Buffer.alloc(262144);
      const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      const m = buf.toString('utf8', 0, n).match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      if (m) return JSON.parse(`"${m[1]}"`);
    } catch { /* next */ }
  }
  return null;
}
// Claude Code names a project folder after its cwd with every non-alphanumeric char → '-': walk the disk back to it.
function decodeSlug(s) {
  const m = s.match(/^([a-zA-Z])--(.*)$/) || s.match(/^()-(.+)$/); if (!m) return null;
  const norm = (x) => x.replace(/[^a-zA-Z0-9]/g, '-');
  const walk = (dir, rest) => {
    if (!rest) return dir;
    for (const e of ls(dir)) {
      const n = norm(e);
      if ((rest === n || rest.startsWith(`${n}-`)) && isDir(path.join(dir, e))) { const r = walk(path.join(dir, e), rest.slice(n.length + 1)); if (r) return r; }
    }
    return null;
  };
  return walk(m[1] ? `${m[1].toUpperCase()}:\\` : '/', m[2]);
}
const cwdCache = new Map();
// Project names seen by earlier runs: a git call that times out on a busy machine must not rename a project
// (a new name = new assets in the hive, the old ones left behind).
const NAMES_FILE = path.join(STATE, 'sync-projects.json');
let knownNames;
function projectOfCwd(cwd) {
  if (!cwd) return null; // a folder that is gone still names the project (as the hub inventory does)
  const key = cwd.toLowerCase();
  if (cwdCache.has(key)) return cwdCache.get(key);
  knownNames ||= readJson(NAMES_FILE, {});
  let name = path.basename(cwd); let sure = true;
  try {
    const remote = execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (remote) name = path.basename(remote).replace(/\.git$/, '');
  } catch (e) {
    // exit 1 = no remote, 128 = not a repo / folder gone: the folder name is the answer; anything else (timeout,
    // git missing) is not, so keep the name an earlier run found
    sure = e.status === 1 || e.status === 128;
    if (!sure && knownNames[key]) name = knownNames[key];
  }
  if (path.resolve(cwd).toLowerCase() === path.resolve(HOME).toLowerCase()) name = '~';
  if (sure && knownNames[key] !== name) { knownNames[key] = name; try { writeJson(NAMES_FILE, knownNames); } catch { /* read-only home */ } }
  const p = { name, cwd };
  cwdCache.set(key, p);
  return p;
}

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { fm: {}, body: text };
  const fm = {}; let parent = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(\s*)([\w-]+):\s*(.*)$/); if (!kv) continue;
    const v = kv[3].replace(/^["']|["']$/g, '');
    if (kv[1]) { if (parent) fm[parent][kv[2]] = v; } else if (v === '') { parent = kv[2]; fm[parent] = {}; } else { parent = null; fm[kv[2]] = v; }
  }
  return { fm, body: text.slice(m[0].length) };
}

// ---------- collect: one asset per memory ----------
export function collect(settings = syncSettings()) {
  const personal = settings.mode === 'all';
  const want = new Set(settings.sources);
  const assets = new Map(); const skipped = []; const warnings = []; const notes = [];
  // scope: explicit (frontmatter / marker / source rule) or found in the text; agent needs the folder's agent id
  const add = (name, p, { scope: explicit = null, why = '', agent = '' } = {}) => {
    const text = p.files.map((f) => f.content).join('\n');
    const hint = machineHint(text);
    let scope = explicit || (hint ? 'machine' : 'shared');
    if (scope === 'agent' && !agent) scope = 'machine';
    if (explicit === 'shared' && hint) warnings.push(`${cap(slug(name))}: scope shared but it ${hint.startsWith('says') ? hint : `has the ${hint}`}`);
    const homePath = scope === 'shared' && !explicit && localHint(text);
    if (homePath) notes.push(`${cap(slug(name))}: shared, has a ${homePath} (scope: machine if it is only true here)`);
    const base = cap(slug(name));
    const suffix = scope === 'machine' ? `--${machineSlug(HOST)}` : scope === 'agent' ? `--${slug(agent.split('/').slice(1).join('/')).slice(0, 30)}` : '';
    const stem = suffix ? `${cap(base, 80 - suffix.length)}${suffix}` : base;
    let n = stem; let k = 2;
    while (assets.has(n)) {
      if (assets.get(n).files[0].content === p.files[0].content) return; // same file in two folders of one project
      n = `${cap(stem, 76)}-${k++}`;
    }
    if (settings.exclude.some((re) => re.test(n) || re.test(base))) return skipped.push({ name: n, why: 'excluded' });
    assets.set(n, { name: n, base, ...p, scope, scopeWhy: explicit ? why : hint || '', ...(scope === 'agent' ? { owner: agent } : {}), ...(suffix ? { replaces: base } : {}) });
  };
  const tags = (...t) => [...new Set(t.flat().filter(Boolean).map(String))];

  // Claude Code auto memory
  const root = path.join(CLAUDE, 'projects');
  const dirs = ls(root).map((d) => ({ d, projDir: path.join(root, d), memDir: path.join(root, d, 'memory') }))
    .filter((x) => isDir(x.memDir) && ls(x.memDir).some((f) => f.endsWith('.md') && f !== 'MEMORY.md'));
  for (const x of dirs) x.project = projectOfCwd(sessionCwd(x.projDir) || decodeSlug(x.d));
  const known = [...new Set(dirs.filter((x) => x.project).map((x) => x.project.name))];
  for (const x of dirs.filter((y) => !y.project)) {
    const hit = known.find((n) => x.d.toLowerCase().endsWith(`-${n.toLowerCase().replace(/[^a-z0-9]/g, '-')}`));
    x.project = { name: hit || x.d.replace(/^.*-(?:workspace|PhpstormProjects|Documents|projects|repos|src)-/i, ''), cwd: null };
  }
  const projects = new Map(dirs.filter((x) => x.project.cwd && isDir(x.project.cwd)).map((x) => [x.project.cwd.toLowerCase(), x.project]));
  if (want.has('claude-memory')) {
    for (const { memDir, project } of dirs) {
      for (const f of ls(memDir).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md')) {
        const content = read(path.join(memDir, f)) || '';
        const { fm } = parseFrontmatter(content);
        const type = fm.metadata?.type || fm.type || 'unknown';
        const base = f.replace(/\.md$/, '');
        if (type === 'user' && !personal) { skipped.push({ name: `${project.name}-${base}`, why: 'personal' }); continue; }
        const raw = fm.scope ?? fm.metadata?.scope;
        const set = normScope(raw);
        if (raw != null && !set) warnings.push(`${project.name}-${base}: scope "${raw}" unknown (shared | machine | agent)`);
        add(`${project.name}-${base}`, {
          kind: type === 'feedback' ? 'rule' : 'memory', description: fm.description || fm.name || base,
          domain: project.name, topic: type, project: project.name, tags: tags('claude-memory', type),
          files: [{ path: f, content }],
        }, { scope: set || (type === 'user' ? 'machine' : null), why: set ? 'frontmatter scope' : 'user-type memory', agent: project.cwd ? identity(project.cwd).agent : '' });
      }
    }
  }

  // daily-assistant: approved entries (profile = personal habits, knowledge/*), never the pending inbox
  if (want.has('daily-assistant')) {
    const m = path.join(DA, 'memory');
    const files = [[path.join(m, 'profile.md'), true], ...ls(path.join(m, 'knowledge')).filter((f) => f.endsWith('.md')).map((f) => [path.join(m, 'knowledge', f), false])];
    for (const [file, isProfile] of files) {
      if (isProfile && !personal) { if (fs.existsSync(file)) skipped.push({ name: rel(file), why: 'personal' }); continue; }
      for (const line of (read(file) || '').split(/\r?\n/)) {
        const e = line.match(/^- \[([a-z]-\d+)\]\s+(.*)$/); if (!e) continue;
        let rest = e[2];
        const t = rest.match(/\s+→\s+(\S+)\s*$/); if (t) rest = rest.slice(0, t.index);
        const meta = rest.match(/\s*\(seen (\d+)×, last ([\d-]+), src: ([^)]*)\)\s*$/);
        const text = (meta ? rest.slice(0, meta.index) : rest).trim();
        const title = text.replace(/[`*]/g, '').slice(0, 90) + (text.length > 90 ? '…' : '');
        const type = e[1].startsWith('h') ? 'feedback' : 'reference';
        const id = sha1(`daily-assistant:${rel(file)}#${e[1]}`);
        add(`da-${type}-${slug(title).slice(0, 50)}-${id}`, {
          kind: type === 'feedback' ? 'rule' : 'memory', description: title.slice(0, 200),
          domain: 'daily-assistant', topic: e[1].startsWith('h') ? 'habit' : 'knowledge', project: '', tags: tags('daily-assistant', type),
          files: [{ path: `${id}.md`, content: text }],
        });
      }
    }
  }

  // CLAUDE.md / AGENTS.md sections: the user's own (personal) and each known project's
  if (want.has('instructions')) {
    const files = [['user', null, path.join(CLAUDE, 'CLAUDE.md')], ['user', null, path.join(CLAUDE, 'RTK.md')]];
    for (const p of projects.values()) for (const f of ['CLAUDE.md', 'AGENTS.md']) files.push(['project', p.name, path.join(p.cwd, f)]);
    for (const [scope, project, p] of files) {
      const text = read(p); if (!text) continue;
      if (scope === 'user' && !personal) { skipped.push({ name: rel(p), why: 'personal' }); continue; }
      const parts = []; let fence = false;
      for (const line of text.split(/\r?\n/)) {
        if (/^\s*(```|~~~)/.test(line)) fence = !fence;
        if (!fence && line.startsWith('# ')) parts.push(line); else if (parts.length) parts[parts.length - 1] += `\n${line}`;
      }
      for (const part of parts) {
        const title = part.split('\n')[0].replace(/^# /, '').trim();
        const body = part.split('\n').slice(1).join('\n').trim();
        const marked = sectionScope(body);
        add(`claude-md-${project || 'user'}-${slug(title).slice(0, 50)}`, {
          kind: 'rule', description: `${path.basename(p)} — ${title}`, domain: 'instructions', topic: scope, project: project || '',
          tags: tags('instructions', 'instruction'), files: [{ path: `${slug(title) || 'section'}.md`, content: `# ${title}\n\n${body}` }],
        }, { scope: marked === 'agent' ? 'machine' : marked, why: 'hive marker' }); // a CLAUDE.md is per folder, not per agent
      }
    }
  }

  // artifact-layout settings: one table for every scope
  if (want.has('artifact-layout')) {
    const files = [['system', null, path.join(CLAUDE, 'skills', 'artifact-layout', 'defaults.json')], ['user', null, path.join(CLAUDE, 'artifact-layout.json')],
      ...[...projects.values()].map((p) => ['project', p.name, path.join(p.cwd, '.claude', 'artifact-layout.json')])];
    const rows = [];
    for (const [scope, project, p] of files) {
      let obj; try { obj = JSON.parse(read(p) || 'null'); } catch { continue; }
      if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) rows.push(`| ${scope} | ${project || ''} | artifact.${k} | ${JSON.stringify(v).replace(/\|/g, '\\|')} |`);
    }
    if (rows.length) {
      add('artifact-layout-settings', { kind: 'memory', description: 'Artifact page layout settings (skill artifact-layout), every scope',
        domain: 'artifact-layout', topic: 'setting', project: '', tags: ['artifact-layout', 'setting'],
        files: [{ path: 'settings.md', content: `# artifact-layout settings\n\n| scope | project | key | value |\n|---|---|---|---|\n${rows.join('\n')}\n` }] },
      { scope: 'machine', why: 'settings of this machine\'s projects' });
    }
  }
  return { assets: [...assets.values()], skipped, warnings, notes };
}

const fingerprint = (a) => sha1(JSON.stringify([a.kind, a.description, a.domain, a.topic, a.project, a.tags, a.files, a.scope, a.owner || '']), 16);
/** What hive_publish takes (the hub's schema refuses nothing, so keep it to its fields). */
const payload = (a, own, replaces) => ({
  kind: a.kind, name: a.name, description: a.description, domain: a.domain, topic: a.topic, project: a.project, tags: a.tags, files: a.files,
  note: 'memory sync', ...(own ? { visibility: a.scope, ...(a.owner ? { owner: a.owner } : {}) } : {}), ...(replaces ? { replaces } : {}),
});
/** Hub version from /healthz (no token needed); null when unknown. */
async function hubVersion(cfg) {
  try { const r = await fetch(`${cfg.url}/healthz`, { signal: AbortSignal.timeout(4000) }); return (await r.json()).version || null; } catch { return null; }
}
const atLeast = (v, min) => { const a = String(v || '0').split('.').map(Number); const b = min.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); } return true; };
export const SCOPE_HUB = '0.4.0'; // first hub that keeps machine / agent assets from other machines
export const RETIRE_HUB = '0.4.1'; // first hub that retires a private copy when the memory turns shared again
export const STALE_HUB = '0.9.0'; // first hub that marks a memory stale (hidden, deleted after a week unused)

// The hub refused one asset to this token (a project it may not write, a kind outside its kinds, another machine's
// private asset): not an outage. Skip it, go on with the rest, retry once a day or when the memory changes (the
// token's grants may change meanwhile). `lacks scope` = the token may not write at all: stop the run.
export const DENIED = /may not write|is private to|belongs to machine/i;
export const NO_WRITE = /lacks scope memory:write|\b(?:401|403)\b/i;
const DENIED_RETRY_MS = 864e5;
/** Is this memory due for sending: new / changed, or refused for this token more than a day ago? */
export function due(prev, fp, now = Date.now()) {
  if (!prev || prev.fp !== fp) return true;
  return !!prev.denied && now - Date.parse(prev.at || 0) >= DENIED_RETRY_MS;
}

/** Is an automatic run due (mode on, interval elapsed, no other run going)? */
export function syncDue(settings = syncSettings()) {
  if (settings.mode === 'off') return false;
  const st = readJson(STATE_FILE, {});
  return !st.last || Date.now() - Date.parse(st.last) >= settings.intervalMin * 60_000;
}

/** Publish what changed. dryRun: report only. force: also re-send unchanged ones. */
export async function runSync({ dryRun = false, force = false, cfg = config(), log = () => {} } = {}) {
  const settings = syncSettings(cfg);
  if (settings.mode === 'off' && !dryRun) return { mode: 'off', note: 'memory sync is off (hive.mjs config --sync on|all, or plugin option memory_sync)' };
  // lock: one run at a time (sessions starting together); a lock older than 10 min is stale
  if (!dryRun) {
    try { if (Date.now() - fs.statSync(LOCK).mtimeMs < 600_000) return { mode: settings.mode, note: 'another sync is running' }; } catch { /* no lock */ }
    fs.mkdirSync(STATE, { recursive: true }); fs.writeFileSync(LOCK, String(process.pid));
  }
  try {
    const { assets, skipped, warnings, notes } = collect(settings.mode === 'off' ? { ...settings, mode: 'on' } : settings);
    const st = readJson(STATE_FILE, { assets: {} }); st.assets ||= {};
    const changed = assets.filter((a) => force || due(st.assets[a.name], fingerprint(a)));
    const gone = Object.keys(st.assets).filter((n) => !assets.some((a) => a.name === n));
    const own = (a) => a.scope !== 'shared';
    const res = { mode: settings.mode, total: assets.length, changed: changed.length, published: 0, unchanged: 0, refused: [], denied: [], failed: [], gone, skipped: skipped.length,
      private: assets.filter(own).length, forks: [], retired: [], kept: [], warnings, notes };
    // the name this machine published the same memory under before its scope changed (shared <-> `--<machine>` /
    // `--<agent>`); the slug never holds '--', so a '--' suffix is always a scope suffix (the stem cut to fit 80 chars)
    const prior = (a) => gone.find((n) => {
      if (n === a.name) return false;
      const i = n.indexOf('--');
      return i < 0 ? n === a.base : cap(a.base, 80 - (n.length - i)) === n.slice(0, i);
    });
    if (dryRun) return { ...res, names: changed.map((a) => `${a.name}${own(a) ? ` [${a.scope}: ${a.scopeWhy}]` : ''}${prior(a) ? ` (replaces ${prior(a)})` : ''}`), skippedList: skipped };
    // an older hub would take a machine / agent memory as shared knowledge: keep those local until it is updated
    const hubV = await hubVersion(cfg);
    const scoped = atLeast(hubV, SCOPE_HUB); const retiresAny = atLeast(hubV, RETIRE_HUB);
    const keep = new Set(); // old names to retry while the hub cannot retire them yet
    const id = { ...identity(HOME), agent: `${os.hostname()}/memory-sync`, name: `memory sync @ ${os.hostname()}`, mode: 'sync', project: '' };
    for (const a of changed) {
      if (own(a) && !scoped) { res.kept.push(a.name); continue; }
      try {
        const before = prior(a);
        const r = await remoteJson('hive_publish', payload(a, own(a), before || a.replaces), { id, cfg });
        if (before && !r.retired && !retiresAny) keep.add(before);
        st.assets[a.name] = { fp: fingerprint(a), kind: a.kind, version: r.version, at: new Date().toISOString() };
        if (r.created === false) res.unchanged++; else res.published++;
        if (r.fork_of) res.forks.push(`${r.fork_of} → ${r.name} (owned by ${r.owner})`);
        if (r.retired) res.retired.push(r.retired);
      } catch (e) {
        if (/secret|sensitive|422/i.test(e.message)) { res.refused.push(`${a.name}: ${e.message.slice(0, 160)}`); st.assets[a.name] = { fp: fingerprint(a), refused: true, at: new Date().toISOString() }; }
        else if (DENIED.test(e.message) && !NO_WRITE.test(e.message)) { res.denied.push(`${a.name}: ${e.message.slice(0, 160)}`); st.assets[a.name] = { fp: fingerprint(a), denied: true, at: new Date().toISOString() }; }
        else { res.failed.push(`${a.name}: ${e.message.slice(0, 160)}`); if (/ECONNREFUSED|fetch failed|timeout/i.test(e.message) || NO_WRITE.test(e.message)) break; }
      }
    }
    // gone locally (deleted, moved to an archive or into a skill): marked stale in the hive, so agents stop finding it and
    // the hub deletes it after a week nobody uses it; only this machine's own (the hub refuses another's). A name that
    // only moved scope (shared <-> private) was retired above. Older hubs: just forgotten here.
    const moved = new Set(changed.map(prior).filter(Boolean));
    res.stale = [];
    const stales = atLeast(hubV, STALE_HUB);
    for (const n of gone) {
      if (keep.has(n)) continue;
      if (stales && !moved.has(n) && !st.assets[n]?.refused && !st.assets[n]?.denied) {
        let done = false;
        for (const kind of st.assets[n]?.kind ? [st.assets[n].kind] : ['memory', 'rule']) {
          try {
            await remoteJson('hive_retire', { kind, name: n, stale: true, reason: `removed from ${os.hostname()} (memory sync): deleted or moved into a skill / archive` }, { id, cfg });
            res.stale.push(n); done = true; break;
          } catch (e) {
            if (/No (memory|rule) "/.test(e.message) || /belongs to machine|403/.test(e.message)) { done = true; continue; } // not there / not ours: nothing to do
            if (/ECONNREFUSED|fetch failed|timeout/i.test(e.message)) break; // retry next run
            done = true; res.failed.push(`${n} (stale): ${e.message.slice(0, 160)}`); break;
          }
        }
        if (!done) continue; // hub unreachable: keep it to retry
      }
      delete st.assets[n];
    }
    if (res.kept.length) res.note = `hub older than ${SCOPE_HUB}: ${res.kept.length} machine / agent memories kept on this machine`;
    if (!res.failed.length) st.last = new Date().toISOString();
    st.lastResult = { ...res, at: new Date().toISOString() };
    writeJson(STATE_FILE, st);
    log(res);
    return res;
  } finally {
    if (!dryRun) fs.rmSync(LOCK, { force: true });
  }
}

export function syncStatus() {
  const s = syncSettings(); const st = readJson(STATE_FILE, {});
  return { ...s, exclude: s.exclude.map(String), last: st.last || null, tracked: Object.keys(st.assets || {}).length, lastResult: st.lastResult || null };
}
