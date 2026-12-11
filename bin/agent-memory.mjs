#!/usr/bin/env node
// agent-memory: automatic read/write hooks for coding-agent harnesses.
//   agent-memory hook <prompt|stop>     JSON event on stdin (Claude/Codex shape) -> JSON on stdout. Never fails the session.
//   agent-memory install|uninstall <harness|all> [--dry-run] [--home dir]
//   agent-memory status [--home dir]
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, rmSync, cpSync } from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig, readKey } from "./config.mjs";
import { keywords, redact, listed, isLocal, transcriptTail, lineText, slim,taskText, readJson, writeJson, setHooks, hasHooks } from "./hook-lib.mjs";
import { isDue } from "./consolidate-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const checkout = resolve(here, "..");
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const dataDir = () => process.env.AGENT_MEMORY_HOME ?? join(homedir(), ".agent-memory");
const log = (m) => { try { mkdirSync(dataDir(), { recursive: true }); appendFileSync(join(dataDir(), "hook.log"), `${new Date().toISOString()} ${m}\n`); } catch {} };
const readStdin = () => { try { return readFileSync(0, "utf8"); } catch { return ""; } };
const markerFile = (kind, id) => join(dataDir(), kind, id.replace(/[^\w.-]/g, "_"));
const mark = (kind, id, val = "1") => { const f = markerFile(kind, id); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, String(val)); };
const marker = (kind, id) => { try { return readFileSync(markerFile(kind, id), "utf8"); } catch { return null; } };
const find = (words, query, cwd) => spawnSync(process.execPath, ["--no-warnings", join(here, "mem-find.mjs"), words.join(" "), "-n", "6", "--cwd", cwd, "--query-stdin"], { input: query, encoding: "utf8" }).stdout.trim();

