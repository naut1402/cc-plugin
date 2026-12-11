#!/usr/bin/env node
// Delegation statistics: run logs of delegate.mjs joined with Claude Code transcripts (~/.claude/projects).
//
//   node delegation-stats.mjs stats    [filters] [--json]                per task ID / task type / worker+tier
//   node delegation-stats.mjs analyst  [filters] [--json] [--examples N] feedback per task type: orchestrator → worker, human → orchestrator
//   node delegation-stats.mjs episodes [filters]                         one JSON line per episode (raw material)
//
// Filters: --since YYYY-MM-DD | --days N, --task <ID>, --type <type>, --worker codex|agy, --all (keep trial runs: config "excludeLabels"),
//          --runs <dir> (extra run-log folder, repeatable; config "runsDirs" adds more), --projects <dir>
//
// Episode = one hand-off seen by the orchestrating session: one worker subagent (codex-worker / agy-worker, which may
// run delegate.mjs several times) or one direct `delegate.mjs` Bash call. Run-log entries with no transcript are kept
// as "log only" episodes (no feedback data).
//
// Feedback signals
//   orchestrator → worker  relay retries (more than one run inside a worker subagent, e.g. a tier up),
//                          follow-ups (SendMessage to the worker after it answered),
//                          redo (the same session hands a similar task to the same worker again within 90 min)
//   human → orchestrator   the first user message after the worker's answer reached the session, classified
//                          negative (correction) / positive / neutral (next request) / interrupt; none = no reply
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { HOME, RUNS, loadConfig } from "./config.mjs";

const cfg = loadConfig();
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith("--") ? argv.shift() : "stats";
const opts = { runs: [], json: false, examples: 8 };
while (argv.length) {
  const a = argv.shift();
  if (a === "--json") opts.json = true;
  else if (a === "--all") opts.all = true;
  else if (a === "--runs") opts.runs.push(argv.shift());
  else if (a === "--projects") opts.projects = argv.shift();
  else if (a === "--since") opts.since = argv.shift();
  else if (a === "--days") opts.days = Number(argv.shift());
  else if (a === "--task") opts.task = norm(argv.shift());
  else if (a === "--type") opts.type = argv.shift();
  else if (a === "--worker") opts.worker = argv.shift();
  else if (a === "--examples") opts.examples = Number(argv.shift());
  else { console.error(`unknown option ${a}`); process.exit(2); }
}
if (!["stats", "analyst", "episodes"].includes(cmd)) { console.error("usage: delegation-stats.mjs stats|analyst|episodes [filters] [--json]"); process.exit(2); }
if (opts.days) opts.since = localDate(Date.now() - (opts.days - 1) * 864e5);
const expand = (p) => p.replace(/^~(?=[\\/]|$)/, HOME);

// ---------- task type + task ID
const TYPE_RULES = (cfg.taskTypes || [
  { type: "slack", match: "slack" },
  { type: "review", match: "review|diff|second.opinion|adversarial|kiểm tra lại|soát" },
  { type: "journal-log", match: "journal|silverbullet|sb\\.cmd|logwork|qc-portal|nhật ký" },
  { type: "drive-docs", match: "drive|sheet|spreadsheet|docs\\.google|google doc|slides|gmail" },
  { type: "code-edit", match: "\\bedit\\b|\\bfix\\b|implement|refactor|patch|\\bupdate\\b|sửa code|sửa file|thêm (code|hàm|test)|unit test" },
  { type: "investigate", match: "\\binv\\b|survey|investigate|điều tra|scan|analy[sz]e|phân tích|retest|\\bissue\\b" },
  { type: "drafting", match: "\\bspec\\b|draft|soạn|translate|dịch|template" },
  { type: "web-research", match: "\\bweb\\b|research|news|tin tức|search|tra cứu|market|thị trường|release|version|curricul" },
]).map((r) => ({ type: r.type, re: new RegExp(r.match, "i") }));
const classifyType = (text) => (TYPE_RULES.find((r) => r.re.test(text)) || { type: "other" }).type;
const ID_RE = new RegExp(cfg.taskIdPattern || "(?:^|[^A-Za-z0-9])([A-Za-z]{1,2}-?\\d{3,6})(?![A-Za-z0-9])", "g");
function norm(id) { return id ? id.toUpperCase().replace(/-/g, "") : id; }
function findTaskId(...texts) {
  for (const t of texts) {
    if (!t) continue;
    const ids = [...t.matchAll(ID_RE)].map((m) => norm(m[1]));
    if (ids.length) return ids.at(-1); // the most specific one (e.g. V-008 in feat-U00344/V-008)
  }
  return "";
}

