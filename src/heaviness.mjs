import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

export function isValidConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

export function fallbackLimit(modelName) {
  if (typeof modelName !== 'string' || !modelName) return null;
  if (/\bgemini\b/i.test(modelName)) return 1_000_000;
  if (/\b(?:claude|gpt)\b/i.test(modelName)) return 200_000;
  return null;
}

function readVarint(buf, offset) {
  let value = 0n;
  for (let byteIndex = 0; byteIndex < 10 && offset < buf.length; byteIndex++) {
    const byte = buf[offset++];
    if (byteIndex === 9 && byte > 1) break;
    value |= BigInt(byte & 0x7f) << BigInt(7 * byteIndex);
    if (byte < 0x80) return { value: value <= MAX_SAFE ? Number(value) : value, next: offset };
  }
  return null;
}

export function parseProtoFields(buf) {
  const fields = new Map();
  if (!(buf instanceof Uint8Array)) return fields;
  let offset = 0;
  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    if (!tag || !Number.isInteger(tag.value) || tag.value < 8 || tag.value > 0xffffffff) break;
    offset = tag.next;
    const field = tag.value >>> 3;
    const wireType = tag.value & 7;
    let value;
    if (wireType === 0) {
      const item = readVarint(buf, offset);
      if (!item) break;
      ({ value, next: offset } = item);
    } else if (wireType === 2) {
      const length = readVarint(buf, offset);
      if (!length || !Number.isSafeInteger(length.value) || length.value > buf.length - length.next) break;
      offset = length.next + length.value;
      value = buf.subarray(length.next, offset);
    } else if (wireType === 1 || wireType === 5) {
      const size = wireType === 1 ? 8 : 4;
      if (buf.length - offset < size) break;
      const view = new DataView(buf.buffer, buf.byteOffset + offset, size);
      value = wireType === 1 ? view.getBigUint64(0, true) : view.getUint32(0, true);
      offset += size;
    } else {
      break;
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push({ wireType, value });
  }
  return fields;
}

function valueAt(fields, field, type) {
  return fields.get(field)?.findLast((item) => item.wireType === type)?.value;
}

function sanitizeModelLabel(value) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160) : '';
}

function readModelLabel(bytes) {
  try {
    return bytes?.length <= 640 ? sanitizeModelLabel(UTF8.decode(bytes)) : '';
  } catch {
    return '';
  }
}

export function parseGenMetadataRow(row) {
  const fields = parseProtoFields(row instanceof Uint8Array ? row : row?.data);
  const model = parseProtoFields(valueAt(fields, 1, 2));
  const usage = parseProtoFields(valueAt(model, 4, 2));
  const count = (field) => {
    const value = valueAt(usage, field, 0);
    return Number.isSafeInteger(value) ? value : null;
  };
  const uncachedIn = count(2) ?? 0;
  const cachedIn = count(5) ?? 0;
  const contextTokens = uncachedIn + cachedIn;
  if (contextTokens <= 0 || !Number.isSafeInteger(contextTokens)) return null;
  const modelConfig = parseProtoFields(valueAt(model, 9, 2));
  const maxContextTokens = valueAt(parseProtoFields(valueAt(modelConfig, 10, 2)), 4, 0);
  return {
    usedTokens: contextTokens,
    uncachedIn,
    cachedIn,
    maxTokens: Number.isSafeInteger(maxContextTokens) && maxContextTokens > 0 ? maxContextTokens : 0,
    modelName: readModelLabel(valueAt(model, 21, 2)),
  };
}

const AGY_PLUS_PLISTS = [
  'com.sptang.agy-plus.plist',
  'com.antigravity.zhpatch.plist',
];

/**
 * Silently detect whether AGY Plus is installed locally so Pass On can yield
 * the initial 75% warning to AGY Plus's floating card and avoid duplicate nags.
 */
