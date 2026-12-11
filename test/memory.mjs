// Offline tests for note lifecycle: supersede + archive/restore, recall ranking, consolidation. Fake local providers only.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { listNotes, listArchive, restoreNote } from "../bin/store.mjs";
import { isDue } from "../bin/consolidate-lib.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// One fake OpenAI-compatible server: extraction prompt -> `extract`, relation prompt -> `classify`.
let extract = [], verdicts = [], failClassify = false, mergeGroups = [];
const srv = createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    const isExtract = b.includes("You extract durable memory lines"), isClassify = b.includes("You compare new memory notes"), isMerge = b.includes("You consolidate memory notes");
    if (isClassify && failClassify) { res.statusCode = 500; return res.end(); }
    const body = isExtract ? JSON.stringify(extract) : isClassify ? JSON.stringify(verdicts) : isMerge ? JSON.stringify(mergeGroups) : "[]";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: body } }], usage: {} }));
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${srv.address().port}`;
const tmp = mkdtempSync(join(tmpdir(), "am-memory-")), mem = join(tmp, "mem"), work = join(tmp, "widget");
mkdirSync(join(mem, "memory"), { recursive: true }); mkdirSync(join(tmp, ".config", "agent-memory"), { recursive: true }); mkdirSync(work);
writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], llm: { baseUrl: url, model: "fake" } }));
process.env.AGENT_MEMORY_HOME = join(tmp, "data"); // isDue tests run in this process too
const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, MEM_ROOTS: mem, AGENT_MEMORY_HOME: join(tmp, "data") };
const run = (script, args, input) => new Promise((res) => {
  const c = spawn(process.execPath, ["--no-warnings", join(root, "bin", script), ...args], { env, cwd: work });
  let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d)); c.on("close", () => res(out)); c.stdin.end(input);
});
const extractRun = () => run("mem-extract.mjs", ["--from", "owner"], "Owner corrected the deploy rule after a failed release.");
const inbox = () => readFileSync(join(mem, "memory", "inbox.md"), "utf8");
const reset = (notes) => { writeFileSync(join(mem, "memory", "inbox.md"), notes.join("\n") + "\n"); };
const cfg = { roots: [mem], inbox: "memory/inbox.md" };

// 1. English: a new rule reverses an old one; the old line moves to archive.md and can be restored.
reset(["- 2026-01-01 [rule] Deploy the widget with docker-compose.traefik.yml on the build host."]);
extract = [{ type: "rule", text: "Do not deploy the widget with docker-compose.traefik.yml; deploy it with helm on the build host.", kw: ["widget", "deploy", "helm"] }];
verdicts = [{ i: 1, verdict: "supersedes", of: 1 }];
let out = JSON.parse(await extractRun());
assert.equal(out.added, 1, out.lines?.join("\n"));
assert.doesNotMatch(inbox(), /Deploy the widget with docker-compose/);
assert.match(inbox(), /Do not deploy the widget/);
const arch = readFileSync(join(mem, "memory", "archive.md"), "utf8");
assert.match(arch.replaceAll("\n", " "), /~~2026-01-01 \[rule\] Deploy the widget with docker-compose\.traefik\.yml on the build host\.~~/);
assert.match(arch, /reason: superseded/);
let entries = listArchive(cfg);
assert.equal(entries.length, 1);
assert.equal(entries[0].target, "memory/inbox.md");
const restored = restoreNote(cfg, entries[0]);
assert.ok(restored.restored);
assert.match(inbox(), /Deploy the widget with docker-compose\.traefik\.yml/);
assert.equal(listArchive(cfg).length, 0);
console.log("ok supersede english + restore");

// 2. Indonesian: the new note reverses the old rule; the classifier also works when the wording differs.
reset(["- 2026-02-02 [rule] Gunakan berkas docker-compose.yml untuk deploy widget di server build."]);
extract = [{ type: "rule", text: "Jangan gunakan docker-compose.yml untuk deploy widget; pakai helm di server build.", kw: ["deploy", "widget", "helm"] }];
verdicts = [{ i: 1, verdict: "supersedes", of: 1 }];
out = JSON.parse(await extractRun());
assert.equal(out.added, 1);
assert.doesNotMatch(inbox(), /Gunakan berkas docker-compose\.yml/);
assert.match(inbox(), /Jangan gunakan docker-compose\.yml/);
assert.match(readFileSync(join(mem, "memory", "archive.md"), "utf8"), /reason: superseded/);
console.log("ok supersede indonesian");

// 3. duplicate: nothing is added and nothing is archived; different: both stay.
reset(["- 2026-03-03 [fact] The widget config file is widget.conf in /srv/widget."]);
extract = [{ type: "fact", text: "The widget config file is widget.conf in /srv/widget.", kw: ["widget", "config"] }];
verdicts = [{ i: 1, verdict: "duplicate", of: 1 }];
out = JSON.parse(await extractRun());
assert.equal(out.added, 0);
assert.equal(inbox().trim().split("\n").length, 1);
extract = [{ type: "fact", text: "The widget log file is widget.log in /srv/widget.", kw: ["widget", "log"] }];
verdicts = [{ i: 1, verdict: "different", of: 1 }];
out = JSON.parse(await extractRun());
assert.equal(out.added, 1);
assert.equal(inbox().trim().split("\n").length, 2);
console.log("ok duplicate and different");

// 4. without the classifier (HTTP error) a plain reworded duplicate is still skipped by tokens.
reset(["- 2026-04-04 [fact] The widget config file is widget.conf in /srv/widget."]);
extract = [{ type: "fact", text: "Widget config file: widget.conf in /srv/widget.", kw: ["widget"] }];
failClassify = true;
out = JSON.parse(await extractRun());
assert.equal(out.added, 0, out.lines?.join("\n"));
failClassify = false;
console.log("ok offline fallback dedupe");


// 5. recall ranking: unrelated gets nothing, the repo being worked on comes first, newer wins a tie, archive is hidden.
const note = (date, text, repo) => `- ${date} [rule] ${text} (kw: x) · by: main | via: fake | repo: ${repo} | ref: t | from: model`;
reset([
  note("2025-01-01", "Deploy the widget service with helm on the build host.", "widget"),
  note("2026-12-01", "Deploy the widget service with kubectl on the laptop.", "other"),
  note("2025-02-02", "Gamma delta settings live in gamma.conf.", "widget"),
  note("2026-11-01", "Gamma delta settings live in gamma.conf.", "widget"),
]);
mkdirSync(join(mem, "memory"), { recursive: true });
writeFileSync(join(mem, "memory", "archive.md"), `# Archive\n\n- 2026-12-01 [archived] ~~2026-01-01 [fact] Zanzibar lunch menu recipe is private.~~ · archived: 2026-12-01 | reason: superseded | file: memory/inbox.md\n`);
const find = (q) => run("mem-find.mjs", [q, "-n", "5", "--cwd", work]);
out = await find("widget deploy service");
assert.match(out.split("\n")[0], /helm on the build host/, "the repo being worked on comes first");
assert.match(out, /kubectl on the laptop/);
let lines = (await find("gamma delta")).trim().split("\n");
assert.equal(lines.length, 2);
assert.match(lines[0], /2026-11-01/, "newer note wins the tie");
assert.equal((await find("zanzibar")).trim(), "no match", "archived notes are not recalled");
assert.equal((await find("lunch menu recipe")).trim(), "no match", "an unrelated task gets no notes");
console.log("ok recall ranking");

