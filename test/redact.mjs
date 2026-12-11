// Offline: redaction patterns (what must go, what must survive) and deny / localOnly.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { redact, listed, isLocal, lineText } from "../bin/hook-lib.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// fake values, assembled so secret scanners do not flag the file
const gone = {
  "mail budi.santoso@contoh.co.id ya": "budi.santoso",
  "wa 081234567890.": "081234567890",
  "telp +62 812-3456-7890": "3456",
  "call +1 (415) 555-0132": "555",
  "rekening 1234567890": "1234567890",
  "kartu 4111 1111 1111 1111": "1111",
  "NIK: 3201234567890001": "3201234567890001",
  "bayar Rp 1.500.000 besok": "500.000",
  "total Rp25rb": "25",
  "budget IDR 2,000,000": "000",
  "cost $1,250.50 now": "250",
  "sekitar 300 USD": "300",
  "password=abc12": "abc12",
  "PASSWD : hunter2": "hunter2",
  'client_secret: "x y"': "x y",
  '"token": "t0"': "t0",
  "API_KEY=k9": "k9",
  ["key sk-" + "a".repeat(20)]: "aaaa",
  ["blob " + "Ab3".repeat(12)]: "Ab3Ab3",
  "a <private>rahasia sekali</private> b": "rahasia",
  "a <private>tanpa penutup": "penutup",
  ["-----BEGIN " + "PRIVATE KEY-----\nMIIabc\n-----END " + "PRIVATE KEY-----"]: "MIIabc",
};
for (const [input, secret] of Object.entries(gone)) assert.ok(!redact(input).includes(secret), `leaked: ${input} -> ${redact(input)}`);

for (const keep of [
  "C:/Users/me/orca/workspaces/agent-memory/agent-memory-hooks/bin/mem-find.mjs",
  "~/.config/deepseek/key and .claude/settings.json.bak-20261210093000",
  "2026-12-09 14:30, 2026-12-09T14:30:00.123Z", "version 2.2.6, v10.19045.1, node >=22.5",
  "claude-haiku-5-5 gpt-6-luna deepseek-v4.1-flash claude-sonnet-4-5-20250929 us.anthropic.claude-haiku-4-5-20251001-v1:0",
  "very-long-kebab-case-document-name-about-memory-2026.md", "npm i react@18.3.1, git@github.com:org/repo.git",
  "max_tokens: 400, run $1 and ${HOME}, port 127.0.0.1:11434, item #12, 50000 chunks",
]) assert.equal(redact(keep), keep);
assert.equal(redact(redact("password=abc")), redact("password=abc"));
assert.equal(lineText(JSON.stringify({ message: { role: "user", content: "<private>x</private>" } })), "");

assert.ok(listed({ paths: [join(tmpdir(), "a")] }, join(tmpdir(), "a", "b"), "main"));
assert.ok(!listed({ paths: [join(tmpdir(), "a")] }, join(tmpdir(), "ab"), "main"));
assert.ok(listed({ bots: ["hr"] }, tmpdir(), "hr"));
assert.ok(isLocal("http://localhost:11434/v1") && isLocal("http://[::1]:1/v1") && !isLocal("https://api.deepseek.com") && !isLocal("http://localhost.evil.com") && !isLocal(undefined));

// end to end with a fake local provider: what reaches the model and what reaches disk
let got = "", calls = 0;
const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
  const extract = b.includes("You extract durable memory lines");
  if (extract) { got += b; calls++; }
  res.end(JSON.stringify({ choices: [{ message: { content: extract ? JSON.stringify([{ type: "fact", text: "Mail ani@contoh.com about deploys <private>zzz</private>", kw: ["deploy"] }]) : "[]" } }] })); }); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const home = mkdtempSync(join(tmpdir(), "am-")), mem = join(home, "mem"), work = join(home, "work");
mkdirSync(join(home, ".config", "agent-memory"), { recursive: true }); mkdirSync(work);
const config = (extra) => writeFileSync(join(home, ".config", "agent-memory", "config.json"), JSON.stringify({ llm: { baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, model: "fake" }, ...extra }));
const env = { ...process.env, HOME: home, USERPROFILE: home, MEM_ROOTS: mem, AGENT_MEMORY_HOME: join(home, "data") };
const run = (script, args, input) => new Promise((res) => {
  const c = spawn(process.execPath, ["--no-warnings", join(root, "bin", script), ...args], { env, cwd: work });
  let out = ""; c.stdout.on("data", (d) => (out += d)); c.on("close", () => res(out)); c.stdin.end(input);
});
const stop = (id) => run("agent-memory.mjs", ["hook", "stop", "--sync"], JSON.stringify({ session_id: id, cwd: work, messages: [{ role: "user", content: "deploy notes <private>topsecret</private> Rp 9.000 " + "x ".repeat(300) }] }));

config({}); await stop("a");
assert.equal(calls, 1); assert.ok(!got.includes("topsecret") && !got.includes("9.000"));
const inbox = readFileSync(join(mem, "memory", "inbox.md"), "utf8");
assert.ok(inbox.includes("[REDACTED] about deploys") && !inbox.includes("ani@") && !inbox.includes("zzz"), inbox);

config({ deny: { paths: [work] } }); await stop("b");
config({ deny: { bots: ["main"] } }); await stop("c");
assert.equal(calls, 1); assert.ok(!existsSync(join(home, "data", "done", "b")));

// localOnly: remote llm gets nothing, local llm is fine
config({ localOnly: { paths: [work] }, llm: { baseUrl: "https://example.invalid/v1", model: "x" } });
assert.match(await run("mem-extract.mjs", [], "something durable"), /"skipped":"localOnly"/);
config({ localOnly: { paths: [work] } }); await stop("d");
assert.equal(calls, 2);

// omp/pi send only the new messages of each run: the second run must not be cut off by the first run's length
config({});
const inc = (n) => run("agent-memory.mjs", ["hook", "stop", "--sync"], JSON.stringify({ session_id: "inc", cwd: work, incremental: true, messages: [{ role: "user", content: `run ${n} ` + "y ".repeat(300) }] }));
await inc(1); await inc(2);
assert.equal(calls, 4);
srv.close();
console.log("ok redact");
