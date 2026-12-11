// Shared paths and config of the agent-delegation plugin.
// Data home: $AGENT_DELEGATION_HOME or ~/.agent-delegation  (config.json, bin/, runs/)
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const HOME = homedir();
export const DATA = process.env.AGENT_DELEGATION_HOME || join(HOME, ".agent-delegation");
export const RUNS = join(DATA, "runs");
export const CONFIG_FILE = join(DATA, "config.json");

// Model per capability tier. Codex's own default model has no reasoning, so a run never relies on it.
// A tier names either a "model" (exact name) or, for agy, a "level": the newest model in `agy models` whose name
// ends with "(<level>)" — agy has no version-free alias, so this survives a new model generation. "model" wins.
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
    light: { level: "Low", effort: "" },
    standard: { level: "High", effort: "" },
    heavy: { level: "XHigh", effort: "" }, // agy: the level is part of the model name; --effort is rejected
  },
};

export const DEFAULTS = {
  scratch: join(tmpdir(), "agent-delegate"), // working folder when --cd is not given
  timeout: 540, // seconds; fits one 10-minute Bash call
  codexMcp: null, // null = keep every configured Codex MCP server; array = keep only these (plus --mcp)
  traceModule: "", // optional ESM module exporting sendTrace(trace, { signal })
  bins: {}, // optional { codex: "<path>", agy: "<path>" }
  runsDirs: [], // extra run-log folders read by the stats script
  taskTypes: null, // optional [{ type, match }] (match = case-insensitive regex) — replaces the built-in rules
  excludeLabels: "^(ping|smoke|setup-smoke-test|test|[a-z]+-test|test-[a-z-]+)$", // trial runs left out of the stats (--all keeps them)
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

// agy model catalog (`agy models`: "<id>\t<name>" lines), cached one day in <data>/agy-models.json.
export const AGY_MODEL_CACHE = join(DATA, "agy-models.json");
function cachedAgyModels() {
  if (existsSync(AGY_MODEL_CACHE)) {
    try {
      const c = JSON.parse(readFileSync(AGY_MODEL_CACHE, "utf8"));
      if (Date.now() - c.at < 864e5 && c.models?.length) return c.models;
    } catch { /* rebuild */ }
  }
}

// Only fixed flags and simple model names/durations may go through a batch shim. Task text goes over stdin.
export const isAgyShim = (bin) => IS_WIN && /\.cmd$/i.test(bin);
export function agyCommand(bin, args) {
  if (!isAgyShim(bin)) return { bin, args, shell: false };
  if (/["%!\r\n]/.test(bin) || args.some((s) => !s || /[^a-z0-9_.: ()-]/i.test(s))) {
    throw new Error("unsupported agy .cmd path or argument — configure AGY_BIN to the native executable");
  }
  return { bin: `"${bin}"`, args: args.map((s) => `"${s}"`), shell: true };
}

export function agyModels(bin, { refresh = false, timeout = 60000 } = {}) {
  if (!refresh) {
    const cached = cachedAgyModels();
    if (cached) return cached;
  }
  if (timeout <= 0) return [];
  const cmd = agyCommand(bin, ["models"]);
  const r = spawnSync(cmd.bin, cmd.args, {
    encoding: "utf8", timeout: Math.min(60000, Math.ceil(timeout)), killSignal: "SIGKILL", windowsHide: true, shell: cmd.shell,
  });
  if (r.status !== 0) return [];
  const models = String(r.stdout || "").split(/\r?\n/).map((l) => l.split("\t")).filter((p) => p.length >= 2 && p[1].trim())
    .map(([id, name]) => ({ id: id.trim(), name: name.trim() }));
  if (models.length) { mkdirSync(DATA, { recursive: true }); writeFileSync(AGY_MODEL_CACHE, JSON.stringify({ at: Date.now(), models })); }
  return models;
}
export const forgetAgyModels = () => rmSync(AGY_MODEL_CACHE, { force: true });

// Newest model at a level: "(High)" matches "Gemini 4 Hydrogen (High)", not "(XHigh)"; newest = highest version number.
export function pickByLevel(models, level) {
  const suffix = `(${level})`.toLowerCase();
  const ver = (n) => (n.match(/\d+(?:\.\d+)*/)?.[0] || "0").split(".").map(Number);
  const newer = (a, b) => {
    const x = ver(a.name), y = ver(b.name);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (y[i] || 0) - (x[i] || 0); if (d) return d; }
    return 0;
  };
  return models.filter((m) => m.name.toLowerCase().endsWith(suffix)).sort(newer)[0]?.name || "";
}

// Model for one tier: the explicit model, else (agy) the newest model at the tier's level.
export function tierModel(worker, tier, bin, deadline = Infinity) {
  if (tier.model) return { model: tier.model, fromLevel: false };
  if (!tier.level || worker !== "agy" || !bin) return { model: "", fromLevel: false };
  const cached = cachedAgyModels() || [];
  const model = pickByLevel(cached, tier.level);
  if (model) return { model, fromLevel: true };
  const models = agyModels(bin, { refresh: true, timeout: deadline - performance.now() });
  return { model: pickByLevel(models, tier.level), fromLevel: true, models };
}

export function loadConfig() {
  let user = {};
  if (existsSync(CONFIG_FILE)) {
    try { user = JSON.parse(readFileSync(CONFIG_FILE, "utf8")); } catch (e) { throw new Error(`${CONFIG_FILE}: ${e.message}`); }
  }
  const tiers = structuredClone(DEFAULT_TIERS);
  for (const w of Object.keys(user.tiers || {})) for (const t of Object.keys(user.tiers[w] || {})) {
    tiers[w] ??= {};
    // a tier given with only "model" or only "level" replaces the other key
    const u = user.tiers[w][t], base = { ...(tiers[w][t] || {}) };
    if ("model" in u && !("level" in u)) delete base.level;
    if ("level" in u && !("model" in u)) delete base.model;
    tiers[w][t] = { ...base, ...u };
  }
  return { ...DEFAULTS, ...user, tiers };
}
