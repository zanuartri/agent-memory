# agent-memory

Shared memory for AI coding agents, kept as plain Markdown files.
Hooks load the notes that match your first prompt into the session, and write short lessons back when the session stops.
A local dashboard (loopback only) shows notes, the archive, recent hook errors, provider balances and settings.
A model (cloud or local) writes the lessons; search is keyword-based (BM25 over SQLite FTS5), with optional embeddings, and needs no server or database to run.

## Requirements
- Node.js 22.5 or newer (uses the built-in `node:sqlite`). No npm dependencies, so there is nothing to install.
- macOS, Linux or Windows. The test suite runs on Windows in this repository; macOS and Linux are not tested by the author yet (see "Not verified").
- For writing lessons: an OpenAI-compatible chat endpoint (DeepSeek, OpenRouter, Ollama, LM Studio, llama.cpp, vLLM). Reading works without one; with `embed` configured it needs an embedding endpoint.

## Install
1. **Get the code and run the tests**
   ```sh
   git clone <this repo> agent-memory
   cd agent-memory
   npm test
   ```
2. **Config.** Copy an example into the user config directory.
   macOS / Linux:
   ```sh
   mkdir -p ~/.config/agent-memory ~/.config/deepseek
   cp config.examples/deepseek.json ~/.config/agent-memory/config.json
   ```
   Windows PowerShell:
   ```powershell
   New-Item -ItemType Directory -Force -Path "$HOME/.config/agent-memory","$HOME/.config/deepseek" | Out-Null
   Copy-Item config.examples/deepseek.json "$HOME/.config/agent-memory/config.json"
   ```
   For a local model, copy `config.examples/ollama.json` or `config.examples/lmstudio.json` instead (no key needed).
3. **Key file.** Put the API key in the file named by `llm.keyFile`, one line, nothing else. On macOS/Linux make it private: `chmod 600 ~/.config/deepseek/key`. The key is read at runtime and is never printed, and the config only names the file.
4. **Install hooks** for the harnesses you use:
   ```sh
   node bin/agent-memory.mjs install claude        # or codex | omp | pi | opencode
   node bin/agent-memory.mjs install all           # every harness above
   node bin/agent-memory.mjs install all --dry-run # preview, writes nothing
   ```
   `install` copies `bin/` and `package.json` to `~/.agent-memory/app` and points the hooks there, so you can move or delete the checkout afterwards. Install is idempotent, keeps your other hooks, and saves a timestamped `.bak-` copy of any settings file it edits.
5. **Verify**
   ```sh
   node bin/agent-memory.mjs status                  # which harnesses have hooks
   node bin/mem-find.mjs "test suite" -n 5           # search your memory
   echo "Always run the focused test file, not the full suite." | node bin/mem-extract.mjs --from owner --dry   # preview a lesson, writes nothing
   node bin/agent-memory.mjs dashboard              # http://127.0.0.1:20130, loopback only
   ```
   Start a new session in a harness and ask something that a note covers. The injected context begins with `Catatan memori yang relevan` ("relevant memory notes"); writer metadata is left out of the injected lines, except `(from owner)`.

Memory roots are folders that contain `MEMORY.md` and/or `memory/`. Set them with `roots` in the config or with `MEM_ROOTS=a,b`. `AGENT_MEMORY_BOT` overrides `bot`.

### Install per harness

| Harness | `install` name | Hook file it writes | Notes |
|---|---|---|---|
| Claude Code | `claude` | `~/.claude/settings.json` | JSON hooks (`UserPromptSubmit`, `Stop`); your existing hooks stay |
| Codex | `codex` | `~/.codex/hooks.json` | After installing, approve the new hooks in Codex once or they do not run. `--ephemeral` sessions have no transcript, so nothing is written |
| omp | `omp` | `~/.omp/agent/extensions/agent-memory.ts` | Extension file; refuses to replace a file it did not write |
| pi | `pi` | `~/.pi/agent/extensions/agent-memory.ts` | Same extension, same rule |
| opencode 2 | `opencode` | `~/.config/opencode/plugins/agent-memory.js` | Server plugin, no plugin dependency to resolve |
| Command Code | - | - | Not supported |

`node bin/agent-memory.mjs status` shows which of these currently have the hook. `uninstall <name|all>` removes only the entries and files agent-memory wrote.

## Configuration
`~/.config/agent-memory/config.json` is the only file that decides where text goes and where notes live:

