// Shared paths and config of the agent-delegation plugin.
// Data home: $AGENT_DELEGATION_HOME or ~/.agent-delegation  (config.json, bin/, runs/)
import { readFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const HOME = homedir();
export const DATA = process.env.AGENT_DELEGATION_HOME || join(HOME, ".agent-delegation");
export const RUNS = join(DATA, "runs");
export const CONFIG_FILE = join(DATA, "config.json");

// Model per capability tier. Codex's own default model has no reasoning, so a run never relies on it.
//   light    lookup / read / short summary / reformat — the answer is easy to check
//   standard multi-source summary, long document, code edit with a precise spec, drafting
//   heavy    debugging, multi-file change, diff review, reasoning-heavy analysis, or a retry after a weak answer
// Override per machine in config.json "tiers" (catalogs: codex ~/.codex/models_cache.json, agy `agy models`).
export const DEFAULT_TIERS = {
  codex: {
    light: { model: "gpt-6-luna", effort: "low" },
    standard: { model: "gpt-6-luna", effort: "medium" },
    heavy: { model: "gpt-6-luna", effort: "high" },
  },
  agy: {
    light: { model: "Gemini 4 Hydrogen (Low)", effort: "" },
    standard: { model: "Gemini 4 Hydrogen (High)", effort: "" },
    heavy: { model: "Gemini 4 Hydrogen (XHigh)", effort: "" }, // agy: the level is part of the model name; --effort is rejected
  },
};

export const DEFAULTS = {
  scratch: join(tmpdir(), "agent-delegate"), // working folder when --cd is not given
  timeout: 540, // seconds; fits one 10-minute Bash call
  codexMcp: null, // null = keep every configured Codex MCP server; array = keep only these (plus --mcp)
  traceModule: "", // optional ESM module exporting sendTrace(trace) — e.g. a Langfuse sender
  bins: {}, // optional { codex: "<path>", agy: "<path>" }
  runsDirs: [], // extra run-log folders read by the stats script
  taskTypes: null, // optional [{ type, match }] (match = case-insensitive regex) — replaces the built-in rules
  excludeLabels: "^(ping|smoke|setup-smoke-test|[a-z]*-?test|test-[a-z-]+)$", // trial runs left out of the stats (--all keeps them)
  taskIdPattern: "", // optional regex with one capture group for task IDs (default: letters + digits, e.g. V-009, U00344)
};

// Where each CLI lands with its official installer, then PATH.
const IS_WIN = process.platform === "win32";
const LOCAL = process.env.LOCALAPPDATA || join(HOME, "AppData", "Local");
const KNOWN = {
  codex: IS_WIN
    ? [join(LOCAL, "Programs", "OpenAI", "Codex", "bin", "codex.exe"), join(HOME, ".codex", "packages", "standalone", "current", "bin", "codex.exe")]
    : [join(HOME, ".codex", "packages", "standalone", "current", "bin", "codex"), join(HOME, ".local", "bin", "codex"), "/opt/homebrew/bin/codex", "/usr/local/bin/codex"],
  agy: IS_WIN
    ? [join(LOCAL, "agy", "bin", "agy.exe")]
    : [join(HOME, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"],
};

export function resolveBin(worker, cfg = loadConfig()) {
  const env = process.env[`${worker.toUpperCase()}_BIN`];
  const explicit = env || cfg.bins?.[worker];
  if (explicit) return existsSync(explicit) ? explicit : "";
  for (const p of KNOWN[worker] || []) if (existsSync(p)) return p;
  const exts = IS_WIN ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH || "").split(IS_WIN ? ";" : ":").filter(Boolean)) {
    for (const ext of exts) { const p = join(dir, worker + ext); if (existsSync(p)) return p; }
  }
  return "";
}

export function loadConfig() {
  let user = {};
  if (existsSync(CONFIG_FILE)) {
    try { user = JSON.parse(readFileSync(CONFIG_FILE, "utf8")); } catch (e) { throw new Error(`${CONFIG_FILE}: ${e.message}`); }
  }
  const tiers = structuredClone(DEFAULT_TIERS);
  for (const w of Object.keys(user.tiers || {})) for (const t of Object.keys(user.tiers[w] || {})) {
    tiers[w] ??= {};
    tiers[w][t] = { ...(tiers[w][t] || {}), ...user.tiers[w][t] };
  }
  return { ...DEFAULTS, ...user, tiers };
}
