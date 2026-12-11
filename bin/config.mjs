// Shared config: env > ~/.config/agent-memory/config.json > defaults. Never prints keys.
// ./agent-memory.config.json comes with whatever repo is open (untrusted): it can only ADD deny and localOnly entries.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const expand = (p) => (p?.startsWith("~") ? join(homedir(), p.slice(1)) : p);

export function loadConfig() {
  const read = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {});
  const cfg = read(join(homedir(), ".config", "agent-memory", "config.json"));
  const found = [cfg, read(join(process.cwd(), "agent-memory.config.json"))];
  // deny/localOnly are unions: a project-local config can add entries, never drop the global ones
  const union = (k) => ({ paths: found.flatMap((x) => x[k]?.paths ?? []), bots: found.flatMap((x) => x[k]?.bots ?? []) });
  const roots = (process.env.MEM_ROOTS ? process.env.MEM_ROOTS.split(",") : cfg.roots ?? ["~/.agent-memory"]).map(expand);
  return { roots, llm: cfg.llm ?? {}, embed: cfg.embed, gates: cfg.gates ?? [], inbox: cfg.inbox ?? "memory/inbox.md", bot: process.env.AGENT_MEMORY_BOT ?? cfg.bot ?? "main", hook: cfg.hook ?? {}, deny: union("deny"), localOnly: union("localOnly"), consolidate: cfg.consolidate ?? {}, balances: cfg.balances ?? {} };
}

export const readKey = (keyFile) => { try { return readFileSync(expand(keyFile), "utf8").trim(); } catch { return ""; } };
