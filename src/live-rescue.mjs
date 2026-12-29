import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureGitSnapshot } from './git-context.mjs';
import { evaluateHeaviness, fallbackLimit } from './heaviness.mjs';
import { readLatestConversationTail } from './history-scanner.mjs';
import { normalizeProject } from './store.mjs';

const CHUNK_BYTES = 32 * 1024;
const WORKSPACE_PATTERNS = [
  /\[agy-fast startup snapshot\]\s*Workspace:\s*([^\r\n]+)/i,
  /Active Workspaces:\s*\r?\n\s*-\s*([^\r\n]+)/i,
  /Command Working Directory:\s*([^\r\n]+)/i,
];

function cleanExcerpt(text, maxLen = 220) {
  const clean = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function readBoundedHeadAndTail(filePath, chunkBytes = CHUNK_BYTES) {
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) return { headText: '', tailText: '', stat };
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    if (stat.size <= chunkBytes * 2) {
      const buf = Buffer.allocUnsafe(stat.size);
      const read = fs.readSync(fd, buf, 0, stat.size, 0);
      const full = buf.subarray(0, read).toString('utf8');
      return { headText: full, tailText: full, stat };
    }
    const headBuf = Buffer.allocUnsafe(chunkBytes);
    const headRead = fs.readSync(fd, headBuf, 0, chunkBytes, 0);
    let headText = headBuf.subarray(0, headRead).toString('utf8');
    const lastNl = headText.lastIndexOf('\n');
    if (lastNl >= 0) headText = headText.slice(0, lastNl);

    const tailBuf = Buffer.allocUnsafe(chunkBytes);
    const tailRead = fs.readSync(fd, tailBuf, 0, chunkBytes, Math.max(0, stat.size - chunkBytes));
    let tailText = tailBuf.subarray(0, tailRead).toString('utf8');
    const firstNl = tailText.indexOf('\n');
    if (firstNl >= 0) tailText = tailText.slice(firstNl + 1);
    return { headText, tailText, stat };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function parseLines(rawText) {
  const out = [];
  for (const line of String(rawText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // Skip partial/corrupt lines
    }
  }
  return out;
}

function projectsMatch(targetProject, candidateWorkspace) {
  if (!targetProject || !candidateWorkspace) return false;
  const a = String(targetProject).trim().replace(/\/+$/, '');
  const b = String(candidateWorkspace).trim().replace(/\/+$/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  if (path.isAbsolute(a) && path.isAbsolute(b)) {
    const resolvedA = path.resolve(a);
    const resolvedB = path.resolve(b);
    if (resolvedA === resolvedB) return true;
    if (resolvedA.startsWith(`${resolvedB}${path.sep}`) || resolvedB.startsWith(`${resolvedA}${path.sep}`)) {
      return true;
    }
    return false;
  }
  const na = normalizeProject(a);
  const nb = normalizeProject(b);
  return na.projectKey === nb.projectKey;
}

function extractAntigravityWorkspace(headLines) {
  for (const entry of headLines) {
    const content = typeof entry?.content === 'string' ? entry.content : '';
    if (!content) continue;
    if (entry.type !== 'SYSTEM_MESSAGE' && entry.type !== 'USER_INPUT') continue;
    for (const re of WORKSPACE_PATTERNS) {
      const m = re.exec(content);
      if (m && m[1]) {
        const ws = m[1].trim().replace(/[`,;]+$/, '');
        if (ws && ws.length <= 260) return ws;
      }
    }
  }
  return '';
}

function collectRecentCodexFiles(codexSessionsDir, maxFiles = 20, cutoffMs = 0) {
  if (!codexSessionsDir || !fs.existsSync(codexSessionsDir)) return [];
  const files = [];
  function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.statSync(abs);
          if (stat.size > 0 && (cutoffMs <= 0 || stat.mtimeMs >= cutoffMs)) {
            files.push({ filePath: abs, mtimeMs: stat.mtimeMs, size: stat.size });
          }
        } catch {
          // Ignore stat failures
        }
      }
    }
  }
  walk(codexSessionsDir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, maxFiles);
}

function parseCodexSessionSummary(filePath) {
  let bounded;
  try {
    bounded = readBoundedHeadAndTail(filePath, CHUNK_BYTES);
  } catch {
    return null;
  }
  const headLines = parseLines(bounded.headText);
  const tailLines = parseLines(bounded.tailText);
  const metaLine = headLines.find((l) => l.type === 'session_meta') || headLines[0];
  const cwd = typeof metaLine?.payload?.cwd === 'string' ? metaLine.payload.cwd.trim() : '';
  const sessionId = String(metaLine?.payload?.session_id || metaLine?.payload?.id || path.basename(filePath, '.jsonl'));

  let latestUserMsg = '';
  let latestAssistantMsg = '';
  let usedTokens = 0;
  let maxTokens = 200_000;
  let compactionCount = 0;

  for (let i = tailLines.length - 1; i >= 0; i--) {
    const entry = tailLines[i];
    const payload = entry?.payload;
    if (payload?.type === 'context_compacted' || entry?.type === 'compacted') {
      compactionCount += 1;
    }
    if (!latestAssistantMsg && payload?.type === 'task_complete' && typeof payload.last_agent_message === 'string') {
      latestAssistantMsg = payload.last_agent_message.trim();
    }
    if (!latestAssistantMsg && entry?.type === 'response_item' && payload?.role === 'assistant') {
      const textBlock = Array.isArray(payload.content)
        ? payload.content.find((c) => typeof c?.text === 'string' && c.text.trim())
        : null;
      if (textBlock) latestAssistantMsg = textBlock.text.trim();
    }
    if (!latestUserMsg && payload?.type === 'user_message' && typeof payload.message === 'string') {
      latestUserMsg = payload.message.trim();
    }
    if (!latestUserMsg && entry?.type === 'response_item' && payload?.role === 'user') {
      const textBlock = Array.isArray(payload.content)
        ? payload.content.find((c) => typeof c?.text === 'string' && c.text.trim())
        : null;
      if (textBlock) latestUserMsg = textBlock.text.trim();
    }
    if (!usedTokens && payload?.type === 'token_count' && payload?.info) {
      const last = payload.info.last_token_usage || payload.info.total_token_usage;
      const inp = Number(last?.input_tokens || 0);
      if (Number.isFinite(inp) && inp > 0) usedTokens = inp;
      const win = Number(payload.info.model_context_window || 0);
      if (Number.isFinite(win) && win > 0) maxTokens = win;
    }
  }

  const updatedAt =
    (typeof tailLines[tailLines.length - 1]?.timestamp === 'string' && tailLines[tailLines.length - 1].timestamp) ||
    bounded.stat.mtime.toISOString();
  const usagePct = usedTokens > 0 && maxTokens > 0 ? Math.min(100, Math.max(1, Math.round((usedTokens * 100) / maxTokens))) : null;

  return {
    sourceTool: 'codex',
    sessionId,
    cwd,
    latestUserMsg,
    latestAssistantMsg,
    usedTokens: usedTokens || null,
    maxTokens,
    usagePct,
    compactionCount,
    fileBytes: bounded.stat.size,
    mtimeMs: bounded.stat.mtimeMs,
    updatedAt,
  };
}

/**
 * Real-time zero-token rescue: finds the newest local Antigravity or Codex session for the
 * same project within maxAgeHours, even if the previous tool died mid-task from quota limits
 * without ever writing a handoff!
 */
export function findLiveRescueSession({
  project,
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
  codexSessionsDir = path.join(os.homedir(), '.codex', 'sessions'),
  excludeConversationId = '',
  maxAgeHours = 48,
} = {}) {
  if (!project || typeof project !== 'string' || !project.trim()) {
    return { found: false };
  }
  const cutoffMs = Date.now() - Math.max(1, Number(maxAgeHours) || 48) * 60 * 60 * 1000;
  const excludeId = String(excludeConversationId || '').trim();
  const matches = [];

  // 1. Check recent Antigravity brain transcripts
  if (brainDir && fs.existsSync(brainDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const agyCandidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === excludeId) continue;
      const tp = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const stat = fs.statSync(tp);
        if (stat.isFile() && stat.size > 0 && stat.mtimeMs >= cutoffMs) {
          agyCandidates.push({ id: entry.name, transcriptPath: tp, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // Ignore
      }
    }
    agyCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const cand of agyCandidates.slice(0, 20)) {
      try {
        const { headText } = readBoundedHeadAndTail(cand.transcriptPath, 16 * 1024);
        const ws = extractAntigravityWorkspace(parseLines(headText));
        if (!projectsMatch(project, ws)) continue;
        const tail = readLatestConversationTail(cand.id, { brainDir });
        if (!tail.found) continue;
        matches.push({
          sourceTool: 'antigravity',
          sessionId: cand.id,
          project: ws,
          updatedAt: tail.updatedAt,
          mtimeMs: cand.mtimeMs,
          latestUserMsg: cleanExcerpt(tail.latestUserMsg, 180),
          latestAssistantMsg: cleanExcerpt(tail.latestAssistantMsg, 260),
          progressSummary: tail.progressSummary,
          usedTokens: tail.usedTokens,
          contextPercentBefore: tail.contextPercentBefore,
        });
        break; // Already sorted newest-first
      } catch {
        // Ignore unreadable transcript
      }
    }
  }

  // 2. Check recent Codex session rollouts
  const codexFiles = collectRecentCodexFiles(codexSessionsDir, 20, cutoffMs);
  for (const cf of codexFiles) {
    const parsed = parseCodexSessionSummary(cf.filePath);
    if (!parsed || !parsed.cwd || parsed.sessionId === excludeId) continue;
    if (!projectsMatch(project, parsed.cwd)) continue;
    matches.push({
      sourceTool: 'codex',
      sessionId: parsed.sessionId,
      project: parsed.cwd,
      updatedAt: parsed.updatedAt,
      mtimeMs: parsed.mtimeMs,
      latestUserMsg: cleanExcerpt(parsed.latestUserMsg, 180),
      latestAssistantMsg: cleanExcerpt(parsed.latestAssistantMsg, 260),
      progressSummary: [
        parsed.latestUserMsg ? `最近一步指令：${cleanExcerpt(parsed.latestUserMsg, 120)}` : '',
        parsed.latestAssistantMsg ? `最新进展：${cleanExcerpt(parsed.latestAssistantMsg, 220)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      usedTokens: parsed.usedTokens,
      contextPercentBefore: parsed.usagePct,
    });
    break;
  }

  if (matches.length === 0) return { found: false };
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const best = matches[0];
  const gitSnapshot = captureGitSnapshot(best.project || project);

  return {
    found: true,
    ...best,
    gitSnapshot,
  };
}

/**
 * Pure local heaviness check for Codex sessions (mirrors Antigravity's anti-nagging policy).
 */
export function readCodexSessionHeaviness({
  sessionId = '',
  cwd = '',
  codexSessionsDir = path.join(os.homedir(), '.codex', 'sessions'),
} = {}) {
  const files = collectRecentCodexFiles(codexSessionsDir, 15, Date.now() - 24 * 60 * 60 * 1000);
  if (files.length === 0) {
    return { status: 'unavailable', sourceTool: 'codex', heavy: false, compactionCount: 0, usagePct: null };
  }

  let matched = null;
  for (const cf of files) {
    if (sessionId && cf.filePath.includes(sessionId)) {
      matched = parseCodexSessionSummary(cf.filePath);
      break;
    }
    const parsed = parseCodexSessionSummary(cf.filePath);
    if (!parsed) continue;
    if (sessionId && parsed.sessionId === sessionId) {
      matched = parsed;
      break;
    }
    if (!sessionId && cwd && projectsMatch(cwd, parsed.cwd)) {
      matched = parsed;
      break;
    }
  }

  if (!matched) {
    return { status: 'empty', sourceTool: 'codex', heavy: false, compactionCount: 0, usagePct: null };
  }

  const evaluation = evaluateHeaviness({
    compactionCount: matched.compactionCount,
    usagePct: matched.usagePct,
    hasAgyPlus: false,
  });

  return {
    status: 'ready',
    sourceTool: 'codex',
    sessionId: matched.sessionId,
    usedTokens: matched.usedTokens,
    maxTokens: matched.maxTokens || fallbackLimit('gpt'),
    usagePct: matched.usagePct,
    compactionCount: matched.compactionCount,
    heavy: evaluation.heavy,
    tier: evaluation.tier,
    reason: evaluation.reason,
  };
}
