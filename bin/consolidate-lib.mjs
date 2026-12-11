// Consolidation state: due check, last-run marker. No network, safe to import from the hook.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const dataDir = () => process.env.AGENT_MEMORY_HOME ?? join(homedir(), ".agent-memory");
const stateFile = () => join(dataDir(), "consolidate.json");

export const consState = () => { try { return JSON.parse(readFileSync(stateFile(), "utf8")); } catch { return {}; } };

export function consConfig(cfg) {
  const c = cfg.consolidate ?? {};
  return { enabled: c.enabled !== false, periodDays: Math.max(1, Number(c.periodDays) || 7) };
}

export function markRun(result = {}) {
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(stateFile(), JSON.stringify({ ...consState(), lastRun: new Date().toISOString(), lastResult: result }, null, 2) + "\n");
  } catch {}
}

// Missing state gets a baseline now, so a fresh install does not consolidate immediately.
export function isDue(cfg, now = Date.now()) {
  const o = consConfig(cfg);
  if (!o.enabled) return false;
  const st = consState();
  if (!st.lastRun) { markRun({ baseline: true }); return false; }
  const last = Date.parse(st.lastRun);
  return Number.isFinite(last) && now - last >= o.periodDays * 864e5;
}

export const stateExists = () => existsSync(stateFile());