// ---------- human feedback classification
const NEG = ["sai", "chưa đúng", "không đúng", "ko đúng", "nhầm", "làm lại", "thử lại", "thiếu", "sửa lại", "không phải", "ko phải", "chưa được", "chưa có", "chưa ổn", "không ổn", "lỗi", "không cần", "bỏ đi", "sao lại", "sao không", "sao ko", "kìa", "quên", "wrong", "redo", "incorrect", "missing", "not what", "try again", "違う", "やり直", "間違"];
const POS = ["ok", "oke", "okay", "tốt", "đúng rồi", "cảm ơn", "thanks", "thank you", "good", "great", "chuẩn", "duyệt", "lgtm", "ổn", "được rồi", "perfect"];
function tokensOf(s) { return ` ${(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(" ")} `; }
const hasPhrase = (toks, raw, list) => list.some((p) => (/[぀-ヿ一-鿿]/.test(p) ? raw.includes(p) : toks.includes(` ${p} `)));
function classifyHuman(text) {
  if (!text) return "none";
  if (text.startsWith("[Request interrupted")) return "interrupt";
  const head = text.slice(0, 400), toks = tokensOf(head);
  if (hasPhrase(toks, head, NEG)) return "negative";
  if (hasPhrase(toks, head, POS)) return "positive";
  return "neutral";
}

// ---------- run logs
const runDirs = [...new Set([RUNS, ...(cfg.runsDirs || []), ...opts.runs].map(expand))].filter((d) => existsSync(join(d, "delegations.jsonl")));
const runs = new Map();
for (const dir of runDirs) {
  for (const line of readFileSync(join(dir, "delegations.jsonl"), "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); r.dir = dir; r.ms = idToMs(r.id); runs.set(r.id, r); } catch { /* skip broken line */ }
  }
}
function idToMs(id) { const m = id.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/); return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : 0; }
function runTask(r) {
  if (r._task !== undefined) return r._task;
  r._task = "";
  try {
    const log = readFileSync(join(r.dir, `${r.id}.log`), "utf8");
    r._task = (log.split("\n## Task\n")[1] || "").split("\n## output\n")[0].slice(0, 1500);
    if (r.tokens == null) r.tokens = Number((log.match(/tokens used\s*\n?\s*([\d,.]+)/i) || [])[1]?.replace(/[,.]/g, "")) || null;
  } catch { /* log removed */ }
  return r._task;
}

// ---------- transcripts
const MARK = /\[delegate (codex|agy) · [^\]]*?· exit (\S+) · log [^\]]*?(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(?:codex|agy)(?:-[0-9a-f]{32})?)\.log\]/g;
const PROJ = expand(opts.projects || join(HOME, ".claude", "projects"));
const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b?.type === "text" ? b.text : b?.type === "tool_result" ? textOf(b.content) : "").join("\n") : "";
const parse = (file) => readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const SHELL = new Set(["Bash", "PowerShell"]);

function shellMarkers(events) { // [{idx, ts, runId}] from Bash/PowerShell results only (not from quoted agent replies)
  const names = new Map(), out = [];
  events.forEach((e, idx) => {
    const c = e.message?.content;
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (b.type === "tool_use") names.set(b.id, b.name);
      if (b.type === "tool_result" && SHELL.has(names.get(b.tool_use_id))) {
        for (const m of textOf(b.content).matchAll(MARK)) out.push({ idx, ts: Date.parse(e.timestamp), runId: m[3] });
      }
    }
  });
  return out;
}

const episodes = [];
const subBySid = new Map(); // root sid → [subagent episode]
const projDirs = existsSync(PROJ) ? readdirSync(PROJ).map((d) => join(PROJ, d)).filter((d) => statSync(d).isDirectory()) : [];