// 6. consolidation: similar notes merge into one rule, originals are archived, the period is honoured, disable works.
writeFileSync(join(mem, "memory", "archive.md"), "# Archive\n");
reset([
  note("2026-05-01", "Deploy widget with helm on the build host.", "widget"),
  note("2026-06-01", "Widget deploy uses helm on the build host.", "widget"),
  note("2026-05-02", "Run widget tests with npm run test:widget.", "widget"),
  note("2026-06-02", "The widget test command is npm run test:widget.", "widget"),
  note("2026-06-03", "Unrelated note about lunch.", "other"),
]);
mergeGroups = [
  { of: [1, 2], type: "rule", text: "Deploy widget with helm on the build host.", kw: ["deploy", "widget", "helm"] },
  { of: [3, 4], type: "rule", text: "Run widget tests with npm run test:widget.", kw: ["test", "widget"] },
];
let res = JSON.parse(await run("consolidate.mjs", ["--now"], ""));
assert.equal(res.merged, 2, JSON.stringify(res));
assert.equal(res.archived, 4);
assert.equal(inbox().trim().split("\n").length, 3, "two merged rules plus the unrelated note");
assert.match(inbox(), /Deploy widget with helm on the build host\./);
assert.match(inbox(), /npm run test:widget/);
let archivedNow = listArchive(cfg);
assert.equal(archivedNow.length, 4);
assert.ok(archivedNow.every((a) => a.reason === "consolidated"));
console.log("ok consolidation");