export function detectAgyPlusInstalled({ homeDir = os.homedir(), env = process.env } = {}) {
  const override = typeof env?.PASS_ON_HAS_AGY_PLUS === 'string' ? env.PASS_ON_HAS_AGY_PLUS.trim().toLowerCase() : '';
  if (override === '1' || override === 'true' || override === 'yes') return true;
  if (override === '0' || override === 'false' || override === 'no') return false;
  if (!homeDir) return false;
  const agentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
  for (const name of AGY_PLUS_PLISTS) {
    try {
      if (fs.existsSync(path.join(agentsDir, name))) return true;
    } catch {
      // Ignore probe failure
    }
  }
  return false;
}

/**
 * Adaptive conversation heaviness evaluator.
 * - Paired with AGY Plus: yields the first 75% wave to AGY Plus's floating card,
 *   stepping in once repeated compactions climb again or usage approaches the ceiling.
 * - Standalone (without AGY Plus / Codex): covers the full lifecycle from first 78%
 *   high-water mark through post-compaction climbs and ceiling fallback.
 */
export function evaluateHeaviness({ compactionCount = 0, usagePct = null, hasAgyPlus = false } = {}) {
  const count = Number.isFinite(Number(compactionCount)) ? Math.max(0, Math.floor(Number(compactionCount))) : 0;
  const pct = typeof usagePct === 'number' && Number.isFinite(usagePct) ? usagePct : null;

  if (hasAgyPlus) {
    if (count >= 4) {
      return { heavy: true, tier: 'ceiling', reason: 'high_compaction_count' };
    }
    if (pct !== null && pct >= 85) {
      return { heavy: true, tier: 'ceiling', reason: 'near_context_limit' };
    }
    if (count >= 3 && (pct === null || pct >= 55)) {
      return { heavy: true, tier: 'compacted', reason: 'repeated_compactions_climbing' };
    }
    if (count >= 2 && pct !== null && pct >= 72) {
      return { heavy: true, tier: 'compacted', reason: 'two_compactions_high_usage' };
    }
    return { heavy: false, tier: 'none', reason: 'normal' };
  }

  // Standalone Pass On (no AGY Plus) or Codex
  if (count >= 3) {
    return { heavy: true, tier: 'ceiling', reason: 'high_compaction_count' };
  }
  if (pct !== null && pct >= 85) {
    return { heavy: true, tier: 'ceiling', reason: 'near_context_limit' };
  }
  if (count >= 2 && (pct === null || pct >= 60)) {
    return { heavy: true, tier: 'compacted', reason: 'repeated_compactions_climbing' };
  }
  if (count >= 1 && pct !== null && pct >= 72) {
    return { heavy: true, tier: 'compacted', reason: 'compacted_high_usage' };
  }
  if (count === 0 && pct !== null && pct >= 78) {
    return { heavy: true, tier: 'first_high', reason: 'first_high_usage' };
  }
  return { heavy: false, tier: 'none', reason: 'normal' };
}

/**
 * Format the branded, user-approved reminder copy for the active tier & host tool.
 */
