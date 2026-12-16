// Activity log of the memory-hive hooks: how much of each agent action goes into the telemetry spool.
//   basic  (default) names only — tool, skill, MCP tool, subagent type, command head, prompt length
//   detail + what the action touched: file path, search pattern, full shell command, URL / query, skill args,
//          subagent description / model, MCP argument names and short values, result size, error, cwd / project
//   full   + tool input JSON and the prompt text (each ≤2000 chars)
// Everything beyond basic is redacted here, before it is spooled (the hub redacts again on ingest).
// Pure module, no I/O: the hook stays fast and the tests need no hub.
import os from 'node:os';
import path from 'node:path';

export const ACTIVITY_LEVELS = ['basic', 'detail', 'full'];
const R = '[redacted]';

/** Level: env HIVE_ACTIVITY_LOG → plugin option activity_log → client.json activityLog → basic. */
export function activityLevel(cfg = {}, env = process.env) {
  const opt = (v) => (v && !String(v).startsWith('${') ? String(v).trim().toLowerCase() : '');
  const raw = opt(env.HIVE_ACTIVITY_LOG) || opt(env.CLAUDE_PLUGIN_OPTION_ACTIVITY_LOG) || opt(cfg.activityLog);
  return ACTIVITY_LEVELS.includes(raw) ? raw : 'basic';
}

