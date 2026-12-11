#!/usr/bin/env node
// Hand one task to a headless worker agent (Codex CLI or Antigravity CLI) and print its final answer.
//
//   node ~/.agent-delegation/bin/delegate.mjs <codex|agy> [options] -- "<task>"
//   node ~/.agent-delegation/bin/delegate.mjs <codex|agy> [options] --prompt-file <file | ->   (- = stdin)
//
// Options
//   --tier <t>        light | standard (default) | heavy — model + effort per worker (config "tiers"; agy picks the newest
//                     model at the tier's level from `agy models`, cached a day)
//   --cd <dir>        working folder (default: config "scratch", a temp folder)
//   --model <m>       override the tier's model    --effort <e>  override the tier's effort
//   --timeout <sec>   default 540 (fits one 10-minute Bash call); longer tasks: run the Bash call in background
//   --label <text>    short name for the run log (also used by the stats script to tell tasks apart)
//   --mcp <list>      codex only: MCP servers to keep, comma-separated, added to config "codexMcp";
//                     "all" keeps every configured server, "none" starts none
//
// Sandboxes
//   codex  `codex exec`, sandbox workspace-write limited to --cd; network as set in ~/.codex/config.toml
//   agy    `agy -p --mode accept-edits`; headless: only tools allowed in ~/.gemini/antigravity-cli/settings.json run
//
// Every run: one line in <data>/runs/delegations.jsonl, full prompt + output in <data>/runs/<id>.log.
// The last line printed is "[delegate <worker> · <tier>: <model> / <effort> · <secs>s · exit <n> · log <path>]".
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HOME, RUNS, loadConfig, resolveBin, tierModel, agyModels, forgetAgyModels } from "./config.mjs";

const cfg = loadConfig();
const argv = process.argv.slice(2);
const worker = argv.shift();
const USAGE = `usage: delegate.mjs <codex|agy> [--tier light|standard|heavy] [--cd DIR] [--model M] [--effort E] [--timeout SEC] [--label L] [--mcp LIST] (-- "<task>" | --prompt-file F|-)`;
if (!["codex", "agy"].includes(worker)) die(USAGE);

const opt = { cd: cfg.scratch, timeout: cfg.timeout, label: "", tier: "standard", model: "", effort: "", promptFile: "", mcp: "" };
let task = "";
while (argv.length) {
  const a = argv.shift();
  if (a === "--") { task = argv.join(" "); break; }
  else if (a === "--cd") opt.cd = argv.shift();
  else if (a === "--model") opt.model = argv.shift();
  else if (a === "--tier") opt.tier = argv.shift();
  else if (a === "--effort") opt.effort = argv.shift();
  else if (a === "--timeout") opt.timeout = Number(argv.shift());
  else if (a === "--label") opt.label = argv.shift();
  else if (a === "--mcp") opt.mcp = argv.shift() || "";
  else if (a === "--prompt-file") opt.promptFile = argv.shift();
  else die(`unknown option ${a}\n${USAGE}`);
}
if (opt.promptFile) task = readFileSync(opt.promptFile === "-" ? 0 : opt.promptFile, "utf8");
if (!task.trim()) die("empty task");
const tier = cfg.tiers[worker]?.[opt.tier];
if (!tier) die(`unknown tier ${opt.tier} (light | standard | heavy)`);
const bin = resolveBin(worker, cfg);
if (!bin) die(`${worker} CLI not found — install it (skill agent-delegation:setup) or set ${worker.toUpperCase()}_BIN`);
let fromLevel = false;
if (!opt.model) ({ model: opt.model, fromLevel } = tierModel(worker, tier, bin));
if (!opt.model) die(tier.level
  ? `no agy model at level "${tier.level}" in \`agy models\` (${agyModels(bin).map((m) => m.name).join(", ") || "empty list"}) — set config "tiers.agy.${opt.tier}"`
  : `tier ${opt.tier} of ${worker} names no model — set config "tiers.${worker}.${opt.tier}"`);
opt.effort ||= tier.effort || "";
mkdirSync(opt.cd, { recursive: true });

const PREAMBLE = `[Delegated task from Claude Code — not a chat with the user]
You are a worker agent. Claude Code (the orchestrator) gives you one task on behalf of the user; your answer goes back to Claude, not to the user directly.
- Do only this task. Do not run greeting / morning-recap / briefing routines.
- Do not write a work log or journal entry unless the task asks you to — Claude logs delegated work itself.
- Never send, post, schedule or delete anything (chat messages, email, file sharing, files outside the working folder) unless the task names that exact action.
- If something blocks you (permission, sandbox, login, missing tool), stop and report the exact error; do not work around it.
- Finish with a section "## KẾT QUẢ": the answer / what you changed (files, pages, IDs), then "## CHƯA LÀM / RỦI RO" if anything is left.
${worker === "agy" ? "- Headless mode: only pre-approved tools run; for the web use your built-in web search / read-URL tools, never curl or scripts.\n" : ""}Working folder: ${opt.cd}

## Task
`;
const prompt = PREAMBLE + task.trim() + "\n";

