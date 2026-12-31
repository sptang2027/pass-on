import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureGitSnapshot } from './git-context.mjs';
import { evaluateHeaviness, fallbackLimit } from './heaviness.mjs';
import { readLatestConversationTail } from './history-scanner.mjs';
import { normalizeProject } from './store.mjs';

const CHUNK_BYTES = 32 * 1024;
const HEAD_META_BYTES = 16 * 1024;
const SCAN_CHUNK_BYTES = 64 * 1024;
const MAX_BACKWARD_TAIL_BYTES = 512 * 1024;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CARRY_BYTES = 512 * 1024;
const MAX_COMPACTION_CACHE_ENTRIES = 64;
const COMPACTED_NEEDLE = Buffer.from('compacted');
const compactionCountCache = new Map();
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

function readCodexHeadMeta(filePath) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= 0) return null;
    fd = fs.openSync(filePath, 'r');
    const readSize = Math.min(HEAD_META_BYTES, stat.size);
    const buf = Buffer.allocUnsafe(readSize);
    const read = fs.readSync(fd, buf, 0, readSize, 0);
    let headText = buf.subarray(0, read).toString('utf8');
    if (stat.size > readSize) {
      const lastNl = headText.lastIndexOf('\n');
      if (lastNl >= 0) headText = headText.slice(0, lastNl);
    }
    const headLines = parseLines(headText);
    const metaLine = headLines.find((l) => l.type === 'session_meta') || headLines[0];
    const cwd = typeof metaLine?.payload?.cwd === 'string' ? metaLine.payload.cwd.trim() : '';
    const sessionId = String(metaLine?.payload?.session_id || metaLine?.payload?.id || path.basename(filePath, '.jsonl'));
    return { filePath, sessionId, cwd, stat };
  } catch {
    return null;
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

function resolveCompactionCachePath() {
  const baseDir = process.env.PASS_ON_HOME || path.join(os.homedir(), '.local', 'share', 'pass-on');
  return path.join(baseDir, '.codex-compaction-cache.json');
}

function loadCompactionDiskCache(cachePath) {
  try {
    if (!fs.existsSync(cachePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function saveCompactionDiskCache(cachePath, cacheObj) {
  try {
    const entries = Object.entries(cacheObj);
    const trimmed =
      entries.length > MAX_COMPACTION_CACHE_ENTRIES
        ? Object.fromEntries(entries.slice(entries.length - MAX_COMPACTION_CACHE_ENTRIES))
        : cacheObj;
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(trimmed), 'utf8');
      fs.renameSync(tmpPath, cachePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  } catch {
    // Fail silently if cache directory is unwritable
  }
}

function countCompactionsInBuffer(slice) {
  if (!slice || slice.length === 0 || slice.indexOf(COMPACTED_NEEDLE) < 0) return 0;
  let found = 0;
  const text = slice.toString('utf8');
  for (const line of text.split('\n')) {
    if (!line.includes('compacted')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.payload?.type === 'context_compacted' || entry?.type === 'compacted') {
        found += 1;
      }
    } catch {
      // Skip malformed line
    }
  }
  return found;
}

function countCodexCompactionsCached(filePath, stat) {
  const cachePath = resolveCompactionCachePath();
  const diskCache = loadCompactionDiskCache(cachePath);
  const inode = Number.isFinite(stat.ino) && stat.ino > 0 ? stat.ino : undefined;
  const rawCached = diskCache[filePath] || compactionCountCache.get(`${cachePath}::${filePath}`);
  const cached =
    rawCached && typeof rawCached === 'object'
      ? {
          size: Number(rawCached.size || 0),
          mtimeMs: Number(rawCached.mtimeMs || 0),
          offset: Number(rawCached.offset || 0),
          count: Number(rawCached.count ?? rawCached.compactionCount ?? 0),
          inode: rawCached.inode,
          done: rawCached.done !== false,
        }
      : null;

  const inodeMatches = !cached || cached.inode === undefined || inode === undefined || cached.inode === inode;
  if (cached && inodeMatches && cached.done && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.count;
  }

  let offset = 0;
  let count = 0;
  if (
    cached &&
    inodeMatches &&
    stat.size >= cached.size &&
    cached.offset > 0 &&
    cached.offset <= stat.size &&
    (!cached.done || stat.size > cached.size)
  ) {
    offset = cached.offset;
    count = cached.count;
  }

  let bytesScanned = 0;
  let reachedEof = true;
  let nextResumeOffset = offset;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const remaining = Math.max(0, stat.size - offset);
    if (remaining > 0) {
      const buf = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, Math.max(1, remaining)));
      let carry = Buffer.alloc(0);
      let skippingLongLine = false;
      while (offset < stat.size) {
        if (bytesScanned >= MAX_SCAN_BYTES) {
          reachedEof = false;
          break;
        }
        const toRead = Math.min(buf.length, stat.size - offset, MAX_SCAN_BYTES - bytesScanned);
        const read = fs.readSync(fd, buf, 0, toRead, offset);
        if (read <= 0) break;
        offset += read;
        bytesScanned += read;

        let chunk = buf.subarray(0, read);
        if (skippingLongLine) {
          const nlIdx = chunk.indexOf(0x0a);
          if (nlIdx < 0) {
            nextResumeOffset = offset;
            continue;
          }
          skippingLongLine = false;
          chunk = chunk.subarray(nlIdx + 1);
          carry = Buffer.alloc(0);
          nextResumeOffset = offset - chunk.length;
        }

        const raw = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        const lastNl = raw.lastIndexOf(0x0a);
        if (lastNl >= 0) {
          const completeSlice = raw.subarray(0, lastNl);
          count += countCompactionsInBuffer(completeSlice);
          const trailing = raw.subarray(lastNl + 1);
          if (trailing.length > MAX_CARRY_BYTES) {
            carry = Buffer.alloc(0);
            skippingLongLine = true;
            nextResumeOffset = offset;
          } else {
            carry = Buffer.from(trailing);
            nextResumeOffset = offset - carry.length;
          }
        } else if (raw.length > MAX_CARRY_BYTES) {
          carry = Buffer.alloc(0);
          skippingLongLine = true;
          nextResumeOffset = offset;
        } else {
          carry = Buffer.from(raw);
        }
      }

      if (reachedEof && !skippingLongLine && carry.length > 0) {
        const trailingText = carry.toString('utf8').trim();
        let parsedTrailing = false;
        if (trailingText) {
          try {
            const entry = JSON.parse(trailingText);
            parsedTrailing = true;
            if (entry?.payload?.type === 'context_compacted' || entry?.type === 'compacted') {
              count += 1;
            }
          } catch {
            // Skip partial trailing line; keep nextResumeOffset before it so growth re-reads cleanly
          }
        }
        if (parsedTrailing) {
          nextResumeOffset = stat.size;
        }
      }
    } else {
      nextResumeOffset = stat.size;
    }
  } catch {
    return 0;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }

  const record = {
    size: reachedEof ? stat.size : nextResumeOffset,
    mtimeMs: stat.mtimeMs,
    offset: nextResumeOffset,
    count,
    ...(inode !== undefined ? { inode } : {}),
    done: reachedEof,
  };

  const memKey = `${cachePath}::${filePath}`;
  if (compactionCountCache.size >= MAX_COMPACTION_CACHE_ENTRIES) {
    const oldestKey = compactionCountCache.keys().next().value;
    if (oldestKey !== undefined) compactionCountCache.delete(oldestKey);
  }
  compactionCountCache.delete(memKey);
  compactionCountCache.set(memKey, record);

  delete diskCache[filePath];
  diskCache[filePath] = record;
  saveCompactionDiskCache(cachePath, diskCache);

  return count;
}

function scanCodexBackwardTail(filePath, stat) {
  let latestUserMsg = '';
  let latestAssistantMsg = '';
  let usedTokens = 0;
  let maxTokens = 200_000;
  let latestTimestamp = '';
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    let endOffset = stat.size;
    let totalRead = 0;
    let carry = Buffer.alloc(0);
    while (endOffset > 0 && totalRead < MAX_BACKWARD_TAIL_BYTES) {
      const readSize = Math.min(CHUNK_BYTES, endOffset);
      const startOffset = endOffset - readSize;
      const buf = Buffer.allocUnsafe(readSize);
      const read = fs.readSync(fd, buf, 0, readSize, startOffset);
      if (read <= 0) break;
      endOffset = startOffset;
      totalRead += read;

      const raw = carry.length > 0 ? Buffer.concat([buf.subarray(0, read), carry]) : buf.subarray(0, read);
      let chunkBuf;
      if (startOffset > 0) {
        const firstNl = raw.indexOf(0x0a);
        if (firstNl >= 0) {
          carry = Buffer.from(raw.subarray(0, firstNl));
          chunkBuf = raw.subarray(firstNl + 1);
        } else {
          carry = Buffer.from(raw);
          continue;
        }
      } else {
        carry = Buffer.alloc(0);
        chunkBuf = raw;
      }

      const lines = parseLines(chunkBuf.toString('utf8'));
      if (!latestTimestamp && lines.length > 0 && typeof lines[lines.length - 1]?.timestamp === 'string') {
        latestTimestamp = lines[lines.length - 1].timestamp;
      }
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const entry = lines[i];
        const payload = entry?.payload;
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
      if (usedTokens && latestUserMsg && latestAssistantMsg) break;
    }
  } catch {
    // Ignore read error
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
  return { latestUserMsg, latestAssistantMsg, usedTokens, maxTokens, latestTimestamp };
}

function parseCodexSessionSummary(filePath, { includeCompactions = true, headMeta = null } = {}) {
  const meta = headMeta || readCodexHeadMeta(filePath);
  if (!meta) return null;

  const tail = scanCodexBackwardTail(filePath, meta.stat);
  const compactionCount = includeCompactions ? countCodexCompactionsCached(filePath, meta.stat) : 0;

  const updatedAt = tail.latestTimestamp || meta.stat.mtime.toISOString();
  const usagePct =
    tail.usedTokens > 0 && tail.maxTokens > 0
      ? Math.min(100, Math.max(1, Math.round((tail.usedTokens * 100) / tail.maxTokens)))
      : null;

  return {
    sourceTool: 'codex',
    sessionId: meta.sessionId,
    cwd: meta.cwd,
    latestUserMsg: tail.latestUserMsg,
    latestAssistantMsg: tail.latestAssistantMsg,
    usedTokens: tail.usedTokens || null,
    maxTokens: tail.maxTokens,
    usagePct,
    compactionCount,
    fileBytes: meta.stat.size,
    mtimeMs: meta.stat.mtimeMs,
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

  // 2. Check recent Codex session rollouts (filter by lightweight head metadata first)
  const codexFiles = collectRecentCodexFiles(codexSessionsDir, 20, cutoffMs);
  for (const cf of codexFiles) {
    const meta = readCodexHeadMeta(cf.filePath);
    if (!meta || !meta.cwd || meta.sessionId === excludeId) continue;
    if (!projectsMatch(project, meta.cwd)) continue;
    const parsed = parseCodexSessionSummary(cf.filePath, { includeCompactions: false, headMeta: meta });
    if (!parsed) continue;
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

  let matchedMeta = null;
  let looseMeta = null;
  for (const cf of files) {
    const meta = readCodexHeadMeta(cf.filePath);
    if (!meta) continue;
    if (sessionId) {
      if (meta.sessionId === sessionId) {
        matchedMeta = meta;
        break;
      }
      if (!looseMeta && cf.filePath.includes(sessionId)) {
        looseMeta = meta;
      }
      continue;
    }
    if (cwd && projectsMatch(cwd, meta.cwd)) {
      matchedMeta = meta;
      break;
    }
  }
  const targetMeta = matchedMeta || looseMeta;
  const matched = targetMeta ? parseCodexSessionSummary(targetMeta.filePath, { includeCompactions: true, headMeta: targetMeta }) : null;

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