| Path | What it is |
|---|---|
| `~/.config/agent-memory/config.json` | Settings: memory roots, model, embedding, consolidation, balances, `deny`/`localOnly` rules |
| API key file named by `llm.keyFile`, `embed.keyFile` or a balance provider's `keyFile` | Key, read from the file at runtime, never printed or sent to the dashboard |
| `~/.agent-memory/` | Default memory root: `MEMORY.md` (curated) and `memory/` (`inbox.md` is staging, `archive.md` keeps replaced lines) |
| `~/.agent-memory/app/` | Copy of the hook code, made by `install` |
| `~/.agent-memory/hook.log` | Hook errors (hooks always exit 0, so check this file when nothing happens) |
| `~/.agent-memory/embed-cache.json` | Embedding vectors, outside `memory/` |
| `~/.agent-memory/consolidate.json` | Last consolidation run; the first check only writes a baseline |
| `~/.agent-memory/balances-cache.json` | Last balance values, reused for `balances.fetchMinutes` |

A minimal config (see `config.examples/` for more):
```json
{
  "roots": ["~/.agent-memory"],
  "bot": "main",
  "llm": {
    "baseUrl": "https://api.deepseek.com",
    "model": "deepseek-flash",
    "keyFile": "~/.config/deepseek/key",
    "extraBody": { "thinking": { "type": "disabled" } }
  },
  "gates": []
}
```
A project-local `agent-memory.config.json` in the current directory can only add `deny` and `localOnly` entries. Everything else in it (`llm`, `embed`, `gates`, `roots`, `inbox`, `hook`, `bot`) is ignored, because a cloned repository must not decide where your key and notes are sent.

Consolidation is on by default and runs at most once per `periodDays` (default 7), started from the read hook and detached:
```json
"consolidate": { "enabled": true, "periodDays": 7 }
```
The first check after installation writes `consolidate.json` as a baseline instead of merging immediately. `node bin/agent-memory.mjs consolidate --now` (or **Run now** in the dashboard) ignores the period and the enabled flag; `--dry` prints the merge without writing.

Balances are optional generic provider endpoints. Every provider is fetched with its key in the `Authorization` header; `path` is a dot path into the JSON response (without it, the first number under a key matching `balance|credit|remaining|total` is used):
```json
"balances": {
  "enabled": true,
  "fetchMinutes": 15,
  "providers": [
    { "name": "DeepSeek", "url": "https://api.deepseek.com/user/balance",
      "keyFile": "~/.config/deepseek/key", "path": "balance_infos.0.total_balance",
      "lowBelow": 5, "unit": "USD" }
  ]
}
```
Nothing is fetched while `enabled` is false or the provider list is empty. Values are cached for `fetchMinutes`, so opening the dashboard does not hit providers each time.

## Dashboard
```sh
node bin/agent-memory.mjs dashboard [--port 20130] [--no-open]
```
It serves one page on `http://127.0.0.1:<port>` and runs in the foreground until Ctrl+C. It shows notes and the archive, lets you add an owner note, archive or restore a line, shows recent `hook.log` errors, balances, and settings for the writer, the decision gate and embeddings (base URL, key file path, model, effort) with a Test button. Effort is sent as `reasoning_effort` on chat requests. Settings changes are written to `config.json` after a timestamped backup; changing the embedding endpoint or model asks before the next search re-embeds every note. Keys are read on the server and never returned to the page.

Security: it binds `127.0.0.1` only, rejects a `Host` or `Origin` that is not loopback on that port, rejects cross-site requests, and accepts only `application/json` POSTs. Do not expose the port or put it behind a proxy.

`agent-memory dashboard` needs the `bin/` checkout, or the copy in `~/.agent-memory/app` after `install`.

## What leaves the machine
Nothing leaves the machine for a plain keyword read. Requests are made only by the hooks and scripts below, to the endpoints named in your config (examples use `https://api.deepseek.com`, `https://openrouter.ai/api/v1`, or `http://localhost:11434/v1`):

| Action | What is sent | Destination |
|---|---|---|
| Read hook, no `embed` | nothing (BM25 runs locally) | - |
| Read hook, `embed` set | the keywords and the whole first prompt, redacted and capped at 4,000 characters | `embed.baseUrl` |
| Write hook | the last 6,000 characters of new user and assistant text, plus the notes recalled at the start of the session (marked as already known), all redacted; under 400 characters of session text nothing is sent | `llm.baseUrl` |
| `hook.expandKeywords: true` | the first 1,500 characters of the prompt, redacted | `llm.baseUrl` |
| Optional gate | the first 2,000 characters of the session text, redacted | each `gates[].url` |
| Embedding index | each note chunk, with its path relative to the memory root, redacted and capped at 2,000 characters | `embed.baseUrl` |

No telemetry, no update check, no analytics. The model provider you configure sees that text under its own terms. Keys travel only in the `Authorization` header of those requests.

## Privacy and redaction
`redact()` in `bin/hook-lib.mjs` runs on text before it goes to a model and again on every line before it is saved. It removes `<private>...</private>` blocks, keys and tokens, private-key blocks, `password|secret|token|api_key = value`, emails, phone numbers, long numbers and money amounts.

