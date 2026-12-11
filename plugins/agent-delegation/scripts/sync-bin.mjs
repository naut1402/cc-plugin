#!/usr/bin/env node
// SessionStart hook (and setup step 1): keep <data>/bin in step with the plugin's scripts, so the worker agents call a
// stable path (`node ~/.agent-delegation/bin/delegate.mjs`) while the plugin folder changes on every update. Silent.
import { readdirSync, readFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA } from "./config.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(DATA, "bin");
try {
  if (resolve(HERE) !== resolve(BIN)) {
    mkdirSync(BIN, { recursive: true });
    for (const f of readdirSync(HERE).filter((n) => n.endsWith(".mjs"))) {
      const src = join(HERE, f), dst = join(BIN, f);
      if (!existsSync(dst) || readFileSync(src, "utf8") !== readFileSync(dst, "utf8")) copyFileSync(src, dst);
    }
  }
  if (process.argv.includes("--verbose")) console.log(`bin: ${BIN}`);
} catch (e) {
  console.error(`agent-delegation: cannot sync scripts: ${e.message}`);
  process.exitCode = 1;
}