// ---------- redaction ----------
// Words that name a secret, as an assignment key (`password=`, `"apiKey":`, `HIVE_TOKEN=`) or an object key.
const SECRET_WORD = 'password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?';
const keep = (v) => !v || v.startsWith('[redacted') || /^(?:\$|%|<|\{\{|process\.env|os\.environ|getenv|env\[)/.test(v) || /^(?:true|false|null|none|undefined)$/i.test(v);
const TEXT_RULES = [
  // private key blocks, also when the text was clipped inside the block
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, R],
  // scheme://user:password@host → keep the user
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/"'`]+):([^\s@/"'`]+)@/gi, (m, s, u) => `${s}${u}:${R}@`],
  // Authorization / Proxy-Authorization headers, any scheme
  [/(\b(?:proxy-)?authorization\b["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token|digest|bot)\s+)?[^\s"'`\\,;]+/gi, `$1${R}`],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${R}`],
  // well-known token shapes
  [/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, R],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g, R],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, R],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, R],
  [/\bnpm_[A-Za-z0-9]{30,}/g, R],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, R],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, R],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, R],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, R], // JWT
  // query parameters named like a secret (?token= &api_key= &X-Amz-Signature= &sig=)
  [/([?&](?:[\w.-]*[_.-])?(?:access_?token|token|api_?key|key|secret|sig|signature|password|passwd|pwd|auth|credential)=)[^&#\s"'`]+/gi, `$1${R}`],
  // assignments: password=…, "token": "…", HIVE_TOKEN=…, aws_secret_access_key = …  (not $VAR / ${…} / <placeholder>)
  [new RegExp(`(\\b[\\w.-]*?(?:${SECRET_WORD})\\b["']?\\s*[:=]\\s*)(?:"([^"\\n]*)"|'([^'\\n]*)'|([^\\s"'\`,;&)}\\]]{4,}))`, 'gi'),
    (m, pre, dq, sq, bare) => {
      const v = dq ?? sq ?? bare;
      if (keep(v)) return m;
      return `${pre}${dq !== undefined ? `"${R}"` : sq !== undefined ? `'${R}'` : R}`;
    }],
  // CLI flags: --password foo, --token foo, curl -u user:pass
  [/(--?(?:password|passwd|token|secret|api-?key)\s+)(?!-)(\S+)/gi, (m, pre, v) => (keep(v) ? m : `${pre}${R}`)],
  [/((?:^|\s)(?:-u|--user)\s+)([^\s:]+):(\S+)/g, (m, pre, u) => `${pre}${u}:${R}`],
];

/** Mask secrets in free text. */
export function redact(text) {
  let s = String(text ?? '');
  if (!s) return s;
  for (const [re, to] of TEXT_RULES) s = s.replace(re, to);
  return s;
}
/** Redact, then clip. The text is cut generously first so a long input stays cheap; nothing past `max` is kept. */
export const clip = (text, max) => {
  const s = redact(String(text ?? '').slice(0, max * 4 + 4000));
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

const SECRET_KEY = new RegExp(`(?:^|[_.-])(?:${SECRET_WORD}|auth|authorization|cookie)$|(?:password|secret|token|apikey|privatekey|credentials?)$`, 'i');
/** Copy of a JSON value with secret-named string fields masked and every string redacted (strings cut to `max`). */
export function redactValue(v, max = 4000, depth = 0) {
  if (typeof v === 'string') return redact(v.slice(0, max));
  if (!v || typeof v !== 'object' || depth > 6) return v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redactValue(x, max, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = typeof x === 'string' && x && SECRET_KEY.test(k) ? R : redactValue(x, max, depth + 1);
  return out;
}

// ---------- what an action touched ----------
/** Path relative to the session cwd when inside it, else with the home folder as ~ (forward slashes). */
export function relPath(p, cwd, home = os.homedir()) {
  if (!p) return '';
  const s = String(p);
  const norm = (x) => path.resolve(x).toLowerCase();
  try {
    if (cwd && path.isAbsolute(s)) {
      const r = path.relative(cwd, s);
      if (r && !r.startsWith('..') && !path.isAbsolute(r)) return r.split(path.sep).join('/');
      if (!r) return '.';
    }
    if (home && path.isAbsolute(s) && (norm(s) + path.sep).startsWith(norm(home) + path.sep)) return `~/${path.relative(home, s).split(path.sep).join('/')}`.replace(/\/$/, '');
  } catch { /* odd path: keep it */ }
  return s.split('\\').join('/');
}

/** "query=\"foo\" limit=3 items" — argument names, short scalar values (secret-named ones masked), ≤200 chars. */
export function argSummary(input) {
  if (!input || typeof input !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') parts.push(SECRET_KEY.test(k) ? `${k}=${R}` : `${k}=${JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v)}`);
    else if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}=${v}`);
    else parts.push(k);
  }
  return clip(parts.join(' '), 200);
}

/** One line saying what the tool call was about. */
export function toolTarget(name, i = {}, cwd = '', home = os.homedir()) {
  const rel = (p) => relPath(p, cwd, home);
  switch (name) {
    case 'Read': case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit': case 'NotebookRead':
      return clip(rel(i.file_path || i.notebook_path || i.path), 300);
    case 'Glob': case 'Grep': {
      const where = i.path ? ` in ${rel(i.path)}` : '';
      const glob = i.glob ? ` [${i.glob}]` : i.type ? ` [${i.type}]` : '';
      return clip(`${i.pattern ?? ''}${where}${glob}`, 300);
    }
    case 'Bash': case 'PowerShell': return clip(i.command, 500);
    case 'WebFetch': return clip(i.url, 500);
    case 'WebSearch': return clip(i.query, 300);
    case 'Skill': return clip(`${String(i.skill || i.command || '').replace(/^\//, '')}${i.args ? ` ${String(i.args).slice(0, 200)}` : ''}`, 260);
    case 'Agent': case 'Task': return i.subagent_type || 'general-purpose';
    default: return argSummary(i); // MCP tools and every other tool: argument names + short values
  }
}

const sizeOf = (r) => {
  if (r === undefined || r === null) return undefined;
  if (typeof r === 'string') return r.length;
  try { return JSON.stringify(r).length; } catch { return undefined; }
};
const modelName = (m) => (typeof m === 'string' ? m : m?.id || m?.display_name || undefined);
const durationOf = (inp) => {
  const r = inp.tool_response && typeof inp.tool_response === 'object' ? inp.tool_response : {};
  const ms = [inp.duration_ms, inp.tool_duration_ms, r.durationMs, r.duration_ms, r.totalDurationMs].find((x) => typeof x === 'number' && x >= 0);
  return ms === undefined ? undefined : Math.round(ms);
};
const drop = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === '') delete o[k]; return o; };

/** Where the agent is: cwd folder name + project. */
export const placeData = (cwd, project) => drop({ cwd: cwd ? path.basename(cwd) : undefined, project: project || undefined });

/** Extra `data` of a tool_use event for detail / full ({} for basic). */
export function toolData(inp, ok, level, { project = '', home = os.homedir() } = {}) {
  if (level !== 'detail' && level !== 'full') return {};
  const name = inp.tool_name || 'unknown';
  const i = inp.tool_input && typeof inp.tool_input === 'object' ? inp.tool_input : {};
  const d = { target: toolTarget(name, i, inp.cwd, home) };
  if (name === 'Agent' || name === 'Task') { d.desc = clip(i.description || '', 200); d.model = i.model; }
  d.result_chars = sizeOf(inp.tool_response);
  if (!ok) d.error = clip(inp.error || inp.tool_response?.error || '', 500);
  d.ms = durationOf(inp);
  Object.assign(d, placeData(inp.cwd, project));
  if (level === 'full') d.input = clip(JSON.stringify(redactValue(i, 2000)), 2000);
  return drop(d);
}

/** Extra `data` of a prompt event (chars always; place for detail; text for full). */
export function promptData(inp, level, { project = '' } = {}) {
  const text = String(inp.prompt || '');
  const d = { chars: text.length };
  if (level === 'detail' || level === 'full') Object.assign(d, placeData(inp.cwd, project));
  if (level === 'full') d.prompt = clip(text, 2000);
  return drop(d);
}

/** Extra `data` of a session_start event (undefined for basic). */
export function sessionData(inp, level, { project = '' } = {}) {
  if (level !== 'detail' && level !== 'full') return undefined;
  return drop({ model: modelName(inp.model), ...placeData(inp.cwd, project) });
}
