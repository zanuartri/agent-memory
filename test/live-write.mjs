// Live test of the write path (Stop -> mem-extract -> inbox.md): node test/live-write.mjs <claude|codex> --run-live
// Needs the CLI + auth, and a DeepSeek key in ~/.config/deepseek/key (referenced by path, never copied or printed).
// Memory roots, hook state and agent-memory config are temporary; the text sent is synthetic.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const h = process.argv[2];
if (!process.argv.includes("--run-live") || !["claude", "codex"].includes(h)) { console.log("skipped (usage: <claude|codex> --run-live)"); process.exit(0); }
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin", "agent-memory.mjs").replaceAll("\\", "/");
const tmp = mkdtempSync(join(tmpdir(), "am-write-"));
const mem = join(tmp, "mem"), data = join(tmp, "data"), cwd = join(tmp, "work");
mkdirSync(mem); mkdirSync(cwd);
// The harness needs the real HOME for its auth; only the hook gets the temp HOME (and so the temp user config).
mkdirSync(join(tmp, ".config", "agent-memory"), { recursive: true });
const wrapper = join(tmp, "hook.mjs").replaceAll("\\", "/");
writeFileSync(wrapper, `process.env.HOME = process.env.USERPROFILE = ${JSON.stringify(tmp)};
await import(${JSON.stringify(pathToFileURL(bin).href)});
`);
writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], llm: { baseUrl: "https://api.deepseek.com", model: "deepseek-flash",
  keyFile: join(homedir(), ".config", "deepseek", "key"), extraBody: { thinking: { type: "disabled" } } } }));
const env = { ...process.env, AGENT_MEMORY_HOME: data, MEM_ROOTS: mem, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
for (const k of Object.keys(env)) if (k.startsWith("ORCA_") || k === "CLAUDECODE") delete env[k];
const prompt = "Note for this project, a permanent rule from me, the owner: always deploy the staging service with the command make ship-staging before any production deploy, " +
  "because production reads the artifact that staging builds, and a direct production deploy ships a stale build. Also never run database migrations on Friday, " +
  "because nobody is on call during the weekend to roll them back. Do not run any tool or command. Just acknowledge the rule and restate it in two sentences.";

let r;
if (h === "claude") {
  writeFileSync(join(tmp, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `node "${wrapper}" hook stop`, timeout: 30 }] }] } }));
  r = spawnSync("claude", ["-p", JSON.stringify(prompt), "--model", "claude-haiku-5-5", "--effort", "low", "--settings", `"${join(tmp, "settings.json")}"`], { env, cwd, encoding: "utf8", shell: true, timeout: 180000 });
} else {
  const ch = join(tmp, ".codex"); mkdirSync(ch);
  copyFileSync(join(homedir(), ".codex", "auth.json"), join(ch, "auth.json"));
  writeFileSync(join(ch, "config.toml"), "[features]\nhooks = true\n");
  spawnSync(process.execPath, ["--no-warnings", bin, "install", "codex", "--home", tmp], { stdio: "inherit" });
  const hooks = join(ch, "hooks.json"), app = join(tmp, ".agent-memory", "app", "bin", "agent-memory.mjs").replaceAll("\\", "/");
  writeFileSync(hooks, readFileSync(hooks, "utf8").replaceAll(app, wrapper));
  // no --ephemeral: the Stop hook reads the rollout transcript, which lands in the temp CODEX_HOME
  try { r = spawnSync("codex", ["exec", "-m", "gpt-6-luna", "-c", "model_reasoning_effort=low", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", JSON.stringify(prompt)], { env: { ...env, CODEX_HOME: ch }, cwd, encoding: "utf8", shell: true, timeout: 180000, input: "" }); }
  finally { rmSync(join(ch, "auth.json")); }
}
const inbox = join(mem, "memory", "inbox.md");
for (let i = 0; i < 120 && !existsSync(inbox); i++) await new Promise((s) => setTimeout(s, 500));
console.log(r.stdout, r.stderr.slice(-600));
const log = join(data, "hook.log");
if (existsSync(log)) console.log(readFileSync(log, "utf8"));
const lines = existsSync(inbox) ? readFileSync(inbox, "utf8") : "";
console.log("inbox:\n" + lines, "\nprogress marker:", existsSync(join(data, "done")) ? readdirSync(join(data, "done")) : "none");
// Claude keeps the transcript under ~/.claude/projects/<cwd slug>; remove only the one this run created
if (h === "claude") { const p = join(homedir(), ".claude", "projects"); for (const d of readdirSync(p)) if (d.includes(basename(tmp))) rmSync(join(p, d), { recursive: true, force: true }); }
const ok = /ship-staging/.test(lines) && /from: model/.test(lines);
console.log(ok ? "PASS" : "FAIL", tmp); process.exit(ok ? 0 : 1);
