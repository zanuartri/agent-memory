// Pure helpers for agent-memory hooks: keywords, transcript tail, JSON hook-file editing. No network.
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, resolve, basename } from "node:path";
import { spawnSync } from "node:child_process";
import { expand } from "./config.mjs";

// Name of the repo/dir being worked on: the common .git directory (stable across worktrees), else the folder name.
export function repoName(dir = process.cwd()) {
  try {
    const r = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 3000, windowsHide: true });
    const p = r.status === 0 ? r.stdout.trim() : "";
    if (p) return basename(dirname(p));
  } catch {}
  return basename(resolve(dir));
}

// The one redaction function (mem-extract, read hook, write hook). ponytail: pattern based, see README "Redaction".
const RULES = [
  [/<private>[\s\S]*?(?:<\/private>|$)/gi, ""], // unclosed tag drops the rest
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|Bearer\s+\S{16,})/g],
  // long random-looking token: 32+ chars holding a 16+ run that mixes letters and digits (kebab file/model names have none)
  [/\b(?=[A-Za-z0-9_-]{32})(?=[A-Za-z0-9_-]*?(?<![A-Za-z0-9])(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{16})[A-Za-z0-9_-]+/g],
  [/((?:password|passwd|secret|token|api[_-]?key)["']?[ \t]*[:=][ \t]*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1[REDACTED]"],
  [/(?<![\w.+-])(?!git@)[\w.+-]+@(?=[\w-]*[A-Za-z])[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}/g],
  // money: Rp / IDR / USD / $ (a bare single digit after $ is left alone: shell $1)
  [/(?:\b(?:Rp\.?|IDR|USD)|US\$)\s?\d[\d.,]*\d?(?:\s?(?:rb|ribu|jt|juta|miliar|triliun|k|m|bn)\b)?/gi],
  [/\$\s?(?:\d+(?:[.,]\d+)*\s?(?:rb|ribu|jt|juta|miliar|triliun|k|m|bn)\b|\d{2,}(?:[.,]\d+)*|\d(?:[.,]\d+)+)/gi],
  [/\b\d[\d.,]*\s?(?:IDR|USD|rupiah|dollars?)\b/gi],
  // phone (Indonesian mobile, or +country), card / account / NIK. Not preceded by path or version characters.
  [/(?<![\w./\\-])(?:\+?62|0)[ -]?8\d(?:[ .-]?\d){6,11}(?!\w)/g],
  [/(?<![\w./\\])\+\d{1,3}(?:[ .-]?\(?\d{2,4}\)?){2,4}(?!\w)/g],
  [/(?<![\w./\\-])(?:\d{4}(?:[ -]\d{4}){2,3}|\d{3,4}-\d{3,4}-\d{4,}|\d{10,19})(?![\w/\\]|\.\d)/g],
];
export const redact = (s) => RULES.reduce((t, [re, to = "[REDACTED]"]) => t.replace(re, to), String(s));

// deny / localOnly lists: { paths: [dir, ...], bots: [name, ...] }; a path covers everything under it
const norm = (p) => { const r = resolve(expand(p)).replaceAll("\\", "/").replace(/\/$/, ""); return process.platform === "win32" ? r.toLowerCase() : r; };
export const listed = (list, cwd, bot) => (list.bots ?? []).includes(bot) || (list.paths ?? []).some((p) => `${norm(cwd)}/`.startsWith(`${norm(p)}/`));
export const isLocal = (url) => { try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname); } catch { return false; } };

const STOP = new Set(("yang dan di ke dari untuk dengan ini itu atau pada adalah akan juga sudah belum tidak bukan saya aku kamu kita kami mereka dia ada bisa harus mau tolong coba lagi saja kalau jika agar supaya karena sebagai oleh dalam seperti apa siapa kapan dimana bagaimana kenapa mengapa buat bikin lihat cek tambah " +
  "the a an and or but of to in on at for with from by is are was were be been being this that these those it its i you we they he she me my our your do does did done can could should would will shall may might must not no yes if then else so as into about over under what which who when where why how please just also have has had get got make let use using want need like there here than too very any all some one new file code").split(" "));

