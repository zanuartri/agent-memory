// Offline tests: keywords, transcript tail, idempotent install/uninstall, hook output shape, recalled notes are not written back.
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, cpSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { keywords, lineText, redact, listed, isLocal } from "../bin/hook-lib.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = (home, input, ...a) => spawnSync(process.execPath, ["--no-warnings", join(root, "bin", "agent-memory.mjs"), ...a], { input, encoding: "utf8",
  env: { ...process.env, HOME: home, USERPROFILE: home, MEM_ROOTS: join(root, "examples", "memory-sample") } });

assert.deepEqual(keywords("tolong cek bagaimana windows test suite dijalankan"), ["windows", "test", "suite", "dijalankan"]);
assert.ok(keywords("fix the very long sentence about kunci secret handling in mem-find.mjs please", 3).includes("mem-find.mjs"));
// Orca worker prompt: preamble ids (orca_session_id, UUIDs, task_/ctx_ ids) must not become keywords; only the text after "=== TASK ===" counts
{
  const orca = `You are a dispatched worker.\nYour coordinator's Orca session ID is: orca_session_id:00000000-1111-2222-3333-444444444444\nYour task ID is: task_0123456789ab\n=== CLI COMMANDS ===\nsend --task-id task_0123456789ab\n=== TASK ===\nFix the Widget API keyword lookup in hook-lib.mjs.`;
  const kw = keywords(orca);
  assert.deepEqual(kw.filter((k) => /orca|task_|ctx_|[0-9a-f]{8}-/.test(k)), []);
  assert.ok(kw.includes("widget") && kw.includes("hook-lib.mjs"), kw.join(" "));
}
assert.match(lineText(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }, { type: "tool_result", content: "BIG" }] } })), /^user: hi$/);
assert.equal(lineText(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "BIG" }] } })), "");

