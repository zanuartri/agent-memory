#!/usr/bin/env node
// consolidate: merge notes that say the same thing into one rule; the originals move to the archive (restorable).
// usage: consolidate [--now] [--dry] [--scheduled]   --now ignores enabled/period (a manual run), --scheduled is what the hook spawns.
// Config: "consolidate": { "enabled": true, "periodDays": 7 }   (default weekly; disable with enabled:false)
import { writeFileSync, mkdirSync, rmSync, statSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, readKey } from "./config.mjs";
import { redact, listed, isLocal } from "./hook-lib.mjs";
import { listNotes, archiveNote, appendNote } from "./store.mjs";
import { consConfig, isDue, markRun, dataDir } from "./consolidate-lib.mjs";

const argv = process.argv.slice(2);
const dry = argv.includes("--dry"), now = argv.includes("--now");
const cfg = loadConfig();
const O = consConfig(cfg);
const log = (m) => { try { mkdirSync(dataDir(), { recursive: true }); appendFileSync(join(dataDir(), "hook.log"), `${new Date().toISOString()} consolidate: ${m}\n`); } catch {} };
const done = (o) => { console.log(JSON.stringify(o, null, 1)); };

async function main() {
  if (!now && !dry) {
    if (!O.enabled) return done({ skipped: "disabled" });
    if (!isDue(cfg)) return done({ skipped: "not due" });
  }
  if (listed(cfg.localOnly, cfg.roots[0], cfg.bot) && !isLocal(cfg.llm?.baseUrl)) return done({ skipped: "localOnly" });
  const L = cfg.llm ?? {};
  if (!L.baseUrl || !L.model) return done({ skipped: "no llm" });

  // one run at a time; a stale lock from a killed process is ignored
  const lock = join(dataDir(), "consolidate.lock");
  try {
    mkdirSync(dataDir(), { recursive: true });
    try { if (Date.now() - statSync(lock).mtimeMs > 600000) rmSync(lock, { force: true }); } catch {}
    try { writeFileSync(lock, "", { flag: "wx" }); } catch { return done({ skipped: "already running" }); }
    const notes = listNotes(cfg).slice(0, 150);
    if (notes.length < 4) return done({ skipped: "too few notes", notes: notes.length });
    const listedText = notes.map((n, i) => `${i + 1}. [${n.date}] [${n.type}]${n.repo && n.repo !== "-" ? ` [repo: ${n.repo}]` : ""} ${n.text}`).join("\n").slice(0, 14000);
    const SYS = `You consolidate memory notes. Merge only notes that state the same rule or fact in different words, or where a later note updates an earlier one; never merge notes that are merely related. Keep every exact name, command, path and number from the newest note, and drop the outdated value. Output ONLY a JSON array; each group has 2 or more note numbers: [{"of":[<note numbers>],"type":"rule|fact|preference|lesson|decision","text":"...","kw":["..."]}]. text: one imperative, self-contained sentence per merged rule, max 200 chars, English. kw: 3-6 search keywords mixing the owner's languages and English synonyms. Return [] when nothing should merge.`;
    const r = await fetch(`${L.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST", redirect: "error", headers: { ...(L.keyFile && { Authorization: `Bearer ${readKey(L.keyFile)}` }), "Content-Type": "application/json" },
      body: JSON.stringify({ model: L.model, temperature: 0, max_tokens: 1500, ...(L.effort ? { reasoning_effort: L.effort } : {}), ...(L.extraBody ?? {}), messages: [{ role: "system", content: SYS }, { role: "user", content: listedText }] }),
      signal: AbortSignal.timeout((L.timeoutSec ?? 120) * 1000),
    });
    if (!r.ok) { log(`llm HTTP ${r.status}`); markRun({ error: `HTTP ${r.status}`, notes: notes.length }); return done({ error: `llm HTTP ${r.status}` }); }
    let groups = [];
    try { groups = JSON.parse((((await r.json()).choices[0].message.content.match(/\[[\s\S]*\]/) ?? ["[]"])[0])); } catch { markRun({ error: "bad output", notes: notes.length }); return done({ error: "bad model output" }); }
    const used = new Set(), merged = [];
    for (const g of groups) {
      const of = [...new Set((g?.of ?? []).map(Number).filter((i) => Number.isInteger(i) && i >= 1 && i <= notes.length))];
      if (of.length < 2 || of.some((i) => used.has(i))) continue;
      const text = redact(String(g.text ?? "")).trim().slice(0, 300);
      if (!text) continue;
      of.forEach((i) => used.add(i));
      const repos = new Set(of.map((i) => notes[i - 1].repo).filter((x) => x && x !== "-"));
      merged.push({ notes: of.map((i) => notes[i - 1]), type: /^(rule|fact|preference|lesson|decision)$/.test(g.type) ? g.type : "fact", text, kw: (g.kw ?? []).map(String).slice(0, 6), repo: repos.size === 1 ? [...repos][0] : "" });
    }
    if (dry) return done({ dry, notes: notes.length, groups: merged.map((m) => ({ of: m.notes.map((n) => n.rel + ":" + n.index), text: m.text })) });
    if (!merged.length) { markRun({ merged: 0, notes: notes.length }); return done({ notes: notes.length, merged: 0 }); }
    let archived = 0;
    for (const m of merged) for (const n of m.notes) { if (archiveNote(cfg, n, "consolidated", m.text.slice(0, 80)).archived) archived++; }
    const today = new Date().toISOString().slice(0, 10);
    const lines = merged.map((m) => `- ${today} [${m.type}] ${m.text} (kw: ${m.kw.join(", ")}) · by: ${cfg.bot} | via: ${L.model} | repo: ${m.repo || "-"} | ref: consolidation | from: model`);
    appendNote(cfg, lines.join("\n"));
    markRun({ merged: merged.length, archived, notes: notes.length });
    log(`merged ${archived} notes into ${merged.length} rules`);
    return done({ notes: notes.length, merged: merged.length, archived, lines });
  } finally {
    try { rmSync(lock, { force: true }); } catch {}
  }
}
await main();
