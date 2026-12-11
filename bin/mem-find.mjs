#!/usr/bin/env node
// mem-find: ranked search over every home's MEMORY.md and memory/**/*.md. No LLM, no service, no stored index.
// With `embed` in the config, results are merged with embedding similarity (see embed.mjs); any failure leaves plain BM25.
// Ranking: relevance gate (an unrelated task gets nothing), repo being worked on first, newer notes win ties.
// internal flags: --cwd dir (for deny/localOnly and the repo name), --query-stdin (embedding query), --no-embed, --index (embed missing chunks)
// usage: mem-find "<2-4 keywords>" [-n 5] [repo:x] [by:x] [from:owner] [type:rule]
// A "home" is a folder with MEMORY.md and/or memory/. Each root in MEM_ROOTS is either a home or a folder of homes.
// ponytail: rebuilds an in-memory index per call (fine up to ~50k chunks, ~2 s). Persist the index if it ever gets slow.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "./config.mjs";
import { redact, listed, isLocal, repoName } from "./hook-lib.mjs";
import { rank, indexAll } from "./embed.mjs";
import { parseNote, ARCHIVE_NAME } from "./store.mjs";

const cfg = loadConfig(), { roots } = cfg;
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 && !!args.splice(i, 1); };
const indexing = flag("--index"), queryStdin = flag("--query-stdin"), noEmbed = flag("--no-embed");
const ci = args.indexOf("--cwd");
const cwd = ci >= 0 ? args.splice(ci, 2)[1] : process.cwd();
// no embedding call where deny forbids it, or localOnly forbids a non-local endpoint
const blocked = (dir, bot) => listed(cfg.deny, dir, bot) || (!isLocal(cfg.embed.baseUrl) && listed(cfg.localOnly, dir, bot));
const E = !noEmbed && cfg.embed?.baseUrl && cfg.embed.model && !blocked(cwd, cfg.bot) ? cfg.embed : null;
const ni = args.indexOf("-n");
const limit = ni >= 0 ? Number(args.splice(ni, 2)[1]) || 5 : 5;
const FILTER = /^(repo|by|from|via|type):(.+)$/;
const filters = args.filter((a) => FILTER.test(a)).map((a) => { const [, k, v] = a.match(FILTER); return k === "type" ? `[${v}]` : `${k}: ${v}`; });
const text = args.filter((a) => !FILTER.test(a)).join(" ");
const query = E && !indexing ? redact(queryStdin ? readFileSync(0, "utf8") : text).trim().slice(0, 4000) : "";
const words = (text.match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).map((w) => `"${w}"*`);
if (!words.length && !query && !indexing) { console.error('usage: mem-find "<keywords>" [-n 5] [repo:x] [by:x] [from:owner] [type:rule]'); process.exit(2); }

const files = [];
const walk = (d, h) => { for (const e of readdirSync(d)) { if (e === "node_modules" || e === ".git") continue; const p = join(d, e); statSync(p).isDirectory() ? walk(p, h) : e.endsWith(".md") && e !== ARCHIVE_NAME && !e.includes(".bak") && files.push([p, h]); } };
const addHome = (h) => { if (existsSync(join(h, "MEMORY.md"))) files.push([join(h, "MEMORY.md"), h]); if (existsSync(join(h, "memory"))) walk(join(h, "memory"), h); };
for (const r of roots) {
  if (!existsSync(r)) continue;
  if (existsSync(join(r, "MEMORY.md")) || existsSync(join(r, "memory"))) addHome(r);
  else for (const c of readdirSync(r)) if (statSync(join(r, c)).isDirectory()) addHome(join(r, c));
}