// Orca worker prompts start with a preamble; the task is the text after the last "=== TASK ===" header
const ORCA_TASK = "=== TASK ===";
const ID_LIKE = (k) => /^(orca_session_id|task|ctx|msg)_/.test(k) || (/\d/.test(k) && /^[0-9a-f-]{8,}$/.test(k)); // UUIDs, hex ids, Orca ids

export const taskText = (prompt) => { const p = String(prompt); return p.includes(ORCA_TASK) ? p.slice(p.lastIndexOf(ORCA_TASK) + ORCA_TASK.length) : p; };

export function keywords(prompt, max = 5) {
  const seen = new Map();
  const text = taskText(prompt);
  for (const w of redact(text).toLowerCase().match(/[\p{L}\p{N}_.-]{3,}/gu) ?? []) {
    const k = w.replace(/^[.-]+|[.-]+$/g, "");
    if (k.length < 3 || STOP.has(k) || /^\d+$/.test(k) || ID_LIKE(k) || seen.has(k)) continue;
    seen.set(k, k.length + (/[_.\-\d]/.test(k) ? 5 : 0));
  }
  const top = new Set([...seen].sort((a, b) => b[1] - a[1]).slice(0, max).map(([k]) => k));
  return [...seen.keys()].filter((k) => top.has(k)); // keep prompt order
}

// text of one transcript line: Claude JSONL ({message:{content}}) and Codex rollout ({payload:{type:message,content}}); tool results/calls dropped
export function lineText(raw) {
  let o; try { o = JSON.parse(raw); } catch { return ""; }
  const m = o.message ?? (o.payload?.type === "message" ? o.payload : null);
  if (!m) return "";
  const role = m.role ?? o.type;
  const c = m.content;
  const full = typeof c === "string" ? c : (c ?? []).filter((b) => /^(text|input_text|output_text)$/.test(b?.type)).map((b) => b.text).join("\n");
  const t = redact(role === "user" ? taskText(full) : full); // Orca preamble is not the conversation; redact per message, before any tail cut can separate a <private> tag from its content
  if (role === "user" && /^\s*(<environment_context>|<user_instructions>|# AGENTS\.md instructions)/.test(t)) return ""; // Codex boilerplate, not the conversation
  return t.trim() && /^(user|assistant)$/.test(role) ? `${role}: ${t.trim()}` : "";
}

// new text since byte offset `from`, last `max` chars
export function transcriptTail(path, from = 0, max = 6000) {
  const buf = readFileSync(path);
  const text = buf.subarray(from).toString("utf8").split(/\r?\n/).map(lineText).filter(Boolean).join("\n");
  return { text: text.slice(-max), size: buf.length };
}

export const isOurs = (cmd) => /agent-memory\.mjs"?\s+hook\b/.test(cmd ?? "");

const backup = (f) => { if (existsSync(f)) { const b = `${f}.bak-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`; copyFileSync(f, b); return b; } };
export const readJson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {});
export function writeJson(f, o, dry) {
  if (dry) return;
  backup(f); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(o, null, 2) + "\n");
}

// Claude/Codex hooks schema: hooks.<Event> = [{hooks:[{type:command,command,timeout}]}]. Idempotent; other entries untouched.
export function setHooks(cfg, entries /* {Event: command} | null to remove */) {
  cfg.hooks ??= {};
  for (const ev of ["UserPromptSubmit", "Stop"]) {
    const arr = (cfg.hooks[ev] ?? []).filter((g) => !(g.hooks ?? []).some((h) => isOurs(h.command)));
    if (entries?.[ev]) arr.push({ hooks: [{ type: "command", command: entries[ev], timeout: ev === "Stop" ? 30 : 15 }] });
    if (arr.length) cfg.hooks[ev] = arr; else delete cfg.hooks[ev];
  }
  if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
  return cfg;
}
export const hasHooks = (cfg) => ["UserPromptSubmit", "Stop"].some((ev) => (cfg.hooks?.[ev] ?? []).some((g) => (g.hooks ?? []).some((h) => isOurs(h.command))));

// writer metadata is for review, not for the model (about a third of a note, also when mem-find cut it); owner provenance is kept
export const slim = (s) => s.replace(/ \(kw: .*$/gm, (m) => (/from: owner\b/.test(m) ? " (from owner)" : ""));