For text that must not leave the machine, use these instead of relying on the patterns:
```json
{ "deny": { "paths": ["~/work/hr"], "bots": ["finance"] },
  "localOnly": { "paths": ["~/work/client-x"], "bots": [] } }
```
- `deny`: the write hook does not process the session at all, and no embedding call is made for the session or for notes under that path.
- `localOnly`: text is only sent if the endpoint is `localhost`, `127.0.0.1` or `::1`. A local proxy that forwards to a cloud model is not detected.
- A path covers everything under it. Project-local configs cannot remove entries, only add them.

**Limits of redaction.** It matches patterns, not meaning:
- Names, addresses, health or salary facts written in plain words pass through.
- Secrets in unusual shapes pass: spaced or split, under another label, inside a sentence, or random strings with no digit.
- Short numbers without a currency or phone shape pass. Long numbers are redacted even when they are not secrets (timestamps, large IDs).
- It does not rewrite memory files you already have, and it cannot see what the harness sends to its own model.

Do not point memory roots at folders with secrets. Review `inbox.md` before promoting anything.

### Local-only use
Set both `llm` and `embed` to a local endpoint, then forbid everything else:
```json
{
  "roots": ["~/.agent-memory"],
  "llm": { "baseUrl": "http://localhost:11434/v1", "model": "qwen3:4b-instruct", "extraBody": { "think": false } },
  "embed": { "baseUrl": "http://localhost:11434/v1", "model": "bge-m3" },
  "localOnly": { "paths": ["~/.agent-memory", "~/work"], "bots": [] }
}
```
Run the models that the config names with Ollama or LM Studio first. With `localOnly`, the write hook skips any session whose path is covered and the read hook makes no embedding call. BM25 search keeps working.

## How it works
- **Read (first prompt of a session):** 3-5 keywords are taken from the prompt (Indonesian and English stopwords removed), and `mem-find` fetches candidates. A note is used only if at least 40% of the query terms match (`2 of 5`, `1 of 2`), so one accidental word in a long unrelated prompt injects nothing. Ranking puts notes for the current repository first, then prefers newer notes with a slow freshness decay, so a recent note wins a tie and a repository match outranks a year-old note from elsewhere. Matches are injected as context, redacted, capped at 6,000 characters. Optional `hook.expandKeywords: true` adds one small LLM call for bilingual keywords and falls back silently.
- **Write (session stop):** the last ~6,000 characters of new user and assistant text (tool results dropped) go to `mem-extract`, detached. The model returns 0-3 short imperative lines with provenance: `by | via | repo | ref | from (owner|model)`. Only facts that should still matter in a month are asked for, written in English. When the notes search finds candidates, a cheap model call classifies each new line as `duplicate`, `supersedes` or `different` (English and Indonesian examples are handled); a superseded line moves to `memory/archive.md` with `~~...~~`, a reason and a date, and the new line is written. Duplicates and rewordings are dropped; without a verdict, or with `embed` configured, notes that mean the same in other words or another language are dropped too (cosine >= `embed.dedupeAbove`, default 0.8, unless they add a path or number; skips are logged to `hook.log`). Lines land in `memory/inbox.md`. Sessions with under 400 new characters are skipped.
- **No echo:** notes recalled into a session are removed from the session text sent to `mem-extract`, listed to it as already known, and added to its duplicate check, so the session cannot write an already-recalled note back as a reworded line.
- **Archive:** `memory/archive.md` holds replaced lines in a restorable form: `- <date> [archived] ~~<original>~~ · archived: <date> | reason: <superseded|consolidated|owner> | ... | file: <original file>`. Search, the read hook and consolidation ignore it. Restore a line from the dashboard; the `~~` markers are stripped and the text is appended back to its original file. Deleting `archive.md` is safe if you do not want the history.
- **Consolidation:** a weekly pass (configurable, on by default) asks the writer to merge groups of similar notes. Merged originals go to `memory/archive.md` with reason `consolidated`, the merged line is appended to `inbox.md`, and a lock file prevents overlapping runs. It needs at least 4 notes; missing state only records a baseline. Failures are logged and the period still advances, so one bad model response does not retry on every prompt.
- **Review:** `inbox.md` is staging. Read it, then move good lines into `MEMORY.md`. Provenance lets you find and remove a bad lesson and tell owner corrections (`from:owner`) apart from model guesses (`from:model`).

Manual use:
```sh
node bin/mem-find.mjs "windows test suite" -n 5 repo:web from:owner
node bin/mem-extract.mjs --bot dev --repo web --ref "item #12" --from owner < summary.txt
```
Tell your agents (AGENTS.md, a skill or the system prompt): *"Before starting, run mem-find with 2-4 keywords of the task, in both the owner's language and English. At the end, pipe a summary to mem-extract."*

