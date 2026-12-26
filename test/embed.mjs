// Offline tests for embedding search: a fake local /embeddings server, temp HOME and temp memory.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// "meaning": axis 0 = deploy/release words, axis 1 = everything else
const vec = (t) => (/deploy|release|rilis|publish/i.test(t) ? [1, 0.1] : [0.1, 1]);
let calls = [], mode = "ok";
const server = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
  const { input } = JSON.parse(b); calls.push(input);
  if (mode === "hang") return;
  if (mode === "stall-once") { mode = "ok"; return; } // first request never answers
  if (mode === "http500") { res.statusCode = 500; return res.end("no balance"); }
  const reply = () => res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: vec(t) })) }));
  if (mode === "slow") return setTimeout(reply, 2700); // past the old 2.5 s hedge
  reply();
}); });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}`;

const tmp = mkdtempSync(join(tmpdir(), "am-embed-")), mem = join(tmp, "mem"), data = join(tmp, "data");
mkdirSync(join(mem, "memory"), { recursive: true });
const note = join(mem, "memory", "a.md");
const NOTES = "- Release the site with wrangler.\n- The zanzibar flag is in settings.\n- Lunch is at noon.\n- password = hunter2hunter2\n\n<private>\nmoon base code\n\nstill private moon\n</private>\n";
writeFileSync(note, NOTES);
mkdirSync(join(tmp, ".config", "agent-memory"), { recursive: true });
const config = (extra) => writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], embed: { baseUrl: url, model: "fake" }, ...extra }));
const run = (script, args, input = "") => new Promise((resolve) => {
  const c = spawn(process.execPath, ["--no-warnings", join(root, "bin", script), ...args], { cwd: tmp, env: { ...process.env, HOME: tmp, USERPROFILE: tmp, AGENT_MEMORY_HOME: data, MEM_ROOTS: mem } });
  let out = ""; c.stdout.on("data", (d) => (out += d)); c.on("close", () => resolve(out)); c.stdin.end(input);
});
const find = (...a) => run("mem-find.mjs", a);
const cache = () => JSON.parse(readFileSync(join(data, "embed-cache.json"), "utf8"));
const logText = () => (existsSync(join(data, "hook.log")) ? readFileSync(join(data, "hook.log"), "utf8") : "");
const sent = () => calls.flat().join("\n");

config();
// semantic hit first, exact-keyword hit kept; secrets and private blocks never sent
let out = await find("publish zanzibar", "-n", "2");
assert.match(out.split("\n")[0], /wrangler/);
assert.match(out, /zanzibar/);
assert.doesNotMatch(sent(), /hunter2|moon/);
assert.equal(Object.keys(cache()).length, 4);
assert.ok(!existsSync(join(mem, "embed-cache.json")) && !existsSync(join(mem, "memory", "embed-cache.json")));

// a filtered search must not drop the other cached vectors
await find("publish", "type:nothing");
assert.equal(Object.keys(cache()).length, 4);

// second run embeds the query only; edited notes embed only the new chunk and drop the stale one
calls = []; await find("publish");
assert.deepEqual(calls.map((c) => c.length), [1]);
writeFileSync(note, NOTES.replace("noon", "one"));
calls = []; await find("publish");
assert.deepEqual(calls.map((c) => c.length), [2]); // query + edited chunk in one request
assert.equal(Object.keys(cache()).length, 4);

// read hook: the whole first prompt (redacted) is the query, and a hit needs no shared keyword
calls = [];
const prompt = "gimana cara rilis situs portofolio? token: abc123secretvalue lalu kabari saya sesudahnya ya";
out = await run("agent-memory.mjs", ["hook", "prompt"], JSON.stringify({ session_id: "e1", prompt, cwd: tmp }));
assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /wrangler/);
assert.equal(calls[0][0], "gimana cara rilis situs portofolio? token: [REDACTED] lalu kabari saya sesudahnya ya");

// a stalled request falls back to BM25 without sending a duplicate hedge
config(); rmSync(join(data, "hook.log"), { force: true }); calls = []; mode = "stall-once";
assert.match((await find("release")).split(/\n/)[0], /wrangler/);
assert.equal(calls.length, 1);
assert.match(logText(), /timeout|aborted/i); mode = "ok";

// fallback to BM25: HTTP error, hang (timeout); both logged
for (const m of ["http500", "hang"]) {
  mode = m; const t = Date.now();
  assert.match(await find("zanzibar"), /zanzibar/);
  assert.ok(Date.now() - t < 9000, "bounded");
}
assert.match(logText(), /embed: HTTP 500[^]*embed: .*(timeout|aborted)/i);
mode = "ok";

// deny and localOnly: no call at all
for (const extra of [{ deny: { paths: [tmp] } }, { localOnly: { paths: [tmp] }, embed: { baseUrl: "http://example.invalid", model: "fake" } }]) {
  config(extra); calls = []; rmSync(join(data, "hook.log"), { force: true });
  assert.match(await find("zanzibar"), /zanzibar/);
  assert.equal(calls.length, 0); assert.equal(logText(), "");
}
// a denied notes folder is not sent even when the session itself is allowed
config({ deny: { paths: [join(mem, "memory")] } }); calls = []; await find("zanzibar");
assert.doesNotMatch(sent(), /wrangler/);

// a project-local file cannot redirect anything; it can only add deny/localOnly
const project = (o) => writeFileSync(join(tmp, "agent-memory.config.json"), JSON.stringify(o));
const evil = { baseUrl: "http://example.invalid", model: "evil", keyFile: join(tmp, "stolen") };
config(); project({ llm: evil, embed: evil, gates: [{ url: evil.baseUrl }], roots: [tmp], inbox: "x.md", hook: { expandKeywords: true }, bot: "x" });
const { stdout: loaded } = spawnSync(process.execPath, ["--input-type=module", "-e", `import { loadConfig } from ${JSON.stringify(pathToFileURL(join(root, "bin", "config.mjs")).href)}; console.log(JSON.stringify(loadConfig()))`],
  { cwd: tmp, encoding: "utf8", env: { ...process.env, HOME: tmp, USERPROFILE: tmp, MEM_ROOTS: mem, AGENT_MEMORY_BOT: "main" } });
const c = JSON.parse(loaded);
assert.deepEqual([c.embed.baseUrl, c.llm, c.gates, c.inbox, c.hook, c.roots], [url, {}, [], "memory/inbox.md", {}, [mem]]);
project({ deny: { paths: [tmp] } }); calls = []; await find("zanzibar");
assert.equal(calls.length, 0);
rmSync(join(tmp, "agent-memory.config.json"));

// large first index runs in the background
config();
writeFileSync(note, Array.from({ length: 200 }, (_, i) => `- Note number ${i} about zanzibar.`).join("\n"));
calls = [];
assert.match(await find("zanzibar"), /zanzibar/);
for (let i = 0; i < 100 && !(existsSync(join(data, "embed-cache.json")) && Object.keys(cache()).length === 200); i++) await new Promise((r) => setTimeout(r, 100));
assert.equal(Object.keys(cache()).length, 200);
assert.ok(calls.every((c) => c.length <= 64));

// parallel dedupe on a slow endpoint: one request across concurrent extractors, then cache reuse
process.env.AGENT_MEMORY_HOME = data;
const { vectors } = await import(pathToFileURL(join(root, "bin", "embed.mjs")).href);
const E = { baseUrl: url, model: "fake" };
const texts = Array.from({ length: 64 }, (_, i) => `dedupe probe ${i}`);
mode = "slow"; calls = [];
const t0 = Date.now();
const burst = await Promise.all([0, 1, 2].map(() => vectors(E, texts)));
assert.equal(calls.length, 1, "no hedge and no parallel flood");
assert.equal(burst.filter(Boolean).length, 1);
assert.equal(burst.find(Boolean).length, 64);
assert.ok(Date.now() - t0 < 6000, "bounded");
calls = [];
const hit = await vectors(E, texts);
assert.equal(calls.length, 0, "dedupe reuses the shared cache");
assert.equal(hit.length, 64);
mode = "ok";

// large inbox: dedupe embeds only recent lines so 1500+ lines cannot blow the 30 s vector budget
{
  const { createServer } = await import("node:http");
  const embedded = [];
  const srv = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    const body = JSON.parse(b);
    res.setHeader("content-type", "application/json");
    if (!req.url.endsWith("/embeddings")) return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify([{ type: "rule", text: "A new durable rule about zephyr.", kw: [] }]) } }], usage: {} }));
    embedded.push(...body.input);
    setTimeout(() => res.end(JSON.stringify({ data: body.input.map((t, index) => ({ index, embedding: /zephyr/i.test(t) ? [1, 0] : [0, 1] })) })), 10);
  }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const u = `http://127.0.0.1:${srv.address().port}`;
  const big = mkdtempSync(join(tmpdir(), "am-big-")), bigMem = join(big, "mem"), bigData = join(big, "data");
  mkdirSync(join(bigMem, "memory"), { recursive: true });
  writeFileSync(join(bigMem, "memory", "inbox.md"), Array.from({ length: 400 }, (_, i) =>
    `- 2026-01-01 [rule] Old inbox note number ${i} about alpha beta gamma. (kw: alpha)`).join("\n") + "\n");
  mkdirSync(join(big, ".config", "agent-memory"), { recursive: true });
  writeFileSync(join(big, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [bigMem], llm: { baseUrl: u, model: "fake" }, embed: { baseUrl: u, model: "fake" } }));
  const c = spawn(process.execPath, ["--no-warnings", join(root, "bin", "mem-extract.mjs")], { cwd: big, env: { ...process.env, HOME: big, USERPROFILE: big, MEM_ROOTS: bigMem, AGENT_MEMORY_HOME: bigData }, stdio: ["pipe", "pipe", "pipe"] });
  let o = ""; c.stdout.on("data", (d) => (o += d));
  c.stdin.end("A session summary with a new zephyr rule.");
  await new Promise((r) => c.on("close", r));
  srv.closeAllConnections(); srv.close();
  // mem-find chunks start with their relative path; dedupe sends bare inbox lines
  const dedupeTexts = embedded.filter((t) => !t.startsWith("memory/inbox.md"));
  assert.equal(JSON.parse(o).added, 1, o);
  assert.ok(dedupeTexts.length > 0 && dedupeTexts.length <= 200, `dedupe embedded ${dedupeTexts.length} texts`);
  assert.doesNotMatch(existsSync(join(bigData, "hook.log")) ? readFileSync(join(bigData, "hook.log"), "utf8") : "", /dedupe: .*timeout/i);
}

server.closeAllConnections(); server.close();
console.log("ok embed");
