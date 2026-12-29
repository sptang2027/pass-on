---
name: pass-on
description: Local-first hot session handoff and working memory for AI coding agents. Use when handing off a heavy conversation into a fresh window, resuming an unfinished task from a previous session or another agent (Antigravity / Codex / Claude Code / Cursor), saving a dead-end list or cross-project lesson, or opening the Pass On Relay Chain board.
---

# Pass On — Hot Session Handoff & Working Memory

Use the `pass-on` MCP server tools to keep working memory compact across sessions and coding agents without dumping raw chat transcripts:

1. **Resume work in a new session**: Call `handoff_catalog` to inspect the ultra-short active task list for the current project (plus recent 48h cross-project milestones), then call `handoff_get` only for the matching `handoffId` or `chainId`.
2. **Hot handoff to a fresh window (convergence-first & lossless pointers)**: Call `handoff_relay` with concise yet complete `title`, `goal` (final converged intent & background — discard superseded early exploration), `userPreferences` (user tastes, red lines, communication habits), `decisions`, `deadEnds` (both rejected directions and technical dead ends), `progressSummary` (what this session already built plus current state), `nextSteps`, and **`keyFiles`** (up to 12 `{ path, role }` entries indexing authoritative Markdown specs and key code files touched so the fresh window locates any module on demand without blind-scanning the repo), plus optional `chainId` / `seenItRefs`. Local git status is captured automatically. In Antigravity, the spawned fresh main window defaults to inheriting the previous window's exact model and thinking effort (from the latest `PLANNER_RESPONSE.model`, while subagents dispatched inside the new window still choose models/effort independently by task difficulty); in Codex / Claude Code / Cursor, it saves to the shared local store (`~/.local/share/pass-on`) so the next fresh session claims it immediately.
3. **Close out finished tasks**: Call `handoff_update_status` with `status: "completed"` so finished tasks leave the active catalog.
4. **Save reusable cross-project pitfalls**: Call `lesson_save` with `scope: "global"` only for generic, non-private lessons.
5. **Open visual Relay Chain board**: Call `open_pass_on_board`.
