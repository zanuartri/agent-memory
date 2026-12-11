// Live test (needs codex CLI + auth): node test/live-codex.mjs --run-live
// Temp CODEX_HOME with only auth.json copied in, hooks installed by `agent-memory install codex --home`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
if (!process.argv.includes("--run-live")) { console.log("skipped (pass --run-live)"); process.exit(0); }
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "am-live-"));
const ch = join(tmp, ".codex"); mkdirSync(ch);
copyFileSync(join(homedir(), ".codex", "auth.json"), join(ch, "auth.json"));
writeFileSync(join(ch, "config.toml"), "[features]\nhooks = true\n");
spawnSync(process.execPath, ["--no-warnings", join(root, "bin", "agent-memory.mjs"), "install", "codex", "--home", tmp], { stdio: "inherit" });
const env = { ...process.env, CODEX_HOME: ch, AGENT_MEMORY_HOME: join(tmp, "data"), MEM_ROOTS: join(root, "examples", "memory-sample") };
const q = "How should I run the web tests on Windows in this project? Answer in one sentence with the exact command.";
const cwd = join(tmp, "work"); mkdirSync(cwd);
const r = spawnSync("codex", ["exec", "-m", "gpt-6-luna", "-c", "model_reasoning_effort=low", "--ephemeral", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", JSON.stringify(q)], { env, cwd, encoding: "utf8", shell: true });
console.log(r.stdout, r.stderr.slice(-500));
const ok = /test:web/.test(r.stdout) && existsSync(join(tmp, "data", "seen"));
rmSync(join(ch, "auth.json"));
console.log(ok ? "PASS" : "FAIL"); process.exit(ok ? 0 : 1);
