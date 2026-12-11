// Live test for OpenCode 2: node test/live-opencode.mjs --run-live   (needs the CLI installed; NO model account needed)
// Temp home, fake local OpenAI-compatible server (agent model AND extractor). Asserts the agent request carries the
// memory note, and that after the run a line lands in the temp inbox.md. Proves plumbing, not model behaviour.
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
if (!process.argv.includes("--run-live")) { console.log("skipped (pass --run-live)"); process.exit(0); }
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "am-live-"));
const MARKER = "Always deploy the staging service with `make ship-staging` before production.";
const agent = [], extract = [];
const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
  if (b.includes("You extract durable memory lines")) { extract.push(b); res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify([{ type: "rule", text: MARKER, kw: ["deploy", "staging"] }]) } }] })); }
  agent.push(b);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ch = (d, f) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
  res.end(ch({ role: "assistant", content: "ok" }, null) + ch({}, "stop") + "data: [DONE]\n\n"); }); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${srv.address().port}/v1`;

const mem = join(tmp, "mem"); cpSync(join(root, "examples", "memory-sample"), mem, { recursive: true });
const conf = join(tmp, ".config", "opencode"); mkdirSync(conf, { recursive: true });
writeFileSync(join(conf, "opencode.json"), JSON.stringify({ model: "fake/fake", providers: { fake: { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: url, apiKey: "x" }, models: { fake: {} } } } }));
mkdirSync(join(tmp, ".config", "agent-memory"), { recursive: true });
writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ llm: { baseUrl: url, model: "fake-extractor" } }));
spawnSync(process.execPath, ["--no-warnings", join(root, "bin", "agent-memory.mjs"), "install", "opencode", "--home", tmp], { stdio: "inherit" });
const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: join(tmp, ".config"), XDG_DATA_HOME: join(tmp, "share"), XDG_STATE_HOME: join(tmp, "state"), XDG_CACHE_HOME: join(tmp, "cache"),
  AGENT_MEMORY_HOME: join(tmp, "data"), MEM_ROOTS: mem };
const cwd = join(tmp, "work"); mkdirSync(cwd);
const q = "How to run the web tests on Windows? " + "For context, we deploy staging before production every time. ".repeat(8);
const r = await new Promise((res) => { const c = spawn("opencode", ["run", "--standalone", "--model", "fake/fake", `"${q}"`], { env, cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = ""; c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d)); const t = setTimeout(() => c.kill(), 120000); c.on("close", (status) => { clearTimeout(t); res({ status, stdout, stderr }); }); });
const inbox = join(mem, "memory", "inbox.md");
for (let i = 0; i < 60 && !existsSync(inbox); i++) await new Promise((s) => setTimeout(s, 500));
srv.close();
console.log(r.status, r.stdout.slice(-500), r.stderr.slice(-800), "\nagent requests:", agent.length, "extractor requests:", extract.length);
if (existsSync(join(tmp, "data", "hook.log"))) console.log(readFileSync(join(tmp, "data", "hook.log"), "utf8"));
const read = agent.some((b) => b.includes("Catatan memori yang relevan") && b.includes("test:web"));
const write = existsSync(inbox) && readFileSync(inbox, "utf8").includes("ship-staging");
console.log("read:", read ? "PASS" : "FAIL", "| write:", write ? "PASS" : "FAIL"); process.exit(read && write ? 0 : 1);
