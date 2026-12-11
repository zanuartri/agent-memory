#!/usr/bin/env node
// dashboard: a loopback-only local page for notes, archive/restore, balances, settings and consolidation.
// usage: agent-memory dashboard [--port 20130] [--no-open]
// Security: binds 127.0.0.1, rejects a foreign Host or Origin, POSTs must be JSON. Keys are never sent to the page.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig, readKey } from "./config.mjs";
import { redact, keywords, repoName } from "./hook-lib.mjs";
import { listNotes, listArchive, restoreNote, archiveNote, appendNote } from "./store.mjs";
import { consConfig, consState } from "./consolidate-lib.mjs";
const configFile = () => join(homedir(), ".config", "agent-memory", "config.json");
const here = dirname(fileURLToPath(import.meta.url));
const dataDir = () => process.env.AGENT_MEMORY_HOME ?? join(homedir(), ".agent-memory");
const json = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(b) }); res.end(b); };
const readCfg = () => loadConfig();
const rawCfg = () => { try { return JSON.parse(readFileSync(configFile(), "utf8")); } catch { return {}; } };
const today = () => new Date().toISOString().slice(0, 10);
const text = (s) => String(s ?? "");
const validUrl = (u) => { try { const x = new URL(u); return x.protocol === "http:" || x.protocol === "https:"; } catch { return false; } };

// ---- settings (keys stay on disk) ----
function settingsOf(cfg) {
  const g = cfg.gates[0] ?? {};
  return {
    writer: { baseUrl: text(cfg.llm.baseUrl), keyFile: text(cfg.llm.keyFile), model: text(cfg.llm.model), effort: text(cfg.llm.effort) },
    gate: { url: text(g.url), keyFile: text(g.keyFile), model: text(g.model), effort: text(g.effort) },
    embed: { baseUrl: text(cfg.embed?.baseUrl), keyFile: text(cfg.embed?.keyFile), model: text(cfg.embed?.model), effort: text(cfg.embed?.effort) },
    consolidate: { ...consConfig(cfg), lastRun: consState().lastRun ?? "", lastResult: consState().lastResult ?? {} },
    balances: { enabled: cfg.balances.enabled !== false, fetchMinutes: Math.max(1, Number(cfg.balances.fetchMinutes) || 15), providers: (cfg.balances.providers ?? []).map((p) => ({ name: text(p.name), url: text(p.url), keyFile: text(p.keyFile), path: text(p.path), lowBelow: p.lowBelow ?? "", unit: text(p.unit) })) },
  };
}

function saveSettings(body) {
  const cur = rawCfg();
  const w = body.writer ?? {};
  cur.llm = { ...(cur.llm ?? {}) };
  for (const k of ["baseUrl", "keyFile", "model", "effort"]) {
    const v = text(w[k]).trim();
    if (v) cur.llm[k] = v; else delete cur.llm[k];
  }
  const g = body.gate ?? {};
  const gate = { url: text(g.url).trim(), keyFile: text(g.keyFile).trim(), model: text(g.model).trim() };
  if (text(g.effort).trim()) gate.effort = text(g.effort).trim();
  if (gate.url && gate.model) cur.gates = [gate, ...(cur.gates ?? []).slice(1)];
  else if (cur.gates?.length) cur.gates = cur.gates.slice(1);
  const e = body.embed ?? {};
  const embed = { baseUrl: text(e.baseUrl).trim(), model: text(e.model).trim() };
  if (text(e.keyFile).trim()) embed.keyFile = text(e.keyFile).trim();
  if (text(e.effort).trim()) embed.effort = text(e.effort).trim();
  if (embed.baseUrl && embed.model) cur.embed = { ...(cur.embed ?? {}), ...embed };
  else delete cur.embed;
  if (body.consolidate) cur.consolidate = { enabled: body.consolidate.enabled !== false, periodDays: Math.max(1, Number(body.consolidate.periodDays) || 7) };
  if (body.balances) {
    cur.balances = {
      enabled: body.balances.enabled !== false,
      fetchMinutes: Math.max(1, Number(body.balances.fetchMinutes) || 15),
      providers: (body.balances.providers ?? []).map((p) => {
        const o = { name: text(p.name).trim(), url: text(p.url).trim(), keyFile: text(p.keyFile).trim() };
        if (text(p.path).trim()) o.path = text(p.path).trim();
        if (p.lowBelow !== "" && p.lowBelow != null && Number.isFinite(Number(p.lowBelow))) o.lowBelow = Number(p.lowBelow);
        if (text(p.unit).trim()) o.unit = text(p.unit).trim();
        return o;
      }).filter((p) => p.name && validUrl(p.url)),
    };
  }
  for (const [label, u] of [["writer", cur.llm?.baseUrl], ["gate", cur.gates?.[0]?.url], ["embed", cur.embed?.baseUrl]]) if (u && !validUrl(u)) throw new Error(`${label}: base URL must be http(s)`);
  mkdirSync(dirname(configFile()), { recursive: true });
  if (existsSync(configFile())) copyFileSync(configFile(), `${configFile()}.bak-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`);
  writeFileSync(configFile(), JSON.stringify(cur, null, 2) + "\n");
  return settingsOf(readCfg());
}