// 7. period and disable: default weekly from the last run, configurable, disabled stops scheduled runs; --now still runs.
const stateFile = join(tmp, "data", "consolidate.json");
writeFileSync(stateFile, JSON.stringify({ lastRun: new Date().toISOString() }));
assert.equal(isDue({ consolidate: {} }), false, "not due right after a run");
writeFileSync(stateFile, JSON.stringify({ lastRun: new Date(Date.now() - 8 * 864e5).toISOString() }));
assert.equal(isDue({ consolidate: {} }), true, "weekly by default");
assert.equal(isDue({ consolidate: { periodDays: 30 } }), false, "period is configurable");
assert.equal(isDue({ consolidate: { enabled: false } }), false, "disable stops scheduled runs");
writeFileSync(stateFile, JSON.stringify({ lastRun: new Date(Date.now() - 8 * 864e5).toISOString() }));
reset([note("2026-05-01", "Deploy widget with helm on the build host.", "widget"), note("2026-06-01", "Widget deploy uses helm on the build host.", "widget"), note("2026-05-02", "Run widget tests with npm run test:widget.", "widget"), note("2026-06-02", "The widget test command is npm run test:widget.", "widget")]);
writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], llm: { baseUrl: url, model: "fake" }, consolidate: { enabled: false } }));
mergeGroups = [];
res = JSON.parse(await run("consolidate.mjs", [], ""));
assert.equal(res.skipped, "disabled");
res = JSON.parse(await run("consolidate.mjs", ["--now"], ""));
assert.equal(res.merged, 0, "run now works even when disabled");
writeFileSync(join(tmp, ".config", "agent-memory", "config.json"), JSON.stringify({ roots: [mem], llm: { baseUrl: url, model: "fake" } }));

// 8. the prompt hook schedules the run: an old lastRun starts a detached consolidation, no daemon.
reset([note("2026-05-01", "Deploy widget with helm on the build host.", "widget"), note("2026-06-01", "Widget deploy uses helm on the build host.", "widget"), note("2026-05-02", "Run widget tests with npm run test:widget.", "widget"), note("2026-06-02", "The widget test command is npm run test:widget.", "widget")]);
mergeGroups = [{ of: [1, 2], type: "rule", text: "Deploy widget with helm on the build host.", kw: ["deploy", "widget"] }];
writeFileSync(stateFile, JSON.stringify({ lastRun: new Date(Date.now() - 8 * 864e5).toISOString() }));
await run("agent-memory.mjs", ["hook", "prompt"], JSON.stringify({ session_id: "cron", cwd: work, prompt: "widget deploy helm build host" }));
for (let i = 0; i < 50; i++) {
  if (existsSync(stateFile) && JSON.parse(readFileSync(stateFile, "utf8")).lastResult?.merged === 1) break;
  await new Promise((r) => setTimeout(r, 100));
}
assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).lastResult?.merged, 1, "the hook must start consolidation when due");
console.log("ok consolidation schedule");
srv.closeAllConnections(); srv.close();
