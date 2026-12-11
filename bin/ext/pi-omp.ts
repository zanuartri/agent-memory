// @agent-memory (managed by `agent-memory install`; do not edit, reinstall instead)
// Works for omp and pi: before_agent_start returns a custom message (context injection), agent_end feeds the transcript to mem-extract.
import { spawnSync } from "node:child_process";
const CLI = "__CLI__";
const sid = `ext-${process.pid}-${Date.now()}`;
const run = (ev: string, payload: object) => {
  try { return spawnSync("node", [CLI, "hook", ev], { input: JSON.stringify({ session_id: sid, harness: "__HARNESS__", ...payload }), encoding: "utf8", timeout: 15000 }).stdout; } catch { return ""; }
};
export default function (pi: any) {
  pi.on("before_agent_start", async (event: any) => {
    try {
      const out = run("prompt", { prompt: event.prompt });
      const ctx = out && JSON.parse(out).hookSpecificOutput?.additionalContext;
      if (ctx) return { message: { customType: "agent-memory", content: ctx, display: false } };
    } catch {}
  });
  pi.on("agent_end", async (event: any) => {
    try { run("stop", { messages: event.messages, incremental: true }); } catch {}
  });
}