## Measured result
One experiment, one run per cell. Read path: `agent-memory hook prompt` with a temporary home; answers: model `utama` through a local OpenAI-compatible router; ten public synthetic notes and ten questions written from them, plus five unrelated tasks. Without memory: **0/10 correct**. With memory injected by the read hook: **10/10 correct**. Of the five unrelated tasks, **5/5** got no injected context (the relevance gate dropped every one). This shows that the hook, the gate and the stored notes work for these questions; with one run per cell it is not a benchmark of the model, and it says nothing about other notes, models or harnesses. No personal data was used.

## Models
`mem-extract` speaks the OpenAI chat-completions format. See `config.examples/`.
- **Cloud:** DeepSeek `deepseek-flash` with thinking disabled, or any other OpenAI-compatible endpoint. Keep the system prompt stable so provider caching applies.
- **Local:** Ollama or LM Studio with a small instruct model (3-4B, or 7-8B on Apple Silicon). Local models of that size are less precise: check `--dry` output before trusting them.
- **Gate (optional):** a decision model answers "is there anything durable here?" before extraction. See `config.examples/with-decision-gate.json`. Without a gate the extractor can return `[]` by itself.

## Embedding search (optional)
Keyword search misses notes worded differently from the prompt. Add an OpenAI-compatible `/embeddings` endpoint to the config to rank by meaning too:
```json
"embed": { "baseUrl": "https://openrouter.ai/api/v1", "model": "baai/bge-m3", "keyFile": "~/.config/openrouter/key" }
```
Local with Ollama (`bge-m3`, no key): see `config.examples/embed-ollama.json`. Without `embed`, nothing changes.
- Results are cosine similarity merged with BM25 (the 2 best keyword hits are always kept). The read hook embeds the whole first prompt.
- Vectors are cached in `~/.agent-memory/embed-cache.json`, outside `memory/`. Only new or changed chunks are embedded. More than 64 new chunks are indexed in a background process; until it finishes, search uses what is cached.
- Any failure (network, HTTP error, no balance, 5 s timeout) falls back to BM25 and is logged to `hook.log`.
- With a cloud endpoint, your notes and first prompts leave the machine, redacted (see the limits above). `deny` (session or notes folder) stops the calls; `localOnly` allows them only to a localhost endpoint.

## Update and uninstall
Update:
```sh
git pull
node bin/agent-memory.mjs install all     # refreshes ~/.agent-memory/app
```

### Versioning
Releases use semantic versions and annotated tags (`v0.1.0`, `v0.1.1`, ...); see [CHANGELOG.md](CHANGELOG.md) for what changed.
`node bin/agent-memory.mjs --version` prints the version of the checkout (or of `~/.agent-memory/app` after `install`).
To stay on a release instead of tracking `main`: `git fetch --tags && git checkout v0.1.0`, then reinstall the hooks.

Uninstall hooks:
```sh
node bin/agent-memory.mjs uninstall all
```
This removes only the hook entries and extension files that agent-memory wrote (it leaves other hooks alone). Your memory files stay. To remove everything, also delete `~/.agent-memory/app` (the copy of the code), `~/.agent-memory/{seen,done,recalled}`, `embed-cache.json` and `hook.log`, and, only if you want to lose your notes, the memory folder itself.

## Tests
```sh
npm test                                  # offline: search, dedupe, supersede, recall ranking, consolidation, dashboard, redaction, embeddings
node test/live-write.mjs claude --run-live   # write path with the real CLI + model (needs auth and a DeepSeek key)
node test/live-write.mjs codex --run-live
node test/live-ext.mjs pi --run-live         # read + write plumbing for omp/pi with a local fake provider
node test/live-ext.mjs omp --run-live
node test/live-opencode.mjs --run-live
```
The live tests build temporary homes, memory roots and hook state; they never touch your real config or notes. The read-only checks for Claude and Codex are `test/live-claude.mjs --run-live` and `test/live-codex.mjs --run-live`.

## Not included, on purpose
Graphs, a vector database, a background daemon. The dashboard and weekly consolidation are included; promoting curated lines from `inbox.md` into `MEMORY.md` is still manual.

## Not verified
- macOS and Linux installs (paths use `~` and `homedir()`, but the test suite ran on Windows only).
- Codex, Claude Code, omp, pi and opencode 2 with long real sessions; the tests use short prompts.
- Write-back with a real model for omp, pi and opencode 2 (only plumbing is tested).
- The dashboard was exercised in headless Chromium on Windows (notes, search, archive/restore, theme, settings load); other browsers and macOS/Linux are untested.
- Command Code: not implemented.
