// Follow sync: rules / skills / agents / scripts the hive marks `follow` (hive_follow, dashboard Chia sẻ → Đồng bộ) are
// knowledge every agent acts on (e.g. a rule for estimating tasks). This machine keeps a local copy of each, both ways:
//   - not here yet            → installed where Claude Code loads it (rules: ~/.claude/rules/hive/, skills: ~/.claude/skills/<name>)
//   - hive newer, local same  → the new version is written (the old files backed up under ~/.memory-hive/backups)
//   - local changed, hive same → the local change is published (base_version: refused if someone published meanwhile)
//   - both changed            → conflict: nothing written or published; reported at session start until resolved
//                               (merge, then hive_share_local … or hive_install … force=true)
// The machine that shared it follows its own source file (installed.json `source`). Runs detached at session start
// (hive-hook) every `follow.intervalMin` minutes (default 30); `hive.mjs follow` runs it now. Config client.json
// "follow": { "mode": "on" | "off", "intervalMin": 30 }.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, identity, api, remoteJson, readJson, writeJson, STATE, HOME } from './client.mjs';

export const INSTALLED = path.join(STATE, 'installed.json');
const STATE_FILE = path.join(STATE, 'follow-state.json');
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'dist', 'out']);
export const TARGET = {
  skill: (n) => path.join(HOME, '.claude', 'skills', n),
  agent: () => path.join(HOME, '.claude', 'agents'),
  rule: () => path.join(HOME, '.claude', 'rules', 'hive'),
  script: (n) => path.join(HOME, '.agent-tools', 'hive', n),
  pipeline: (n) => path.join(STATE, 'pipelines', n),
};
export const filesSha = (files) => crypto.createHash('sha256')
  .update(JSON.stringify([...files].map(({ path: p, content }) => ({ path: p, content })).sort((a, b) => a.path.localeCompare(b.path)))).digest('hex').slice(0, 16);
const within = (p, root) => { const r = path.relative(root, p); return !r.startsWith('..') && !path.isAbsolute(r); };

export function followSettings(cfg = config()) {
  const f = cfg.follow || {};
  return { mode: String(f.mode || 'on').toLowerCase() === 'off' ? 'off' : 'on', intervalMin: +(f.intervalMin ?? 30) };
}
export function followDue(settings = followSettings(), cfg = config()) {
  if (settings.mode === 'off' || cfg.disabled || !cfg.url) return false;
  const st = readJson(STATE_FILE, {});
  return !st.last || Date.now() - Date.parse(st.last) >= settings.intervalMin * 60_000;
}
export const followStatus = () => readJson(STATE_FILE, {});

/** The local files of an asset: the shared source (origin machine) or what the hive installed here. */
function localFiles(kind, name, inst, assetFiles) {
  if (inst?.source) {
    const src = inst.source;
    if (!fs.existsSync(src)) {
      // deleted here: written back where it was (a single file goes next to its old name)
      const one = (assetFiles || []).length === 1 && assetFiles[0].path === path.basename(src);
      return { files: null, base: one ? path.dirname(src) : src };
    }
    if (fs.statSync(src).isDirectory()) return { files: readTree(src), base: src };
    return { files: [{ path: path.basename(src), content: fs.readFileSync(src, 'utf8') }], base: path.dirname(src) };
  }
  const dir = TARGET[kind](name);
  // only the files of this asset: a rule / agent shares its folder with others
  const names = kind === 'skill' || kind === 'script' || kind === 'pipeline' ? null : (assetFiles?.length ? assetFiles.map((f) => f.path) : [`${name}.md`]);
  if (!fs.existsSync(dir)) return { files: null, base: dir };
  const files = names ? names.filter((n) => fs.existsSync(path.join(dir, n))).map((n) => ({ path: n, content: fs.readFileSync(path.join(dir, n), 'utf8') })) : readTree(dir);
  return { files: files.length ? files : null, base: dir };
}
function readTree(root) {
  const out = [];
  const walk = (p, rel) => {
    for (const f of fs.readdirSync(p)) {
      if (SKIP_DIRS.has(f)) continue;
      const abs = path.join(p, f); const r = rel ? `${rel}/${f}` : f;
      if (fs.statSync(abs).isDirectory()) walk(abs, r);
      else { const buf = fs.readFileSync(abs); if (!buf.includes(0)) out.push({ path: r, content: buf.toString('utf8') }); }
    }
  };
  walk(root, '');
  return out;
}

