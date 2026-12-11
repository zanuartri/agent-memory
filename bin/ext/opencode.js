// @agent-memory (managed by `agent-memory install`; do not edit, reinstall instead)
// OpenCode 2 server plugin (plain object, so no @opencode/plugin dependency to resolve).
// prompt hook -> look up notes; context hook -> push them into system; session.execution.succeeded -> feed new text to mem-extract.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const CLI = "__CLI__";
const log = (m) => { try { const d = process.env.AGENT_MEMORY_HOME ?? join(homedir(), ".agent-memory"); mkdirSync(d, { recursive: true }); appendFileSync(join(d, "hook.log"), `${new Date().toISOString()} __HARNESS__: ${m}\n`); } catch {} };
const run = (ev, payload) => new Promise((resolve) => {
  const c = spawn("node", [CLI, "hook", ev], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 15000 });
  let out = "";
  c.stdout.on("data", (d) => (out += d));
  c.on("error", (e) => { log(e.message); resolve(""); });
  c.on("close", () => resolve(out));
  c.stdin.end(JSON.stringify({ harness: "__HARNESS__", ...payload }));
});

export default {
  id: "agent-memory",
  async setup(ctx) {
    // ponytail: in memory, so a server restart mid-session drops the note; persist it if that matters
    const notes = new Map();
    const where = async (sessionID) => { try { return (await ctx.session.get({ sessionID })).location.directory; } catch { return ctx.location.directory; } };
    await ctx.session.hook("prompt", async (event) => {
      try {
        const out = await run("prompt", { session_id: event.sessionID, cwd: await where(event.sessionID), prompt: event.prompt.text });
        const note = out && JSON.parse(out).hookSpecificOutput?.additionalContext;
        if (note) notes.set(event.sessionID, note);
      } catch (e) { log(`prompt: ${e.message}`); }
    });
    await ctx.session.hook("context", (event) => {
      const note = notes.get(event.sessionID);
      if (note) event.system.push({ type: "text", text: note });
    });
    const stop = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.execution.succeeded"], signal: stop.signal })) {
        try {
          const { sessionID } = event.data;
          const messages = (await ctx.session.context({ sessionID }))
            .filter((m) => m.type === "user" || m.type === "assistant")
            .map((m) => ({ role: m.type, content: m.type === "user" ? m.text : m.content }));
          await run("stop", { session_id: sessionID, cwd: await where(sessionID), messages });
        } catch (e) { log(`stop: ${e.message}`); }
      }
    })().catch((e) => log(`events: ${e.message}`));
    return () => stop.abort();
  },
};