assert.equal(lineText(JSON.stringify({ message: { role: "user", content: "preamble rules\n=== TASK ===\nfix it" } })), "user: fix it");
assert.equal(lineText(JSON.stringify({ payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context> <cwd>x</cwd>" }] } })), "");

const home = mkdtempSync(join(tmpdir(), "am-"));
mkdirSync(join(home, ".claude")); const sf = join(home, ".claude", "settings.json");
const other = { hooks: { Stop: [{ hooks: [{ type: "command", command: "orca-hook" }] }] }, theme: "x" };
writeFileSync(sf, JSON.stringify(other));
cli(home, "", "install", "claude"); cli(home, "", "install", "claude");
let s = JSON.parse(readFileSync(sf, "utf8"));
assert.equal(s.hooks.Stop.length, 2); assert.equal(s.hooks.UserPromptSubmit.length, 1); assert.equal(s.theme, "x");
assert.ok(readdirSync(join(home, ".claude")).some((f) => f.includes(".bak-")));
// install copies bin/ + package.json to <home>/.agent-memory/app and points hooks there; reinstall refreshes the copy; dry-run copies nothing
{
  const app = join(home, ".agent-memory", "app"), appCli = join(app, "bin", "agent-memory.mjs").replaceAll("\\", "/");
  assert.ok(s.hooks.Stop.some((g) => g.hooks.some((h) => h.command.includes(appCli))), "hook must point at the app copy");
  assert.ok(readFileSync(join(app, "bin", "mem-find.mjs"), "utf8").length > 0 && readFileSync(join(app, "package.json"), "utf8").includes("agent-memory"));
  writeFileSync(join(app, "bin", "mem-find.mjs"), "stale");
  cli(home, "", "install", "claude");
  assert.notEqual(readFileSync(join(app, "bin", "mem-find.mjs"), "utf8"), "stale", "reinstall must refresh the copy");
  const dry = mkdtempSync(join(tmpdir(), "am-dry-"));
  cli(dry, "", "install", "claude", "--dry-run", "--home", dry);
  assert.equal(readdirSync(dry).includes(".agent-memory"), false, "dry-run must not copy");
}
assert.match(cli(home, "", "status").stdout, /claude: installed/);
cli(home, "", "uninstall", "claude");
assert.deepEqual(JSON.parse(readFileSync(sf, "utf8")), other);
cli(home, "", "install", "codex", "--dry-run");
assert.match(cli(home, "", "status").stdout, /codex: not installed/);

const ev = JSON.stringify({ session_id: "s1", prompt: "how to run the windows test suite", hook_event_name: "UserPromptSubmit" });
const out = JSON.parse(cli(home, ev, "hook", "prompt").stdout);
assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
assert.match(out.hookSpecificOutput.additionalContext, /^Catatan memori yang relevan \(kalau[^\n]*\):\n.*focused web test/s);
assert.equal(cli(home, ev, "hook", "prompt").stdout, "", "once per session");
assert.equal(cli(home, "garbage", "hook", "prompt").status, 0, "never fails");
console.log("ok hooks");
// stop with messages[] (omp/pi path): marker records progress, short text skipped
const sh = mkdtempSync(join(tmpdir(), "am-")); const msgs = [{ role: "user", content: "x".repeat(300) }, { role: "assistant", content: [{ type: "text", text: "y".repeat(300) }] }];
const env2 = { ...process.env, HOME: sh, USERPROFILE: sh, AGENT_MEMORY_HOME: join(sh, "d"), MEM_ROOTS: join(root, "examples", "memory-sample") };
spawnSync(process.execPath, ["--no-warnings", join(root, "bin", "agent-memory.mjs"), "hook", "stop", "--sync"], { input: JSON.stringify({ session_id: "m1", messages: msgs }), env: env2 });
assert.ok(readdirSync(join(sh, "d", "done")).includes("m1"));
assert.equal(cli(home, "", "install", "commandcode").status, 1);
cli(home, "", "install", "opencode");
assert.match(readFileSync(join(home, ".config", "opencode", "plugins", "agent-memory.js"), "utf8"), /^\/\/ @agent-memory[^]*agent-memory\.mjs/);
assert.doesNotMatch(readFileSync(join(home, ".config", "opencode", "plugins", "agent-memory.js"), "utf8"), /__[A-Z]+__/);
cli(home, "", "uninstall", "opencode");
console.log("ok stop");

const { slim } = await import("../bin/hook-lib.mjs");
assert.equal(slim("a:1  - fact (x) (kw: k) · by: main | from: model\nb:2  - rule (kw: k) · by: main | from: owner\nc:3  - cut (kw: k) · by: ma…\nd:4  - plain"),
  "a:1  - fact (x)\nb:2  - rule (from owner)\nc:3  - cut\nd:4  - plain");
console.log("ok slim");

// A recalled note must not be echoed back: it is cut from the session text and listed to the extractor as already known.
{
  let sent = "";
  const srv = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    sent += JSON.parse(b).messages.at(-1).content;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "[]" } }], usage: {} }));
  }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const h = mkdtempSync(join(tmpdir(), "am-recall-")), mem = join(h, "mem");
  cpSync(join(root, "examples", "memory-sample"), mem, { recursive: true });
  mkdirSync(join(h, ".config", "agent-memory"), { recursive: true });
  writeFileSync(join(h, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], llm: { baseUrl: `http://127.0.0.1:${srv.address().port}`, model: "fake" } }));
  const env = { ...process.env, HOME: h, USERPROFILE: h, AGENT_MEMORY_HOME: join(h, "data"), MEM_ROOTS: mem };
  const args = (...a) => ["--no-warnings", join(root, "bin", "agent-memory.mjs"), "hook", ...a];
  const ctx = JSON.parse(spawnSync(process.execPath, args("prompt"), { input: JSON.stringify({ session_id: "r1", prompt: "how to run the windows test suite" }), env, encoding: "utf8" }).stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /focused web test/, "the sample note must be recalled");
  await new Promise((r) => {
    const c = spawn(process.execPath, args("stop", "--sync"), { env, stdio: ["pipe", "ignore", "inherit"] });
    c.stdin.end(JSON.stringify({ session_id: "r1", messages: [{ role: "user", content: ctx }, { role: "assistant", content: "ok ".repeat(300) }] }));
    c.on("close", r);
  });
  srv.closeAllConnections(); srv.close();
  assert.ok(sent.includes("ok ok"), "the rest of the session must still reach the extractor");
  assert.doesNotMatch(sent, /Catatan memori yang relevan/, "the injected block must not appear as session text");
  assert.match(sent, /These notes were already shown to this session[^\n]*\n- [^\n]*focused web test/, "the extractor must be told the note is known");
  console.log("ok recall is not rewritten");
}
