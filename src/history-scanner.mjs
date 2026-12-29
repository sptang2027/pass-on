import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fallbackLimit } from './heaviness.mjs';

const LIST_CONVERSATIONS_PATH = '/product.v1.ConversationService/ListConversations';
const DEFAULT_LS_TIMEOUT_MS = 2_000;
const CHUNK_BYTES = 32 * 1024;

const HANDOFF_HISTORY_RE =
  /你现在接任|接替已停用|由旧窗口|conversation:\/\/|交接|统筹|已顺利接手|接手.{0,24}交接|转移到.{0,20}项目|转接过来|Pass On 交接单|handoff|resume handoff/i;
const PARENT_CONVERSATION_URI_RE = /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const PARENT_CONVERSATION_ZH_RE =
  /旧(?:窗口|长对话)[^0-9a-f]{0,40}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const BRACKET_TITLE_RE = /[【「]([^】」]{2,36})[】」]/;
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const WORKSPACE_PATTERNS = [
  /\[agy-fast startup snapshot\]\s*Workspace:\s*([^\r\n]+)/i,
  /Active Workspaces:\s*\r?\n\s*-\s*([^\r\n]+)/i,
  /Command Working Directory:\s*([^\r\n]+)/i,
];

const FILE_URI_RE = /file:\/\/(\/[^\s)"'<>`]+)/gi;
const ABS_DOC_PATH_RE = /((?:\/Users|\/home|\/Volumes|\/workspace)[^\n`"'<>()|]*?\.(?:md|markdown|pdf|txt|json|yaml|yml|mjs|ts|tsx|js|jsx|py|html))/gi;
const IGNORED_PATH_RE = /(?:\.system_generated|node_modules|\/\.git\/|\/tempmediaStorage\/|\/\.user_uploaded\/)/i;

function extractKeyFilesFromText(text, limit = 8) {
  const raw = String(text || '');
  if (!raw) return [];
  const seen = new Set();
  const out = [];

  const tryAdd = (candidatePath) => {
    if (out.length >= limit) return;
    let p = String(candidatePath || '').trim().replace(/[.,;:!?，。；：！？]+$/, '');
    if (!p || p.length > 320 || IGNORED_PATH_RE.test(p)) return;
    try {
      p = decodeURIComponent(p);
    } catch {
      // keep raw path if not percent-encoded
    }
    p = p.replace(/#L\d+(?:-L?\d+)?$/i, '');
    if (!p.startsWith('/') || seen.has(p)) return;
    try {
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return;
    } catch {
      return;
    }
    seen.add(p);
    const ext = path.extname(p).toLowerCase();
    const role = ext === '.md' || ext === '.markdown' ? '权威文档' : ext === '.pdf' ? 'PDF 原件' : '关联文件';
    out.push({ path: p, role });
  };

  FILE_URI_RE.lastIndex = 0;
  let m;
  while ((m = FILE_URI_RE.exec(raw)) !== null) {
    tryAdd(m[1]);
  }
  ABS_DOC_PATH_RE.lastIndex = 0;
  while ((m = ABS_DOC_PATH_RE.exec(raw)) !== null) {
    tryAdd(m[1]);
  }
  return out;
}

function cleanExcerpt(text, maxLen = 240) {
  const clean = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function unwrapUserRequest(content) {
  const raw = String(content ?? '');
  const match = USER_REQUEST_RE.exec(raw);
  return (match ? match[1] : raw).trim();
}

function readHeadAndTailLines(filePath, chunkBytes = CHUNK_BYTES) {
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) return { headLines: [], tailLines: [], truncated: false, stat };

  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    if (stat.size <= chunkBytes * 2) {
      const buf = Buffer.allocUnsafe(stat.size);
      const bytesRead = fs.readSync(fd, buf, 0, stat.size, 0);
      const lines = parseJsonLines(buf.subarray(0, bytesRead).toString('utf8'));
      return { headLines: lines, tailLines: lines, truncated: false, stat };
    }

    const headBuf = Buffer.allocUnsafe(chunkBytes);
    const headRead = fs.readSync(fd, headBuf, 0, chunkBytes, 0);
    let headText = headBuf.subarray(0, headRead).toString('utf8');
    const lastHeadNl = headText.lastIndexOf('\n');
    if (lastHeadNl >= 0) headText = headText.slice(0, lastHeadNl);

    const tailOffset = Math.max(0, stat.size - chunkBytes);
    const tailBuf = Buffer.allocUnsafe(chunkBytes);
    const tailRead = fs.readSync(fd, tailBuf, 0, chunkBytes, tailOffset);
    let tailText = tailBuf.subarray(0, tailRead).toString('utf8');
    const firstTailNl = tailText.indexOf('\n');
    if (firstTailNl >= 0) tailText = tailText.slice(firstTailNl + 1);

    return {
      headLines: parseJsonLines(headText),
      tailLines: parseJsonLines(tailText),
      truncated: true,
      stat,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function parseJsonLines(rawText) {
  const out = [];
  for (const line of String(rawText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        out.push(parsed);
      }
    } catch {
      // Skip malformed/truncated lines
    }
  }
  return out;
}

function extractWorkspace(lines) {
  for (const entry of lines) {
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
  return 'Antigravity';
}

function extractParentConversationId(text, selfId) {
  const selfLower = String(selfId || '').toLowerCase();
  const raw = String(text || '');
  for (const re of [PARENT_CONVERSATION_URI_RE, PARENT_CONVERSATION_ZH_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(raw)) !== null) {
      const candidate = String(match[1] || '').toLowerCase();
      if (candidate && candidate !== selfLower) {
        return candidate;
      }
    }
  }
  return '';
}

function deriveTitle(lsTitle, firstUserMsg, conversationId) {
  if (typeof lsTitle === 'string' && lsTitle.trim()) {
    return cleanExcerpt(lsTitle, 48);
  }
  const bracketMatch = BRACKET_TITLE_RE.exec(String(firstUserMsg || ''));
  if (bracketMatch && bracketMatch[1]) {
    return cleanExcerpt(bracketMatch[1], 48);
  }
  const firstLine = cleanExcerpt(firstUserMsg, 32);
  if (firstLine) return firstLine;
  return `对话 ${String(conversationId || '').slice(0, 8)}`;
}

async function fetchConversationMetadata({ lsAddress, csrfToken, fetchImpl, timeoutMs = DEFAULT_LS_TIMEOUT_MS }) {
  const map = new Map();
  const addr = typeof lsAddress === 'string' ? lsAddress.trim() : '';
  const csrf = typeof csrfToken === 'string' ? csrfToken.trim() : '';
  if (!addr || !csrf || typeof fetchImpl !== 'function') return map;

  const baseUrl = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr.replace(/\/+$/, '')}`;
  const url = `${baseUrl}${LIST_CONVERSATIONS_PATH}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(300, Number(timeoutMs) || DEFAULT_LS_TIMEOUT_MS));

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ pageSize: 100, includeArchived: false }),
      signal: controller.signal,
    });
    if (!res || !res.ok) return map;
    const data = await res.json();
    const list = Array.isArray(data?.conversations)
      ? data.conversations
      : Array.isArray(data?.items)
        ? data.items
        : [];
    for (const item of list) {
      const id = String(item?.id || item?.conversationId || item?.conversation_id || '').trim();
      if (!id) continue;
      const rawTitle =
        item?.annotations?.title || item?.title || item?.name || '';
      const rawProjectId =
        item?.metadata?.projectId || item?.projectId || item?.project_id || '';
      map.set(id, {
        title: typeof rawTitle === 'string' ? rawTitle.trim() : '',
        projectId: typeof rawProjectId === 'string' ? rawProjectId.trim() : '',
      });
    }
  } catch {
    // Gracefully ignore unavailable LS endpoint
  } finally {
    clearTimeout(timer);
  }
  return map;
}

export function readLatestConversationTail(
  conversationId,
  { brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain') } = {}
) {
  const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!convId || !brainDir) return { found: false };
  const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) return { found: false };

  let parsed;
  try {
    parsed = readHeadAndTailLines(transcriptPath, CHUNK_BYTES);
  } catch {
    return { found: false };
  }

  const { tailLines, stat } = parsed;
  if (!Array.isArray(tailLines) || tailLines.length === 0) return { found: false };

  let latestUserMsg = '';
  let latestAssistantMsg = '';
  let usedTokens = 0;
  let modelName = '';
  for (let i = tailLines.length - 1; i >= 0; i--) {
    const entry = tailLines[i];
    if (!latestAssistantMsg && entry.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string' && entry.content.trim()) {
      latestAssistantMsg = entry.content.trim();
    }
    if (!latestUserMsg && entry.type === 'USER_INPUT' && typeof entry.content === 'string' && entry.content.trim()) {
      const unwrapped = unwrapUserRequest(entry.content);
      if (unwrapped) latestUserMsg = unwrapped;
    }
    if (!usedTokens && entry.type === 'PLANNER_RESPONSE') {
      const inp = Number(entry.input_tokens || 0);
      const cache = Number(entry.cache_read_tokens || 0);
      if (Number.isFinite(inp + cache) && inp + cache > 0) {
        usedTokens = inp + cache;
        modelName = typeof entry.model === 'string' ? entry.model : '';
      }
    }
    if (latestAssistantMsg && latestUserMsg && usedTokens) break;
  }

  const parts = [];
  if (latestUserMsg) {
    parts.push(`最近一步指令：${cleanExcerpt(latestUserMsg, 120)}`);
  }
  if (latestAssistantMsg) {
    parts.push(`最新进展：${cleanExcerpt(latestAssistantMsg, 220)}`);
  }
  const progressSummary = parts.join('\n') || '已完成最新一轮对话。';
  const updatedAt =
    (typeof tailLines[tailLines.length - 1]?.created_at === 'string' && tailLines[tailLines.length - 1].created_at) ||
    stat.mtime.toISOString();
  const maxTokens = fallbackLimit(modelName);
  const contextPercentBefore =
    usedTokens > 0 && maxTokens ? Math.min(100, Math.max(1, Math.round((usedTokens * 100) / maxTokens))) : null;

  return {
    found: true,
    latestUserMsg,
    latestAssistantMsg,
    progressSummary,
    updatedAt,
    usedTokens: usedTokens || null,
    maxTokens: maxTokens || null,
    modelName,
    contextPercentBefore,
  };
}

/**
 * Pure local, zero-token scanner for historical Antigravity handoffs and recent substantive sessions.
 * Reads at most 32KB head + 32KB tail per transcript.jsonl so large transcripts scan in milliseconds.
 */
export async function scanAntigravityHistory({
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
  conversationsDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  days = 14,
  limit = 25,
  includeRecentActive = true,
  fetchImpl = globalThis.fetch,
} = {}) {
  void conversationsDir;
  if (!brainDir || !fs.existsSync(brainDir)) return [];

  const safeDays = Number.isFinite(Number(days)) ? Math.max(0, Number(days)) : 14;
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 25)));
  const cutoffMs = safeDays > 0 ? Date.now() - safeDays * 24 * 60 * 60 * 1000 : 0;

  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const transcriptPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    let stat;
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size <= 0) continue;
    if (cutoffMs > 0 && stat.mtimeMs < cutoffMs) continue;
    candidates.push({
      conversationId: entry.name,
      transcriptPath,
      mtimeMs: stat.mtimeMs,
    });
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) return [];

  const lsMetaMap = await fetchConversationMetadata({ lsAddress, csrfToken, fetchImpl });

  const results = [];
  for (const candidate of candidates) {
    const { conversationId, transcriptPath } = candidate;
    let parsed;
    try {
      parsed = readHeadAndTailLines(transcriptPath, CHUNK_BYTES);
    } catch {
      continue;
    }

    const { headLines, tailLines, truncated, stat } = parsed;
    if (headLines.length === 0 && tailLines.length === 0) continue;

    const firstUserEntry = headLines.find((l) => l.type === 'USER_INPUT');
    const firstUserMsg = firstUserEntry ? unwrapUserRequest(firstUserEntry.content) : '';

    let lastAssistantMsg = '';
    let usedTokens = 0;
    let modelName = '';
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const entry = tailLines[i];
      if (entry.type !== 'PLANNER_RESPONSE') continue;
      if (!lastAssistantMsg && typeof entry.content === 'string' && entry.content.trim()) {
        lastAssistantMsg = entry.content.trim();
      }
      if (!usedTokens) {
        const inp = Number(entry.input_tokens || 0);
        const cache = Number(entry.cache_read_tokens || 0);
        if (Number.isFinite(inp + cache) && inp + cache > 0) {
          usedTokens = inp + cache;
          modelName = typeof entry.model === 'string' ? entry.model : '';
        }
      }
      if (lastAssistantMsg && usedTokens) break;
    }

    const userCountSet = new Set();
    let headTailIndex = 0;
    for (const entry of headLines) {
      if (entry.type === 'USER_INPUT') {
        userCountSet.add(entry.step_index !== undefined ? `s:${entry.step_index}` : `h:${headTailIndex}`);
      }
      headTailIndex += 1;
    }
    if (truncated) {
      for (const entry of tailLines) {
        if (entry.type === 'USER_INPUT') {
          userCountSet.add(entry.step_index !== undefined ? `s:${entry.step_index}` : `t:${headTailIndex}`);
        }
        headTailIndex += 1;
      }
    }
    const userTurnCount = userCountSet.size;

    const lsMeta = lsMetaMap.get(conversationId) || null;
    const recentTailText = tailLines
      .slice(-14)
      .filter((l) => l.type === 'USER_INPUT' || l.type === 'PLANNER_RESPONSE')
      .map((l) => (l.type === 'USER_INPUT' ? unwrapUserRequest(l.content) : String(l.content || '')))
      .join('\n');
    const isHandoff =
      HANDOFF_HISTORY_RE.test(`${lsMeta?.title || ''}\n${firstUserMsg}`) ||
      HANDOFF_HISTORY_RE.test(recentTailText);
    if (!isHandoff && !(includeRecentActive && userTurnCount >= 2)) {
      continue;
    }

    const parentSearchText = `${firstUserMsg}\n${headLines
      .slice(0, 4)
      .map((l) => (typeof l.content === 'string' ? l.content : ''))
      .join('\n')}\n${recentTailText}`;
    const parentConversationId = extractParentConversationId(parentSearchText, conversationId);

    const workspace = extractWorkspace(headLines);
    const title = deriveTitle(lsMeta?.title, firstUserMsg, conversationId);
    const goal = cleanExcerpt(firstUserMsg || title, 240);
    let latestUserTail = '';
    for (let i = tailLines.length - 1; i >= 0; i--) {
      if (tailLines[i].type === 'USER_INPUT' && typeof tailLines[i].content === 'string') {
        const unwrapped = unwrapUserRequest(tailLines[i].content);
        if (unwrapped && unwrapped !== firstUserMsg) {
          latestUserTail = unwrapped;
          break;
        }
      }
    }
    const progressSummary = latestUserTail && lastAssistantMsg
      ? `最近一步指令：${cleanExcerpt(latestUserTail, 110)}\n最新进展：${cleanExcerpt(lastAssistantMsg, 200)}`
      : cleanExcerpt(lastAssistantMsg || (isHandoff ? '已检测到历史交接会话。' : '已完成多轮对话。'), 240);

    const createdAt =
      (typeof headLines[0]?.created_at === 'string' && headLines[0].created_at) ||
      stat.birthtime?.toISOString?.() ||
      stat.mtime.toISOString();
    const updatedAt =
      (typeof tailLines[tailLines.length - 1]?.created_at === 'string' && tailLines[tailLines.length - 1].created_at) ||
      stat.mtime.toISOString();

    const maxTokens = fallbackLimit(modelName);
    const contextPercentBefore =
      usedTokens > 0 && maxTokens
        ? Math.min(100, Math.max(1, Math.round((usedTokens * 100) / maxTokens)))
        : null;

    const keyFiles = extractKeyFilesFromText(`${firstUserMsg}\n${recentTailText}`, 8);

    results.push({
      sourceConversationId: conversationId,
      parentConversationId: parentConversationId || '',
      project: workspace,
      projectId: lsMeta?.projectId || '',
      title,
      goal,
      progressSummary,
      keyFiles,
      isHandoff,
      userTurnCount,
      usedTokens: usedTokens || null,
      maxTokens: maxTokens || null,
      modelName,
      contextPercentBefore,
      sourceTool: 'antigravity-history',
      createdAt,
      updatedAt,
    });
  }

  results.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
  return results.slice(0, safeLimit);
}
