import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeProject } from './store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_HTML_PATH = path.resolve(__dirname, '../ui/app.html');
const MAX_BODY_BYTES = 1024 * 1024;
export const TAB_REUSE_WINDOW_MS = 150_000;
const PRESERVED_QUERY_KEYS = ['project', 'query', 'status'];

const ALLOWED_BOARD_TOOLS = new Set([
  'open_pass_on_board',
  'board_get_snapshot',
  'board_set_pref',
  'board_delete_handoff',
  'board_seed_demo',
  'handoff_scan_history',
  'board_scan_history',
  'board_spawn_relay',
  'board_check_update',
  'handoff_update_status',
  'handoff_get',
  'handoff_search',
]);

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function getBrowserOpenCommand(url, platform = process.platform) {
  if (platform === 'darwin') {
    return { cmd: 'open', args: [url] };
  }
  if (platform === 'win32') {
    return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  }
  return { cmd: 'xdg-open', args: [url] };
}

export function openUrlInDefaultBrowser(url) {
  return new Promise((resolve) => {
    if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) {
      resolve({ opened: false, error: 'Invalid local board URL' });
      return;
    }
    const { cmd, args } = getBrowserOpenCommand(url, process.platform);
    execFile(cmd, args, { timeout: 5000 }, (err) => {
      if (err) {
        resolve({ opened: false, error: err.message });
      } else {
        resolve({ opened: true });
      }
    });
  });
}

function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function readCodexHostTheme(envObj = process.env) {
  const codexHome =
    (envObj && typeof envObj.CODEX_HOME === 'string' && envObj.CODEX_HOME.trim()) ||
    path.join(os.homedir(), '.codex');
  const configPath = path.join(codexHome, 'config.toml');
  try {
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, 'utf8');
    const m = raw.match(/^\s*appearanceTheme\s*=\s*["']?([^"'\r\n#]+)["']?/im);
    if (!m || !m[1]) return null;
    const val = m[1].trim().toLowerCase();
    if (val.includes('dark')) return 'dark';
    if (val.includes('light')) return 'light';
    return null;
  } catch {
    return null;
  }
}

function resolveHostContext(rpcOptions = {}) {
  const envObj = rpcOptions.env || process.env;
  const clientName = String(rpcOptions.sessionState?.clientInfo?.name || '');
  let host = 'local';
  if (/antigravity/i.test(clientName)) {
    host = 'antigravity';
  } else if (
    /codex/i.test(clientName) ||
    Boolean(envObj?.CODEX_THREAD_ID || envObj?.CODEX_SANDBOX || envObj?.CODEX_CI || envObj?.CODEX_MANAGED_BY_NPM)
  ) {
    host = 'codex';
  }
  const theme = host === 'codex' ? readCodexHostTheme(envObj) : null;
  return { host, theme, isHttpMode: true };
}

function normalizeBoardProjectKey(project) {
  if (typeof project !== 'string' || !project.trim() || project.trim() === 'all') return '';
  return normalizeProject(project.trim()).projectKey;
}

/**
 * Localhost-only HTTP bridge serving ui/app.html on GET / and JSON-RPC POST /rpc
 * for MCP hosts without native embedded MCP Apps UI (e.g., Codex).
 */
