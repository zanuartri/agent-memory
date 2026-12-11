# Changelog

## 0.1.0

First public release.

- Read hook: keyword (BM25) recall of `MEMORY.md` and `memory/` notes, optionally merged with embeddings; relevance gate, repo-first ranking.
- Write hook: extracts 0-3 durable lessons per session through any OpenAI-compatible chat endpoint, with duplicate/supersede classification and an archive for replaced notes.
- Hooks for Claude Code, Codex, omp, pi and opencode 2.
- Local dashboard: notes, archive, hook errors, balances and settings.
- Optional weekly consolidation. No daemon, no npm dependencies, Node.js >= 22.5.
