// Live test for omp and pi (read: note reaches the provider request; write: agent_end -> mem-extract -> temp inbox.md): node test/live-ext.mjs <omp|pi> --run-live   (needs the CLI installed; NO model account needed)
// Installs the extension in a temp home, points the harness at a local fake OpenAI-compatible server, and asserts the
// provider request contains the injected memory note. Proves plumbing, not model behaviour (the extractor is faked too).
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
if (!process.argv.includes("--run-live")) { console.log("skipped (pass --run-live)"); process.exit(0); }
const h = process.argv[2];
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "am-live-"));
let seen = "", extracted = 0;
const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
  if (b.includes("You extract durable memory lines")) { extracted++; res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify([{ type: "rule", text: "Always deploy the staging service with `make ship-staging` before production.", kw: ["deploy"] }]) } }] })); }
  seen += b;
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ch = (d, f) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
  res.end(ch({ role: "assistant", content: "ok" }, null) + ch({}, "stop") + "data: [DONE]\n\n"); }); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${srv.address().port}/v1`;
spawnSync(process.execPath, ["--no-warnings", join(root, "bin", "agent-memory.mjs"), "install", h, "--home", tmp], { stdio: "inherit" });
const agentDir = join(tmp, `.${h}`, "agent"); const ext = join(agentDir, "extensions", "agent-memory.ts");
const prov = { baseUrl: url, api: "openai-completions", apiKey: "x", models: [{ id: "fake" }] };
writeFileSync(join(agentDir, h === "pi" ? "models.json" : "models.yml"), h === "pi" ? JSON.stringify({ providers: { fake: prov } }) :
  `providers:\n  fake:\n    baseUrl: ${url}\n    api: openai-completions\n    apiKey: x\n    models:\n      - id: fake\n`);
const mem = join(tmp, "mem"); cpSync(join(root, "examples", "memory-sample"), mem, { recursive: true });
const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, AGENT_MEMORY_HOME: join(tmp, "data"), MEM_ROOTS: mem, PI_CODING_AGENT_DIR: agentDir };
const cwd = join(tmp, "work"); mkdirSync(cwd);
mkdirSync(join(tmp, ".config", "agent-memory"), { recursive: true });
writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ llm: { baseUrl: url, model: "fake-extractor" } }));
const q = "How to run the web tests on Windows? " + "For context, we deploy staging before production every time. ".repeat(8);
const r = await new Promise((res) => { const c = spawn(h, ["--model", "fake/fake", "-p", "--no-extensions", "-e", ext, `"${q}"`], { env, cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = ""; c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d)); const t = setTimeout(() => c.kill(), 90000); c.on("close", (status) => { clearTimeout(t); res({ status, stdout, stderr }); }); });
const inbox = join(mem, "memory", "inbox.md");
for (let i = 0; i < 60 && !existsSync(inbox); i++) await new Promise((s) => setTimeout(s, 500));
srv.close();
console.log(r.status, r.stdout, r.stderr.slice(-400), "provider bytes:", seen.length, "seen:", existsSync(join(tmp, "data", "seen")));
const read = /Catatan memori yang relevan/.test(seen) && /test:web/.test(seen) && existsSync(join(tmp, "data", "seen"));
const write = extracted > 0 && existsSync(inbox) && readFileSync(inbox, "utf8").includes("ship-staging");
console.log("read:", read ? "PASS" : "FAIL", "| write:", write ? "PASS" : "FAIL"); process.exit(read && write ? 0 : 1);