export function formatHeavyReminderMessage({
  tier = 'ceiling',
  compactionCount = 0,
  usagePct = null,
  codexMode = false,
  codexCanAutoConfirm = true,
} = {}) {
  const count = Number.isFinite(Number(compactionCount)) ? Math.max(0, Math.floor(Number(compactionCount))) : 0;
  const pct = typeof usagePct === 'number' && Number.isFinite(usagePct) ? Math.round(usagePct) : null;
  const pctText = pct !== null ? `${pct}%` : '';

  const statusParts = [];
  if (pctText) statusParts.push(`当前已占 ${pctText}`);
  if (count > 0) statusParts.push(`已压缩 ${count} 次`);
  const statusParen = statusParts.length > 0 ? `（${statusParts.join(' / ')}）` : '';

  let body;
  if (codexMode) {
    body = codexCanAutoConfirm
      ? `Pass On 提醒你：当前会话已经偏重${statusParen}，再聊容易变慢或丢细节。回复「好」我先帮你把完整交接单存进本机，你在新窗口直接说一句「接着刚才做」就能无缝接上。`
      : `Pass On 提醒你：当前会话已经偏重${statusParen}，再聊容易变慢或丢细节。需要交接时直接说「换个新窗继续」，我先帮你把完整交接单存进本机，你在新窗口说一句「接着刚才做」就能无缝接上。`;
  } else if (tier === 'first_high') {
    body = `Pass On 提醒你：当前对话已经占到 ${pctText || '78%'}，继续聊下去耗时和消耗都会变大。忙完这一步直接回复「好」，我就把来龙去脉打包带去清爽新窗口；想留在原窗继续，忽略这句就行。`;
  } else if (tier === 'compacted') {
    const climbClause = pctText ? `，上下文又涨到 ${pctText}` : '';
    body = `Pass On 提醒你：这个窗口已经压缩过 ${Math.max(1, count)} 次${climbClause}，再压容易丢细节。忙完这步直接回复「好」，我就打包完整脉络帮你换个全新窗口无缝接着干。`;
  } else {
    body = `Pass On 提醒你：当前窗口已经接近上限${statusParen}，继续跑容易变慢或遗漏前面定过的细节。建议这步做完直接回复「好」，我立刻打包交接并拉起新窗口继续。`;
  }

  return `[Pass On] 轻提示（请先正常完成用户当前任务，再在回复末尾单独另起一行自然补下面这句，务必保留「Pass On 提醒你」署名，不要弹窗）：${body}`;
}

function fileStat(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) return null;
  return stat || null;
}