// ---- notes ----
function notesState(cfg) {
  const notes = listNotes(cfg).map((n) => ({ rel: n.rel, index: n.index, date: n.date, type: n.type, text: n.text, repo: n.repo, from: n.from, by: n.by }));
  const archived = listArchive(cfg).map((a) => ({ file: a.file, rel: a.rel, index: a.index, archivedAt: a.archivedAt, reason: a.reason, target: a.target, original: a.original }));
  const errors = (() => { try { return readFileSync(join(dataDir(), "hook.log"), "utf8").split(/\r?\n/).filter(Boolean).slice(-20).reverse(); } catch { return []; } })();
  return { notes, archived, errors, repo: repoName(process.cwd()) };
}

function addNote(body) {
  const t = redact(text(body.text)).trim().slice(0, 500);
  if (!t) throw new Error("note text is empty");
  const type = /^(rule|fact|preference|lesson|decision)$/.test(body.type) ? body.type : "fact";
  const kw = keywords(t, 6);
  const line = `- ${today()} [${type}] ${t} (kw: ${kw.join(", ")}) · by: ${loadConfig().bot} | via: dashboard | repo: - | ref: dashboard | from: owner`;
  appendNote(readCfg(), line);
  return line;
}

// ---- balances (generic, cached) ----
const cacheFile = () => join(dataDir(), "balances-cache.json");
const readCache = () => { try { return JSON.parse(readFileSync(cacheFile(), "utf8")); } catch { return {}; } };
function findNumber(o, path) {
  if (path) return path.split(".").reduce((x, k) => (x == null ? x : x[k]), o);
  let found;
  const walk = (v) => {
    if (found !== undefined) return;
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (/balance|credit|remaining|total/i.test(k) && typeof x === "number") { found = x; return; } walk(x); }
  };
  walk(o);
  return found;
}
async function fetchBalance(p) {
  try {
    if (!validUrl(p.url)) throw new Error("bad URL");
    const key = p.keyFile ? readKey(p.keyFile) : "";
    if (p.keyFile && !key) throw new Error("key file unreadable");
    const r = await fetch(p.url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const n = Number(findNumber(await r.json(), p.path));
    if (!Number.isFinite(n)) throw new Error("no number in response");
    return { name: p.name, value: n, unit: p.unit ?? "", low: p.lowBelow != null && n < Number(p.lowBelow), at: new Date().toISOString() };
  } catch (e) { return { name: p.name, error: e.message, at: new Date().toISOString() }; }
}
async function balancesState(refresh = false) {
  const cfg = readCfg(), B = cfg.balances ?? {};
  const providers = (B.providers ?? []).filter((p) => p.name && p.url);
  if (B.enabled === false || !providers.length) return { enabled: false, fetchedAt: "", providers: [] };
  const cache = readCache(), periodMs = Math.max(1, Number(B.fetchMinutes) || 15) * 60000;
  if (!refresh && cache.fetchedAt && Date.now() - Date.parse(cache.fetchedAt) < periodMs && cache.providers?.length === providers.length) return cache;
  const out = await Promise.all(providers.map(fetchBalance));
  const next = { enabled: true, fetchedAt: new Date().toISOString(), providers: out };
  try { mkdirSync(dataDir(), { recursive: true }); writeFileSync(cacheFile(), JSON.stringify(next)); } catch {}
  return next;
}

// ---- provider tests ----
async function testProvider(body) {
  const kind = body.kind, keyFile = text(body.keyFile).trim(), model = text(body.model).trim();
  const base = text(body.baseUrl || body.url).trim();
  if (!validUrl(base)) return { ok: false, error: "base URL must be http(s)" };
  const key = keyFile ? readKey(keyFile) : "";
  if (keyFile && !key) return { ok: false, error: "key file unreadable" };
  const headers = { "content-type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  const started = Date.now();
  try {
    let r;
    if (kind === "embed") r = await fetch(`${base.replace(/\/$/, "")}/embeddings`, { method: "POST", headers, redirect: "error", body: JSON.stringify({ model, input: "test" }), signal: AbortSignal.timeout(15000) });
    else if (kind === "gate") r = await fetch(base, { method: "POST", headers, redirect: "error", body: JSON.stringify({ model, state: "Reply OK", questions: { q: { type: "noul", instructions: "Is this text about testing?" } } }), signal: AbortSignal.timeout(15000) });
    else r = await fetch(`${base.replace(/\/$/, "")}/chat/completions`, { method: "POST", headers, redirect: "error", body: JSON.stringify({ model, max_tokens: 5, ...(text(body.effort).trim() ? { reasoning_effort: text(body.effort).trim() } : {}), messages: [{ role: "user", content: "Reply OK" }] }), signal: AbortSignal.timeout(15000) });
    return { ok: r.ok, status: r.status, ms: Date.now() - started, error: r.ok ? "" : `HTTP ${r.status}` };
  } catch (e) { return { ok: false, ms: Date.now() - started, error: e.name === "TimeoutError" ? "timeout" : e.message.replace(/\b(Bearer)\s+\S+/g, "$1 [REDACTED]") }; }
}

// ---- consolidation run ----
const runConsolidate = () => new Promise((done) => {
  const c = spawn(process.execPath, ["--no-warnings", join(here, "consolidate.mjs"), "--now"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "", err = "";
  c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
  const t = setTimeout(() => { c.kill(); done({ error: "timeout" }); }, 180000);
  c.on("close", () => { clearTimeout(t); try { done(JSON.parse(out)); } catch { done({ error: err.trim() || "no output" }); } });
});

// ---- HTTP ----
const LOCAL = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
function guard(req, port) {
  const host = String(req.headers.host ?? "");
  const hm = host.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!hm || !LOCAL.has(hm[1]) || (hm[2] && Number(hm[2]) !== port)) return "bad host";
  if (Number(port) && hm[2] && Number(hm[2]) !== Number(port)) return "bad host";
  const origin = req.headers.origin;
  if (origin) {
    try { const u = new URL(origin); if (!LOCAL.has(u.hostname) || Number(u.port || 80) !== Number(port)) return "bad origin"; } catch { return "bad origin"; }
  }
  if (String(req.headers["sec-fetch-site"] ?? "") === "cross-site") return "cross-site";
  return "";
}
const bodyOf = (req) => new Promise((res, rej) => {
  let b = ""; const max = 256 * 1024;
  req.on("data", (d) => { b += d; if (b.length > max) { rej(new Error("body too large")); req.destroy(); } });
  req.on("end", () => { try { res(b ? JSON.parse(b) : {}); } catch { rej(new Error("invalid JSON")); } });
});

export async function startDashboard({ port = 20130, noOpen = false } = {}) {
  let bound = port;
  const server = createServer(async (req, res) => {
    const bad = guard(req, bound);
    if (bad) return json(res, 403, { error: bad });
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const b = Buffer.from(PAGE, "utf8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": b.length, "cache-control": "no-store" });
        return res.end(b);
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const cfg = readCfg();
        return json(res, 200, { ...notesState(cfg), settings: settingsOf(cfg), today: today(), balances: await balancesState(url.searchParams.get("refresh") === "1") });
      }
      if (req.method === "GET" && url.pathname === "/api/balances") return json(res, 200, await balancesState(url.searchParams.get("refresh") === "1"));
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "JSON required" });
      const body = await bodyOf(req);
      if (url.pathname === "/api/note") return json(res, 200, { line: addNote(body) });
      if (url.pathname === "/api/archive") {
        const cfg = readCfg(); const n = listNotes(cfg).find((x) => x.rel === body.rel && x.index === Number(body.index));
        if (!n) return json(res, 404, { error: "note not found" });
        const r = archiveNote(cfg, n, "owner", "");
        return json(res, 200, { ok: r.archived, ...notesState(cfg) });
      }
      if (url.pathname === "/api/restore") {
        const cfg = readCfg(); const a = listArchive(cfg).find((x) => x.rel === body.rel && x.index === Number(body.index));
        if (!a) return json(res, 404, { error: "archive entry not found" });
        const r = restoreNote(cfg, a);
        return json(res, 200, { ...r, ...notesState(cfg) });
      }
      if (url.pathname === "/api/settings") return json(res, 200, { settings: saveSettings(body) });
      if (url.pathname === "/api/test") return json(res, 200, await testProvider(body));
      if (url.pathname === "/api/consolidate") return json(res, 200, await runConsolidate());
      if (url.pathname === "/api/balances/refresh") return json(res, 200, await balancesState(true));
      return json(res, 404, { error: "not found" });
    } catch (e) { return json(res, 400, { error: e.message }); }
  });
  await new Promise((ok, bad) => { server.once("error", bad); server.listen(port, "127.0.0.1", ok); });
  bound = server.address().port;
  const url = `http://127.0.0.1:${bound}`;
  if (!noOpen) {
    const args = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    try { spawn(args[0], args[1], { detached: true, stdio: "ignore", windowsHide: true }).unref(); } catch {}
  }
  return { server, port: bound, url, close: () => new Promise((r) => server.close(r)) };
}