const id = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${worker}`;
mkdirSync(RUNS, { recursive: true });
const lastFile = join(RUNS, `${id}.last.txt`);

let args;
if (worker === "codex") {
  args = ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "workspace-write", "-C", opt.cd, "-o", lastFile, "-m", opt.model];
  if (opt.effort) args.push("-c", `model_reasoning_effort="${opt.effort}"`);
  const keepAll = opt.mcp === "all" || (cfg.codexMcp == null && !opt.mcp);
  if (!keepAll) {
    const extra = opt.mcp === "none" ? [] : opt.mcp.split(",").map((s) => s.trim()).filter(Boolean);
    const keep = new Set(opt.mcp === "none" ? [] : [...(cfg.codexMcp || []), ...extra]);
    let names = [];
    try { names = [...readFileSync(join(HOME, ".codex", "config.toml"), "utf8").matchAll(/^\[mcp_servers\.([^\].]+)\]/gm)].map((m) => m[1]); } catch { /* no config */ }
    for (const n of names) if (!keep.has(n)) args.push("-c", `mcp_servers.${n}.enabled=false`);
  }
  args.push("-"); // prompt from stdin (no quoting problems)
} else {
  args = ["--print-timeout", `${opt.timeout}s`, "--mode", "accept-edits", "--model", opt.model];
  if (opt.effort) args.push("--effort", opt.effort);
  args.push("-p", prompt);
}

// npm-style shims (.cmd) need a shell on Windows; quote every argument for cmd.exe.
const useShell = /\.cmd$/i.test(bin);
const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
const t0 = Date.now();
const child = useShell
  ? spawn(q(bin), args.map(q), { cwd: opt.cd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: true })
  : spawn(bin, args, { cwd: opt.cd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
let out = "";
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (out += d));
child.on("error", (e) => { out += `\n[delegate] cannot start ${bin}: ${e.message}\n`; });
if (worker === "codex") child.stdin.end(prompt); else child.stdin.end();
const timer = setTimeout(() => { out += `\n[delegate] timeout after ${opt.timeout}s — killed\n`; child.kill(); }, opt.timeout * 1000);

child.on("close", async (code) => {
  clearTimeout(timer);
  const clean = out.split(/\r?\n/).filter((l) => !/^\{"type":"message"/.test(l)).join("\n");
  const logPath = join(RUNS, `${id}.log`);
  writeFileSync(logPath, `# ${worker} ${opt.label}\n## prompt\n${prompt}\n## output\n${clean}\n`);
  let answer = clean.trim();
  if (worker === "codex" && existsSync(lastFile)) { answer = readFileSync(lastFile, "utf8").trim() || answer; rmSync(lastFile); }
  const secs = Math.round((Date.now() - t0) / 1000);
  // a cached catalog named a model agy no longer knows → drop the cache so the next run re-reads `agy models`
  if (fromLevel && /invalid model selection|not recognized as a known model/i.test(clean)) forgetAgyModels();
  // Codex prints "tokens used <n>" (total only).
  const tokens = Number((clean.match(/tokens used\s*\n?\s*([\d,.]+)/i) || [])[1]?.replace(/[,.]/g, "")) || null;
  appendFileSync(join(RUNS, "delegations.jsonl"), JSON.stringify({
    id, worker, label: opt.label, tier: opt.tier, model: opt.model, effort: opt.effort, cwd: opt.cd, secs, exit: code,
    promptChars: task.length, answerChars: answer.length, tokens,
  }) + "\n");
  process.stdout.write(`${answer}\n\n[delegate ${worker} · ${opt.tier}: ${opt.model} / ${opt.effort || "-"} · ${secs}s · exit ${code} · log ${logPath.replace(/\\/g, "/")}]\n`);
  await trace({ id, task, answer, code, secs, tokens, t0 });
  process.exit(code ?? 1);
});

// Optional tracing (config "traceModule"): fail-open, never breaks a run.
async function trace({ id, task, answer, code, secs, tokens, t0 }) {
  if (!cfg.traceModule) return;
  try {
    const mod = await import(pathToFileURL(cfg.traceModule.replace(/^~(?=[\\/])/, HOME)).href);
    await mod.sendTrace?.({
      name: `delegate:${worker}`, type: "agent", service: worker, sessionId: id,
      startMs: t0, endMs: Date.now(), input: task, output: answer, model: opt.model,
      usage: tokens ? { input: tokens } : undefined, level: code === 0 ? "DEFAULT" : "ERROR",
      tags: ["delegate", worker, `tier:${opt.tier}`, ...(opt.label ? [`label:${opt.label}`] : [])],
      metadata: { tier: opt.tier, effort: opt.effort || "-", secs, exit: code ?? -1, cwd: opt.cd, tokensTotal: tokens ?? -1 },
    });
  } catch { /* tracing is optional */ }
}

function die(msg) { console.error(msg); process.exit(2); }