const db = new DatabaseSync(":memory:");
db.exec("create virtual table m using fts5(text, file unindexed, line unindexed, tokenize='unicode61 remove_diacritics 2')");
const ins = db.prepare("insert into m values (?,?,?)");
const chunks = []; // { file, line, text, safe }; safe = redacted text that may be sent to the embedding endpoint
// blank out multi-line private blocks over the whole file (they can span chunks), keeping line numbers
const mask = (s) => s.replace(/<private>[\s\S]*?(?:<\/private>|$)|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, (m) => m.replace(/[^\r\n]/g, ""));
for (const [f, home] of files) {
  const rel = roots.map((r) => relative(r, f)).sort((a, b) => a.length - b.length)[0].replaceAll("\\", "/");
  const content = readFileSync(f, "utf8");
  const safe = (E || indexing) && cfg.embed && !blocked(dirname(f), basename(home)) ? mask(content).split(/\r?\n/) : null;
  let buf = [], start = 1, end = 1;
  const flush = () => {
    if (!buf.length) return;
    const body = safe?.slice(start - 1, end).map((l) => l.trim()).filter(Boolean).join(" ");
    const c = { file: rel, line: start, text: buf.join(" "), safe: body ? redact(`${rel} ${body}`).slice(0, 2000) : "" };
    chunks.push(c); ins.run(c.text, rel, start); buf = [];
  };
  content.split(/\r?\n/).forEach((l, i) => {
    if (!l.trim()) return flush();
    if (l.startsWith("- ") && buf.length) flush();
    if (!buf.length) start = i + 1;
    end = i + 1;
    buf.push(l.trim());
  });
  flush();
}
const sendable = chunks.filter((c) => c.safe); // all of them, whatever the filters: the cache drops what is not in this list
const indexArgs = ["--no-warnings", fileURLToPath(import.meta.url), "--index", "--cwd", cwd];
if (indexing) { if (E) await indexAll(E, sendable.map((c) => c.safe)); process.exit(0); }

const where = ["m match ?", ...filters.map(() => "text like ?")].join(" and ");
// more candidates than we return: ranking needs room to drop weak hits and reorder by repo/time
const W = words.length ? db.prepare(`select file, line, text from m where ${where} order by bm25(m) limit ?`).all(words.join(" OR "), ...filters.map((f) => `%${f}%`), Math.max(limit * 8, 24)) : [];
const terms = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? []))];
const matched = (t) => terms.filter((w) => t.toLowerCase().includes(w)).length;
// a hit must share 40% of the query terms (2 of 5, 1 of 2): one accidental word in a long unrelated task is not relevance
const gate = (t) => { if (!terms.length) return false; const n = matched(t); return n >= 1 && n / terms.length >= 0.4; };
const curRepo = repoName(cwd);
const scored = new Map();
const addHit = (c, rel) => { const k = `${c.file}:${c.line}`; const prev = scored.get(k); if (!prev || rel > prev.rel) scored.set(k, { c, rel }); };
for (const r of W) if (gate(r.text)) addHit(r, matched(r.text) / Math.max(1, terms.length));
if (query) {
  const near = (await rank(E, query, sendable.map((c) => c.safe), indexArgs)).filter((h) => h.score >= (E.recallAbove ?? 0.35));
  for (const { i, score } of near) addHit(sendable[i], score);
}
const noteOf = (t) => parseNote(t);
const ranked = [...scored.values()].map(({ c, rel }) => {
  const n = noteOf(c.text);
  const day = n?.date ? Date.parse(n.date) : NaN;
  const age = Number.isFinite(day) ? Math.max(0, (Date.now() - day) / 864e5) : 0;
  const fresh = 1 + 0.5 * Math.exp(-age / 90); // newer notes win ties, gentle beyond ~3 months
  const repo = n?.repo && n.repo !== "-" ? n.repo.toLowerCase() : "";
  return { ...c, date: n?.date ?? "", repoHit: !!repo && repo === curRepo.toLowerCase(), score: rel * fresh * (repo && repo === curRepo.toLowerCase() ? 2.5 : 1) };
}).sort((a, b) => b.score - a.score || String(b.date).localeCompare(String(a.date)));
const rows = ranked.slice(0, limit).map(({ file, line, text }) => ({ file, line, text }));
for (const r of rows) console.log(`${r.file}:${r.line}  ${r.text.length > 400 ? r.text.slice(0, 400) + "…" : r.text}`);
if (!rows.length) console.log("no match");