export async function run(args = []) {
  const o = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const p = o("--port");
  const d = await startDashboard({ port: p === undefined ? 20130 : Number(p), noOpen: args.includes("--no-open") });
  console.log(`dashboard: ${d.url}  (loopback only, Ctrl+C to stop)`);
  return d;
}


const PAGE = String.raw`<!doctype html>
<html lang="en" data-theme="auto">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>agent-memory</title>
<style>
:root{--bg:#f6f7f9;--panel:#fff;--ink:#14181d;--muted:#66707c;--line:#e3e7ec;--accent:#2f6fed;--accent-ink:#fff;--warn:#b45309;--bad:#b91c1c;--good:#15803d;--chip:#eef2f8;--shadow:0 1px 2px rgba(16,24,40,.05)}
@media (prefers-color-scheme:dark){html[data-theme=auto]{--bg:#0f1216;--panel:#161b22;--ink:#e8edf3;--muted:#8b96a5;--line:#242c36;--accent:#5b8def;--chip:#1d2530;--shadow:none}}
html[data-theme=dark]{--bg:#0f1216;--panel:#161b22;--ink:#e8edf3;--muted:#8b96a5;--line:#242c36;--accent:#5b8def;--chip:#1d2530;--shadow:none}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial}
body{max-width:1120px;margin:0 auto;padding:24px 20px 64px}
header{display:flex;align-items:center;gap:12px;margin-bottom:20px}
h1{font-size:18px;margin:0;letter-spacing:-.01em}
h2{font-size:14px;margin:0 0 12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
.chip{font-size:12px;color:var(--muted);background:var(--chip);border-radius:999px;padding:2px 9px}
.spacer{flex:1}
button{font:inherit;border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:8px;padding:6px 11px;cursor:pointer;transition:background .15s,border-color .15s,transform .08s}
button:hover{border-color:var(--accent)}button:active{transform:translateY(1px)}button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
button.ghost{border-color:transparent;background:transparent;color:var(--muted)}
.grid{display:grid;gap:16px;grid-template-columns:repeat(12,1fr)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;box-shadow:var(--shadow);transition:border-color .15s}
.card.wide{grid-column:span 12}.card.half{grid-column:span 6}
@media(max-width:820px){.card.half{grid-column:span 12}}
.stats{display:flex;gap:28px;flex-wrap:wrap}
.stat b{font-size:24px;display:block;letter-spacing:-.02em}.stat span{font-size:12px;color:var(--muted)}
.note{padding:10px 12px;border:1px solid var(--line);border-radius:10px;margin-bottom:8px;display:flex;gap:12px;align-items:flex-start;animation:in .2s ease both}
.note:hover{border-color:var(--accent)}
.note .text{flex:1;min-width:0;overflow-wrap:anywhere}
.note .meta{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:3px;font-size:12px;color:var(--muted)}
.tag{background:var(--chip);border-radius:6px;padding:0 6px;color:var(--muted);font-size:11px}
.tag.owner{color:var(--good)}.tag.arch{color:var(--warn)}
.empty{color:var(--muted);font-size:13px;padding:8px 0}
.skeleton{height:50px;border-radius:10px;margin-bottom:8px;background:linear-gradient(90deg,var(--chip) 25%,var(--line) 37%,var(--chip) 63%);background-size:400% 100%;animation:shimmer 1.4s infinite}
@keyframes shimmer{0%{background-position:100% 0}100%{background-position:0 0}}
@keyframes in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}
input,select{font:inherit;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:7px 9px;width:100%}
input:focus,select:focus{outline:2px solid color-mix(in srgb,var(--accent) 35%,transparent);outline-offset:1px}
label{display:block;font-size:12px;color:var(--muted);margin:8px 0 3px}
.row{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap}
.row>*{flex:1;min-width:140px}.row .fit{flex:0 0 auto;min-width:0}
.formgrid{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}
@media(max-width:640px){.formgrid{grid-template-columns:1fr}}
.err{font:12px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--bad);overflow-wrap:anywhere;padding:4px 0;border-bottom:1px dashed var(--line)}
.balance{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)}.balance:last-child{border:0}
.balance .val{margin-left:auto;font-variant-numeric:tabular-nums;font-weight:600}
.low{color:var(--warn)}.bad{color:var(--bad)}.good{color:var(--good)}
.toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%) translateY(20px);background:var(--ink);color:var(--bg);padding:9px 14px;border-radius:10px;opacity:0;transition:opacity .2s,transform .2s;pointer-events:none;font-size:13px;z-index:9}
.toast.on{opacity:1;transform:translateX(-50%)}
.search{max-width:420px;margin-bottom:10px}
fieldset{border:0;margin:0;padding:0}
details{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-top:10px}
summary{cursor:pointer;font-size:13px;color:var(--muted)}
@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style>
</head>
<body>
<header>
  <h1>agent-memory</h1><span class="chip" id="repo">…</span>
  <span class="spacer"></span>
  <button class="ghost" id="theme" title="Toggle light/dark">Dark</button>
</header>
<div class="grid">
  <section class="card wide">
    <div class="stats">
      <div class="stat"><b id="s-today">–</b><span>new notes today</span></div>
      <div class="stat"><b id="s-notes">–</b><span>notes</span></div>
      <div class="stat"><b id="s-arch">–</b><span>archived</span></div>
      <div class="stat"><b id="s-bal">–</b><span>providers</span></div>
    </div>
  </section>

  <section class="card half">
    <h2>Notes</h2>
    <input class="search" id="q" placeholder="Search notes…" autocomplete="off">
    <div id="notes"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>
  </section>

  <section class="card half">
    <h2>New note</h2>
    <div class="row"><select id="ntype" class="fit" style="max-width:140px"><option value="fact">fact</option><option value="rule">rule</option><option value="preference">preference</option><option value="lesson">lesson</option><option value="decision">decision</option></select></div>
    <label for="ntext">Note text (owner note, written to the inbox)</label>
    <input id="ntext" placeholder="Short, self-contained fact or rule">
    <div style="margin-top:10px"><button class="primary" id="nadd">Add note</button></div>
    <h2 style="margin-top:22px">Archive</h2>
    <div id="archive"><div class="skeleton"></div></div>
  </section>

  <section class="card half">
    <h2>Hook errors</h2>
    <div id="errors"><div class="skeleton"></div></div>
  </section>

  <section class="card half">
    <h2>Provider balances</h2>
    <div id="balances"><div class="skeleton"></div></div>
    <div class="row" style="margin-top:10px">
      <button id="brefresh" class="fit">Refresh</button>
      <span class="empty" style="margin-left:auto" id="bfetched"></span>
    </div>
  </section>

  <section class="card wide">
    <h2>Settings</h2>
    <form id="settings">
      <div class="formgrid" id="tasks"></div>
      <label>Balance check</label>
      <div class="row">
        <label style="flex:0 0 auto;min-width:0"><input type="checkbox" id="bal-enabled" style="width:auto"> enabled</label>
        <div><input id="bal-min" type="number" min="1" placeholder="15" style="width:110px"> <span class="empty">fetch period (minutes)</span></div>
      </div>
      <div style="margin-top:14px"><button class="primary" type="submit">Save settings</button> <span class="empty" id="save-msg"></span></div>
    </form>
    <details>
      <summary>Balance providers (generic OpenAI-style provider endpoints)</summary>
      <div id="providers"></div>
      <button class="ghost" id="padd" style="margin-top:8px">+ provider</button>
    </details>
  </section>

  <section class="card wide">
    <h2>Consolidation</h2>
    <div class="row">
      <label style="flex:0 0 auto;min-width:0"><input type="checkbox" id="c-enabled" style="width:auto"> weekly merge of similar notes</label>
      <div><input id="c-period" type="number" min="1" placeholder="7" style="width:110px"> <span class="empty">period (days)</span></div>
      <button class="fit" id="c-now">Run now</button>
      <span class="empty" id="c-last" style="margin-left:auto"></span>
    </div>
  </section>
</div>
<div class="toast" id="toast"></div>
<script>
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let S = null;
function toast(m) { const t = $("#toast"); t.textContent = m; t.classList.add("on"); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("on"), 2200); }
async function api(path, body) {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  return j;
}
function themeLabel() { const cur = localStorage.getItem("am-theme") || "auto"; $("#theme").textContent = cur === "auto" ? "Auto" : cur === "dark" ? "Dark" : "Light"; }
function theme(v) {
  const cur = localStorage.getItem("am-theme") || "auto";
  const next = v || (cur === "auto" ? "dark" : cur === "dark" ? "light" : "auto");
  document.documentElement.dataset.theme = next; localStorage.setItem("am-theme", next); themeLabel();
}
document.documentElement.dataset.theme = localStorage.getItem("am-theme") || "auto";
themeLabel();
$("#theme").onclick = () => theme();

function noteRow(n, archived) {
  return '<div class="note" data-rel="' + esc(n.rel) + '" data-i="' + n.index + '"><div class="text">' +
    '<div class="meta"><span>' + esc(n.date) + '</span><span class="tag">' + esc(n.type) + '</span>' +
    (n.repo && n.repo !== "-" ? '<span>repo: ' + esc(n.repo) + '</span>' : '') +
    (n.from ? '<span class="tag ' + (n.from === "owner" ? "owner" : "") + '">' + esc(n.from) + '</span>' : '') +
    (archived ? '<span class="tag arch">' + esc(n.reason || "archived") + '</span>' : '') + '</div>' +
    '<div>' + esc(n.text || n.original) + '</div></div>' +
    '<button class="ghost" data-act="' + (archived ? "restore" : "archive") + '">' + (archived ? "Restore" : "Archive") + '</button></div>';
}
function renderNotes() {
  const q = $("#q").value.trim().toLowerCase();
  const notes = S.notes.filter((n) => !q || (n.text + " " + n.repo + " " + n.type).toLowerCase().includes(q));
  $("#notes").innerHTML = notes.length ? notes.slice(0, 200).map((n) => noteRow(n, false)).join("") : '<div class="empty">No notes' + (q ? " match" : " yet") + '.</div>';
}
function renderArchive() {
  $("#archive").innerHTML = S.archived.length
    ? S.archived.slice(-100).reverse().map((a) => { const n = { ...a, text: a.original.replace(/^\S+ \[[^\]]+\] /, "") }; return noteRow(n, true); }).join("")
    : '<div class="empty">Archive is empty.</div>';
}
function renderErrors() {
  $("#errors").innerHTML = S.errors.length ? S.errors.slice(0, 12).map((e) => '<div class="err">' + esc(e) + "</div>").join("") : '<div class="empty">No hook errors.</div>';
}
function renderBalances() {
  const B = S.balances || {}, list = B.providers || [];
  $("#s-bal").textContent = list.length;
  $("#bfetched").textContent = B.fetchedAt ? "updated " + new Date(B.fetchedAt).toLocaleTimeString() : "";
  $("#balances").innerHTML = list.length ? list.map((p) => '<div class="balance"><span>' + esc(p.name) + "</span>" +
    (p.error ? '<span class="bad" title="' + esc(p.error) + '">unavailable</span>'
      : '<span class="val ' + (p.low ? "low" : "") + '">' + esc(p.value) + " " + esc(p.unit) + (p.low ? " · low" : "") + "</span>") + "</div>").join("") : '<div class="empty">No providers configured.</div>';
}
const TASKS = [["writer", "writer"], ["gate", "gate"], ["embed", "embed"]];
function taskFields(kind, t, id) {
  const url = kind === "gate" ? t.url : t.baseUrl;
  return '<fieldset style="margin-bottom:6px"><h2 style="margin-top:10px">' + (kind === "writer" ? "Note writer" : kind === "gate" ? "Decision gate" : "Embedding") + "</h2>" +
    '<div class="formgrid">' +
    '<div><label>Base URL' + (kind === "gate" ? " (full decisions endpoint)" : " (OpenAI-compatible)") + '</label><input id="' + id + '-url" value="' + esc(url) + '" placeholder="' + (kind === "embed" ? "https://api.example.com/v1" : "https://api.example.com/v1") + '"></div>' +
    '<div><label>Key file path (never shown)</label><input id="' + id + '-key" value="' + esc(t.keyFile) + '" placeholder="~/.config/provider/key"></div>' +
    '<div><label>Model</label><input id="' + id + '-model" value="' + esc(t.model) + '"></div>' +
    '<div><label>Effort' + (kind === "embed" ? " (unused for embeddings)" : " (reasoning_effort)") + '</label><input id="' + id + '-effort" value="' + esc(t.effort) + '" placeholder="low, medium, high"></div>' +
    '</div><div style="margin-top:8px"><button type="button" data-test="' + id + '">Test</button> <span class="empty" id="' + id + '-msg"></span></div></fieldset>';
}
function renderSettings() {
  const T = S.settings;
  $("#tasks").innerHTML = TASKS.map(([k, id]) => taskFields(k, T[k], id)).join("");
  $("#c-enabled").checked = T.consolidate.enabled; $("#c-period").value = T.consolidate.periodDays;
  $("#c-last").textContent = T.consolidate.lastRun ? "last run " + new Date(T.consolidate.lastRun).toLocaleString() : "not run yet";
  $("#bal-enabled").checked = T.balances.enabled; $("#bal-min").value = T.balances.fetchMinutes;
  renderProviders(T.balances.providers);
}
function renderProviders(list) {
  $("#providers").innerHTML = list.length ? list.map((p, i) => '<div class="row" data-p="' + i + '" style="margin-bottom:6px">' +
    '<input data-f="name" value="' + esc(p.name) + '" placeholder="name" style="max-width:130px">' +
    '<input data-f="url" value="' + esc(p.url) + '" placeholder="https://provider/api/balance">' +
    '<input data-f="keyFile" value="' + esc(p.keyFile) + '" placeholder="key file path">' +
    '<input data-f="path" value="' + esc(p.path) + '" placeholder="JSON path e.g. data.balance" style="max-width:180px">' +
    '<input data-f="lowBelow" value="' + esc(p.lowBelow) + '" placeholder="low below" type="number" style="max-width:100px">' +
    '<input data-f="unit" value="' + esc(p.unit) + '" placeholder="USD" style="max-width:70px">' +
    '<button class="ghost fit" data-del="' + i + '">×</button></div>').join("") : '<div class="empty">None.</div>';
}
function collectProviders() {
  return [...document.querySelectorAll("#providers [data-p]")].map((row) => {
    const o = {}; row.querySelectorAll("[data-f]").forEach((el) => (o[el.dataset.f] = el.value)); return o;
  }).filter((p) => p.name || p.url);
}
async function load() {
  S = await api("/api/state");
  $("#repo").textContent = S.repo || "-";
  $("#s-today").textContent = S.notes.filter((n) => n.date === S.today).length;
  $("#s-notes").textContent = S.notes.length;
  $("#s-arch").textContent = S.archived.length;
  renderNotes(); renderArchive(); renderErrors(); renderBalances(); renderSettings();
}
function taskBody(id) {
  const kind = id;
  const g = (s) => $('#' + id + "-" + s)?.value ?? "";
  return kind === "gate" ? { kind: "gate", url: g("url"), keyFile: g("key"), model: g("model"), effort: g("effort") } : { kind: kind === "embed" ? "embed" : "chat", baseUrl: g("url"), keyFile: g("key"), model: g("model"), effort: g("effort") };
}
document.addEventListener("click", async (e) => {
  const t = e.target.closest("button"); if (!t) return;
  try {
    if (t.dataset.test) {
      const id = t.dataset.test, msg = $("#" + id + "-msg"); msg.textContent = "testing…";
      const r = await api("/api/test", taskBody(id));
      msg.textContent = r.ok ? "ok · " + r.ms + " ms" : "failed · " + (r.error || r.status);
      msg.className = r.ok ? "empty good" : "empty bad";
      return;
    }
    if (t.dataset.act) {
      const row = t.closest("[data-rel]");
      const path = t.dataset.act === "archive" ? "/api/archive" : "/api/restore";
      const r = await api(path, { rel: row.dataset.rel, index: Number(row.dataset.i) });
      S = { ...S, ...r }; renderNotes(); renderArchive();
      $("#s-notes").textContent = S.notes.length; $("#s-arch").textContent = S.archived.length;
      toast(t.dataset.act === "archive" ? "Archived; restore it any time" : "Restored");
      return;
    }
    if (t.id === "padd") { renderProviders([...collectProviders(), { name: "", url: "", keyFile: "", path: "", lowBelow: "", unit: "" }]); return; }
    if (t.dataset.del != null) { const p = collectProviders(); p.splice(Number(t.dataset.del), 1); renderProviders(p); return; }
    if (t.id === "brefresh") { $("#bfetched").textContent = "refreshing…"; S.balances = await api("/api/balances/refresh", {}); renderBalances(); return; }
    if (t.id === "c-now") {
      t.disabled = true; $("#c-last").textContent = "running…";
      try { const r = await api("/api/consolidate", {}); toast(r.error || (r.skipped ? "Skipped: " + r.skipped : "Merged " + (r.merged || 0) + " groups")); }
      finally { t.disabled = false; await load(); }
      return;
    }
    if (t.id === "nadd") {
      await api("/api/note", { type: $("#ntype").value, text: $("#ntext").value });
      $("#ntext").value = ""; await load(); toast("Note added to the inbox");
    }
  } catch (err) { toast(err.message); }
});
$("#q").oninput = renderNotes;
$("#settings").onsubmit = async (e) => {
  e.preventDefault();
  const T = S.settings;
  const get = (k, f) => $('#' + k + "-" + f)?.value ?? "";
  const embed = { baseUrl: get("embed", "url"), keyFile: get("embed", "key"), model: get("embed", "model"), effort: get("embed", "effort") };
  if ((embed.baseUrl !== T.embed.baseUrl || embed.model !== T.embed.model) && S.notes.length) {
    if (!confirm("Changing the embedding endpoint or model re-embeds all notes on the next search (cost and time). Continue?")) return;
  }
  $("#save-msg").textContent = "saving…";
  try {
    const body = {
      writer: { baseUrl: get("writer", "url"), keyFile: get("writer", "key"), model: get("writer", "model"), effort: get("writer", "effort") },
      gate: { url: get("gate", "url"), keyFile: get("gate", "key"), model: get("gate", "model"), effort: get("gate", "effort") },
      embed,
      consolidate: { enabled: $("#c-enabled").checked, periodDays: Number($("#c-period").value) },
      balances: { enabled: $("#bal-enabled").checked, fetchMinutes: Number($("#bal-min").value), providers: collectProviders() },
    };
    S.settings = (await api("/api/settings", body)).settings;
    $("#save-msg").textContent = "saved"; toast("Settings saved to config.json");
    setTimeout(() => ($("#save-msg").textContent = ""), 1500);
  } catch (err) { $("#save-msg").textContent = ""; toast(err.message); }
};
load().catch((e) => { $("#notes").innerHTML = '<div class="empty">Could not load: ' + esc(e.message) + "</div>"; });
</script>
</body>
</html>`;

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await run(process.argv.slice(2));
