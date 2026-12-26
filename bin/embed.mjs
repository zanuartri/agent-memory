// Optional embedding search: OpenAI-compatible /embeddings and one JSON vector cache in the data dir (never in memory/).
// ponytail: one JSON file, read and rewritten whole (fine for a few thousand chunks); a binary or SQLite cache if it grows.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { readKey } from "./config.mjs";

const BATCH = 64, QUERY_MS = 7000, INDEX_MS = 60000, STALE_LOCK_MS = 120000, VECTOR_MS = 30000;
const dir = () => process.env.AGENT_MEMORY_HOME ?? join(homedir(), ".agent-memory");
export const log = (m) => { try { mkdirSync(dir(), { recursive: true }); appendFileSync(join(dir(), "hook.log"), `${new Date().toISOString()} embed: ${m}\n`); } catch {} };
const file = () => join(dir(), "embed-cache.json");
const load = () => { try { return JSON.parse(readFileSync(file(), "utf8")); } catch { return {}; } };
const unit = (v) => { const n = Math.hypot(...v) || 1; return Float32Array.from(v, (x) => x / n); };
const pack = (v) => Buffer.from(v.buffer).toString("base64");
const unpack = (s) => new Float32Array(new Uint8Array(Buffer.from(s, "base64")).buffer);

async function call(E, input, signal) {
  const key = E.keyFile ? readKey(E.keyFile) : "";
  // checked here because fetch puts a bad header value, i.e. the key, into its error message
  if (E.keyFile && !/^[\x21-\x7e]+$/.test(key)) throw new Error("key file missing or malformed");
  // ponytail: one request per batch; hedging doubled traffic on slow endpoints and worsened tail latency
  return post(E, key, input, signal);
}

async function post(E, key, input, signal) {
  const r = await fetch(`${E.baseUrl.replace(/\/$/, "")}/embeddings`, { method: "POST", redirect: "error", signal,
    headers: { ...(key && { Authorization: `Bearer ${key}` }), "Content-Type": "application/json" }, body: JSON.stringify({ model: E.model, input }) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = (await r.json()).data;
  if (data?.length !== input.length) throw new Error("unexpected response");
  return [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => unit(d.embedding));
}

// write cache = what is on disk (another process may have added) + fresh, minus entries no current chunk uses
function save(fresh, keep) {
  const all = { ...load(), ...fresh };
  const out = Object.fromEntries(Object.entries(all).filter(([k]) => keep.has(k)));
  mkdirSync(dir(), { recursive: true });
  const tmp = `${file()}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(out));
  renameSync(tmp, file());
}

const hashed = (E, texts) => texts.map((t) => createHash("sha256").update(`${E.model}\0${t}`).digest("hex"));
const missingOf = (keys, texts, cache) => [...new Map(keys.map((k, i) => [k, texts[i]]).filter(([k]) => !cache[k]))];
async function add(E, batch, signal) {
  const vecs = await call(E, batch.map(([, t]) => t), signal);
  return Object.fromEntries(batch.map(([k], i) => [k, pack(vecs[i])]));
}

// one embedding job per process at a time: parallel extractors/indexers fall back instead of flooding the endpoint
const lock = () => join(dir(), "embed-cache.lock");
function tryLock() {
  try {
    mkdirSync(dir(), { recursive: true });
    try { if (Date.now() - statSync(lock()).mtimeMs > STALE_LOCK_MS) rmSync(lock()); } catch {}
    writeFileSync(lock(), "", { flag: "wx" });
    return true;
  } catch { return false; }
}
const unlock = () => rmSync(lock(), { force: true });

// background process: embed everything that is missing. Lock so parallel sessions do not pay twice.
export async function indexAll(E, texts) {
  if (!tryLock()) return;
  const keys = hashed(E, texts), keep = new Set(keys);
  const fresh = {};
  try {
    const missing = missingOf(keys, texts, load());
    for (let i = 0; i < missing.length; i += BATCH) {
      writeFileSync(lock(), "");
      Object.assign(fresh, await add(E, missing.slice(i, i + BATCH), AbortSignal.timeout(INDEX_MS)));
    }
  } catch (e) { log(`index: ${e.message}`); }
  finally {
    if (Object.keys(fresh).length) { try { save(fresh, keep); } catch (e) { log(`index save: ${e.message}`); } }
    unlock();
  }
}

// [{i, score}] for `texts`, best first (`i` indexes texts); [] on any failure (caller falls back to BM25).
// More than one batch missing => index in the background (`indexArgs`), rank only what is cached now.
export async function rank(E, query, texts, indexArgs) {
  try {
    const keys = hashed(E, texts), keep = new Set(keys), cache = load();
    let missing = missingOf(keys, texts, cache);
    if (missing.length > BATCH) {
      spawn(process.execPath, indexArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
      missing = [];
      if (!keys.some((k) => cache[k])) return [];
    }
    const signal = AbortSignal.timeout(QUERY_MS); // one budget for all calls: the read hook has 15 s in total
    const [q, ...rest] = await call(E, [query, ...missing.map(([, t]) => t)], signal);
    const fresh = Object.fromEntries(missing.map(([k], i) => [k, pack(rest[i])]));
    // write only under the shared lock: an unlocked rename raced with the lock holder on Windows
    if (Object.keys(fresh).length && tryLock()) {
      try { save(fresh, keep); } catch {} finally { unlock(); }
    }
    Object.assign(cache, fresh);
    return keys.flatMap((k, i) => {
      if (!cache[k]) return [];
      const v = unpack(cache[k]);
      return v.length === q.length ? [[v.reduce((s, x, j) => s + x * q[j], 0), i]] : [];
    }).sort((a, b) => b[0] - a[0]).map(([score, i]) => ({ i, score }));
  } catch (e) { log(e.message); return []; }
}

// unit vectors for `texts` (writer's dedupe comparison); reuses the shared cache, sequential batches; null on any failure
export async function vectors(E, texts) {
  if (!tryLock()) return null; // ponytail: busy endpoint, token-overlap dedupe still runs
  try {
    const signal = AbortSignal.timeout(VECTOR_MS); // one budget for all batches; the writer runs detached
    const keys = hashed(E, texts), cache = load(), missing = missingOf(keys, texts, cache);
    const keep = new Set([...Object.keys(cache), ...keys]); // never prune vectors cached by rank/indexAll
    const fresh = {};
    for (let i = 0; i < missing.length; i += BATCH) {
      Object.assign(fresh, await add(E, missing.slice(i, i + BATCH), signal));
    }
    if (Object.keys(fresh).length) save(fresh, keep); // one whole-file write per dedupe, under the lock
    Object.assign(cache, fresh);
    return keys.map((k) => cache[k] && unpack(cache[k]));
  } catch (e) { log(`dedupe: ${e.message}`); return null; }
  finally { unlock(); }
}
