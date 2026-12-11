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
//   codex  `codex exec`, workspace-write (working folder, configured roots, and permitted temp roots)
//   agy    `agy -p --mode accept-edits`; headless: only tools allowed in ~/.gemini/antigravity-cli/settings.json run
//
// Every run: one line in <data>/runs/delegations.jsonl, full prompt + output in <data>/runs/<id>.log.
// The last line printed is "[delegate <worker> · <tier>: <model> / <effort> · <secs>s · exit <n> · log <path>]".
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { HOME, RUNS, loadConfig, resolveBin, tierModel, isAgyShim, agyCommand, forgetAgyModels } from "./config.mjs";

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
  else if (a === "--cd") {
    const dir = argv.shift();
    if (!dir) die("--cd requires a directory");
    opt.cd = resolve(dir);
  }
  else if (a === "--model") opt.model = argv.shift();
  else if (a === "--tier") opt.tier = argv.shift();
  else if (a === "--effort") opt.effort = argv.shift();
  else if (a === "--timeout") opt.timeout = timeoutSeconds(argv.shift(), "--timeout");
  else if (a === "--label") opt.label = argv.shift();
  else if (a === "--mcp") opt.mcp = argv.shift() || "";
  else if (a === "--prompt-file") opt.promptFile = argv.shift();
  else die(`unknown option ${a}\n${USAGE}`);
}
opt.timeout = timeoutSeconds(opt.timeout, "config timeout");
opt.cd = resolve(opt.cd);
if (opt.promptFile) task = readFileSync(opt.promptFile === "-" ? 0 : opt.promptFile, "utf8");
if (!task.trim()) die("empty task");
const tier = cfg.tiers[worker]?.[opt.tier];
if (!tier) die(`unknown tier ${opt.tier} (light | standard | heavy)`);
const bin = resolveBin(worker, cfg);
if (!bin) die(`${worker} CLI not found — install it (skill agent-delegation:setup) or set ${worker.toUpperCase()}_BIN`);
const t0 = Date.now();
const deadline = performance.now() + opt.timeout * 1000;
const remaining = () => Math.max(0, Math.min(2 ** 31 - 1, Math.ceil(deadline - performance.now())));
const timeoutMessage = `timeout after ${opt.timeout}s`;
const agyShim = worker === "agy" && isAgyShim(bin);
let fromLevel = false, models = [];
try {
  if (!opt.model) ({ model: opt.model, fromLevel, models = [] } = tierModel(worker, tier, bin, deadline));
} catch (e) { die(e.message); }
if (!remaining()) die(`[delegate] ${timeoutMessage} during model discovery`);
if (!opt.model) die(tier.level
  ? `no agy model at level "${tier.level}" in \`agy models\` (${models.map((m) => m.name).join(", ") || "empty list"}) — set config "tiers.agy.${opt.tier}"`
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

const id = `${new Date(t0).toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${worker}-${randomUUID().replace(/-/g, "")}`;
mkdirSync(RUNS, { recursive: true });
const lastFile = resolve(RUNS, `${id}.last.txt`);

let args, input;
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
  input = prompt;
} else {
  args = ["--print-timeout", `${remaining()}ms`, "--mode", "accept-edits", "--model", opt.model];
  if (opt.effort) args.push("--effort", opt.effort);
  if (agyShim) {
    args.push("--input-format", "stream-json", "--output-format", "stream-json");
    input = JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
  } else args.push("-p", prompt);
}

// Codex's npm shim already carries the prompt on stdin.
const codexShim = worker === "codex" && /\.cmd$/i.test(bin);
const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
let cmd;
try {
  cmd = worker === "agy" ? agyCommand(bin, args) : codexShim
    ? { bin: q(bin), args: args.map(q), shell: true } : { bin, args, shell: false };
} catch (e) { die(e.message); }
if (!remaining()) die(`[delegate] ${timeoutMessage} before worker launch`);
const child = spawn(cmd.bin, cmd.args, { cwd: opt.cd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: cmd.shell });
let out = "", stdout = "", stderr = "", failed = false;
child.stdout.setEncoding("utf8");
child.stdout.on("data", (d) => { out += d; if (agyShim) stdout += d; });
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => { out += d; if (agyShim) stderr += d; });
child.on("error", (e) => { out += `\n[delegate] cannot start ${bin}: ${e.message}\n`; });
child.stdin.on("error", (e) => { failed = true; out += `\n[delegate] cannot write prompt: ${e.message}\n`; });
child.stdin.end(input);
const timer = setTimeout(() => { failed = true; out += `\n[delegate] ${timeoutMessage} — killed\n`; child.kill(); }, remaining());

child.on("close", async (code) => {
  clearTimeout(timer);
  if (failed && code === 0) code = 1;
  const clean = out.split(/\r?\n/).filter((l) => !/^\{"type":"message"/.test(l)).join("\n");
  const logPath = join(RUNS, `${id}.log`);
  writeFileSync(logPath, `# ${worker} ${opt.label}\n## prompt\n${prompt}\n## output\n${clean}\n`);
  let answer = clean.trim();
  if (worker === "codex" && existsSync(lastFile)) { answer = readFileSync(lastFile, "utf8").trim() || answer; rmSync(lastFile); }
  if (agyShim && code === 0) {
    let result;
    for (const line of stdout.split(/\r?\n/)) {
      try {
        const event = JSON.parse(line);
        if (event.event === "result") result = event.result;
      } catch { /* a non-JSON diagnostic */ }
    }
    if (result?.status !== "SUCCESS") code = 1;
    else if (result.response?.trim()) answer = [result.response.trim(), stderr.trim()].filter(Boolean).join("\n");
  }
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
    const payload = {
      name: `delegate:${worker}`, type: "agent", service: worker, sessionId: id,
      startMs: t0, endMs: Date.now(), input: task, output: answer, model: opt.model,
      usage: tokens ? { input: tokens } : undefined, level: code === 0 ? "DEFAULT" : "ERROR",
      tags: ["delegate", worker, `tier:${opt.tier}`, ...(opt.label ? [`label:${opt.label}`] : [])],
      metadata: { tier: opt.tier, effort: opt.effort || "-", secs, exit: code ?? -1, cwd: opt.cd, tokensTotal: tokens ?? -1 },
    };
    // Isolate tracing so even a sender that ignores abort can be stopped.
    const traceDeadline = Date.now() + 2000;
    const sender = new Worker(new URL("./trace-worker.mjs", import.meta.url), {
      workerData: { url: pathToFileURL(cfg.traceModule.replace(/^~(?=[\\/])/, HOME)).href, payload, traceDeadline },
    });
    sender.on("error", () => { /* tracing is optional */ });
    await new Promise((done) => {
      const timer = setTimeout(() => { void sender.terminate().catch(() => {}); done(); }, Math.max(0, traceDeadline - Date.now()));
      sender.once("exit", () => { clearTimeout(timer); done(); });
    });
  } catch { /* tracing is optional */ }
}

function timeoutSeconds(value, source) {
  const secs = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(secs) || secs <= 0 || secs * 1000 > 2 ** 31 - 1) {
    die(`${source} must be a positive number of seconds (maximum 2147483.647)`);
  }
  return secs;
}

function die(msg) { console.error(msg); process.exit(2); }
