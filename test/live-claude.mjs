// Live test (needs claude CLI + auth): node test/live-claude.mjs --run-live
// Installs the hook via --settings in a temp file, asks a question only answerable from examples/memory-sample.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
if (!process.argv.includes("--run-live")) { console.log("skipped (pass --run-live)"); process.exit(0); }
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "am-live-"));
const bin = join(root, "bin", "agent-memory.mjs").replaceAll("\\", "/");
const sf = join(tmp, "settings.json");
writeFileSync(sf, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `node "${bin}" hook prompt`, timeout: 15 }] }] } }));
const env = { ...process.env, AGENT_MEMORY_HOME: join(tmp, "data"), MEM_ROOTS: join(root, "examples", "memory-sample") };
const q = "How should I run the web tests on Windows in this project? Answer in one sentence with the exact command.";
const run = (settings) => spawnSync("claude", ["-p", JSON.stringify(q), "--model", "claude-haiku-5-5", "--effort", "low", "--settings", settings, "--no-session-persistence"], { env, cwd: tmp, encoding: "utf8", shell: true }).stdout;
const withHook = run(sf);
writeFileSync(join(tmp, "empty.json"), "{}");
const without = run(join(tmp, "empty.json"));
console.log("WITH HOOK:", withHook, "\nWITHOUT:", without);
const ok = /test:web/.test(withHook) && !/test:web/.test(without) && existsSync(join(tmp, "data", "seen"));
console.log(ok ? "PASS" : "FAIL"); process.exit(ok ? 0 : 1);