export function createLocalBoardServer({
  store,
  handleRpcAsync,
  rpcOptions = {},
  appHtmlPath,
  openBrowserFn = openUrlInDefaultBrowser,
  autoOpen = true,
}) {
  const token = crypto.randomBytes(24).toString('hex');
  const sessionCookie = crypto.randomBytes(24).toString('hex');
  const activeTabs = new Map();
  let server = null;
  let port = null;
  let startPromise = null;
  let lastOpenArgs = {};

  function resolveHtmlPath() {
    return appHtmlPath || process.env.PASS_ON_APP_HTML || DEFAULT_APP_HTML_PATH;
  }

  function buildUrl(openArgs = {}) {
    if (!port) return null;
    const params = new URLSearchParams();
    params.set('token', token);
    for (const key of PRESERVED_QUERY_KEYS) {
      const val = openArgs && openArgs[key];
      if (typeof val !== 'string' || !val.trim()) continue;
      if (key === 'project') {
        const normalizedKey = normalizeBoardProjectKey(val);
        if (normalizedKey) params.set(key, normalizedKey);
      } else {
        params.set(key, val.trim());
      }
    }
    return `http://127.0.0.1:${port}/?${params.toString()}`;
  }

  function buildSafeOrigin() {
    if (!port) return null;
    return `http://127.0.0.1:${port}`;
  }

  function pruneActiveTabs(nowMs = Date.now()) {
    for (const [id, entry] of activeTabs.entries()) {
      if (!entry || nowMs - entry.lastSeenAt > TAB_REUSE_WINDOW_MS) {
        activeTabs.delete(id);
      }
    }
  }

  function recordHeartbeat({ tabId, project } = {}) {
    const id = typeof tabId === 'string' && tabId.trim() ? tabId.trim().slice(0, 64) : 'default';
    const projectKey = normalizeBoardProjectKey(project);
    const nowMs = Date.now();
    pruneActiveTabs(nowMs);
    activeTabs.set(id, { tabId: id, projectKey, lastSeenAt: nowMs });
    return { ok: true, activeTabs: activeTabs.size };
  }

  function recordBye({ tabId } = {}) {
    const id = typeof tabId === 'string' && tabId.trim() ? tabId.trim().slice(0, 64) : 'default';
    activeTabs.delete(id);
    return { ok: true, activeTabs: activeTabs.size };
  }

  function hasReusableTab(project) {
    pruneActiveTabs();
    const targetKey = normalizeBoardProjectKey(project);
    for (const entry of activeTabs.values()) {
      if (entry.projectKey === targetKey) return true;
    }
    return false;
  }

  function hasValidSessionCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    return timingSafeEqualStr(cookies.pass_on_sid || '', sessionCookie);
  }

  function isAuthorizedApiRequest(req) {
    const headerToken = String(req.headers['x-pass-on-token'] || '');
    const cookieAuthed =
      hasValidSessionCookie(req) && String(req.headers['x-pass-on-requested-with'] || '') === '1';
    const tokenAuthed = Boolean(headerToken) && timingSafeEqualStr(headerToken, token);
    return cookieAuthed || tokenAuthed;
  }

  function injectStandaloneBridgeMeta(html) {
    const prefs = store && typeof store.getPrefs === 'function' ? store.getPrefs() : { theme: 'apollo', lang: 'zh' };
    const hostContext = resolveHostContext(rpcOptions);
    const safeTheme = prefs.theme || 'apollo';
    const safeLang = prefs.lang === 'en' ? 'en' : 'zh-CN';

    let out = html.replace(/<html([^>]*)>/i, (full, attrs) => {
      let nextAttrs = attrs;
      if (/data-theme="[^"]*"/i.test(nextAttrs)) {
        nextAttrs = nextAttrs.replace(/data-theme="[^"]*"/i, `data-theme="${safeTheme}"`);
      } else {
        nextAttrs += ` data-theme="${safeTheme}"`;
      }
      if (/lang="[^"]*"/i.test(nextAttrs)) {
        nextAttrs = nextAttrs.replace(/lang="[^"]*"/i, `lang="${safeLang}"`);
      } else {
        nextAttrs += ` lang="${safeLang}"`;
      }
      if (hostContext.theme === 'dark' || hostContext.theme === 'light') {
        if (/data-host-theme="[^"]*"/i.test(nextAttrs)) {
          nextAttrs = nextAttrs.replace(/data-host-theme="[^"]*"/i, `data-host-theme="${hostContext.theme}"`);
        } else {
          nextAttrs += ` data-host-theme="${hostContext.theme}"`;
        }
      }
      return `<html${nextAttrs}>`;
    });

    const metaTags = [
      '<meta name="pass-on-bridge" content="http" />',
      `<meta name="pass-on-host" content="${hostContext.host}" />`,
    ].join('\n  ');
    if (!out.includes('name="pass-on-bridge"')) {
      out = out.replace(/<head>/i, `<head>\n  ${metaTags}`);
    }
    return out;
  }

  function isAllowedHostAndOrigin(req) {
    const expectedHost = `127.0.0.1:${port}`;
    const hostHeader = String(req.headers.host || '').toLowerCase();
    if (hostHeader !== expectedHost && hostHeader !== `localhost:${port}`) {
      return false;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const normalizedOrigin = String(origin).toLowerCase();
      if (normalizedOrigin !== `http://${expectedHost}` && normalizedOrigin !== `http://localhost:${port}`) {
        return false;
      }
    }
    return true;
  }

  async function ensureStarted() {
    if (server && port) {
      return { port, url: buildUrl(), token };
    }
    if (startPromise) {
      return startPromise;
    }

    startPromise = new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        try {
          if (!isAllowedHostAndOrigin(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Forbidden origin or host' }));
            return;
          }

          const urlObj = new URL(req.url || '/', `http://127.0.0.1:${port}`);

          if (req.method === 'GET' && urlObj.pathname === '/') {
            const qToken = urlObj.searchParams.get('token') || '';
            if (qToken) {
              if (!timingSafeEqualStr(qToken, token)) {
                res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Unauthorized: invalid Pass On session token.');
                return;
              }
              const nextParams = new URLSearchParams();
              for (const key of PRESERVED_QUERY_KEYS) {
                const val = urlObj.searchParams.get(key);
                if (!val || !val.trim()) continue;
                if (key === 'project') {
                  const normalizedKey = normalizeBoardProjectKey(val);
                  if (normalizedKey) nextParams.set(key, normalizedKey);
                } else {
                  nextParams.set(key, val.trim());
                }
              }
              const nextQuery = nextParams.toString();
              res.writeHead(302, {
                Location: nextQuery ? `/?${nextQuery}` : '/',
                'Set-Cookie': `pass_on_sid=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/`,
                'Cache-Control': 'no-store',
              });
              res.end();
              return;
            }
            if (!hasValidSessionCookie(req)) {
              res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Unauthorized: open the board URL with its session token.');
              return;
            }
            const html = injectStandaloneBridgeMeta(fs.readFileSync(resolveHtmlPath(), 'utf8'));
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Security-Policy':
                "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(html);
            return;
          }

          if (req.method === 'POST' && (urlObj.pathname === '/api/heartbeat' || urlObj.pathname === '/api/bye')) {
            if (!isAuthorizedApiRequest(req)) {
              res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Unauthorized' }));
              return;
            }
            const body = await readJsonBody(req);
            const result = urlObj.pathname === '/api/heartbeat' ? recordHeartbeat(body) : recordBye(body);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify(result));
            return;
          }

          if (req.method === 'POST' && (urlObj.pathname === '/rpc' || urlObj.pathname === '/api/rpc')) {
            if (!isAuthorizedApiRequest(req)) {
              res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Unauthorized' }));
              return;
            }

            const body = await readJsonBody(req);
            if (body && body.method === 'pass_on/heartbeat') {
              const result = recordHeartbeat(body.params || {});
              res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }));
              return;
            }
            if (body && body.method === 'pass_on/bye') {
              const result = recordBye(body.params || {});
              res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }));
              return;
            }
            if (body && body.method === 'pass_on/bootstrap') {
              const hostContext = resolveHostContext(rpcOptions);
              const snapshotResp = await handleRpcAsync(
                store,
                {
                  jsonrpc: '2.0',
                  id: body.id ?? 1,
                  method: 'tools/call',
                  params: {
                    name: 'open_pass_on_board',
                    arguments: lastOpenArgs || {},
                  },
                },
                { ...rpcOptions, disableLocalBoard: true }
              );
              if (snapshotResp && snapshotResp.result && typeof snapshotResp.result === 'object') {
                snapshotResp.result.hostContext = hostContext;
                if (snapshotResp.result.structuredContent && typeof snapshotResp.result.structuredContent === 'object') {
                  snapshotResp.result.structuredContent.hostContext = hostContext;
                }
              }
              res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify(snapshotResp));
              return;
            }

            const toolName = body?.params?.name;
            if (body?.method !== 'tools/call' || !ALLOWED_BOARD_TOOLS.has(toolName)) {
              res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body?.id ?? null,
                  error: { code: -32601, message: 'Tool not allowed on local board bridge' },
                })
              );
              return;
            }

            const rpcResp = await handleRpcAsync(store, body, {
              ...rpcOptions,
              disableLocalBoard: true,
            });
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify(rpcResp));
            return;
          }

          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Not Found' }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });

      srv.on('error', (err) => {
        startPromise = null;
        reject(err);
      });

      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        port = typeof addr === 'object' && addr ? addr.port : null;
        server = srv;
        resolve({ port, url: buildUrl(), token });
      });
    });

    return startPromise;
  }

  async function openBoard(args = {}) {
    lastOpenArgs = args && typeof args === 'object' ? { ...args } : {};
    const info = await ensureStarted();
    const targetUrl = buildUrl(lastOpenArgs);
    const reusedTab = hasReusableTab(lastOpenArgs.project);
    let browserResult = { opened: reusedTab };
    if (!reusedTab && autoOpen && typeof openBrowserFn === 'function') {
      browserResult = await Promise.resolve(openBrowserFn(targetUrl)).catch((err) => ({
        opened: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
    return {
      url: targetUrl,
      safeOrigin: buildSafeOrigin(),
      port: info.port,
      openedInBrowser: Boolean(browserResult && browserResult.opened),
      reusedTab,
    };
  }

  function close() {
    if (server) {
      try {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close();
      } catch {
        // Ignore close error
      }
      server = null;
      port = null;
      startPromise = null;
      activeTabs.clear();
    }
  }

  return {
    ensureStarted,
    openBoard,
    close,
    getUrl: buildUrl,
  };
}