function writeFiles(base, files) {
  const backup = path.join(STATE, 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
  const written = [];
  for (const f of files) {
    if (f.binary) continue;
    const target = path.join(base, f.path);
    if (!within(path.resolve(target), path.resolve(base))) throw new Error(`Bad path in asset: ${f.path}`);
    if (fs.existsSync(target)) {
      if (fs.readFileSync(target, 'utf8') === f.content) continue;
      const b = path.join(backup, path.relative(HOME, target).replace(/^(\.\.[/\\])+/, ''));
      fs.mkdirSync(path.dirname(b), { recursive: true }); fs.copyFileSync(target, b);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content);
    written.push(target);
  }
  return written;
}

/** One pass over the hive's followed assets. dryRun: say what would happen. */
export async function runFollow({ dryRun = false, cfg = config(), id = identity(HOME), log = () => {} } = {}) {
  const res = { installed: [], updated: [], published: [], unchanged: 0, conflicts: [], failed: [], unfollowed: [] };
  const list = await remoteJson('hive_assets', { follow: true }, { id, cfg });
  const inst = readJson(INSTALLED, {});
  const st = readJson(STATE_FILE, {});
  for (const a of list) {
    const key = `${a.kind}/${a.name}`;
    if (!TARGET[a.kind]) continue;
    try {
      const i = inst[key]; const from = i?.version || 0;
      const hubNewer = !i || a.version > (i.version || 0);
      const asset = hubNewer ? await remoteJson('hive_fetch', { kind: a.kind, name: a.name }, { id, cfg }) : null;
      const loc = localFiles(a.kind, a.name, i, asset?.files || i?.files);
      const localSha = loc.files ? filesSha(loc.files) : null;
      const localChanged = !!i && !!localSha && localSha !== i.sha;
      if (!i) {
        // first time here: install, unless different files already sit there (someone's own copy) → conflict
        if (localSha && localSha !== filesSha(asset.files)) { res.conflicts.push({ key, why: 'a different local copy exists', path: loc.base }); continue; }
        if (!dryRun) {
          const base = loc.base || TARGET[a.kind](a.name);
          writeFiles(base, asset.files);
          inst[key] = { version: asset.version, sha: filesSha(asset.files), dir: base, files: asset.files.map((f) => ({ path: f.path })), follow: true, at: new Date().toISOString() };
          await api('POST', '/api/hive/installs', { kind: a.kind, name: a.name, version: asset.version }, { id, cfg }).catch(() => {});
        }
        res.installed.push(`${key} v${asset.version}`);
      } else if (hubNewer && !localChanged) {
        if (!dryRun) {
          writeFiles(loc.base, asset.files);
          Object.assign(inst[key], { version: asset.version, sha: filesSha(asset.files), files: asset.files.map((f) => ({ path: f.path })), follow: true, at: new Date().toISOString() });
        }
        res.updated.push(`${key} v${from} → v${asset.version}`);
      } else if (!hubNewer && localChanged) {
        if (!dryRun) {
          const r = await remoteJson('hive_publish', { kind: a.kind, name: a.name, description: a.description, files: loc.files, project: a.project || '', base_version: i.version,
            note: `follow sync from ${id.machine || 'this machine'}` }, { id, cfg });
          Object.assign(inst[key], { version: r.version, sha: localSha, follow: true, at: new Date().toISOString() });
        }
        res.published.push(`${key} v${from} → v${from + 1}`);
      } else if (hubNewer && localChanged) {
        res.conflicts.push({ key, why: `changed here and in the hive (v${from} → v${a.version})`, path: loc.base });
      } else res.unchanged++;
    } catch (e) {
      if (/409|not \d+: someone changed/.test(e.message)) res.conflicts.push({ key, why: e.message.slice(0, 200) });
      else res.failed.push(`${key}: ${e.message.slice(0, 160)}`);
    }
  }
  // what this machine followed but the hive no longer marks (stopped, stale, retired): local copies stay
  const live = new Set(list.map((a) => `${a.kind}/${a.name}`));
  for (const [key, i] of Object.entries(inst)) {
    if (i.follow && !live.has(key)) { res.unfollowed.push(key); if (!dryRun) i.follow = false; }
  }
  if (!dryRun) {
    writeJson(INSTALLED, inst);
    writeJson(STATE_FILE, { ...st, last: new Date().toISOString(), lastResult: { ...res, at: new Date().toISOString() } });
  }
  log(res);
  return res;
}

/** Lines for the SessionStart context: unresolved conflicts of the last run. */
export function followNotice() {
  const r = followStatus().lastResult;
  if (!r?.conflicts?.length) return '';
  return `Hive follow sync: ${r.conflicts.length} conflict(s) — ${r.conflicts.map((c) => `${c.key} (${c.why})`).join('; ')}. Merge the local copy with hive_fetch, then hive_share_local (publishes it) or hive_install force=true (takes the hive's).`;
}
