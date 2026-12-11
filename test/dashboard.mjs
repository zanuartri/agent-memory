// Offline dashboard tests: loopback-only guard, notes/search/archive/restore, new note, settings, balances, provider test.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "sk-test-0123456789abcdef0123";

// fake provider: chat, embeddings and a balance endpoint
const provider = createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/balance") return res.end(JSON.stringify({ data: { total: 5.5 } }));
    if (req.url.endsWith("/embeddings")) return res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
    res.end(JSON.stringify({ choices: [{ message: { content: "[]" } }] }));
  });
});
await new Promise((r) => provider.listen(0, "127.0.0.1", r));
const P = `http://127.0.0.1:${provider.address().port}`;

const tmp = mkdtempSync(join(tmpdir(), "am-dash-")), mem = join(tmp, "mem"), data = join(tmp, "data");
mkdirSync(join(mem, "memory"), { recursive: true }); mkdirSync(join(tmp, ".config", "agent-memory"), { recursive: true }); mkdirSync(data);
writeFileSync(join(tmp, "key.txt"), KEY + "\n");
const note = (d, t, repo = "-") => `- ${d} [fact] ${t} (kw: x) · by: main | via: fake | repo: ${repo} | ref: t | from: model`;
writeFileSync(join(mem, "memory", "inbox.md"), [note("2026-12-10", "Widget config lives in widget.conf."), note("2026-12-09", "Deploy notes are in deploy.md.")].join("\n") + "\n");
const cfgFile = join(tmp, ".config", "agent-memory", "config.json");
const cfgObj = () => JSON.parse(readFileSync(cfgFile, "utf8"));
writeFileSync(cfgFile, JSON.stringify({
  roots: [mem],
  llm: { baseUrl: `${P}/v1`, model: "fake", keyFile: join(tmp, "key.txt") },
  embed: { baseUrl: `${P}/v1`, model: "fake" },
  balances: { enabled: true, fetchMinutes: 60, providers: [{ name: "fake", url: `${P}/balance`, keyFile: join(tmp, "key.txt"), path: "data.total", lowBelow: 10, unit: "USD" }] },
}));
const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, MEM_ROOTS: mem, AGENT_MEMORY_HOME: data };
const child = spawn(process.execPath, ["--no-warnings", join(root, "bin", "dashboard.mjs"), "--port", "0", "--no-open"], { env, cwd: tmp });
let log = "";
child.stdout.on("data", (d) => (log += d)); child.stderr.on("data", (d) => (log += d));
const url = await new Promise((ok, bad) => {
  const t = setTimeout(() => bad(new Error("dashboard did not start: " + log)), 10000);
  const poll = setInterval(() => { const m = log.match(/dashboard: (http:\/\/127\.0\.0\.1:\d+)/); if (m) { clearInterval(poll); clearTimeout(t); ok(m[1]); } }, 30);
});
const port = Number(new URL(url).port);
const api = async (path, body, headers = {}) => {
  const r = await fetch(url + path, body ? { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) } : { headers });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
try {
  // page and state; keys never leave the server
  let html = await fetch(url + "/").then((r) => r.text());
  assert.match(html, /agent-memory/); assert.match(html, /prefers-reduced-motion/);
  let s = await api("/api/state");
  assert.equal(s.status, 200);
  assert.equal(s.body.notes.length, 2);
  assert.equal(s.body.settings.writer.keyFile, join(tmp, "key.txt"));
  assert.ok(!JSON.stringify(s.body).includes(KEY), "the key must never be in a response");
  assert.equal(s.body.balances.providers[0].value, 5.5);
  assert.equal(s.body.balances.providers[0].low, true);

  // loopback guard: foreign Host, foreign Origin, cross-site
  const foreignHost = await new Promise((ok, bad) => {
    const r = request({ host: "127.0.0.1", port, path: "/api/state", headers: { Host: "evil.example" } }, (x) => { x.resume(); ok(x.statusCode); });
    r.on("error", bad); r.end();
  });
  assert.equal(foreignHost, 403, "foreign Host must be rejected");
  assert.equal((await api("/api/note", { text: "x" }, { Origin: "http://evil.example" })).status, 403, "foreign Origin must be rejected");
  assert.equal((await api("/api/note", { text: "x" }, { Origin: url })).status, 200, "same-origin POST is allowed");
  assert.equal((await fetch(url + "/api/note", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415, "POST must be JSON");

  // new note, archive, restore
  s = await api("/api/note", { type: "rule", text: "Use the focused dashboard test." });
  assert.equal(s.status, 200);
  assert.match(readFileSync(join(mem, "memory", "inbox.md"), "utf8"), /Use the focused dashboard test/);
  const first = (await api("/api/state")).body.notes[0];
  let a = await api("/api/archive", { rel: first.rel, index: first.index });
  assert.equal(a.status, 200); assert.equal(a.body.ok, true);
  assert.ok(a.body.notes.every((n) => n.text !== first.text));
  const arc = (await api("/api/state")).body.archived[0];
  assert.equal((await api("/api/restore", { rel: arc.rel, index: arc.index })).status, 200);
  assert.match(readFileSync(join(mem, "memory", "inbox.md"), "utf8"), new RegExp(first.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  // settings: written to config.json, no key material echoed, backup made
  const newCfg = { writer: { baseUrl: `${P}/v1`, keyFile: join(tmp, "key.txt"), model: "fake2", effort: "low" }, gate: { url: "", keyFile: "", model: "", effort: "" }, embed: { baseUrl: `${P}/v1`, model: "fake-embed", keyFile: "" }, consolidate: { enabled: true, periodDays: 14 }, balances: { enabled: false, fetchMinutes: 30, providers: [] } };
  const saved = await api("/api/settings", newCfg);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.settings.writer.model, "fake2");
  assert.ok(!JSON.stringify(saved.body).includes(KEY));
  const disk = cfgObj();
  assert.equal(disk.llm.model, "fake2"); assert.equal(disk.llm.effort, "low");
  assert.equal(disk.embed.model, "fake-embed");
  assert.equal(disk.consolidate.periodDays, 14);
  assert.equal(disk.balances.enabled, false);
  assert.ok(readdirSync(join(tmp, ".config", "agent-memory")).some((f) => f.includes(".bak-")), "a backup must be written");

  // provider test buttons and balance refresh (re-enable balances with a fresh config)
  let t = await api("/api/test", { kind: "chat", baseUrl: `${P}/v1`, model: "fake" });
  assert.equal(t.body.ok, true);
  t = await api("/api/test", { kind: "embed", baseUrl: `${P}/v1`, model: "fake" });
  t = await api("/api/test", { kind: "gate", url: `${P}/gate`, model: "fake" });
  assert.equal(t.body.ok, true);
  disk.balances = { enabled: true, fetchMinutes: 60, providers: [{ name: "fake", url: `${P}/balance`, path: "data.total", lowBelow: 10 }] };
  writeFileSync(cfgFile, JSON.stringify(disk));
  const bal = await api("/api/balances/refresh", {});
  assert.equal(bal.body.providers[0].value, 5.5);
  assert.equal(bal.body.providers[0].low, true);

  // run now: a fake model returns no merges, the state file records the run
  writeFileSync(join(mem, "memory", "inbox.md"), [1, 2, 3, 4].map((i) => note("2026-12-10", `Similar widget note ${i} about helm.`)).join("\n") + "\n");
  const c = await api("/api/consolidate", {});
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.merged, 0, JSON.stringify(c.body));
  assert.ok(existsSync(join(data, "consolidate.json")));
  console.log("ok dashboard");
} finally {
  child.kill();
  provider.closeAllConnections(); provider.close();
}
