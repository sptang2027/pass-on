<div align="center">
  <img src="./assets/logo.svg" width="84" height="84" alt="Pass On Logo" />
  <h1>Pass On</h1>
  <p><strong>Hot session handoff and cross-project working memory for AI coding agents — zero external dependencies.</strong></p>
  <p>
    <a href="./README.md">简体中文</a> ·
    <a href="./README_EN.md"><b>English</b></a>
  </p>
</div>

---

## Why Pass On?

Long coding sessions bloat context windows, burn tokens on every turn, and degrade after repeated compactions — yet opening a fresh chat wipes out your decisions and makes the new session repeat dead ends.

**Pass On (v0.2.0)** bridges fresh sessions across **Antigravity, Codex, Claude Code, and Cursor** using a single zero-dependency local store (`Node.js >= 22.13` built-in `node:sqlite` + human-readable Markdown mirrors):

- **Layer-1 Progressive Disclosure (<100-word catalog)**: `SessionStart` stays completely silent when there are no active tasks; when active chains exist, it injects only a tiny index so unrelated new chats pay near-zero overhead.
- **Convergent Lossless Handoff Briefs + `keyFiles` Index**: Distills final converged intent, user preferences, settled decisions, and dead ends into a rich 1,200–1,800-character brief while discarding abandoned early detours. Attaches `{ path, role }` pointers for authoritative files so the fresh window reads zero extra files upfront and jumps straight to the right file on demand, with first-message anti-loop protection.
- **Natural Language Triggers & Two-Mode Adaptive Reminders**: Say "start a fresh window", "switch to a new chat", or "context is too long" — no commands to memorize. Runs two adaptive heaviness profiles with 4 scenario-tailored whispers and cooldown (zero popups): standalone mode whispers gently at 78% / post-compaction climb, while coexisting with **AGY Plus** automatically yields the first high-water alert to AGY Plus's 75%/90% toast (which gains a native **Relay with Pass On** button) and intervenes only after repeated compactions. Reply `"ok"` to hand off immediately.
- **Exact Model & Thinking-Effort Inheritance**: When spawning a fresh Antigravity window automatically, Pass On reads the exact source model ID and reasoning effort (e.g. `gemini-4-neon-high`) so the main successor window continues seamlessly while leaving subagent model selection independent.
- **Cross-Tool Live Rescue**: Even without a prior handoff, when one client hits a quota wall or stalls, Pass On extracts live local state so another window or tool can take over immediately.
- **Zero-Token Cold-Start Scanner & Automatic Supersession**: Scans existing local handoff and recent active conversations on first open (100% local, zero tokens) to assemble linked Relay Chains; saving a new leg automatically supersedes the previous active leg so stale progress never misleads future sessions.
- **4-Theme Visual Relay Chain Board**: Built-in MCP App side pane and standalone `--board` server in Apollo, Mint, Sky, and Glass themes (light/dark adaptive, with built-in release update check) matching **AGY Plus / Agent Finder / Agent Mark / Seen It**.

---

## Quick Start

Requires **Node.js >= 22.13** (zero external dependencies — no `npm install` needed).

```bash
git clone https://github.com/sptang2027/pass-on.git
cd pass-on

# Install into Antigravity
node scripts/install-plugin.mjs

# Install into Codex (safely merges UserPromptSubmit hook)
node scripts/install-codex-plugin.mjs

# Launch standalone visual board
node src/cli.mjs --board
```

### Claude Code / Cursor (MCP)

Point any MCP-compatible client to the same local entry script to share one live store:

```json
{
  "mcpServers": {
    "pass-on": {
      "command": "node",
      "args": ["/path/to/pass-on/src/cli.mjs"]
    }
  }
}
```

### Verification

```bash
node --test --test-timeout=30000 tests/*.test.mjs
```

---

## Companion Tools (Modular · Use Independently)

All tools below are independent repositories that work standalone or combine into a complete **Monitor → Find → Mark → Remember → Relay** loop:

| Tool | What it solves |
| --- | --- |
| [**agy-plus**](https://github.com/sptang2027/agy-plus) | **Monitor** — Quota &amp; context dual-ring HUD, Google AI Studio API spend/budget tracker, and 75%/90% `/compact` + Pass On handoff toast |
| [**agent-finder**](https://github.com/sptang2027/agent-finder) | **Find** — Cross-desktop edge fisheye timeline, pre-compact history recovery, and cross-conversation full-text search |
| [**agent-mark**](https://github.com/sptang2027/agent-mark) | **Mark** — Cross-desktop non-blocking inline, paragraph &amp; native voice annotations, linked directly with `agent-finder` |
| [**seen-it**](https://github.com/sptang2027/seen-it) | **Remember** — Local memory for watched videos, links, docs &amp; reference images to skip re-reads and save tokens |
| **pass-on** *(this repo)* | **Relay** — Hot session handoff into fresh windows &amp; cross-project working memory; automatically attaches **Seen It** reference pointers when installed |
| [**agy-zh**](https://github.com/sptang2027/agy-zh) | Real-time EN/ZH localization orb for Antigravity Desktop &amp; IDE (archived once native Chinese ships) |
| [**agy-region-unblock**](https://github.com/sptang2027/agy-region-unblock) | Region-check fix (`403`/`400`) and No-TUN smart proxy routing for Antigravity |

---

## Storage &amp; Privacy

All state stays 100% local under `~/.local/share/pass-on/` (override via `PASS_ON_HOME`) as both a SQLite index and human-readable Markdown mirrors. Zero cloud telemetry.

## License

[MIT](./LICENSE)
