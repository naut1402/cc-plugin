#!/usr/bin/env node
// Check and configure the Codex / Antigravity workers on this machine. Idempotent; never handles credentials.
//
//   node setup.mjs doctor [--smoke] [--json]   state of each piece (✅ / ❌ + the fix); --smoke runs one tiny task per signed-in worker
//   node setup.mjs configure [--dry-run]       write the config this plugin needs (backup next to each changed file)
//   node setup.mjs install-commands            official install / sign-in commands for this OS (prints only)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME, DATA, CONFIG_FILE, DEFAULTS, loadConfig, resolveBin, agyModels, pickByLevel } from "./config.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === "win32";
const [cmd = "doctor", ...rest] = process.argv.slice(2);
const flag = (f) => rest.includes(f);
const CODEX_TOML = join(HOME, ".codex", "config.toml");
const CODEX_AGENTS = join(HOME, ".codex", "AGENTS.md");
const MARK_START = "<!-- agent-delegation:start -->";
const MARK_END = "<!-- agent-delegation:end -->";
const DELEGATED_TAG = "[Delegated task from Claude Code";
const AGENTS_BLOCK = `${MARK_START}
## Delegated runs
When a prompt starts with \`[Delegated task from Claude Code\`, Claude Code is orchestrating you (\`codex exec\` / \`agy -p\`).
Follow that preamble: do only the task, no greeting routines, no work log unless asked, report blockers instead of
working around them. Greeting routines run only when the user talks to you directly.
${MARK_END}`;

const run = (bin, args, opts = {}) => {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: opts.timeout || 30000, windowsHide: true, shell: /\.cmd$/i.test(bin), input: opts.input });
  const out = `${r.stdout || ""}${r.stderr || ""}`.split(/\r?\n/).filter((l) => !/^\{"type":"message"/.test(l)).join("\n").trim();
  return { code: r.status, out, error: r.error?.message };
};

if (cmd === "doctor") doctor();
else if (cmd === "configure") configure(flag("--dry-run"));
else if (cmd === "install-commands") installCommands();
else { console.error("usage: setup.mjs doctor [--smoke] [--json] | configure [--dry-run] | install-commands"); process.exit(2); }

function doctor() {
  const cfg = loadConfig();
  const checks = [];
  const add = (piece, ok, detail, fix = "") => checks.push({ piece, ok, detail, fix });

  const major = Number(process.versions.node.split(".")[0]);
  add("node", major >= 18, `v${process.versions.node}`, major >= 18 ? "" : "install Node.js 18 or newer");
  add("scripts", existsSync(join(DATA, "bin", "delegate.mjs")), join(DATA, "bin").replace(/\\/g, "/"), `node "${join(HERE, "sync-bin.mjs")}"`);

  const login = {};
  for (const w of ["codex", "agy"]) {
    const bin = resolveBin(w, cfg);
    if (!bin) { add(`${w} CLI`, false, "not found", "see `setup.mjs install-commands`"); login[w] = false; continue; }
    const v = run(bin, ["--version"]);
    add(`${w} CLI`, v.code === 0, `${(v.out.split(/\r?\n/)[0] || v.error || "").trim()} — ${bin.replace(/\\/g, "/")}`, v.code === 0 ? "" : "reinstall (install-commands)");
    const s = w === "codex" ? run(bin, ["login", "status"]) : run(bin, ["login", "--status"]);
    login[w] = s.code === 0 && !/not logged in|not signed in/i.test(s.out);
    add(`${w} login`, login[w], (s.out.split(/\r?\n/)[0] || s.error || "").slice(0, 80),
      w === "codex" ? "user signs in: `codex login` (browser) or `codex login --device-auth`" : "user signs in: `agy login` (browser)");
  }

  // tier models still in each catalog (a retired model makes every run of that tier fail at once)
  const agyBin = resolveBin("agy", cfg);
  if (agyBin && login.agy) {
    const names = agyModels(agyBin, { refresh: true }).map((m) => m.name);
    const rows = Object.entries(cfg.tiers.agy).map(([k, t]) => {
      const model = t.model || pickByLevel(names.map((name) => ({ name })), t.level || "");
      return { k, model, ok: !!model && names.includes(model), want: t.model || `level ${t.level}` };
    });
    const bad = rows.filter((r) => !r.ok);
    add("agy tier models", names.length > 0 && !bad.length,
      bad.length ? `not in \`agy models\`: ${bad.map((r) => `${r.k}: ${r.want}`).join(", ")}` : rows.map((r) => `${r.k} → ${r.model}`).join(", "),
      'set config.json "tiers.agy.<tier>" to a "level" or a model from `agy models`');
  }
  const cache = join(HOME, ".codex", "models_cache.json");
  if (existsSync(cache)) {
    const text = readFileSync(cache, "utf8");
    const missing = Object.entries(cfg.tiers.codex).filter(([, t]) => !text.includes(`"${t.model}"`)).map(([k, t]) => `${k}: ${t.model}`);
    add("codex tier models", !missing.length, missing.length ? `not in models_cache.json: ${missing.join(", ")}` : "all listed", 'set config.json "tiers.codex" to current model slugs');
  }

  const toml = existsSync(CODEX_TOML) ? readFileSync(CODEX_TOML, "utf8") : "";
  const net = /^\s*network_access\s*=\s*true\b/m.test(sandboxSection(toml)?.[1] || "");
  add("codex sandbox network", net, net ? "network_access = true" : "off — web search, MCP servers and connectors fail inside the sandbox", "setup.mjs configure");
  const agentsText = existsSync(CODEX_AGENTS) ? readFileSync(CODEX_AGENTS, "utf8") : "";
  const agents = agentsText.includes(MARK_START) || agentsText.includes(DELEGATED_TAG);
  add("codex AGENTS.md", agents, agents ? "delegated-run rule present" : "rule missing", "setup.mjs configure");
  add("config", true, existsSync(CONFIG_FILE) ? CONFIG_FILE.replace(/\\/g, "/") : "defaults (no config.json)");

  if (flag("--smoke")) {
    for (const w of ["codex", "agy"]) {
      if (!login[w]) { add(`${w} smoke test`, false, "skipped — not signed in"); continue; }
      const r = run(process.execPath, [join(HERE, "delegate.mjs"), w, "--tier", "light", "--label", "setup-smoke-test", "--timeout", "240", "--", "Reply with the single word OK in the ## KẾT QUẢ section. Do not use any tool."], { timeout: 260000 });
      const last = r.out.trim().split(/\r?\n/).at(-1) || "";
      add(`${w} smoke test`, r.code === 0 && /\bOK\b/.test(r.out), last.slice(0, 160), "read the run log named on that line");
    }
  }

  const ok = checks.every((c) => c.ok);
  process.exitCode = ok ? 0 : 1;
  if (flag("--json")) { console.log(JSON.stringify({ ok, checks }, null, 2)); return; }
  console.log("| | Piece | State | Fix |\n|---|---|---|---|");
  for (const c of checks) console.log(`| ${c.ok ? "✅" : "❌"} | ${c.piece} | ${c.detail.replace(/\|/g, "\\|")} | ${c.ok ? "" : c.fix} |`);
}

