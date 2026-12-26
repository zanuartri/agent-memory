// Smoke test, no network: mem-find over the sample home, filters, and the "no match" path.
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const noConfig = join(tmpdir(), "am-no-config");
const find = (...a) => spawnSync(process.execPath, ["--no-warnings", join(root, "bin", "mem-find.mjs"), ...a], { encoding: "utf8", env: { ...process.env, HOME: noConfig, USERPROFILE: noConfig, MEM_ROOTS: join(root, "examples", "memory-sample") } }).stdout; // temp HOME: never the user's config
assert.match(find("windows test suite"), /focused web test/);
assert.match(find("kunci secret"), /own file/);
assert.match(find("reply", "from:owner"), /Indonesian/);
assert.doesNotMatch(find("reply", "from:model"), /Indonesian/);
assert.match(find("zzzz-nothing"), /no match/);
console.log("ok");

// mem-extract dedupe, offline: a fake local LLM returns 4 items. Two are rewordings of the same note (one skipped),
// one differs in a path detail (kept), one is a third rewording (skipped). Expect 2 lines in the inbox.
{
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const widget = "/srv/shared/example/bin/widget-api";
  const items = [
    { type: "fact", text: `The Widget API script lives at ${widget} on build-host`, kw: ["widget"] },
    { type: "fact", text: `Widget API script is at ${widget} on build-host.`, kw: ["widget"] },
    { type: "fact", text: `Find the Widget API script under ${widget} on build-host`, kw: ["widget"] },
    { type: "fact", text: `The Widget API script lives at ${widget}2 on build-host`, kw: ["widget"] },
  ];
  const server = createServer((req, res) => { req.resume(); req.on("end", () => { res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(items) } }], usage: {} })); }); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = mkdtempSync(join(tmpdir(), "am-dedupe-")), mem = join(tmp, "mem");
  mkdirSync(mem);
  mkdirSync(join(tmp, ".config", "agent-memory"), { recursive: true });
  writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], llm: { baseUrl: `http://127.0.0.1:${server.address().port}`, model: "fake" } }));
  const child = spawn(process.execPath, ["--no-warnings", join(root, "bin", "mem-extract.mjs")], { cwd: tmp, env: { ...process.env, HOME: tmp, USERPROFILE: tmp, MEM_ROOTS: mem }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = ""; child.stdout.on("data", (d) => (stdout += d));
  child.stdin.end("Set up the Widget API script location and confirmed it on build-host.");
  await new Promise((r) => child.on("close", r));
  server.close();
  const res = JSON.parse(stdout);
  assert.equal(res.added, 2, stdout);
  const inbox = readFileSync(join(mem, "memory", "inbox.md"), "utf8");
  assert.match(inbox, /widget-api2 /);
  assert.equal(inbox.split("\n").filter((l) => l.includes("widget-api ") || l.endsWith("widget-api")).length, 1);
  console.log("ok dedupe");

  // meaning dedupe: a fake /embeddings where every "deploy" note means the same thing, in any language.
  // The Indonesian rewording is skipped, a new path is kept; if embeddings fail, token overlap still writes.
  const note = "Deploy the site with the compose file docker-compose.traefik.yml";
  items.splice(0, items.length,
    { type: "rule", text: "Pakai berkas docker-compose.traefik.yml saat deploy situs", kw: [] },
    { type: "rule", text: "Deploy staging with docker-compose.staging.yml", kw: [] });
  let broken = false;
  const llm = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (!req.url.endsWith("/embeddings")) return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(items) } }], usage: {} }));
    if (broken) { res.statusCode = 500; return res.end(); }
    res.end(JSON.stringify({ data: JSON.parse(b).input.map((t, index) => ({ index, embedding: /deploy/i.test(t) ? [1, 0] : [0, 1] })) }));
  }); });
  await new Promise((r) => llm.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${llm.address().port}`;
  writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], llm: { baseUrl: url, model: "fake" }, embed: { baseUrl: url, model: "fake" } }));
  for (const [fail, added] of [[false, 1], [true, 2]]) {
    broken = fail;
    rmSync(join(tmp, "data"), { recursive: true, force: true }); // isolate the embedding cache so an endpoint error is exercised
    writeFileSync(join(mem, "memory", "inbox.md"), `- 2026-01-01 [rule] ${note} (kw: x)\n`);
    const c = spawn(process.execPath, ["--no-warnings", join(root, "bin", "mem-extract.mjs")], { cwd: tmp, env: { ...process.env, HOME: tmp, USERPROFILE: tmp, MEM_ROOTS: mem, AGENT_MEMORY_HOME: join(tmp, "data") }, stdio: ["pipe", "pipe", "pipe"] });
    let o = ""; c.stdout.on("data", (d) => (o += d));
    c.stdin.end("Deploy notes.");
    await new Promise((r) => c.on("close", r));
    assert.equal(JSON.parse(o).added, added, o);
  }
  llm.closeAllConnections(); llm.close();
  console.log("ok meaning dedupe");
}
