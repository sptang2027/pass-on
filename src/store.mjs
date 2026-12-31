import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildHandoffBrief, estimateTokensSaved } from './brief.mjs';

export const VALID_THEMES = ['apollo', 'mint', 'sky', 'glass'];
export const VALID_LANGS = ['zh', 'en'];
export const VALID_STATUSES = ['active', 'superseded', 'completed', 'archived'];

const PROJECT_KEY_RE = /^[a-z0-9][a-z0-9_-]*-[0-9a-f]{8}$/;
const DEMO_CHAIN_ID = 'ch_demo_pass_on_relay';
const DEMO_SINGLE_CHAIN_ID = 'ch_demo_ui_polish';
const PULSE_WINDOW_MS = 48 * 60 * 60 * 1000;

export function resolvePassOnHome(customHome) {
  if (typeof customHome === 'string' && customHome.trim()) {
    return path.resolve(customHome.trim());
  }
  if (typeof process.env.PASS_ON_HOME === 'string' && process.env.PASS_ON_HOME.trim()) {
    return path.resolve(process.env.PASS_ON_HOME.trim());
  }
  return path.join(os.homedir(), '.local', 'share', 'pass-on');
}

function slugifyAscii(text) {
  const slug = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'proj';
}

function resolveGitRootIfExists(startPath) {
  let dir = startPath;
  try {
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) dir = path.dirname(dir);
  } catch {
    return startPath;
  }
  let current = dir;
  for (let i = 0; i < 16; i += 1) {
    if (fs.existsSync(path.join(current, '.git'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dir;
}

export function normalizeProject(project) {
  if (typeof project !== 'string' || !project.trim()) {
    return {
      projectKey: 'default',
      projectLabel: 'default',
      projectSlug: 'default',
    };
  }
  const raw = project.trim();
  if (PROJECT_KEY_RE.test(raw)) {
    return {
      projectKey: raw,
      projectLabel: raw.replace(/-[0-9a-f]{8}$/, ''),
      projectSlug: raw,
    };
  }

  const looksLikePath = raw.includes('/') || raw.includes('\\');
  let normalized = looksLikePath ? path.resolve(raw).replace(/[\\/]+$/, '') : raw;
  if (looksLikePath && fs.existsSync(normalized)) {
    try {
      normalized = fs.realpathSync(normalized).replace(/[\\/]+$/, '');
    } catch {
      // Keep path.resolve fallback
    }
    normalized = resolveGitRootIfExists(normalized).replace(/[\\/]+$/, '');
  }
  const label = looksLikePath ? path.basename(normalized) || normalized : raw;
  const slug = slugifyAscii(label);
  const hash8 = crypto.createHash('sha1').update(normalized.toLowerCase()).digest('hex').slice(0, 8);
  const projectKey = `${slug}-${hash8}`;
  return {
    projectKey,
    projectLabel: label,
    projectSlug: projectKey,
  };
}

export function getProjectKeyCandidates(project) {
  const canonical = normalizeProject(project).projectKey;
  if (typeof project !== 'string' || !project.trim()) return [canonical];
  const raw = project.trim();
  if (PROJECT_KEY_RE.test(raw)) return [canonical];
  const looksLikePath = raw.includes('/') || raw.includes('\\');
  if (!looksLikePath) return [canonical];
  const legacyNormalized = path.resolve(raw).replace(/[\\/]+$/, '');
  const legacyLabel = path.basename(legacyNormalized) || legacyNormalized;
  const legacySlug = slugifyAscii(legacyLabel);
  const legacyHash8 = crypto.createHash('sha1').update(legacyNormalized.toLowerCase()).digest('hex').slice(0, 8);
  const legacyKey = `${legacySlug}-${legacyHash8}`;
  return legacyKey === canonical ? [canonical] : [canonical, legacyKey];
}

function generateId(prefix) {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(2).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeArray(value) {
  return Array.isArray(value) ? value : [];
}

function sanitizeFtsQuery(query) {
  const tokens = String(query || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return { ftsReady: false, ftsExpr: '', tokens: [] };
  const ftsReady = tokens.every((t) => Array.from(t).length >= 3);
  const ftsExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
  return { ftsReady, ftsExpr, tokens };
}

function truncateLine(text, maxLen = 48) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function rowToHandoff(row) {
  if (!row) return null;
  return {
    id: row.id,
    chainId: row.chain_id,
    stepIndex: row.step_index,
    parentHandoffId: row.parent_handoff_id || null,
    projectKey: row.project_key,
    projectLabel: row.project_label,
    title: row.title,
    status: row.status,
    goal: row.goal,
    userPreferences: safeJsonParse(row.user_preferences_json, []),
    decisions: safeJsonParse(row.decisions_json, []),
    deadEnds: safeJsonParse(row.dead_ends_json, []),
    progressSummary: row.progress_summary,
    nextSteps: safeJsonParse(row.next_steps_json, []),
    gitSnapshot: safeJsonParse(row.git_snapshot_json, {
      isGitRepo: false,
      branch: '',
      dirtyFiles: [],
      recentCommits: [],
    }),
    seenItRefs: safeJsonParse(row.seen_it_refs_json, []),
    keyFiles: safeJsonParse(row.key_files_json, []),
    sourceTool: row.source_tool || 'unknown',
    sourceConversationId: row.source_conversation_id || '',
    targetConversationId: row.target_conversation_id || '',
    contextPercentBefore: row.context_percent_before ?? null,
    estimatedTokensSaved: row.estimated_tokens_saved ?? 0,
    briefMarkdown: row.brief_markdown,
    markdownPath: row.markdown_path || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToLesson(row) {
  if (!row) return null;
  return {
    id: row.id,
    originProject: row.origin_project,
    title: row.title,
    summary: row.summary,
    tags: safeJsonParse(row.tags_json, []),
    scope: row.scope === 'project' ? 'project' : 'global',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore file cleanup failure
  }
}

export function createPassOnStore({ baseDir } = {}) {
  const homeDir = resolvePassOnHome(baseDir);
  fs.mkdirSync(homeDir, { recursive: true });
  const handoffsDir = path.join(homeDir, 'handoffs');
  fs.mkdirSync(handoffsDir, { recursive: true });

  const dbPath = path.join(homeDir, 'pass-on.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  let txDepth = 0;
  let txCreatedMirrors = [];
  let txDeferredUnlinks = [];

  function withImmediateTransaction(fn) {
    if (txDepth > 0) {
      txDepth += 1;
      try {
        return fn();
      } finally {
        txDepth -= 1;
      }
    }
    db.exec('BEGIN IMMEDIATE');
    txDepth = 1;
    txCreatedMirrors = [];
    txDeferredUnlinks = [];
    try {
      const result = fn();
      db.exec('COMMIT');
      const toUnlink = txDeferredUnlinks;
      txCreatedMirrors = [];
      txDeferredUnlinks = [];
      txDepth = 0;
      for (const fp of toUnlink) safeUnlink(fp);
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      const toRollback = txCreatedMirrors;
      txCreatedMirrors = [];
      txDeferredUnlinks = [];
      txDepth = 0;
      for (const fp of toRollback) safeUnlink(fp);
      throw err;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      chain_id TEXT NOT NULL,
      step_index INTEGER NOT NULL DEFAULT 1,
      parent_handoff_id TEXT,
      project_key TEXT NOT NULL,
      project_label TEXT NOT NULL,
      project_slug TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      goal TEXT NOT NULL DEFAULT '',
      user_preferences_json TEXT NOT NULL DEFAULT '[]',
      decisions_json TEXT NOT NULL DEFAULT '[]',
      dead_ends_json TEXT NOT NULL DEFAULT '[]',
      progress_summary TEXT NOT NULL DEFAULT '',
      next_steps_json TEXT NOT NULL DEFAULT '[]',
      git_snapshot_json TEXT NOT NULL DEFAULT '{}',
      seen_it_refs_json TEXT NOT NULL DEFAULT '[]',
      key_files_json TEXT NOT NULL DEFAULT '[]',
      source_tool TEXT NOT NULL DEFAULT 'unknown',
      source_conversation_id TEXT NOT NULL DEFAULT '',
      target_conversation_id TEXT NOT NULL DEFAULT '',
      context_percent_before REAL,
      estimated_tokens_saved INTEGER NOT NULL DEFAULT 0,
      brief_markdown TEXT NOT NULL DEFAULT '',
      markdown_path TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_handoffs_chain ON handoffs(chain_id, step_index);
    CREATE INDEX IF NOT EXISTS idx_handoffs_project_status ON handoffs(project_key, status);
    CREATE INDEX IF NOT EXISTS idx_handoffs_updated ON handoffs(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_handoffs_source_conv ON handoffs(source_conversation_id);

    CREATE TABLE IF NOT EXISTS monitor_state (
      conversation_id TEXT PRIMARY KEY,
      last_reminded_at TEXT,
      last_compaction_count INTEGER NOT NULL DEFAULT 0,
      last_usage_pct REAL,
      turn_counter INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS lessons (
      id TEXT PRIMARY KEY,
      origin_project TEXT NOT NULL DEFAULT 'default',
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      scope TEXT NOT NULL DEFAULT 'global',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prefs (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS handoffs_fts USING fts5(
      handoff_id UNINDEXED,
      title,
      goal,
      progress_summary,
      brief_markdown,
      tokenize='trigram'
    );
  `);

  // Safe schema migrations for existing SQLite databases
  const handoffCols = new Set(db.prepare('PRAGMA table_info(handoffs)').all().map((c) => c.name));
  if (!handoffCols.has('key_files_json')) {
    db.exec("ALTER TABLE handoffs ADD COLUMN key_files_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!handoffCols.has('user_preferences_json')) {
    db.exec("ALTER TABLE handoffs ADD COLUMN user_preferences_json TEXT NOT NULL DEFAULT '[]'");
  }
  const monitorCols = new Set(db.prepare('PRAGMA table_info(monitor_state)').all().map((c) => c.name));
  if (!monitorCols.has('last_usage_pct')) {
    db.exec('ALTER TABLE monitor_state ADD COLUMN last_usage_pct REAL');
  }

  function writeMarkdownMirror(projectSlug, id, briefMarkdown) {
    const dir = path.join(handoffsDir, projectSlug);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${id}.md`);
    fs.writeFileSync(filePath, `${briefMarkdown}\n`, 'utf8');
    return filePath;
  }

  function syncFtsRow(id, title, goal, progressSummary, briefMarkdown) {
    db.prepare('DELETE FROM handoffs_fts WHERE handoff_id = ?').run(id);
    db.prepare(
      'INSERT INTO handoffs_fts (handoff_id, title, goal, progress_summary, brief_markdown) VALUES (?, ?, ?, ?, ?)'
    ).run(id, title, goal, progressSummary, briefMarkdown);
  }

  function saveHandoff(input = {}) {
    const now = new Date().toISOString();
    const { projectKey, projectLabel, projectSlug } = normalizeProject(input.project || input.projectKey || 'default');
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : generateId('ho');

    const parentRow =
      typeof input.parentHandoffId === 'string' && input.parentHandoffId.trim()
        ? db.prepare('SELECT id, chain_id FROM handoffs WHERE id = ?').get(input.parentHandoffId.trim())
        : null;

    const chainId =
      (typeof input.chainId === 'string' && input.chainId.trim()) ||
      parentRow?.chain_id ||
      generateId('ch');

    const maxRow = db
      .prepare('SELECT COALESCE(MAX(step_index), 0) AS max_step FROM handoffs WHERE chain_id = ?')
      .get(chainId);
    const stepIndex = Number(maxRow?.max_step || 0) + 1;

    const title = String(input.title || '未命名交接').trim() || '未命名交接';
    const status = VALID_STATUSES.includes(input.status) ? input.status : 'active';
    const goal = String(input.goal || '').trim();
    const userPreferences = sanitizeArray(input.userPreferences)
      .map((p) => (typeof p === 'string' ? p.trim() : typeof p === 'object' && p ? String(p.preference || p.rule || p.summary || p.text || '').trim() : ''))
      .filter(Boolean)
      .slice(0, 6);
    const decisions = sanitizeArray(input.decisions);
    const deadEnds = sanitizeArray(input.deadEnds);
    const progressSummary = String(input.progressSummary || '').trim();
    const nextSteps = sanitizeArray(input.nextSteps);
    const gitSnapshot =
      input.gitSnapshot && typeof input.gitSnapshot === 'object'
        ? input.gitSnapshot
        : { isGitRepo: false, branch: '', dirtyFiles: [], recentCommits: [] };
    const seenItRefs = sanitizeArray(input.seenItRefs);
    const keyFiles = Array.isArray(input.keyFiles)
      ? input.keyFiles
          .map((f) => {
            if (typeof f === 'string' && f.trim()) return { path: f.trim(), role: '' };
            if (f && typeof f === 'object' && typeof (f.path || f.filePath) === 'string' && (f.path || f.filePath).trim()) {
              return { path: (f.path || f.filePath).trim(), role: String(f.role || f.note || '').trim() };
            }
            return null;
          })
          .filter(Boolean)
          .slice(0, 12)
      : [];
    const sourceTool = String(input.sourceTool || 'unknown').trim() || 'unknown';
    const sourceConversationId = String(input.sourceConversationId || '').trim();
    const targetConversationId = String(input.targetConversationId || '').trim();
    const contextPercentBefore =
      typeof input.contextPercentBefore === 'number' && Number.isFinite(input.contextPercentBefore)
        ? input.contextPercentBefore
        : null;

    const createdAt = typeof input.createdAt === 'string' && input.createdAt ? input.createdAt : now;
    const updatedAt = typeof input.updatedAt === 'string' && input.updatedAt ? input.updatedAt : now;

    const briefMarkdown = buildHandoffBrief({
      id,
      chainId,
      stepIndex,
      projectKey,
      projectLabel,
      title,
      goal,
      userPreferences,
      decisions,
      deadEnds,
      progressSummary,
      nextSteps,
      gitSnapshot,
      seenItRefs,
      keyFiles,
      sourceTool,
    });

    const estimatedTokensSaved =
      typeof input.estimatedTokensSaved === 'number' && Number.isFinite(input.estimatedTokensSaved)
        ? Math.max(0, Math.round(input.estimatedTokensSaved))
        : estimateTokensSaved({
            contextPercentBefore: contextPercentBefore === null ? undefined : contextPercentBefore,
            modelContextWindow: input.modelContextWindow,
            briefChars: briefMarkdown.length,
          });

    const markdownPath = writeMarkdownMirror(projectSlug, id, briefMarkdown);

    withImmediateTransaction(() => {
      txCreatedMirrors.push(markdownPath);
      // Auto-supersede prior active legs in the same Relay Chain when adding an active leg
      if (status === 'active') {
        db.prepare(
          "UPDATE handoffs SET status = 'superseded', updated_at = ? WHERE chain_id = ? AND status = 'active'"
        ).run(updatedAt, chainId);
      }

      db.prepare(`
        INSERT INTO handoffs (
          id, chain_id, step_index, parent_handoff_id, project_key, project_label, project_slug,
          title, status, goal, user_preferences_json, decisions_json, dead_ends_json, progress_summary, next_steps_json,
          git_snapshot_json, seen_it_refs_json, key_files_json, source_tool, source_conversation_id,
          target_conversation_id, context_percent_before, estimated_tokens_saved,
          brief_markdown, markdown_path, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        chainId,
        stepIndex,
        parentRow?.id || input.parentHandoffId || null,
        projectKey,
        projectLabel,
        projectSlug,
        title,
        status,
        goal,
        JSON.stringify(userPreferences),
        JSON.stringify(decisions),
        JSON.stringify(deadEnds),
        progressSummary,
        JSON.stringify(nextSteps),
        JSON.stringify(gitSnapshot),
        JSON.stringify(seenItRefs),
        JSON.stringify(keyFiles),
        sourceTool,
        sourceConversationId,
        targetConversationId,
        contextPercentBefore,
        estimatedTokensSaved,
        briefMarkdown,
        markdownPath,
        createdAt,
        updatedAt
      );

      syncFtsRow(id, title, goal, progressSummary, briefMarkdown);
    });

    return getHandoff(id);
  }

  function refreshHandoffProgress(handoffId, { progressSummary, updatedAt, contextPercentBefore, gitSnapshot } = {}) {
    const existing = getHandoff(handoffId);
    if (!existing) return null;
    const nextProgress = typeof progressSummary === 'string' && progressSummary.trim()
      ? progressSummary.trim()
      : existing.progressSummary;
    const nextUpdatedAt = typeof updatedAt === 'string' && updatedAt.trim()
      ? updatedAt.trim()
      : new Date().toISOString();
    const nextPct = contextPercentBefore ?? existing.contextPercentBefore;
    const nextGit = gitSnapshot && gitSnapshot.isGitRepo ? gitSnapshot : existing.gitSnapshot;
    const briefMarkdown = buildHandoffBrief({
      title: existing.title,
      stepIndex: existing.stepIndex,
      projectLabel: existing.projectLabel,
      goal: existing.goal,
      userPreferences: existing.userPreferences,
      decisions: existing.decisions,
      deadEnds: existing.deadEnds,
      progressSummary: nextProgress,
      nextSteps: existing.nextSteps,
      gitSnapshot: nextGit,
      seenItRefs: existing.seenItRefs,
      keyFiles: existing.keyFiles,
      sourceTool: existing.sourceTool,
    });
    const estimatedTokensSaved = Math.max(
      existing.estimatedTokensSaved || 0,
      estimateTokensSaved({ contextPercentBefore: nextPct, briefChars: briefMarkdown.length })
    );
    withImmediateTransaction(() => {
      db.prepare(`
        UPDATE handoffs
        SET progress_summary = ?, git_snapshot_json = ?, context_percent_before = ?, estimated_tokens_saved = ?, brief_markdown = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextProgress,
        JSON.stringify(nextGit || {}),
        nextPct,
        estimatedTokensSaved,
        briefMarkdown,
        nextUpdatedAt,
        existing.id
      );
      syncFtsRow(existing.id, existing.title, existing.goal, nextProgress, briefMarkdown);
    });
    if (existing.markdownPath) {
      try {
        fs.mkdirSync(path.dirname(existing.markdownPath), { recursive: true });
        fs.writeFileSync(existing.markdownPath, `${briefMarkdown}\n`, 'utf8');
      } catch {
        // Ignore mirror write error
      }
    }
    return getHandoff(existing.id);
  }

  function updateTargetConversation(handoffId, targetConversationId) {
    if (!handoffId) return null;
    const now = new Date().toISOString();
    db.prepare('UPDATE handoffs SET target_conversation_id = ?, updated_at = ? WHERE id = ?').run(
      String(targetConversationId || ''),
      now,
      handoffId
    );
    return getHandoff(handoffId);
  }

  function getHandoff(handoffId) {
    if (!handoffId) return null;
    const row = db.prepare('SELECT * FROM handoffs WHERE id = ?').get(String(handoffId));
    return rowToHandoff(row);
  }

  function getRelayChain(chainId) {
    if (!chainId) return null;
    const rows = db
      .prepare('SELECT * FROM handoffs WHERE chain_id = ? ORDER BY step_index ASC')
      .all(String(chainId));
    if (rows.length === 0) return null;
    return buildChainSummary(rows.map(rowToHandoff));
  }

  function buildChainSummary(legs) {
    const sorted = [...legs].sort((a, b) => a.stepIndex - b.stepIndex);
    const latest = sorted[sorted.length - 1];
    const deadEndsCount = sorted.reduce((acc, l) => acc + (Array.isArray(l.deadEnds) ? l.deadEnds.length : 0), 0);
    const tokensSaved = sorted.reduce((acc, l) => acc + (Number(l.estimatedTokensSaved) || 0), 0);
    const updatedAt = sorted.reduce((max, l) => (l.updatedAt > max ? l.updatedAt : max), sorted[0].updatedAt);
    return {
      chainId: latest.chainId,
      projectKey: latest.projectKey,
      projectLabel: latest.projectLabel,
      title: latest.title,
      status: latest.status,
      legCount: sorted.length,
      deadEndsCount,
      tokensSaved,
      updatedAt,
      latestHandoffId: latest.id,
      legs: sorted,
    };
  }

  function updateStatus({ handoffId, chainId, status } = {}) {
    if (!VALID_STATUSES.includes(status)) {
      throw new Error(`Invalid status: ${status}. Expected one of ${VALID_STATUSES.join(', ')}`);
    }
    const now = new Date().toISOString();
    let changed = 0;
    if (handoffId) {
      const info = db.prepare('UPDATE handoffs SET status = ?, updated_at = ? WHERE id = ?').run(status, now, handoffId);
      changed = Number(info.changes || 0);
      return { updated: changed, handoff: getHandoff(handoffId) };
    }
    if (chainId) {
      if (status === 'active') {
        const txRes = withImmediateTransaction(() => {
          const latest = db
            .prepare('SELECT id FROM handoffs WHERE chain_id = ? ORDER BY step_index DESC, created_at DESC LIMIT 1')
            .get(chainId);
          if (!latest) {
            return { updated: 0, found: false };
          }
          const info1 = db
            .prepare("UPDATE handoffs SET status = 'superseded', updated_at = ? WHERE chain_id = ? AND id != ?")
            .run(now, chainId, latest.id);
          const info2 = db
            .prepare("UPDATE handoffs SET status = 'active', updated_at = ? WHERE id = ?")
            .run(now, latest.id);
          return { updated: Number(info1.changes || 0) + Number(info2.changes || 0), found: true };
        });
        if (!txRes.found) {
          return { updated: 0, chain: null };
        }
        return { updated: txRes.updated, chain: getRelayChain(chainId) };
      }
      const info = db.prepare('UPDATE handoffs SET status = ?, updated_at = ? WHERE chain_id = ?').run(status, now, chainId);
      changed = Number(info.changes || 0);
      return { updated: changed, chain: getRelayChain(chainId) };
    }
    throw new Error('Either handoffId or chainId is required');
  }

  function deleteItem({ handoffId, chainId, lessonId } = {}) {
    let deletedHandoffs = 0;
    let deletedLessons = 0;

    withImmediateTransaction(() => {
      if (handoffId) {
        const row = db.prepare('SELECT id, markdown_path FROM handoffs WHERE id = ?').get(handoffId);
        if (row) {
          db.prepare('DELETE FROM handoffs_fts WHERE handoff_id = ?').run(row.id);
          db.prepare('DELETE FROM handoffs WHERE id = ?').run(row.id);
          if (row.markdown_path) txDeferredUnlinks.push(row.markdown_path);
          deletedHandoffs += 1;
        }
      }

      if (chainId) {
        const rows = db.prepare('SELECT id, markdown_path FROM handoffs WHERE chain_id = ?').all(chainId);
        for (const row of rows) {
          db.prepare('DELETE FROM handoffs_fts WHERE handoff_id = ?').run(row.id);
          if (row.markdown_path) txDeferredUnlinks.push(row.markdown_path);
        }
        const info = db.prepare('DELETE FROM handoffs WHERE chain_id = ?').run(chainId);
        deletedHandoffs += Number(info.changes || 0);
      }

      if (lessonId) {
        const info = db.prepare('DELETE FROM lessons WHERE id = ?').run(lessonId);
        deletedLessons += Number(info.changes || 0);
      }
    });

    return {
      deleted: deletedHandoffs + deletedLessons > 0,
      deletedHandoffs,
      deletedLessons,
    };
  }

  function getCrossProjectPulse(currentProjectKey, limit = 2) {
    const excludeKeys = (Array.isArray(currentProjectKey) ? currentProjectKey : [currentProjectKey])
      .filter((k) => typeof k === 'string' && k);
    if (excludeKeys.length === 0) excludeKeys.push('__none__');
    const excludePlaceholders = excludeKeys.map(() => '?').join(', ');
    const cutoffIso = new Date(Date.now() - PULSE_WINDOW_MS).toISOString();
    const rows = db
      .prepare(
        `SELECT * FROM handoffs
         WHERE project_key NOT IN (${excludePlaceholders}) AND updated_at >= ?
         ORDER BY updated_at DESC`
      )
      .all(...excludeKeys, cutoffIso);

    const byChain = new Map();
    for (const row of rows) {
      if (!byChain.has(row.chain_id)) {
        byChain.set(row.chain_id, row);
      }
      if (byChain.size >= limit) break;
    }

    return Array.from(byChain.values()).map((row) => ({
      chainId: row.chain_id,
      projectLabel: row.project_label,
      title: truncateLine(row.title, 36),
      progressSummary: truncateLine(row.progress_summary || row.goal, 44),
      updatedAt: row.updated_at,
    }));
  }

  function getProjectCatalog(project, { includeCrossProjectPulse = true, limit = 5 } = {}) {
    const { projectKey, projectLabel } = normalizeProject(project || 'default');
    const projectKeys = getProjectKeyCandidates(project || 'default');
    const placeholders = projectKeys.map(() => '?').join(', ');
    const safeLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 5)));

    const activeRows = db
      .prepare(
        `SELECT * FROM handoffs
         WHERE project_key IN (${placeholders}) AND status = 'active'
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(...projectKeys, safeLimit);

    const activeChains = activeRows.map((row) => ({
      chainId: row.chain_id,
      latestHandoffId: row.id,
      stepIndex: row.step_index,
      title: row.title,
      progressSummary: truncateLine(row.progress_summary || row.goal, 44),
      updatedAt: row.updated_at,
    }));

    const crossProjectPulse = includeCrossProjectPulse ? getCrossProjectPulse(projectKeys, 2) : [];

    if (activeChains.length === 0 && crossProjectPulse.length === 0) {
      return {
        projectKey,
        projectLabel,
        activeChains: [],
        crossProjectPulse: [],
        catalogText: '',
      };
    }

    const parts = [];
    if (activeChains.length > 0) {
      const items = activeChains
        .slice(0, 3)
        .map((c) => `「${truncateLine(c.title, 18)}」(第${c.stepIndex}棒:${c.latestHandoffId})`)
        .join('、');
      parts.push(`当前活跃接力：${items}。需接手请调 handoff_get。`);
    }
    if (crossProjectPulse.length > 0) {
      const pulse = crossProjectPulse
        .slice(0, 2)
        .map((p) => `[${truncateLine(p.projectLabel, 12)}]${truncateLine(p.title, 14)}`)
        .join('；');
      parts.push(`近期跨项目：${pulse}。`);
    }

    let catalogText = `[Pass On] ${parts.join(' ')}`;
    if (catalogText.length > 155) {
      catalogText = `${catalogText.slice(0, 152)}…`;
    }

    return {
      projectKey,
      projectLabel,
      activeChains,
      crossProjectPulse,
      catalogText,
    };
  }

  function search({ query, project, includeOtherProjects = false, includeLessons = true, limit = 10 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 10)));
    const q = String(query || '').trim();
    if (!q) {
      return { query: '', mode: 'empty', handoffs: [], lessons: [] };
    }

    const hasProjectFilter = Boolean(project && !includeOtherProjects);
    const projectKeys = hasProjectFilter ? getProjectKeyCandidates(project) : [];
    const keyPlaceholders = projectKeys.map(() => '?').join(', ');
    const { ftsReady, ftsExpr, tokens } = sanitizeFtsQuery(q);

    let mode = 'like';
    let rows = [];

    if (ftsReady) {
      try {
        const sql = hasProjectFilter
          ? `SELECT h.* FROM handoffs_fts f
             JOIN handoffs h ON h.id = f.handoff_id
             WHERE handoffs_fts MATCH ? AND h.project_key IN (${keyPlaceholders})
             ORDER BY h.updated_at DESC
             LIMIT ?`
          : `SELECT h.* FROM handoffs_fts f
             JOIN handoffs h ON h.id = f.handoff_id
             WHERE handoffs_fts MATCH ?
             ORDER BY h.updated_at DESC
             LIMIT ?`;
        rows = hasProjectFilter
          ? db.prepare(sql).all(ftsExpr, ...projectKeys, safeLimit)
          : db.prepare(sql).all(ftsExpr, safeLimit);
        if (rows.length > 0) {
          mode = 'fts5';
        }
      } catch {
        rows = [];
      }
    }

    if (rows.length === 0) {
      mode = 'like';
      const whereParts = [];
      const params = [];
      for (const tok of tokens) {
        const like = `%${tok}%`;
        whereParts.push(
          '(title LIKE ? OR goal LIKE ? OR progress_summary LIKE ? OR brief_markdown LIKE ? OR dead_ends_json LIKE ?)'
        );
        params.push(like, like, like, like, like);
      }
      if (hasProjectFilter) {
        whereParts.push(`project_key IN (${keyPlaceholders})`);
        params.push(...projectKeys);
      }
      params.push(safeLimit);
      rows = db
        .prepare(`SELECT * FROM handoffs WHERE ${whereParts.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
        .all(...params);
    }

    const handoffs = rows.map(rowToHandoff);

    let lessons = [];
    if (includeLessons) {
      const lWhere = [];
      const lParams = [];
      for (const tok of tokens) {
        const like = `%${tok}%`;
        lWhere.push('(title LIKE ? OR summary LIKE ? OR tags_json LIKE ?)');
        lParams.push(like, like, like);
      }
      if (hasProjectFilter) {
        lWhere.push(`(scope = 'global' OR origin_project IN (${keyPlaceholders}))`);
        lParams.push(...projectKeys);
      }
      lParams.push(safeLimit);
      lessons = db
        .prepare(`SELECT * FROM lessons WHERE ${lWhere.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
        .all(...lParams)
        .map(rowToLesson);
    }

    return {
      query: q,
      mode,
      handoffs,
      lessons,
    };
  }

  function saveLesson({ originProject, title, summary, tags, scope = 'global' } = {}) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new Error('Lesson title is required');
    const now = new Date().toISOString();
    const id = generateId('ls');
    const normalizedScope = scope === 'project' ? 'project' : 'global';
    const { projectKey } = normalizeProject(originProject || 'default');
    const cleanTags = sanitizeArray(tags)
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 12);

    db.prepare(`
      INSERT INTO lessons (id, origin_project, title, summary, tags_json, scope, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectKey, cleanTitle, String(summary || '').trim(), JSON.stringify(cleanTags), normalizedScope, now, now);

    return rowToLesson(db.prepare('SELECT * FROM lessons WHERE id = ?').get(id));
  }

  function getPrefs() {
    const rows = db.prepare('SELECT key, value FROM prefs').all();
    const map = {};
    for (const r of rows) {
      map[r.key] = r.value;
    }
    return {
      theme: VALID_THEMES.includes(map.theme) ? map.theme : 'apollo',
      lang: VALID_LANGS.includes(map.lang) ? map.lang : 'zh',
    };
  }

  function hasAutoScanned() {
    const row = db.prepare("SELECT value FROM prefs WHERE key = 'autoScanned'").get();
    return row?.value === '1';
  }

  function hasDismissedOnboarding() {
    const row = db.prepare("SELECT value FROM prefs WHERE key = 'onboardingDismissed'").get();
    return row?.value === '1';
  }

  function setOnboardingDismissed(dismissed) {
    db.prepare(
      "INSERT INTO prefs (key, value) VALUES ('onboardingDismissed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(dismissed ? '1' : '0');
    return hasDismissedOnboarding();
  }

  function markAutoScanned() {
    db.prepare(
      "INSERT INTO prefs (key, value) VALUES ('autoScanned', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
    ).run();
  }

  function shouldAutoScan() {
    if (hasAutoScanned()) return false;
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM handoffs').get();
    return Number(row?.cnt || 0) === 0;
  }

  function shouldEmitHeavyReminder(
    conversationId,
    {
      compactionCount = 0,
      usagePct = null,
      minCooldownMs = 30 * 60 * 1000,
      minUsageSurgePct = 8,
      nowMs = Date.now(),
    } = {}
  ) {
    const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!convId) return false;
    const count = Math.max(0, Math.floor(Number(compactionCount) || 0));
    const safePct = typeof usagePct === 'number' && Number.isFinite(usagePct) ? usagePct : null;
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const safeCooldown = Math.max(0, Number(minCooldownMs) || 0);
    const safeSurge = Math.max(1, Number(minUsageSurgePct) || 8);
    const nowIso = new Date(safeNow).toISOString();

    return withImmediateTransaction(() => {
      const row = db
        .prepare('SELECT last_reminded_at, last_compaction_count, last_usage_pct, turn_counter FROM monitor_state WHERE conversation_id = ?')
        .get(convId);

      if (!row || !row.last_reminded_at) {
        db.prepare(`
          INSERT INTO monitor_state (conversation_id, last_reminded_at, last_compaction_count, last_usage_pct, turn_counter)
          VALUES (?, ?, ?, ?, 0)
          ON CONFLICT(conversation_id) DO UPDATE SET
            last_reminded_at = excluded.last_reminded_at,
            last_compaction_count = excluded.last_compaction_count,
            last_usage_pct = excluded.last_usage_pct,
            turn_counter = 0
        `).run(convId, nowIso, count, safePct);
        return true;
      }

      const lastMs = Date.parse(row.last_reminded_at);
      const elapsed = Number.isFinite(lastMs) ? safeNow - lastMs : safeCooldown;
      const prevCount = Number(row.last_compaction_count || 0);
      const prevPct = typeof row.last_usage_pct === 'number' && Number.isFinite(row.last_usage_pct) ? row.last_usage_pct : null;
      const prevTurn = Number(row.turn_counter || 0);
      const nextTurn = prevTurn + 1;

      const cooldownPassed = elapsed >= safeCooldown;
      const compactionEscalated = count > prevCount && nextTurn >= 2;
      const usageSurged = safePct !== null && prevPct !== null && safePct - prevPct >= safeSurge && nextTurn >= 2;

      if (cooldownPassed || compactionEscalated || usageSurged) {
        db.prepare(`
          UPDATE monitor_state
          SET last_reminded_at = ?, last_compaction_count = ?, last_usage_pct = ?, turn_counter = 0
          WHERE conversation_id = ?
        `).run(nowIso, Math.max(count, prevCount), safePct ?? prevPct, convId);
        return true;
      }

      // Skip redundant writes once past the confirmation/escalation window (turn_counter >= 2)
      if (prevTurn < 2) {
        db.prepare('UPDATE monitor_state SET turn_counter = ? WHERE conversation_id = ?').run(Math.min(2, nextTurn), convId);
      }
      return false;
    });
  }

  function hasRecentHeavyReminder(conversationId, { windowMs = 10 * 60 * 1000, nowMs = Date.now() } = {}) {
    const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!convId) return false;
    const row = db
      .prepare('SELECT last_reminded_at, turn_counter FROM monitor_state WHERE conversation_id = ?')
      .get(convId);
    if (!row || !row.last_reminded_at) return false;
    const lastMs = Date.parse(row.last_reminded_at);
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    if (!Number.isFinite(lastMs)) return false;
    return safeNow - lastMs <= Math.max(0, Number(windowMs) || 0) && Number(row.turn_counter || 0) <= 1;
  }

  function consumeHeavyReminder(conversationId) {
    const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!convId) return;
    db.prepare('UPDATE monitor_state SET turn_counter = 2 WHERE conversation_id = ?').run(convId);
  }

  const GENERIC_SCAN_PROGRESS = new Set(['已检测到历史交接会话。', '已完成多轮对话。']);

  function isTimestampNewer(nextIso, prevIso) {
    if (!nextIso) return false;
    if (!prevIso) return true;
    const nextMs = Date.parse(nextIso);
    const prevMs = Date.parse(prevIso);
    if (Number.isFinite(nextMs) && Number.isFinite(prevMs)) {
      return nextMs > prevMs;
    }
    return String(nextIso) > String(prevIso);
  }

  function importScannedHandoffs(scannedItems = []) {
    if (!Array.isArray(scannedItems) || scannedItems.length === 0) {
      return { imported: 0, updated: 0, skipped: 0, totalProcessed: 0, items: [] };
    }

    const existingRows = db
      .prepare(
        "SELECT id, chain_id, parent_handoff_id, project_key, source_tool, title, goal, progress_summary, brief_markdown, source_conversation_id, updated_at FROM handoffs WHERE source_conversation_id != ''"
      )
      .all();

    const byConvId = new Map();
    const claimedParents = new Set();
    for (const r of existingRows) {
      if (r.parent_handoff_id) claimedParents.add(r.parent_handoff_id);
      byConvId.set(r.source_conversation_id, {
        id: r.id,
        chainId: r.chain_id,
        projectKey: r.project_key,
        sourceTool: r.source_tool,
        title: r.title,
        goal: r.goal,
        progressSummary: r.progress_summary,
        briefMarkdown: r.brief_markdown,
        updatedAt: r.updated_at,
      });
    }

    const pending = scannedItems
      .filter((item) => item && typeof item === 'object' && String(item.sourceConversationId || item.conversationId || '').trim())
      .map((item) => ({
        ...item,
        sourceConversationId: String(item.sourceConversationId || item.conversationId).trim(),
        parentConversationId: String(item.parentConversationId || '').trim(),
      }))
      .sort((a, b) => {
        const ta = a.createdAt || a.updatedAt || '';
        const tb = b.createdAt || b.updatedAt || '';
        return ta < tb ? -1 : ta > tb ? 1 : 0;
      });

    const batchIds = new Set(pending.map((item) => item.sourceConversationId));
    const ordered = [];
    const deferred = [];

    for (const item of pending) {
      const parentId = item.parentConversationId;
      if (parentId && parentId !== item.sourceConversationId && batchIds.has(parentId) && !byConvId.has(parentId)) {
        deferred.push(item);
      } else {
        ordered.push(item);
      }
    }

    const remaining = new Set(deferred.map((d) => d.sourceConversationId));
    while (deferred.length > 0) {
      let progressed = false;
      for (let i = 0; i < deferred.length; ) {
        const candidate = deferred[i];
        const parentId = candidate.parentConversationId;
        if (!parentId || byConvId.has(parentId) || !remaining.has(parentId) || ordered.some((o) => o.sourceConversationId === parentId)) {
          ordered.push(candidate);
          remaining.delete(candidate.sourceConversationId);
          deferred.splice(i, 1);
          progressed = true;
        } else {
          i += 1;
        }
      }
      if (!progressed) {
        ordered.push(...deferred.splice(0));
      }
    }

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const items = [];

    withImmediateTransaction(() => {
      for (const item of ordered) {
        const convId = item.sourceConversationId;
        const existing = byConvId.get(convId);
        const nextUpdatedAt = typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : new Date().toISOString();

        if (existing) {
          const nextProgress = String(item.progressSummary || '').trim();
          const canAutoUpdate =
            existing.sourceTool === 'antigravity-history' &&
            Boolean(nextProgress) &&
            !GENERIC_SCAN_PROGRESS.has(nextProgress) &&
            isTimestampNewer(nextUpdatedAt, existing.updatedAt);
          if (canAutoUpdate) {
            const refreshed = refreshHandoffProgress(existing.id, {
              progressSummary: nextProgress,
              updatedAt: nextUpdatedAt,
              contextPercentBefore:
                typeof item.contextPercentBefore === 'number' && Number.isFinite(item.contextPercentBefore)
                  ? item.contextPercentBefore
                  : undefined,
            });
            if (refreshed) {
              existing.progressSummary = refreshed.progressSummary;
              existing.briefMarkdown = refreshed.briefMarkdown;
              existing.updatedAt = refreshed.updatedAt;
              updated += 1;
              items.push(refreshed);
            } else {
              skipped += 1;
            }
          } else {
            skipped += 1;
          }
          continue;
        }

        const itemProjectCandidates = getProjectKeyCandidates(item.project || 'Antigravity');
        const rawParentRef = item.parentConversationId ? byConvId.get(item.parentConversationId) : null;
        const parentRef =
          rawParentRef &&
          itemProjectCandidates.includes(rawParentRef.projectKey) &&
          !claimedParents.has(rawParentRef.id)
            ? rawParentRef
            : null;
        if (parentRef) {
          claimedParents.add(parentRef.id);
        }
        const turnCount = Math.max(1, Number(item.userTurnCount) || 1);
        const contextPercentBefore =
          typeof item.contextPercentBefore === 'number' && Number.isFinite(item.contextPercentBefore)
            ? item.contextPercentBefore
            : item.isHandoff
              ? 68
              : Math.min(85, Math.max(18, turnCount * 8));
        const modelContextWindow =
          typeof item.maxTokens === 'number' && Number.isFinite(item.maxTokens) && item.maxTokens > 0
            ? item.maxTokens
            : 200000;

        const saved = saveHandoff({
          project: item.project || 'Antigravity',
          title: item.title || `历史会话 ${convId.slice(0, 8)}`,
          goal: item.goal || '',
          progressSummary: item.progressSummary || '',
          nextSteps: Array.isArray(item.nextSteps) ? item.nextSteps : [],
          decisions: Array.isArray(item.decisions) ? item.decisions : [],
          deadEnds: Array.isArray(item.deadEnds) ? item.deadEnds : [],
          keyFiles: Array.isArray(item.keyFiles) ? item.keyFiles : [],
          chainId: parentRef?.chainId,
          parentHandoffId: parentRef?.id,
          sourceTool: item.sourceTool || 'antigravity-history',
          sourceConversationId: convId,
          contextPercentBefore,
          modelContextWindow,
          estimatedTokensSaved:
            typeof item.usedTokens === 'number' && Number.isFinite(item.usedTokens) && item.usedTokens > 0
              ? Math.max(0, Math.round(item.usedTokens - 600))
              : undefined,
          createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : nextUpdatedAt,
          updatedAt: nextUpdatedAt,
        });

        byConvId.set(convId, {
          id: saved.id,
          chainId: saved.chainId,
          projectKey: saved.projectKey,
          sourceTool: saved.sourceTool,
          title: saved.title,
          goal: saved.goal,
          progressSummary: saved.progressSummary,
          briefMarkdown: saved.briefMarkdown,
          updatedAt: saved.updatedAt,
        });
        imported += 1;
        items.push(saved);
      }
    });

    return {
      imported,
      updated,
      skipped,
      totalProcessed: ordered.length,
      items,
    };
  }

  function setPrefs({ theme, lang } = {}) {
    const upsert = db.prepare(
      'INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    if (theme !== undefined) {
      if (!VALID_THEMES.includes(theme)) {
        throw new Error(`Invalid theme: ${theme}. Expected one of ${VALID_THEMES.join(', ')}`);
      }
      upsert.run('theme', theme);
    }
    if (lang !== undefined) {
      if (!VALID_LANGS.includes(lang)) {
        throw new Error(`Invalid lang: ${lang}. Expected one of ${VALID_LANGS.join(', ')}`);
      }
      upsert.run('lang', lang);
    }
    return getPrefs();
  }

  function seedDemoData() {
    const existing = db.prepare('SELECT id FROM handoffs WHERE chain_id = ? LIMIT 1').get(DEMO_CHAIN_ID);
    if (existing) {
      return { seeded: false, alreadySeeded: true, chainId: DEMO_CHAIN_ID };
    }

    const baseMs = Date.now();
    const iso = (offsetMin) => new Date(baseMs - offsetMin * 60 * 1000).toISOString();

    const leg1 = saveHandoff({
      chainId: DEMO_CHAIN_ID,
      project: '/demo/pass-on',
      title: 'Pass On 示例 · 跨窗口重构接入',
      goal: '搭建零依赖 SQLite + FTS5 工作记忆存储，打通 Relay Chain 接力语义与自动顶替。',
      decisions: [
        { decision: '采用 Node.js 内置 node:sqlite + FTS5 trigram', rationale: '零外部依赖，开箱即用' },
      ],
      deadEnds: [
        { attempt: '直接引入 better-sqlite3 原生模块', reason: '违反零依赖要求且跨 Node 版本需重编' },
        { attempt: '纯 FTS5 搜索 1-2 字中文词', reason: 'trigram Tokenizer 对少于 3 字的查询返回空' },
      ],
      progressSummary: '完成 store.mjs 建表、WAL 模式、自动顶替逻辑与 Markdown 镜像同步。',
      nextSteps: ['补齐 MCP Server JSON-RPC 2.0 工具定义', '编写 local-board.mjs 供 Codex 浏览'],
      gitSnapshot: {
        isGitRepo: true,
        branch: 'feat/pass-on-core',
        dirtyFiles: ['M src/store.mjs', '?? src/brief.mjs'],
        recentCommits: ['a1b2c3d init pass-on skeleton'],
      },
      sourceTool: 'antigravity',
      sourceConversationId: 'conv_demo_leg1',
      contextPercentBefore: 58,
      estimatedTokensSaved: 31000,
      createdAt: iso(180),
      updatedAt: iso(175),
    });

    const leg2 = saveHandoff({
      chainId: DEMO_CHAIN_ID,
      parentHandoffId: leg1.id,
      project: '/demo/pass-on',
      title: 'Pass On 示例 · 跨窗口重构接入',
      goal: '完成 Antigravity 内嵌面板与 Codex 本地浏览器桥接双端适配，验证严格 CSP。',
      decisions: [
        { decision: 'ui/app.html 保持单文件零外链', rationale: '满足 MCP Apps 默认严格 CSP' },
        { decision: 'PreInvocation 严格限定 invocationNum === 0', rationale: '日常对话零额外 Token 开销' },
      ],
      deadEnds: [
        { attempt: '在 Hooks 中无条件注入全部历史交接单', reason: '显著拖慢冷启动并污染上下文窗口' },
        { attempt: '向 Codex 返回带明文 token 的完整板址', reason: '存在本地桥接凭据泄露风险' },
      ],
      progressSummary: '已完成 mcp-server.mjs、local-board.mjs 与双宿主 Hook 脚本，准备进入全链路回归。',
      nextSteps: ['运行全量 node --test 验收', '打开可视化面板确认接力链视图'],
      gitSnapshot: {
        isGitRepo: true,
        branch: 'feat/pass-on-core',
        dirtyFiles: ['M src/mcp-server.mjs', 'M hooks/pre-invocation.mjs'],
        recentCommits: ['b4c5d6e feat: add relay chain store', 'a1b2c3d init pass-on skeleton'],
      },
      sourceTool: 'antigravity',
      sourceConversationId: 'conv_demo_leg2',
      targetConversationId: 'conv_demo_leg3',
      contextPercentBefore: 64,
      estimatedTokensSaved: 27500,
      createdAt: iso(90),
      updatedAt: iso(85),
    });

    saveHandoff({
      chainId: DEMO_CHAIN_ID,
      parentHandoffId: leg2.id,
      project: '/demo/pass-on',
      title: 'Pass On 示例 · 跨窗口重构接入',
      goal: '收口交接单自动生成、Token 节省估算与可视化看板演示数据。',
      decisions: [
        { decision: '接力单目标控制在 500–800 字', rationale: '新窗口秒读即开工，无需翻旧转录' },
        { decision: '同一接力链新增 active 腿时自动顶替旧腿', rationale: '防止多窗口读取过期状态' },
      ],
      deadEnds: [
        { attempt: '依赖前端手动维护活跃状态', reason: '容易出现双 active 分叉，改为后端事务保证' },
      ],
      progressSummary: '三棒接力全链路已打通，累计拦截 5 条死路并节省约 8.7 万 Token。',
      nextSteps: ['在新窗口发送「接手交接单」体验秒级恢复', '用真实项目发起第一次热交接'],
      gitSnapshot: {
        isGitRepo: true,
        branch: 'feat/pass-on-core',
        dirtyFiles: ['M tests/pass-on.test.mjs'],
        recentCommits: ['c7d8e9f feat: dual-host hooks', 'b4c5d6e feat: add relay chain store'],
      },
      seenItRefs: [
        {
          sourceId: 'demo-mcp-apps',
          title: 'MCP Apps 可视化面板协议要点',
          url: 'https://modelcontextprotocol.io/',
        },
      ],
      sourceTool: 'antigravity',
      sourceConversationId: 'conv_demo_leg3',
      contextPercentBefore: 61,
      estimatedTokensSaved: 29000,
      createdAt: iso(25),
      updatedAt: iso(10),
    });

    saveHandoff({
      chainId: DEMO_SINGLE_CHAIN_ID,
      project: '/demo/agy-plus',
      title: 'HUD 双环动效与深浅色校验',
      goal: '核对 apollo / mint / sky / glass 四套主题在窄屏与深色模式下的对比度。',
      decisions: [{ decision: '默认启用 apollo 暖白航天面板主题', rationale: '信息密度高且长时间阅读不累眼' }],
      deadEnds: [],
      progressSummary: '主视图布局与动画曲线已定稿，待补一轮窄屏截图自检。',
      nextSteps: ['切换到 420px 侧栏宽度验证卡片换行', '检查玻璃主题下的文字可读性'],
      gitSnapshot: {
        isGitRepo: true,
        branch: 'main',
        dirtyFiles: ['M ui/app.html'],
        recentCommits: ['e1f2a3b style: tune apollo contrast'],
      },
      sourceTool: 'codex',
      contextPercentBefore: 42,
      estimatedTokensSaved: 18500,
      createdAt: iso(55),
      updatedAt: iso(50),
    });

    saveLesson({
      originProject: '/demo/pass-on',
      title: 'SQLite FTS5 trigram 中文短词必须配 LIKE 兜底',
      summary: 'trigram 分词要求查询词至少 3 个字符；遇 1-2 字中文或短缩写时自动降级到参数化 LIKE 查询，兼顾召回与安全。',
      tags: ['sqlite', 'fts5', 'search'],
      scope: 'global',
    });

    saveLesson({
      originProject: '/demo/pass-on',
      title: 'Antigravity PreInvocation Hook 严守 invocationNum === 0',
      summary: '只在新一轮用户输入首次调用模型时按需检测关键词，避免工具循环期间重复触发、拖慢响应或浪费 Token。',
      tags: ['antigravity', 'hooks', 'performance'],
      scope: 'global',
    });

    return { seeded: true, chainId: DEMO_CHAIN_ID };
  }

  function getBoardSnapshot({ project, query, status = 'all' } = {}, options = {}) {
    if (shouldAutoScan() && typeof options?.autoScanFn === 'function') {
      try {
        options.autoScanFn();
      } catch {
        // Ignore auto-scan errors so the board always loads
      } finally {
        markAutoScanned();
      }
    }
    const prefs = getPrefs();
    const allRows = db.prepare('SELECT * FROM handoffs ORDER BY updated_at DESC').all();
    const allHandoffs = allRows.map(rowToHandoff);

    const projectMap = new Map();
    const chainMap = new Map();
    for (const h of allHandoffs) {
      if (!chainMap.has(h.chainId)) {
        chainMap.set(h.chainId, []);
      }
      chainMap.get(h.chainId).push(h);

      if (!projectMap.has(h.projectKey)) {
        projectMap.set(h.projectKey, {
          projectKey: h.projectKey,
          projectLabel: h.projectLabel,
          activeCount: 0,
          totalCount: 0,
        });
      }
      const pEntry = projectMap.get(h.projectKey);
      pEntry.totalCount += 1;
      if (h.status === 'active') pEntry.activeCount += 1;
    }

    const allChains = Array.from(chainMap.values())
      .map(buildChainSummary)
      .sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));

    const allLessons = db
      .prepare('SELECT * FROM lessons ORDER BY updated_at DESC')
      .all()
      .map(rowToLesson);

    const stats = {
      totalHandoffs: allHandoffs.length,
      activeChains: allChains.filter((c) => c.status === 'active').length,
      totalChains: allChains.length,
      deadEndsAvoided: allHandoffs.reduce((acc, h) => acc + (Array.isArray(h.deadEnds) ? h.deadEnds.length : 0), 0),
      totalTokensSaved: allHandoffs.reduce((acc, h) => acc + (Number(h.estimatedTokensSaved) || 0), 0),
      totalLessons: allLessons.length,
    };

    const projectFilterKeys =
      typeof project === 'string' && project.trim() && project.trim() !== 'all'
        ? getProjectKeyCandidates(project.trim())
        : null;
    const projectFilterSet = projectFilterKeys ? new Set(projectFilterKeys) : null;
    const statusFilter =
      typeof status === 'string' && VALID_STATUSES.includes(status) ? status : 'all';
    const q = typeof query === 'string' ? query.trim().toLowerCase() : '';

    const filteredChains = allChains.filter((chain) => {
      if (projectFilterSet && !projectFilterSet.has(chain.projectKey)) return false;
      if (statusFilter !== 'all' && chain.status !== statusFilter) return false;
      if (q) {
        const hay = [
          chain.title,
          chain.projectLabel,
          ...chain.legs.map((l) => `${l.goal} ${l.progressSummary} ${l.briefMarkdown}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const projects = Array.from(projectMap.values()).sort((a, b) => b.activeCount - a.activeCount || b.totalCount - a.totalCount);
    const pulseBaseProject = projectFilterKeys || projects[0]?.projectKey || '__none__';
    const crossProjectPulse = getCrossProjectPulse(pulseBaseProject, 3);

    return {
      prefs,
      onboardingDismissed: hasDismissedOnboarding(),
      stats,
      projects,
      chains: filteredChains,
      lessons: allLessons,
      crossProjectPulse,
    };
  }

  function close() {
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
  }

  return {
    homeDir,
    dbPath,
    saveHandoff,
    refreshHandoffProgress,
    updateTargetConversation,
    getHandoff,
    getRelayChain,
    updateStatus,
    deleteItem,
    getProjectCatalog,
    search,
    saveLesson,
    getPrefs,
    setPrefs,
    hasDismissedOnboarding,
    setOnboardingDismissed,
    hasAutoScanned,
    markAutoScanned,
    shouldAutoScan,
    shouldEmitHeavyReminder,
    hasRecentHeavyReminder,
    consumeHeavyReminder,
    importScannedHandoffs,
    seedDemoData,
    getBoardSnapshot,
    close,
  };
}