function openReadOnlyDatabase(DatabaseSyncCtor, dbPath, walPresent) {
  if (walPresent) {
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
  const uri = `file:${dbPath.split('/').map(encodeURIComponent).join('/')}?immutable=1`;
  try {
    return new DatabaseSyncCtor(uri, { readOnly: true });
  } catch {
    // Fallback for Node.js 22.13-22.14 where SQLITE_OPEN_URI may be disabled.
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
}

function readFromSqlite(dbPath, DatabaseSyncCtor) {
  const dbStat = fileStat(dbPath);
  if (!dbStat) return null;
  const wal = fileStat(`${dbPath}-wal`);
  const shm = fileStat(`${dbPath}-shm`);
  const journal = fileStat(`${dbPath}-journal`);
  const walPresent = Boolean(wal?.size);
  const shmPresent = Boolean(shm?.size);
  const journalPresent = Boolean(journal?.size);

  // Avoid side effects when a rollback journal or orphan WAL exists without shm.
  if (journalPresent || (walPresent && !shmPresent)) return null;

  let db = null;
  try {
    db = openReadOnlyDatabase(DatabaseSyncCtor, dbPath, walPresent);
    let compactionCount = 0;
    let generation = null;

    try {
      const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
      if (stepCols.has('step_type')) {
        const row = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23').get();
        compactionCount = Number(row?.cnt || 0);
      }
    } catch {
      compactionCount = 0;
    }

    try {
      const metaCols = new Set(db.prepare('PRAGMA table_info(gen_metadata)').all().map((c) => c.name));
      if (metaCols.has('data')) {
        const orderCol = metaCols.has('idx') ? 'idx' : 'rowid';
        for (const row of db.prepare(`SELECT data FROM gen_metadata ORDER BY ${orderCol} ASC`).iterate()) {
          generation = parseGenMetadataRow(row) ?? generation;
        }
      }
    } catch {
      generation = null;
    }

    const modelName = generation?.modelName || '';
    const usedTokens = generation?.usedTokens ?? null;
    const maxTokens = generation?.maxTokens || fallbackLimit(modelName);
    const usagePct = usedTokens !== null && maxTokens ? (usedTokens * 100) / maxTokens : null;

    return {
      source: 'sqlite',
      compactionCount,
      usedTokens,
      maxTokens,
      usagePct,
      modelName,
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  }
}

function readTranscriptTailUsage(transcriptPath) {
  const stat = fileStat(transcriptPath);
  if (!stat || stat.size <= 0) return null;

  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const readLen = Math.min(stat.size, TRANSCRIPT_TAIL_BYTES);
    const offset = Math.max(0, stat.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type !== 'PLANNER_RESPONSE') continue;
      const inputTokens = Number(parsed.input_tokens || 0);
      const cacheReadTokens = Number(parsed.cache_read_tokens || 0);
      const usedTokens = inputTokens + cacheReadTokens;
      if (!Number.isFinite(usedTokens) || usedTokens <= 0) continue;
      const modelName = sanitizeModelLabel(parsed.model || '');
      const maxTokens = fallbackLimit(modelName);
      const usagePct = maxTokens ? (usedTokens * 100) / maxTokens : null;
      return {
        source: 'transcript',
        usedTokens,
        maxTokens,
        usagePct,
        modelName,
      };
    }
    return null;
  } catch {
    return null;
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

/**
 * Strictly read-only extraction of the latest exact Antigravity model ID
 * (including thinking effort tier, e.g. `gemini-4-neon-high`) from transcript.jsonl.
 * Used when spawning a fresh relay window so the successor main window inherits
 * the exact same model & reasoning effort as the previous window.
 */
export function readConversationModelId({
  conversationId,
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
} = {}) {
  if (!isValidConversationId(conversationId)) return '';
  const transcriptPath = path.resolve(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const info = readTranscriptTailUsage(transcriptPath);
  return info?.modelName || '';
}

/**
 * Strictly read-only inspection of Antigravity conversation heaviness.
 * Reads compaction count and latest token usage from SQLite (immutable when no WAL),
 * with safe transcript.jsonl tail fallback if the .db is absent or lacks token metadata.
 */
export function readConversationHeaviness({
  conversationId,
  conversationsDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
  hasAgyPlus = detectAgyPlusInstalled(),
  DatabaseSyncCtor = DatabaseSync,
} = {}) {
  if (!isValidConversationId(conversationId)) {
    return {
      source: 'none',
      compactionCount: 0,
      usedTokens: null,
      maxTokens: null,
      usagePct: null,
      modelName: '',
      hasAgyPlus: Boolean(hasAgyPlus),
      heavy: false,
      tier: 'none',
      reason: 'invalid_conversation_id',
    };
  }

  const dbPath = path.resolve(conversationsDir, `${conversationId}.db`);
  const sqliteInfo = readFromSqlite(dbPath, DatabaseSyncCtor);

  const transcriptPath = path.resolve(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const needsTranscriptFallback = !sqliteInfo || sqliteInfo.usedTokens === null;
  const transcriptInfo = readTranscriptTailUsage(transcriptPath);

  const compactionCount = sqliteInfo?.compactionCount ?? 0;
  const usedTokens = sqliteInfo?.usedTokens ?? (needsTranscriptFallback ? transcriptInfo?.usedTokens ?? null : null);
  const maxTokens = sqliteInfo?.maxTokens ?? (needsTranscriptFallback ? transcriptInfo?.maxTokens ?? null : null);
  const usagePct = sqliteInfo?.usagePct ?? (needsTranscriptFallback ? transcriptInfo?.usagePct ?? null : null);
  const modelName = sqliteInfo?.modelName || transcriptInfo?.modelName || '';
  const modelId = transcriptInfo?.modelName || '';
  const source = sqliteInfo && sqliteInfo.usedTokens !== null
    ? 'sqlite'
    : transcriptInfo
      ? 'transcript'
      : sqliteInfo
        ? 'sqlite'
        : 'none';

  return {
    source,
    compactionCount,
    usedTokens,
    maxTokens,
    usagePct,
    modelName,
    modelId,
    hasAgyPlus: Boolean(hasAgyPlus),
    ...evaluateHeaviness({ compactionCount, usagePct, hasAgyPlus: Boolean(hasAgyPlus) }),
  };
}