async function llmKeywords(prompt, L) {
  const r = await fetch(`${L.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST", headers: { ...(L.keyFile && { Authorization: `Bearer ${readKey(L.keyFile)}` }), "Content-Type": "application/json" },
    body: JSON.stringify({ model: L.model, temperature: 0, max_tokens: 60, ...(L.effort ? { reasoning_effort: L.effort } : {}), ...(L.extraBody ?? {}), messages: [
      { role: "system", content: "Output 3-6 search keywords for this request, mixing Indonesian and English synonyms, space-separated, nothing else." }, { role: "user", content: redact(prompt).slice(0, 1500) }] }),
    signal: AbortSignal.timeout(8000) });
  return keywords((await r.json()).choices[0].message.content, 6);
}

// ~1500 tokens ~ 6000 chars
export async function buildContext(prompt, cfg, cwd = process.cwd()) {
  let words = keywords(prompt);
  const noSend = listed(cfg.deny, cwd, cfg.bot) || (listed(cfg.localOnly, cwd, cfg.bot) && !isLocal(cfg.llm.baseUrl));
  if (cfg.hook.expandKeywords && cfg.llm.baseUrl && cfg.llm.model && !noSend) { try { words = [...new Set([...words, ...await llmKeywords(prompt, cfg.llm)])].slice(0, 8); } catch (e) { log(`expandKeywords: ${e.message}`); } }
  if (!words.length && !cfg.embed) return "";
  // embedding query (used only with cfg.embed): the whole task text, not just keywords; mem-find redacts, then caps it
  const hits = find(words, taskText(prompt), cwd);
  if (!hits || hits === "no match") return "";
  // "verify before use" alone made cheap models spend tool calls re-checking facts they already had
  return ("Catatan memori yang relevan (kalau sudah menjawab, jawab langsung dari sini; cek ulang hanya sebelum mengubah atau menghapus sesuatu):\n" + slim(redact(hits))).slice(0, 6000);
}

// weekly consolidation from the hook, no daemon: a cheap file check, then a detached run
function maybeConsolidate(cfg) {
  try {
    if (cfg.consolidate?.enabled === false || !cfg.llm?.baseUrl || !cfg.llm?.model || !isDue(cfg)) return;
    const c = spawn(process.execPath, ["--no-warnings", join(here, "consolidate.mjs"), "--scheduled"], { detached: true, stdio: "ignore", windowsHide: true });
    c.unref();
  } catch (e) { log(`consolidate: ${e.message}`); }
}

async function hook(ev) {
  const e = JSON.parse(readStdin() || "{}");
  const id = e.session_id ?? "nosession";
  const cfg = loadConfig();
  if (ev === "prompt") {
    if (marker("seen", id) || !e.prompt) return;
    mark("seen", id);
    maybeConsolidate(cfg);
    const ctx = await buildContext(e.prompt, cfg, e.cwd ?? process.cwd());
    if (ctx) { mark("recalled", id, ctx); process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ctx } })); }
  } else if (ev === "stop") {
    const cwd = e.cwd ?? process.cwd();
    if (listed(cfg.deny, cwd, cfg.bot)) return;
    let text, size;
    if (e.messages) {
      const all = e.messages.map((m) => lineText(JSON.stringify({ message: m }))).filter(Boolean).join("\n"); size = all.length;
      // incremental (omp/pi): messages hold only this run. Otherwise full history; a shorter one means it was compacted.
      const from = e.incremental ? 0 : Number(marker("done", id) ?? 0);
      text = all.slice(from > size ? 0 : from).slice(-6000);
    }
    else if (e.transcript_path && existsSync(e.transcript_path)) ({ text, size } = transcriptTail(e.transcript_path, Number(marker("done", id) ?? 0)));
    else return;
    // a recalled note is already in memory: keep it out of the session text, and tell the extractor not to emit it again
    const recalled = marker("recalled", id);
    if (recalled) text = text.split(recalled).join("");
    if (text.length < 400) return;
    mark("done", id, size);
    const args = ["--no-warnings", join(here, "mem-extract.mjs"), "--from", "model", "--src", e.harness ?? "session", "--cwd", cwd];
    if (recalled) args.push("--recalled", markerFile("recalled", id));
    if (argv.includes("--sync")) { const r = spawnSync(process.execPath, args, { input: text, encoding: "utf8" }); if (r.status) log(`mem-extract: ${r.stderr}`); }
    else { const c = spawn(process.execPath, args, { detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true }); c.stdin.end(text); c.unref(); }
  }
}

// ---- install ----
const HARNESS = {
  claude: { file: (h) => join(h, ".claude", "settings.json"), json: true },
  codex: { file: (h) => join(h, ".codex", "hooks.json"), json: true },
  opencode: { file: (h) => join(h, ".config", "opencode", "plugins", "agent-memory.js"), tpl: "opencode.js" },
  omp: { file: (h) => join(h, ".omp", "agent", "extensions", "agent-memory.ts") },
  pi: { file: (h) => join(h, ".pi", "agent", "extensions", "agent-memory.ts") },
};
// Hooks point at a stable copy made by installApp, so deleting the checkout does not break them.
const appDir = (home) => join(home, ".agent-memory", "app");
const appCli = (home) => join(appDir(home), "bin", "agent-memory.mjs").replaceAll("\\", "/");
const cmd = (ev, cli) => `node "${cli}" hook ${ev}`;
function installApp(home, dry) {
  const app = appDir(home);
  if (dry) return console.log(`app: would copy bin/ and package.json to ${app} (dry-run)`);
  if (resolve(app) === checkout) return; // running from the copy itself
  rmSync(join(app, "bin"), { recursive: true, force: true });
  cpSync(join(checkout, "bin"), join(app, "bin"), { recursive: true });
  cpSync(join(checkout, "package.json"), join(app, "package.json"));
  console.log(`app: copied bin/ and package.json to ${app}`);
}
const MARK = "// @agent-memory";
function fileHarness(n, f, action, dry, cli, tpl = "pi-omp.ts") {
  const ours = existsSync(f) && readFileSync(f, "utf8").startsWith(MARK);
  if (action === "status") return console.log(`${n}: ${ours ? "installed" : "not installed"}  ${f}`);
  if (action === "install") {
    if (existsSync(f) && !ours) { console.error(`${n}: ${f} exists and is not ours, skipping`); return; }
    if (!dry) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, readFileSync(join(here, "ext", tpl), "utf8").replace("__CLI__", cli).replaceAll("__HARNESS__", n)); }
  } else if (ours && !dry) rmSync(f);
  console.log(`${n}: ${action}${dry ? " (dry-run)" : "ed"} ${f}`);
}
function manage(action) {
  const home = opt("--home") ?? homedir(), dry = argv.includes("--dry-run");
  const name = argv[1];
  const names = name === "all" ? Object.keys(HARNESS) : [name];
  if (action === "install") installApp(home, dry);
  for (const n of names) {
    const H = HARNESS[n];
    if (n === "commandcode") { console.error(`${n}: not supported yet (see README)`); process.exit(1); }
    if (!H) { console.error(`unknown harness: ${n} (${Object.keys(HARNESS).join(", ")}, all)`); process.exit(2); }
    const f = H.file(home), cli = appCli(home);
    if (!H.json) { fileHarness(n, f, action, dry, cli, H.tpl); continue; }
    const cfg = readJson(f);
    if (action === "status") { console.log(`${n}: ${hasHooks(cfg) ? "installed" : "not installed"}  ${f}`); continue; }
    setHooks(cfg, action === "install" ? { UserPromptSubmit: cmd("prompt", cli), Stop: cmd("stop", cli) } : null);
    writeJson(f, cfg, dry);
    console.log(`${n}: ${action}${dry ? " (dry-run)" : "ed"} ${f}`);
  }
}

const [sub, arg] = argv;
if (sub === "hook") { try { await hook(arg); } catch (e) { log(`hook ${arg}: ${e.stack ?? e}`); } process.exit(0); }
else if (["install", "uninstall"].includes(sub)) manage(sub);
else if (sub === "status") { argv.splice(1, 0, "all"); manage("status"); }
else if (sub === "dashboard") { const { run: dashboard } = await import("./dashboard.mjs"); await dashboard(argv.slice(1)); }
else if (sub === "--version" || sub === "-v") console.log(`agent-memory ${JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")).version}`);
else if (sub === "consolidate") await import("./consolidate.mjs");
else { console.error("usage: agent-memory --version | hook <prompt|stop> | install|uninstall <claude|codex|opencode|omp|pi|all> [--dry-run] [--home dir] | status | dashboard [--port n] [--no-open]"); process.exit(2); }