function configure(dry) {
  const actions = [];
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const write = (file, text, what) => {
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (before === text) { actions.push(`= ${what} (unchanged)`); return; }
    actions.push(`${dry ? "~" : "✓"} ${what}${before === null ? " (new file)" : ""}`);
    if (dry) return;
    mkdirSync(dirname(file), { recursive: true });
    if (before !== null) { const bak = `${file}.bak-agent-delegation-${stamp}`; if (!existsSync(bak)) copyFileSync(file, bak); }
    writeFileSync(file, text);
  };

  // 1. plugin config with the defaults spelled out (edit tiers / codexMcp / traceModule here later)
  if (!existsSync(CONFIG_FILE)) write(CONFIG_FILE, JSON.stringify({ scratch: DEFAULTS.scratch.replace(/\\/g, "/") }, null, 2) + "\n", `${CONFIG_FILE} — default scratch folder`);
  else actions.push(`= ${CONFIG_FILE} (kept)`);

  // 2. Codex sandbox needs network for web search, MCP servers and connectors
  let toml = existsSync(CODEX_TOML) ? readFileSync(CODEX_TOML, "utf8") : "";
  const sec = sandboxSection(toml);
  if (!sec) toml = `${toml.replace(/\s*$/, toml ? "\n\n" : "")}[sandbox_workspace_write]\nnetwork_access = true\n`;
  else if (/^\s*network_access\s*=/m.test(sec[1])) toml = toml.replace(sec[0], () => sec[0].replace(/^(\s*network_access\s*=\s*).*$/m, "$1true"));
  else toml = toml.replace(sec[0], () => sec[0].replace(/(\r?\n)|(?![\s\S])/, (_, newline) => `${newline || "\n"}network_access = true${newline || "\n"}`));
  write(CODEX_TOML, toml, `${CODEX_TOML} — [sandbox_workspace_write] network_access = true`);

  // 3. Codex global rules: recognise delegated runs
  let agents = existsSync(CODEX_AGENTS) ? readFileSync(CODEX_AGENTS, "utf8") : "";
  const re = new RegExp(`${MARK_START}[\\s\\S]*?${MARK_END}`);
  if (agents.includes(DELEGATED_TAG) && !re.test(agents)) {
    actions.push(`= ${CODEX_AGENTS} (has its own delegated-run rule — kept)`);
  } else {
    agents = re.test(agents) ? agents.replace(re, AGENTS_BLOCK) : `${agents.replace(/\s*$/, agents ? "\n\n" : "")}${AGENTS_BLOCK}\n`;
    write(CODEX_AGENTS, agents, `${CODEX_AGENTS} — "Delegated runs" rule`);
  }

  console.log(actions.join("\n"));
  if (dry) console.log("\n(dry run — nothing written)");
}

// [sandbox_workspace_write] table of config.toml: match[0] = whole table, match[1] = its body
function sandboxSection(toml) { return toml.match(/^\[sandbox_workspace_write\][^\n]*(?:\n|(?![\s\S]))([\s\S]*?)(?=^\[|(?![\s\S]))/m); }

function installCommands() {
  const lines = IS_WIN
    ? [
      "# Codex CLI (OpenAI, standalone — no Node needed; rerun to update)",
      'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
      "# Antigravity CLI (Google, installs to %LOCALAPPDATA%\\agy\\bin; update: agy update)",
      'powershell -ExecutionPolicy ByPass -c "irm https://antigravity.google/cli/install.ps1 | iex"',
    ]
    : [
      "# Codex CLI: follow https://developers.openai.com/codex (or: pnpm add -g @openai/codex)",
      "# Antigravity CLI: follow https://antigravity.google/docs/cli/install",
    ];
  lines.push(
    "# Sign in (the user completes it in the browser; Claude never handles the credentials)",
    "codex login            # or: codex login --device-auth  (prints a URL + code)",
    "agy login              # opens the browser; check: agy login --status",
    "# Check: codex login status",
  );
  console.log(lines.join("\n"));
}
