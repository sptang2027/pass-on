import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const GIT_TIMEOUT_MS = 2000;
const MAX_DIRTY_FILES = 20;

const EMPTY_GIT_SNAPSHOT = Object.freeze({
  isGitRepo: false,
  branch: '',
  dirtyFiles: [],
  recentCommits: [],
});

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024,
  }).trim();
}

/**
 * Capture a lightweight, safe snapshot of the git working tree for a project path.
 * Never throws; returns isGitRepo: false on any failure or timeout.
 */
export function captureGitSnapshot(projectPath) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    return { ...EMPTY_GIT_SNAPSHOT, dirtyFiles: [], recentCommits: [] };
  }
  const resolved = path.resolve(projectPath.trim());
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ...EMPTY_GIT_SNAPSHOT, dirtyFiles: [], recentCommits: [] };
    }
  } catch {
    return { ...EMPTY_GIT_SNAPSHOT, dirtyFiles: [], recentCommits: [] };
  }

  let branch = '';
  try {
    branch = runGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    return { ...EMPTY_GIT_SNAPSHOT, dirtyFiles: [], recentCommits: [] };
  }

  let dirtyFiles = [];
  try {
    const rawStatus = runGit(resolved, ['status', '--short']);
    if (rawStatus) {
      dirtyFiles = rawStatus
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean)
        .slice(0, MAX_DIRTY_FILES);
    }
  } catch {
    dirtyFiles = [];
  }

  let recentCommits = [];
  try {
    const rawLog = runGit(resolved, ['log', '-n', '3', '--oneline']);
    if (rawLog) {
      recentCommits = rawLog
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 3);
    }
  } catch {
    recentCommits = [];
  }

  return {
    isGitRepo: true,
    branch,
    dirtyFiles,
    recentCommits,
  };
}

function normalizePathForMatch(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  let resolved = path.resolve(value.trim());
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Keep path.resolve fallback for non-existent paths
  }
  return resolved.replace(/\/+$/, '').toLowerCase();
}

function resolveSeenItDbCandidates(homeDir, projectPath) {
  const candidates = [];
  const normProject = normalizePathForMatch(projectPath);
  const projectBase = normProject ? path.basename(normProject) : '';

  const rootsFile = path.join(homeDir, '.project-roots.json');
  if (fs.existsSync(rootsFile)) {
    try {
      const roots = JSON.parse(fs.readFileSync(rootsFile, 'utf8'));
      if (roots && typeof roots === 'object') {
        const matched = [];
        for (const [key, rootValue] of Object.entries(roots)) {
          const normRoot =
            typeof rootValue === 'string'
              ? normalizePathForMatch(rootValue)
              : rootValue && typeof rootValue.root === 'string'
                ? normalizePathForMatch(rootValue.root)
                : rootValue && typeof rootValue.path === 'string'
                  ? normalizePathForMatch(rootValue.path)
                  : '';
          if (!normRoot) continue;
          if (normProject && (normRoot === normProject || normProject.startsWith(`${normRoot}/`))) {
            matched.push({ key, length: normRoot.length });
          }
        }
        matched.sort((a, b) => b.length - a.length);
        for (const { key } of matched) {
          const dbPath = path.join(homeDir, key, 'index.sqlite');
          if (fs.existsSync(dbPath)) {
            candidates.push({ dbPath, projectKey: key });
          }
        }
      }
    } catch {
      // Ignore malformed roots index
    }
  }

  // Fallback: single-file database path
  const singleDb = path.join(homeDir, 'media-memory.sqlite');
  if (fs.existsSync(singleDb)) {
    candidates.push({ dbPath: singleDb, projectKey: normProject || projectBase });
  }

  return candidates;
}

/**
 * Optional read-only lookup into Seen It (media-memory-mcp) SQLite storage.
 * Gracefully returns [] if Seen It is not installed or schema differs.
 */
export function lookupSeenItRefs(projectPath, limit = 5) {
  const safeLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 5)));
  const homeDir = process.env.MEDIA_MEMORY_HOME || path.join(os.homedir(), '.local', 'share', 'media-memory-mcp');
  if (!fs.existsSync(homeDir)) return [];

  const candidates = resolveSeenItDbCandidates(homeDir, projectPath);
  if (candidates.length === 0) return [];

  const refs = [];
  const seenIds = new Set();

  for (const { dbPath, projectKey } of candidates) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const cols = db
        .prepare('PRAGMA table_info(sources)')
        .all()
        .map((r) => String(r.name || '').toLowerCase());
      if (cols.length === 0) continue;

      const idCol = cols.includes('source_id') ? 'source_id' : cols.includes('id') ? 'id' : null;
      const urlCol = cols.includes('canonical_url') ? 'canonical_url' : cols.includes('url') ? 'url' : null;
      const titleCol = cols.includes('title') ? 'title' : null;
      const orderCol = cols.includes('updated_at') ? 'updated_at' : cols.includes('created_at') ? 'created_at' : idCol;
      if (!idCol) continue;

      const selectCols = [
        `${idCol} AS source_id`,
        titleCol ? `${titleCol} AS title` : `'' AS title`,
        urlCol ? `${urlCol} AS url` : `'' AS url`,
      ].join(', ');

      let rows;
      if (cols.includes('project_key') && projectKey && dbPath.endsWith('media-memory.sqlite')) {
        rows = db
          .prepare(`SELECT ${selectCols} FROM sources WHERE project_key = ? ORDER BY ${orderCol} DESC LIMIT ?`)
          .all(projectKey, safeLimit);
      } else {
        rows = db.prepare(`SELECT ${selectCols} FROM sources ORDER BY ${orderCol} DESC LIMIT ?`).all(safeLimit);
      }

      for (const row of rows) {
        const sid = String(row.source_id || '');
        if (!sid || seenIds.has(sid)) continue;
        seenIds.add(sid);
        refs.push({
          sourceId: sid,
          title: String(row.title || sid),
          url: String(row.url || ''),
        });
        if (refs.length >= safeLimit) return refs;
      }
    } catch {
      // Ignore schema mismatches or locked external DBs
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

  return refs;
}
