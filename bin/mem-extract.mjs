#!/usr/bin/env node
// mem-extract: turn a finished task/session summary into 0-3 durable memory lines.
// optional gate(s) -> any OpenAI-compatible chat model (cloud or local) -> secret scan -> dedupe -> append to <home>/memory/inbox.md
// usage: mem-extract [--bot name] [--repo name] [--ref "item #n"] [--from model|owner] [--src label] [--cwd dir] [--dry] < summary.txt   (or --file summary.txt)
// Every line ends with: by: <bot> | via: <model> | repo: <repo or -> | ref: <ref> | from: owner or model
// ponytail: staging file only; promoting inbox lines into MEMORY.md is a separate (weekly) step.
// Dedupe: token overlap, plus embedding similarity (cross-language, reworded) when `embed` is configured; token overlap alone if that fails.
import { readFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, readKey } from "./config.mjs";
import { redact, listed, isLocal, repoName } from "./hook-lib.mjs";
import { vectors, log } from "./embed.mjs";
import { listNotes, archiveNote } from "./store.mjs";
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const cfg = loadConfig();
const cwd = opt("--cwd", process.cwd());
const bot = opt("--bot", cfg.bot), src = opt("--src", "session"), repo = opt("--repo", "") || repoName(cwd), ref = opt("--ref", ""), from = opt("--from", "model"), dry = argv.includes("--dry");
// 1. redact before anything leaves the machine (before the size cut, so a cut cannot split a secret)
const clean = redact(opt("--file") ? readFileSync(opt("--file"), "utf8") : readFileSync(0, "utf8")).slice(0, 12000).trim();
if (!clean) { console.error("mem-extract: empty input"); process.exit(2); }
const localOnly = listed(cfg.localOnly, cwd, bot);
if (localOnly && !isLocal(cfg.llm.baseUrl)) { console.log(JSON.stringify({ skipped: "localOnly" })); process.exit(0); }
// notes the read hook already showed to this session: the extractor must not write them back, even reworded
const recalledFile = opt("--recalled");
const noteText = (l) => redact(l.replace(/^\S+:\d+\s+-\s+/, "").replace(/^\d{4}-\d{2}-\d{2} \[\w+\] /, "").replace(/ \(kw: .*$/, "").replace(/ · .*$/, "").trim());
const known = recalledFile && existsSync(recalledFile) ? readFileSync(recalledFile, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("Catatan memori yang relevan")).map(noteText).filter(Boolean).slice(0, 20) : [];
const knownBlock = known.length ? `\n\nThese notes were already shown to this session; do not output them again, even reworded, extended or split:\n${known.map((l) => `- ${l}`).join("\n")}`.slice(0, 4000) : "";

// 2. optional cheap gates (decision-model endpoints, tried in order). No gate configured => the extractor decides ("[]" is a valid answer).
const Q = "Does this text contain a lasting rule, owner preference, decision, lesson or environment fact that will still matter in a month? Task progress, results, status reports and one-off task instructions do not count.";
for (const g of cfg.gates.filter((g) => !localOnly || isLocal(g.url))) {
  try {
    const r = await fetch(g.url, { method: "POST", headers: { Authorization: `Bearer ${readKey(g.keyFile)}`, "Content-Type": "application/json" },
      redirect: localOnly ? "error" : "follow", body: JSON.stringify({ model: g.model, state: clean.slice(0, 2000), questions: { q: { type: "noul", instructions: Q } } }), signal: AbortSignal.timeout(20000) });
    if (!r.ok) continue;
    const p = (await r.json()).answers?.q?.noul;
    if (typeof p === "number") { if (p < (g.skipBelow ?? 0.3)) { console.log(JSON.stringify({ skipped: "gate", p })); process.exit(0); } break; }
  } catch {}
}

// 3. extract with any OpenAI-compatible model. Stable prefix first (prompt caching), variable text last.
const SYS = `You extract durable memory lines from a work summary for future AI sessions (cheap models, low effort).
Output ONLY a JSON array of 0-3 objects: {"type":"rule|fact|preference|lesson|decision","text":"...","kw":["..."]}.
Rules: write imperative, self-contained text ("Do X, not Y because Z"), max 200 chars, no pronouns like 'it/this'. Include exact names, commands, paths. kw = 3-6 search keywords mixing the owner's languages and English synonyms. Write text in English, whatever language the input is in. Keep only what will still be true and useful in a month, in a different task: owner rules and preferences, decisions, lessons, stable environment facts. Skip anything transient: task or run status, progress, what was built or merely done, test/QA/benchmark results, quotas, versions of a deliverable, PR numbers, SHAs, ids, where screenshots or reports or renders were saved, the scope or styling of one single task, and harness/orchestrator boilerplate (worker preambles, how to report). Most summaries hold nothing durable. Never include secrets. If nothing durable, output [].`;
const L = cfg.llm;
if (!L.baseUrl || !L.model) { console.error("mem-extract: set llm.baseUrl and llm.model in ~/.config/agent-memory/config.json (see config.examples/)"); process.exit(2); }
const key = L.keyFile ? readKey(L.keyFile) : "";
let body;
try {
  const r = await fetch(`${L.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST", redirect: localOnly ? "error" : "follow", headers: { ...(key && { Authorization: `Bearer ${key}` }), "Content-Type": "application/json" },
    body: JSON.stringify({ model: L.model, temperature: 0, max_tokens: 400, ...(L.effort ? { reasoning_effort: L.effort } : {}), ...(L.extraBody ?? {}), messages: [{ role: "system", content: SYS }, { role: "user", content: clean + knownBlock }] }),
    signal: AbortSignal.timeout((L.timeoutSec ?? 120) * 1000),
  });
  if (!r.ok) { console.error(`mem-extract: llm HTTP ${r.status}`); process.exit(1); }
  body = await r.json();
} catch (e) { console.error(`mem-extract: llm ${e.message}`); process.exit(1); }
let items = [];
try { items = JSON.parse(body.choices[0].message.content.match(/\[[\s\S]*\]/)[0]); } catch {}

// Cheap classifier: how does each new note relate to the closest existing notes?
async function classify(items, cands) {
  const sys = `You compare new memory notes with existing ones. Output ONLY a JSON array with one object per new note, in order: {"i":<new note number>,"verdict":"duplicate"|"supersedes"|"different","of":<existing note number or null>}.
"duplicate": the new note says the same thing, even in another language or reworded.
"supersedes": the new note reverses, corrects or updates the old fact or rule (for example "do X" becomes "never X", or a path, model, version or setting changed).
"different": both can be true at the same time.
"of": the single most related existing note.`;
  const user = `New notes:\n${items.map((it, i) => `${i + 1}. ${it.text}`).join("\n")}\n\nExisting notes:\n${cands.map((n, i) => `${i + 1}. ${n.text}`).join("\n")}`;
  const r = await fetch(`${L.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST", redirect: localOnly ? "error" : "follow", headers: { ...(key && { Authorization: `Bearer ${key}` }), "Content-Type": "application/json" },
    body: JSON.stringify({ model: L.model, temperature: 0, max_tokens: 500, ...(L.effort ? { reasoning_effort: L.effort } : {}), ...(L.extraBody ?? {}), messages: [{ role: "system", content: sys }, { role: "user", content: user }] }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const arr = JSON.parse(((await r.json()).choices[0].message.content.match(/\[[\s\S]*\]/) ?? ["[]"])[0]);
  const out = new Map();
  arr.forEach((o, idx) => {
    const i = Number(o?.i ?? idx + 1) - 1, of = Number(o?.of) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= items.length) return;
    if (!["duplicate", "supersedes", "different"].includes(o?.verdict)) return;
    if (o.verdict !== "different" && (!Number.isInteger(of) || of < 0 || of >= cands.length)) return;
    out.set(i, { verdict: o.verdict, of });
  });
  return out;
}

// 4. dedupe against existing memory, the inbox and earlier items in this batch, then append to the inbox.
// Wording may differ (token overlap), but details (paths, numbers, commands, ids) must match exactly.
const here = dirname(fileURLToPath(import.meta.url));
const norm = (s) => (s.toLowerCase().match(/[\p{L}\p{N}_./-]+/gu) ?? []).map((t) => t.replace(/^[._/-]+|[._/-]+$/g, "")).filter(Boolean);
const tok = (s) => new Set(norm(s).filter((t) => t.length >= 3));
const detail = (s) => norm(s).filter((t) => /[\p{N}_./-]/u.test(t)).sort().join(" ");
const bare = (l) => l.replace(/^- (\S+ \[\w+\] )?/, "").replace(/ \(kw: .*$/, ""); // drop date, type and metadata from inbox lines
items = items.filter((it) => it?.text && (it.text = redact(it.text).trim()) && it.text !== "[REDACTED]");
const texts = items.map((i) => i.text);
const found = items.length ? spawnSync(process.execPath, ["--no-warnings", join(here, "mem-find.mjs"), texts.join(" ").slice(0, 300), "-n", "8", "--cwd", cwd, "--query-stdin"], { input: texts.join("\n"), encoding: "utf8" }).stdout : "";
const existing = found.split("\n").map((l) => l.replace(/^\S+:\d+\s+/, "")).filter((l) => l && l !== "no match");
const inboxFile = join(cfg.roots[0], cfg.inbox);
const inboxSeen = (existsSync(inboxFile) ? readFileSync(inboxFile, "utf8").split("\n") : []).map(bare).filter(Boolean);
const seen = [...existing, ...inboxSeen, ...known];
// ponytail: embed only recent inbox + search hits; the full inbox is 1500+ lines (~25 batches / 53 s) and blew the 30 s budget
const vseen = [...existing, ...inboxSeen.slice(-150), ...known];
const vecIdx = new Map(vseen.map((t, i) => [t, i]));
const same = (a, b) => { const x = tok(a), y = tok(b); return detail(a) === detail(b) && [...x].filter((t) => y.has(t)).length / Math.min(x.size, y.size || 1) > 0.7; };
// meaning match: close vectors AND no path/number/command that the older note lacks (api2 is not api)
const E = cfg.embed?.baseUrl && cfg.embed.model && (!localOnly || isLocal(cfg.embed.baseUrl)) ? cfg.embed : null;
const old = vseen.length;
const V = E && items.length && old + items.length > 1 ? await vectors(E, [...vseen, ...texts].map((t) => redact(t).slice(0, 2000))) : null;
const hard = (s) => norm(s).filter((t) => /[\p{N}_./]/u.test(t));
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
// ponytail: one fixed bge-m3 threshold (embed.dedupeAbove to tune); a reworded reversal of an old rule is skipped too, hence the log line
const means = (a, i, b, j) => V?.[i] && V[j] && dot(V[i], V[j]) >= (E.dedupeAbove ?? 0.8) && hard(a).every((t) => hard(b).includes(t));
// the model decides duplicate / supersedes / different for the notes search found; without it the old token+embedding check runs
let verdicts = null;
const allNotes = listNotes(cfg);
const byPos = new Map(allNotes.map((n) => [`${n.rel}:${n.index}`, n]));
const candNotes = found.split("\n").map((l) => { const m = l.match(/^(.*?):(\d+)\s{2}/); return m && byPos.get(`${m[1]}:${m[2]}`); }).filter(Boolean).slice(0, 6);
if (items.length && candNotes.length) {
  try { verdicts = await classify(items, candNotes); }
  catch (e) { log(`classify: ${e.message}`); }
}
const kept = seen.map((l) => [l, vecIdx.get(l)]);
const out = [];
const archived = new Set();
for (const [i, it] of items.entries()) {
  const v = verdicts?.get(i), hit = v ? candNotes[v.of] : null;
  if (v && hit && v.verdict === "duplicate") { if (!dry) log(`skipped duplicate (model): "${it.text}" ~ "${hit.text.slice(0, 200)}"`); continue; }
  if (v && hit && v.verdict === "supersedes") {
    if (!dry && !archived.has(hit.raw)) { const a = archiveNote(cfg, hit, "superseded", it.text.slice(0, 80)); if (a.archived) archived.add(hit.raw); }
    if (!dry) log(`superseded: "${hit.text.slice(0, 200)}" -> "${it.text.slice(0, 200)}"`);
    kept.push([it.text, old + i]);
    out.push(redact(`- ${new Date().toISOString().slice(0, 10)} [${it.type}] ${it.text.trim()} (kw: ${(it.kw ?? []).join(", ")}) · by: ${bot} | via: ${L.model} | repo: ${repo || "-"} | ref: ${ref || src} | from: ${from}`));
    continue;
  }
  if (!v || !hit) {
    const dup = kept.find(([l, j]) => same(it.text, l) || (V && means(it.text, old + i, l, j)));
    if (dup) { if (!dry) log(`skipped duplicate: "${it.text}" ~ "${dup[0].slice(0, 200)}"`); continue; }
  }
  kept.push([it.text, old + i]);
  out.push(redact(`- ${new Date().toISOString().slice(0, 10)} [${it.type}] ${it.text.trim()} (kw: ${(it.kw ?? []).join(", ")}) · by: ${bot} | via: ${L.model} | repo: ${repo || "-"} | ref: ${ref || src} | from: ${from}`));
}
const home = cfg.roots[0];
const file = join(home, cfg.inbox);
if (out.length && !dry) { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, out.join("\n") + "\n"); }
console.log(JSON.stringify({ added: out.length, dry, file, usage: body.usage, lines: out }, null, 1));