// pass 1: worker subagents
for (const pd of projDirs) {
  for (const sid of readdirSync(pd)) {
    const sd = join(pd, sid, "subagents");
    if (!existsSync(sd)) continue;
    for (const f of readdirSync(sd).filter((n) => n.endsWith(".jsonl"))) {
      const file = join(sd, f), raw = readFileSync(file, "utf8");
      if (!raw.includes("[delegate ")) continue;
      const events = raw.split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      const marks = shellMarkers(events);
      if (!marks.length) continue;
      let meta = {};
      try { meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")); } catch { /* old transcript */ }
      const agentId = events.find((e) => e.agentId)?.agentId || basename(f, ".jsonl").replace(/^agent-/, "");
      const prompts = events.filter((e) => e.type === "user" && !e.isMeta && !e.toolUseResult && !(Array.isArray(e.message?.content) && e.message.content.some((b) => b.type === "tool_result")));
      const seen = new Set(); let relayTokens = 0;
      for (const e of events) {
        const u = e.message?.usage; const mid = e.message?.id;
        if (e.type !== "assistant" || !u || seen.has(mid)) continue;
        seen.add(mid);
        relayTokens += (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      const ep = {
        key: `${sid}/${agentId}`, sid, agentId, via: meta.agentType || "subagent", description: meta.description || "",
        relayModel: meta.model || "", runIds: [...new Set(marks.map((m) => m.runId))], relayFollowups: Math.max(0, prompts.length - 1),
        relayTokens, human: "unknown", humanText: "", startMs: Date.parse(events[0]?.timestamp) || 0, cwd: events[0]?.cwd || "", branch: events[0]?.gitBranch || "",
      };
      episodes.push(ep);
      if (!subBySid.has(sid)) subBySid.set(sid, []);
      subBySid.get(sid).push(ep);
    }
  }
}

// pass 2: orchestrating (root) sessions
for (const pd of projDirs) {
  for (const f of readdirSync(pd).filter((n) => n.endsWith(".jsonl"))) {
    const sid = basename(f, ".jsonl"), file = join(pd, f);
    const subs = subBySid.get(sid) || [];
    const raw = readFileSync(file, "utf8");
    if (!subs.length && !raw.includes("[delegate ")) continue;
    const events = raw.split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const direct = shellMarkers(events).map((m) => ({
      key: `${sid}/${m.runId}`, sid, agentId: "", via: "direct", description: "", runIds: [m.runId], relayFollowups: 0,
      relayTokens: 0, human: "unknown", humanText: "", startMs: m.ts, deliveryIdx: m.idx, deliveryMs: m.ts,
    }));
    episodes.push(...direct);
    const mine = [...subs, ...direct];

    const human = [], sends = [], launches = new Map(); // agentId → {idx, name, rejected}
    const toolUse = new Map();
    events.forEach((e, idx) => {
      const c = e.message?.content;
      if (e.type === "assistant" && Array.isArray(c)) for (const b of c) if (b.type === "tool_use") {
        toolUse.set(b.id, { name: b.name, input: b.input || {}, idx });
        if (b.name === "SendMessage") sends.push({ idx, to: String(b.input?.to || "") });
      }
      if (e.type !== "user" || e.isMeta || e.isCompactSummary) return;
      if (Array.isArray(c) && c.some((b) => b.type === "tool_result")) {
        for (const b of c.filter((x) => x.type === "tool_result")) {
          const tu = toolUse.get(b.tool_use_id); const aid = e.toolUseResult?.agentId;
          if (tu && (tu.name === "Agent" || tu.name === "Task") && aid && !launches.has(aid)) {
            launches.set(aid, { idx: tu.idx, name: tu.input.name || "", description: tu.input.description || "", rejected: !!b.is_error, syncDone: e.toolUseResult?.status && e.toolUseResult.status !== "async_launched" ? idx : -1 });
          } else if (tu && (tu.name === "Agent" || tu.name === "Task") && b.is_error) {
            human.push({ idx, ms: Date.parse(e.timestamp), text: "[Request interrupted by user — hand-off rejected]" });
          }
        }
        return;
      }
      const text = textOf(c).trim();
      if (!text) return;
      if (/^<task-notification>/.test(text)) { const id = (text.match(/<task-id>([^<]+)<\/task-id>/) || [])[1]; if (id) events[idx]._done = id; return; }
      if (/^(<command-|<local-command|<system-reminder>|Caveat:|<bash-|<teammate-message|Another Claude session sent a message)/.test(text)) return;
      human.push({ idx, ms: Date.parse(e.timestamp), text });
    });
    const doneIdx = new Map();
    events.forEach((e, idx) => { if (e._done && !doneIdx.has(e._done)) doneIdx.set(e._done, idx); });

    for (const ep of subs) {
      const l = launches.get(ep.agentId);
      if (l) { ep.launchIdx = l.idx; ep.agentName = l.name; ep.description ||= l.description; }
      const d = l?.syncDone >= 0 ? l.syncDone : doneIdx.get(ep.agentId);
      ep.deliveryIdx = d ?? l?.idx ?? -1;
      ep.deliveryMs = ep.deliveryIdx >= 0 ? Date.parse(events[ep.deliveryIdx]?.timestamp) || ep.startMs : ep.startMs;
      ep.followups = sends.filter((s) => s.idx > (l?.idx ?? -1) && (s.to === ep.agentId || (ep.agentName && s.to === ep.agentName))).length;
    }
    for (const ep of mine) {
      ep.followups ??= 0;
      ep.branch ||= [...events.slice(0, Math.max(0, ep.deliveryIdx) + 1)].reverse().find((e) => e.gitBranch)?.gitBranch || "";
      ep.cwd ||= events.find((e) => e.cwd)?.cwd || "";
      const h = ep.deliveryIdx >= 0 ? human.find((x) => x.idx > ep.deliveryIdx && x.ms - ep.deliveryMs < 3 * 3600e3) : null;
      ep.humanText = h ? h.text.slice(0, 300).replace(/\s+/g, " ") : "";
      ep.human = ep.deliveryIdx >= 0 ? classifyHuman(h?.text) : "unknown";
    }
  }
}

// run-log entries with no transcript
const linked = new Set(episodes.flatMap((e) => e.runIds));
for (const r of runs.values()) if (!linked.has(r.id)) {
  episodes.push({ key: `log/${r.id}`, sid: "", agentId: "", via: "log only", description: "", runIds: [r.id], relayFollowups: 0, relayTokens: 0, startMs: r.ms, deliveryMs: r.ms, followups: 0, human: "unknown", humanText: "" });
}

// enrich: worker, tiers, type, task ID, run metrics
const TIER_RANK = { light: 0, standard: 1, heavy: 2 };
for (const ep of episodes) {
  const rs = ep.runIds.map((id) => runs.get(id)).filter(Boolean);
  ep.worker = rs[0]?.worker || (ep.via.startsWith("agy") ? "agy" : ep.via.startsWith("codex") ? "codex" : "(unknown)");
  ep.tiers = rs.map((r) => r.tier).filter(Boolean);
  ep.tier = ep.tiers.at(-1) || "(no tier)";
  if (!Number.isFinite(ep.deliveryMs)) ep.deliveryMs = rs[0]?.ms || ep.startMs;
  if (!Number.isFinite(ep.startMs)) ep.startMs = rs[0]?.ms || ep.deliveryMs;
  ep.labels = [...new Set(rs.map((r) => r.label).filter(Boolean))];
  ep.runs = Math.max(rs.length, ep.runIds.length);
  ep.secs = rs.reduce((s, r) => s + (r.secs || 0), 0);
  ep.failed = rs.filter((r) => r.exit !== 0).length;
  ep.workerTokens = rs.reduce((s, r) => (runTask(r), s + (r.tokens || 0)), 0);
  ep.escalated = ep.tiers.some((t, i) => i > 0 && TIER_RANK[t] > TIER_RANK[ep.tiers[i - 1]]);
  const taskText = rs.map(runTask).join("\n");
  // label + description name the task best; the prompt text only breaks a tie
  ep.type = classifyType(`${ep.labels.join(" ")} ${ep.description}`);
  if (ep.type === "other") ep.type = classifyType(taskText.slice(0, 600));
  ep.taskId = findTaskId(ep.labels.join(" "), ep.description, ep.branch, taskText.slice(0, 600)) || "(none)";
  ep.date = localDate(ep.deliveryMs || ep.startMs);
  ep.title = ep.labels[0] || ep.description || taskText.split("\n").find((l) => l.trim())?.slice(0, 60) || ep.key;
}

const EXCL = !opts.all && cfg.excludeLabels ? new RegExp(cfg.excludeLabels, "i") : null;
const isTrial = (e) => EXCL && e.labels.length > 0 && e.labels.every((l) => EXCL.test(l));
const trials = episodes.filter(isTrial).length;

// redo: the same session hands a similar task to the same worker again within 90 min
const words = (ep) => new Set(tokensOf(`${ep.labels.join(" ")} ${ep.description}`).trim().split(" ").filter((w) => w.length > 2));
const redoCandidates = episodes.filter((e) => e.sid && !isTrial(e));
const bySid = (Map.groupBy || groupBy)(redoCandidates, (e) => e.sid);
for (const list of bySid.values()) {
  list.sort((a, b) => a.startMs - b.startMs);
  list.forEach((a, i) => {
    const wa = words(a);
    for (const b of list.slice(i + 1)) {
      if (b.worker !== a.worker || b.startMs - (a.deliveryMs || a.startMs) > 90 * 60e3 || b.startMs < (a.deliveryMs || a.startMs)) continue;
      const wb = words(b), inter = [...wa].filter((w) => wb.has(w)).length, uni = new Set([...wa, ...wb]).size;
      if (uni && inter / uni >= 0.5) { a.redoneBy = b.key; b.isRedo = true; if (TIER_RANK[b.tier] > TIER_RANK[a.tier]) b.escalated = true; break; }
    }
  });
}
for (const ep of episodes) {
  ep.relayRetries = Math.max(0, ep.runs - 1);
  ep.orchFeedback = ep.relayRetries + (ep.followups || 0) + (ep.redoneBy ? 1 : 0);
  ep.firstPass = ep.via === "log only" ? null : ep.orchFeedback === 0 && ep.failed === 0 && ep.human !== "negative" && ep.human !== "interrupt";
}

// ---------- filter + report
const sel = episodes.filter((e) => !isTrial(e) && (!opts.since || e.date >= opts.since) && (!opts.task || e.taskId === opts.task) && (!opts.type || e.type === opts.type) && (!opts.worker || e.worker === opts.worker))
  .sort((a, b) => a.startMs - b.startMs);

if (cmd === "episodes") {
  for (const e of sel) console.log(JSON.stringify(pick(e, ["date", "taskId", "type", "worker", "tier", "tiers", "via", "title", "runIds", "runs", "secs", "failed", "workerTokens", "relayTokens", "relayRetries", "followups", "redoneBy", "isRedo", "escalated", "human", "humanText", "firstPass", "key"])));
  process.exit(0);
}

const pct = (n, d) => d ? `${Math.round((100 * n) / d)}%` : "–";
const fmtK = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : String(n || 0);
const median = (xs) => { const s = xs.filter((x) => x > 0).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const linkedSel = sel.filter((e) => e.via !== "log only");
const span = sel.length ? `${sel[0].date} → ${sel.at(-1).date}` : "–";
const header = `Delegation ${cmd} · ${span} · ${sel.length} episodes (${linkedSel.length} with transcript, ${sel.length - linkedSel.length} log only) · ${sel.reduce((s, e) => s + e.runs, 0)} runs${trials ? ` · ${trials} trial runs left out (--all)` : ""}`;

function aggregate(keyFn) {
  const g = groupBy(sel, keyFn);
  return [...g.entries()].map(([key, list]) => {
    const lk = list.filter((e) => e.via !== "log only");
    const fb = (k) => lk.filter((e) => e.human === k).length;
    return {
      key, episodes: list.length, runs: list.reduce((s, e) => s + e.runs, 0),
      codex: list.filter((e) => e.worker === "codex").length, agy: list.filter((e) => e.worker === "agy").length,
      secs: list.reduce((s, e) => s + e.secs, 0), medianSecs: median(list.flatMap((e) => e.runIds.map((id) => runs.get(id)?.secs || 0))),
      failed: list.reduce((s, e) => s + e.failed, 0), relayRetries: list.reduce((s, e) => s + e.relayRetries, 0),
      followups: list.reduce((s, e) => s + (e.followups || 0), 0), redo: list.filter((e) => e.redoneBy).length,
      escalated: list.filter((e) => e.escalated).length, workerTokens: list.reduce((s, e) => s + e.workerTokens, 0),
      relayTokens: list.reduce((s, e) => s + e.relayTokens, 0), linked: lk.length,
      firstPass: lk.filter((e) => e.firstPass).length, orchFeedback: lk.reduce((s, e) => s + e.orchFeedback, 0),
      negative: fb("negative"), positive: fb("positive"), neutral: fb("neutral"), interrupt: fb("interrupt"), none: fb("none"),
    };
  }).sort((a, b) => b.episodes - a.episodes || String(a.key).localeCompare(String(b.key)));
}

const byTask = aggregate((e) => e.taskId), byType = aggregate((e) => e.type), byTier = aggregate((e) => `${e.worker} · ${e.tier}`);
if (opts.json) {
  console.log(JSON.stringify({ command: cmd, span, episodes: sel.length, byTask, byType, byTier, examples: cmd === "analyst" ? examples() : undefined }, null, 2));
  process.exit(0);
}

const table = (rows, cols) => [
  `| ${cols.map((c) => c[0]).join(" | ")} |`, `|${cols.map((c) => (c[2] ? "---:" : "---")).join("|")}|`,
  ...rows.map((r) => `| ${cols.map((c) => String(c[1](r)).replace(/\|/g, "\\|")).join(" | ")} |`),
].join("\n");

console.log(`# ${header}\n`);
if (cmd === "stats") {
  const cols = (name) => [
    [name, (r) => r.key], ["Episodes", (r) => r.episodes, 1], ["Runs", (r) => r.runs, 1], ["codex / agy", (r) => `${r.codex} / ${r.agy}`],
    ["Worker time", (r) => `${Math.round(r.secs / 60)} min`, 1], ["Median run", (r) => `${r.medianSecs}s`, 1], ["Failed runs", (r) => r.failed, 1],
    ["Retries + redo", (r) => r.relayRetries + r.redo, 1], ["Tier up", (r) => r.escalated, 1],
    ["Worker tokens", (r) => fmtK(r.workerTokens), 1], ["Claude relay tokens", (r) => fmtK(r.relayTokens), 1], ["First pass", (r) => `${pct(r.firstPass, r.linked)}`, 1],
  ];
  console.log(`## Per task\n\n${table(byTask, cols("Task"))}\n\n## Per task type\n\n${table(byType, cols("Type"))}\n\n## Per worker · tier\n\n${table(byTier, cols("Worker · tier"))}\n`);
  console.log("Worker tokens: Codex's own total (agy prints none). Claude relay tokens: input + output + cache writes of the worker subagents (cache reads left out).\nFirst pass: share of hand-offs with a transcript that needed no retry, follow-up or redo, did not fail and got no negative / interrupting human reply.");
} else {
  const cols = [
    ["Type", (r) => r.key], ["Episodes", (r) => r.linked, 1],
    ["Orchestrator feedback / episode", (r) => r.linked ? (r.orchFeedback / r.linked).toFixed(2) : "–", 1],
    ["Retries", (r) => r.relayRetries, 1], ["Follow-ups", (r) => r.followups, 1], ["Redo", (r) => r.redo, 1],
    ["Human −", (r) => r.negative, 1], ["Human +", (r) => r.positive, 1], ["Next request", (r) => r.neutral, 1], ["Interrupt", (r) => r.interrupt, 1], ["No reply", (r) => r.none, 1],
    ["Human negative rate", (r) => pct(r.negative + r.interrupt, r.negative + r.positive + r.neutral + r.interrupt), 1], ["First pass", (r) => pct(r.firstPass, r.linked), 1],
  ];
  const typeRows = byType.filter((r) => r.linked), tierRows = byTier.filter((r) => r.linked);
  console.log(`## Feedback per task type\n\n${table(typeRows, cols)}\n\n## Feedback per worker · tier\n\n${table(tierRows, cols.map((c, i) => (i ? c : ["Worker · tier", c[1]])))}\n`);
  const ex = examples();
  if (ex.length) console.log(`## Hand-offs that drew feedback (latest ${ex.length})\n\n${table(ex, [
    ["Date", (e) => e.date], ["Task", (e) => e.taskId], ["Type", (e) => e.type], ["Worker · tier", (e) => `${e.worker} · ${e.tiers.join("→") || e.tier}`],
    ["Hand-off", (e) => e.title.slice(0, 50)], ["Orchestrator", (e) => [e.relayRetries && `retry ×${e.relayRetries}`, e.followups && `follow-up ×${e.followups}`, e.redoneBy && "redo"].filter(Boolean).join(", ") || "–"],
    ["Human", (e) => e.human === "negative" || e.human === "interrupt" ? `${e.human}: “${e.humanText.slice(0, 90)}”` : e.human],
  ])}\n`);
  console.log("Human reply = the first user message after the worker's answer reached the session (within 3 h); it judges the whole turn, not only the worker's part — read the examples before blaming a worker.\nRedo = the same session gave a similar task (label / description words) to the same worker again within 90 min.");
}

function examples() {
  return linkedSel.filter((e) => e.orchFeedback > 0 || e.human === "negative" || e.human === "interrupt" || e.failed)
    .slice(-opts.examples).reverse();
}
function groupBy(list, fn) { const m = new Map(); for (const x of list) { const k = fn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; }
function pick(o, keys) { return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])); }
function localDate(ms) { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
