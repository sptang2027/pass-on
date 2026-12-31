import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildHandoffBrief, estimateTokensSaved } from '../src/brief.mjs';
import { spawnAntigravityConversation } from '../src/context-probe.mjs';
import { captureGitSnapshot, lookupSeenItRefs } from '../src/git-context.mjs';
import {
  detectAgyPlusInstalled,
  evaluateHeaviness,
  formatHeavyReminderMessage,
  readConversationHeaviness,
  readConversationModelId,
} from '../src/heaviness.mjs';
import { scanAntigravityHistory } from '../src/history-scanner.mjs';
import {
  TAB_REUSE_WINDOW_MS,
  createLocalBoardServer,
  getBrowserOpenCommand,
} from '../src/local-board.mjs';
import { readCodexSessionHeaviness, findLiveRescueSession } from '../src/live-rescue.mjs';
import {
  APP_RESOURCE_MIME_TYPE,
  APP_RESOURCE_URI,
  SERVER_INFO,
  handleJsonRpcMessageAsync,
} from '../src/mcp-server.mjs';
import {
  VALID_LANGS,
  VALID_THEMES,
  createPassOnStore,
  getProjectKeyCandidates,
  normalizeProject,
} from '../src/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t, prefix = 'pass-on-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runHook(relPath, payload, envExtra = {}) {
  const scriptPath = path.join(REPO_ROOT, relPath);
  const out = execFileSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, ...envExtra },
  });
  return JSON.parse(out.trim());
}

test('brief: buildHandoffBrief sections, truncation, and estimateTokensSaved', () => {
  assert.equal(estimateTokensSaved({ contextPercentBefore: 0, briefChars: 500 }), 0);
  assert.equal(estimateTokensSaved({ briefChars: 500 }), 24000);
  assert.equal(
    estimateTokensSaved({ contextPercentBefore: 50, modelContextWindow: 200000, briefChars: 1000 }),
    99400
  );

  const brief = buildHandoffBrief({
    title: '跨窗口重构后端存储',
    stepIndex: 2,
    projectLabel: 'pass-on',
    goal: '完成零依赖 SQLite 建表与自动顶替。'.repeat(30),
    userPreferences: ['中文汇报简短直给，不堆代码细节', '严禁擅自提交和推送'],
    decisions: [{ decision: '使用 node:sqlite', rationale: '零外部依赖，且在长句下不会被粗暴截断成省略号' }],
    deadEnds: [{ attempt: 'better-sqlite3', reason: '需要原生编译' }],
    progressSummary: '已完成 store.mjs 雏形。',
    keyFiles: [{ path: '/repo/src/store.mjs', role: '核心 SQLite 持久化与接力链状态' }],
    nextSteps: ['补齐 MCP server', '运行测试'],
    gitSnapshot: { isGitRepo: true, branch: 'feat/core', dirtyFiles: ['M src/store.mjs'], recentCommits: [] },
    seenItRefs: [{ sourceId: 'yt_123', title: 'MCP Apps Spec', url: 'https://example.com/mcp' }],
  });

  assert.match(brief, /^# Pass On 交接单 · 跨窗口重构后端存储/);
  assert.match(brief, /第 2 棒接力/);
  assert.match(brief, /## 最终收敛的真实意图与背景/);
  assert.match(brief, /## 用户偏好与沟通默契/);
  assert.match(brief, /- 中文汇报简短直给，不堆代码细节/);
  assert.match(brief, /## 已拍板决定/);
  assert.match(brief, /- 使用 node:sqlite（零外部依赖，且在长句下不会被粗暴截断成省略号）/);
  assert.match(brief, /## 已排除方案与防重踩死路/);
  assert.match(brief, /- ❌ better-sqlite3 → 需要原生编译/);
  assert.match(brief, /## 当前进度与代码现场/);
  assert.match(brief, /未提交改动 1 个文件/);
  assert.match(brief, /## 核心文件职责索引（按需直达，不提前全读）/);
  assert.match(brief, /\/repo\/src\/store\.mjs`（核心 SQLite 持久化与接力链状态）/);
  assert.match(brief, /## 关联资料（Seen It）/);
  assert.match(brief, /MCP Apps Spec/);
  assert.match(brief, /## 下一步动作/);
  assert.match(brief, /1\. 补齐 MCP server/);
  assert.match(brief, /2\. 运行测试/);
  assert.match(brief, /…/);
});

test('git-context: captureGitSnapshot and optional lookupSeenItRefs', (t) => {
  const nonGitDir = makeTempDir(t, 'pass-on-nongit-');
  const snap = captureGitSnapshot(nonGitDir);
  assert.equal(snap.isGitRepo, false);
  assert.deepEqual(snap.dirtyFiles, []);

  const repoSnap = captureGitSnapshot(REPO_ROOT);
  assert.equal(typeof repoSnap.isGitRepo, 'boolean');

  // Mock Seen It directory with per-project index.sqlite + .project-roots.json
  const fakeSeenIt = makeTempDir(t, 'pass-on-seenit-');
  const projKey = 'demo-app-12345678';
  const projDir = path.join(fakeSeenIt, projKey);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(fakeSeenIt, '.project-roots.json'), JSON.stringify({ [projKey]: '/work/demo-app' }));
  const db = new DatabaseSync(path.join(projDir, 'index.sqlite'));
  db.exec(`
    CREATE TABLE sources (
      source_id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      canonical_url TEXT NOT NULL,
      title TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO sources VALUES (?, ?, ?, ?, ?)').run(
    'src_1',
    projKey,
    'https://example.com/a',
    '参考文档 A',
    new Date().toISOString()
  );
  db.close();

  const prevEnv = process.env.MEDIA_MEMORY_HOME;
  process.env.MEDIA_MEMORY_HOME = fakeSeenIt;
  try {
    const refs = lookupSeenItRefs('/work/demo-app', 3);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].sourceId, 'src_1');
    assert.equal(refs[0].title, '参考文档 A');
    assert.equal(refs[0].url, 'https://example.com/a');
  } finally {
    if (prevEnv === undefined) delete process.env.MEDIA_MEMORY_HOME;
    else process.env.MEDIA_MEMORY_HOME = prevEnv;
  }
});

test('store: CRUD, auto-supersession, Relay Chain grouping, markdown mirror, deleteItem', (t) => {
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: dir });
  t.after(() => store.close());

  const norm = normalizeProject('/tmp/MyProject/');
  assert.equal(norm.projectLabel, 'MyProject');
  assert.equal(normalizeProject(norm.projectKey).projectKey, norm.projectKey);

  const leg1 = store.saveHandoff({
    project: '/tmp/MyProject',
    title: '重构鉴权',
    goal: '拆出独立模块',
    deadEnds: [{ attempt: '全局单例缓存', reason: '多租户串号' }],
    progressSummary: '完成接口定义',
    nextSteps: ['实现存储'],
    contextPercentBefore: 40,
  });
  assert.equal(leg1.stepIndex, 1);
  assert.equal(leg1.status, 'active');
  assert.ok(fs.existsSync(leg1.markdownPath));

  const leg2 = store.saveHandoff({
    project: '/tmp/MyProject',
    chainId: leg1.chainId,
    parentHandoffId: leg1.id,
    title: '重构鉴权',
    goal: '完成测试覆盖',
    deadEnds: [{ attempt: '正则匹配 JWT', reason: '边界失败' }],
    progressSummary: '已接入 SQLite',
    nextSteps: ['上线验证'],
    contextPercentBefore: 55,
  });
  assert.equal(leg2.stepIndex, 2);
  assert.equal(leg2.status, 'active');
  assert.equal(store.getHandoff(leg1.id).status, 'superseded');

  const chain = store.getRelayChain(leg1.chainId);
  assert.equal(chain.legCount, 2);
  assert.equal(chain.deadEndsCount, 2);
  assert.equal(chain.latestHandoffId, leg2.id);

  // Update status
  const upd = store.updateStatus({ chainId: leg1.chainId, status: 'completed' });
  assert.equal(upd.updated, 2);
  assert.equal(store.getRelayChain(leg1.chainId).status, 'completed');

  // Prefs
  assert.deepEqual(store.getPrefs(), { theme: 'apollo', lang: 'zh' });
  for (const theme of VALID_THEMES) {
    assert.equal(store.setPrefs({ theme }).theme, theme);
  }
  for (const lang of VALID_LANGS) {
    assert.equal(store.setPrefs({ lang }).lang, lang);
  }

  // Delete removes DB rows and markdown mirrors
  const del = store.deleteItem({ chainId: leg1.chainId });
  assert.equal(del.deleted, true);
  assert.equal(del.deletedHandoffs, 2);
  assert.equal(fs.existsSync(leg1.markdownPath), false);
  assert.equal(fs.existsSync(leg2.markdownPath), false);
  assert.equal(store.getRelayChain(leg1.chainId), null);
});

test('store: FTS5 + 1-2 char CJK LIKE search and cross-project lessons', (t) => {
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: dir });
  t.after(() => store.close());

  store.saveHandoff({
    project: '/proj/alpha',
    title: '性能优化与缓存策略',
    goal: '把冷启动压到 200ms',
    deadEnds: [{ attempt: '同步扫盘', reason: '阻塞主线程' }],
    progressSummary: '改用惰性加载与 wal 模式。',
  });
  store.saveLesson({
    originProject: '/proj/alpha',
    title: '严禁同步递归扫描大目录',
    summary: '遇 node_modules 会严重拖慢冷启动。',
    tags: ['perf', 'fs'],
    scope: 'global',
  });
  store.saveLesson({
    originProject: '/proj/alpha',
    title: 'Alpha 私有坑点',
    summary: '仅 Alpha 项目适用的内部约定。',
    tags: ['internal'],
    scope: 'project',
  });

  // >=3 char query -> FTS5
  const ftsHit = store.search({ query: '性能优化', project: '/proj/alpha' });
  assert.equal(ftsHit.mode, 'fts5');
  assert.equal(ftsHit.handoffs.length, 1);

  // 2-char CJK query -> LIKE fallback
  const shortHit = store.search({ query: '缓存', project: '/proj/alpha' });
  assert.equal(shortHit.mode, 'like');
  assert.equal(shortHit.handoffs.length, 1);

  // Cross-project lesson visibility
  const otherProjHit = store.search({ query: 'Alpha', project: '/proj/beta', includeOtherProjects: false });
  assert.equal(otherProjHit.lessons.length, 0);

  const globalLessonHit = store.search({ query: '大目录', project: '/proj/beta', includeOtherProjects: false });
  assert.equal(globalLessonHit.lessons.length, 1);
});

test('store: compact <100-word catalog and 48h cross-project pulse', (t) => {
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: dir });
  t.after(() => store.close());

  const emptyCat = store.getProjectCatalog('/proj/a');
  assert.equal(emptyCat.catalogText, '');

  store.saveHandoff({
    project: '/proj/a',
    title: '接口鉴权加固',
    progressSummary: '已完成 CSRF 校验',
  });
  store.saveHandoff({
    project: '/proj/b',
    title: '前端玻璃主题微调',
    progressSummary: '已通过对比度检查',
  });

  // Old (>48h) handoff from project C must NOT appear in pulse
  const oldIso = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
  store.saveHandoff({
    project: '/proj/c',
    title: '三天前旧任务',
    progressSummary: '早已过期',
    createdAt: oldIso,
    updatedAt: oldIso,
  });

  const cat = store.getProjectCatalog('/proj/a', { includeCrossProjectPulse: true });
  assert.equal(cat.activeChains.length, 1);
  assert.equal(cat.crossProjectPulse.length, 1);
  assert.equal(cat.crossProjectPulse[0].title, '前端玻璃主题微调');
  assert.ok(cat.catalogText.length > 0 && cat.catalogText.length <= 160);
});

test('context-probe: mocked Antigravity auto-window and manual_claim fallback', async () => {
  // Missing env -> manual_claim
  const fallback = await spawnAntigravityConversation({
    title: 'Test',
    promptText: 'Brief',
    env: {},
  });
  assert.equal(fallback.spawned, false);
  assert.equal(fallback.relayMode, 'manual_claim');

  // Mocked 200 OK -> auto_window
  let capturedUrl = '';
  let capturedHeaders = null;
  let capturedBody = null;
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return { conversationId: 'conv_new_999' };
      },
    };
  };

  const spawned = await spawnAntigravityConversation({
    title: '接力窗口',
    promptText: '# Brief',
    projectId: 'proj_1',
    model: 'gemini-pro',
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234', ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf' },
    fetchImpl: mockFetch,
  });

  assert.equal(spawned.spawned, true);
  assert.equal(spawned.relayMode, 'auto_window');
  assert.equal(spawned.targetConversationId, 'conv_new_999');
  assert.equal(capturedUrl, 'http://127.0.0.1:41234/product.v1.ConversationService/CreateConversation');
  assert.equal(capturedHeaders['x-antigravity-csrf-token'], 'secret-csrf');
  assert.equal(capturedHeaders['Connect-Protocol-Version'], '1');
  assert.deepEqual(capturedBody.prompt, [{ text: '# Brief' }]);
  assert.equal(capturedBody.projectId, 'proj_1');
});

test('mcp-server & local-board: JSON-RPC lifecycle, resources/read, tool calls, HTTP bridge', async (t) => {
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: dir });
  t.after(() => store.close());

  const fakeHtmlPath = path.join(dir, 'app.html');
  fs.writeFileSync(fakeHtmlPath, '<!doctype html><html><head><title>Pass On Test</title></head><body>OK</body></html>');

  const initResp = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'antigravity-test' } },
  });
  assert.equal(initResp.result.serverInfo.name, SERVER_INFO.name);

  // Notification returns null
  const notifResp = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(notifResp, null);

  const listResp = await handleJsonRpcMessageAsync(store, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const toolNames = listResp.result.tools.map((tool) => tool.name);
  for (const name of [
    'handoff_save',
    'handoff_relay',
    'handoff_catalog',
    'handoff_get',
    'handoff_search',
    'handoff_update_status',
    'lesson_save',
    'open_pass_on_board',
    'board_get_snapshot',
    'board_set_pref',
    'board_delete_handoff',
    'board_seed_demo',
  ]) {
    assert.ok(toolNames.includes(name), `Missing tool: ${name}`);
  }

  const resRead = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: APP_RESOURCE_URI } },
    { appHtmlPath: fakeHtmlPath }
  );
  assert.equal(resRead.result.contents[0].mimeType, APP_RESOURCE_MIME_TYPE);
  assert.match(resRead.result.contents[0].text, /Pass On Test/);

  // Seed demo & inspect snapshot
  const seedResp = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'board_seed_demo', arguments: {} },
  });
  assert.equal(seedResp.result.structuredContent.seeded, true);

  const seedAgain = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'board_seed_demo', arguments: {} },
  });
  assert.equal(seedAgain.result.structuredContent.seeded, false);

  const prefResp = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'board_set_pref', arguments: { theme: 'mint', lang: 'en' } },
  });
  assert.deepEqual(prefResp.result.structuredContent.prefs, { theme: 'mint', lang: 'en' });

  const saveResp = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'handoff_save',
      arguments: {
        project: 'demo-cli',
        title: 'RPC 测试交接',
        goal: '验证工具调用链路',
        skipGitSnapshot: true,
        skipSeenItRefs: true,
      },
    },
  });
  const savedId = saveResp.result.structuredContent.id;
  assert.ok(savedId.startsWith('ho_'));

  // Relay via MCP tool with mocked fetchImpl
  const relayResp = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'handoff_relay',
        arguments: {
          project: 'demo-cli',
          title: 'RPC 热交接',
          parentHandoffId: savedId,
          skipGitSnapshot: true,
          skipSeenItRefs: true,
        },
      },
    },
    {
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { conversationId: 'conv_rpc_1' };
        },
      }),
    }
  );
  assert.equal(relayResp.result.structuredContent.relay.spawned, true);
  assert.equal(relayResp.result.structuredContent.handoff.targetConversationId, 'conv_rpc_1');

  const snapResp = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'board_get_snapshot', arguments: {} },
  });
  const snap = snapResp.result.structuredContent;
  assert.deepEqual(snap.prefs, { theme: 'mint', lang: 'en' });
  assert.ok(snap.stats.totalChains >= 3);
  assert.ok(snap.stats.totalLessons >= 2);
  assert.ok(Array.isArray(snap.crossProjectPulse));

  const delResp = await handleJsonRpcMessageAsync(store, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'board_delete_handoff', arguments: { handoffId: savedId } },
  });
  assert.equal(delResp.result.structuredContent.deleted, true);

  // Test local HTTP board bridge
  const board = createLocalBoardServer({
    store,
    handleRpcAsync: handleJsonRpcMessageAsync,
    appHtmlPath: fakeHtmlPath,
    autoOpen: false,
  });
  t.after(() => board.close());

  const info = await board.openBoard({});
  const urlObj = new URL(info.url);
  const token = urlObj.searchParams.get('token');

  // Unauthenticated GET / -> 401
  const unauthRes = await fetch(`http://127.0.0.1:${info.port}/`);
  assert.equal(unauthRes.status, 401);

  // Token exchange -> 302 with cookie
  const authRes = await fetch(info.url, { redirect: 'manual' });
  assert.equal(authRes.status, 302);
  const setCookie = authRes.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('pass_on_sid='));

  // Authenticated GET / with cookie -> 200 HTML with bridge meta
  const htmlRes = await fetch(`http://127.0.0.1:${info.port}/`, {
    headers: { Cookie: setCookie.split(';')[0] },
  });
  assert.equal(htmlRes.status, 200);
  const htmlText = await htmlRes.text();
  assert.match(htmlText, /pass-on-bridge/);

  // POST /rpc with token header
  const rpcRes = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-pass-on-token': token,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'board_get_snapshot', arguments: {} },
    }),
  });
  assert.equal(rpcRes.status, 200);
  const rpcJson = await rpcRes.json();
  assert.equal(rpcJson.id, 42);
  assert.ok(rpcJson.result.structuredContent.stats.totalChains >= 3);
});

test('hooks: session-start and pre-invocation dual-host contracts', (t) => {
  const dir = makeTempDir(t);
  const env = { PASS_ON_HOME: dir };

  // Empty store -> session-start outputs {} (0 tokens)
  assert.deepEqual(
    runHook('hooks/session-start.mjs', { workspacePaths: ['/work/proj-x'] }, env),
    {}
  );

  // Seed active handoff -> session-start injects compact systemMessage
  const store = createPassOnStore({ baseDir: dir });
  try {
    store.saveHandoff({
      project: '/work/proj-x',
      title: '支付回调幂等改造',
      progressSummary: '已完成数据库唯一索引',
    });
  } finally {
    store.close();
  }

  const agyStart = runHook('hooks/session-start.mjs', { workspacePaths: ['/work/proj-x'] }, env);
  assert.ok(Array.isArray(agyStart.injectSteps));
  assert.match(agyStart.injectSteps[0].systemMessage.systemMessage, /支付回调幂等改造/);

  const codexStart = runHook(
    'hooks/session-start.mjs',
    { hook_event_name: 'SessionStart', cwd: '/work/proj-x' },
    env
  );
  assert.equal(codexStart.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(codexStart.hookSpecificOutput.additionalContext, /Pass On/);

  // pre-invocation: normal chat -> {}
  assert.deepEqual(
    runHook('hooks/pre-invocation.mjs', { invocationNum: 0, lastUserInput: '帮我写一个冒泡排序函数' }, env),
    {}
  );

  // pre-invocation: invocationNum > 0 -> {} even with trigger phrase
  assert.deepEqual(
    runHook('hooks/pre-invocation.mjs', { invocationNum: 2, lastUserInput: '帮我热交接到新窗口' }, env),
    {}
  );

  // pre-invocation: Antigravity handoff trigger
  const agyHandoff = runHook(
    'hooks/pre-invocation.mjs',
    { invocationNum: 0, lastUserInput: '上下文快满了，帮我热交接一下' },
    env
  );
  assert.match(agyHandoff.injectSteps[0].systemMessage.systemMessage, /handoff_relay/);

  // pre-invocation: Codex UserPromptSubmit resume trigger
  const codexResume = runHook(
    'hooks/pre-invocation.mjs',
    { hook_event_name: 'UserPromptSubmit', prompt: '接着刚才的交接单继续做' },
    env
  );
  assert.equal(codexResume.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(codexResume.hookSpecificOutput.additionalContext, /handoff_catalog/);
});

test('hooks v0.2: natural-language triggers & anti-false-positive meta guards', (t) => {
  const dir = makeTempDir(t);
  const env = { PASS_ON_HOME: dir };

  // Natural everyday phrases trigger handoff
  for (const phrase of ['换个新窗口继续', '上下文太长了重开一个', '把进度打包带去新窗', '新开一个窗口执行', '换个窗口接着做', 'switch to a new chat']) {
    const res = runHook('hooks/pre-invocation.mjs', { invocationNum: 0, lastUserInput: phrase }, env);
    assert.ok(Array.isArray(res.injectSteps), `Expected handoff trigger for: ${phrase}`);
    assert.match(res.injectSteps[0].systemMessage.systemMessage, /handoff_relay/);
  }

  // Incoming Pass On brief in a newly spawned window must never re-trigger handoff_relay
  const incomingBriefHook = runHook(
    'hooks/pre-invocation.mjs',
    {
      invocationNum: 0,
      lastUserInput: '# Pass On 交接单 · 测试\n第 2 棒接力\n\n## 已拍板决定\n- 含一键用 Pass On 换新窗和热交接能力',
    },
    { PASS_ON_HOME: path.join(dir, 'meta-store') }
  );
  assert.deepEqual(incomingBriefHook, {});

  // Confirmation immediately after a Pass On heavy reminder auto-triggers handoff_relay
  const confirmConvId = 'confirm-after-reminder-1';
  const confirmStore = createPassOnStore({ baseDir: dir });
  try {
    confirmStore.shouldEmitHeavyReminder(confirmConvId, { compactionCount: 3, nowMs: Date.now() });
  } finally {
    confirmStore.close();
  }
  const confirmRes = runHook(
    'hooks/pre-invocation.mjs',
    { invocationNum: 0, conversationId: confirmConvId, lastUserInput: '好的' },
    env
  );
  assert.ok(Array.isArray(confirmRes.injectSteps));
  assert.match(confirmRes.injectSteps[0].systemMessage.systemMessage, /Pass On 提醒你/);
  assert.match(confirmRes.injectSteps[0].systemMessage.systemMessage, /handoff_relay/);
  // Once consumed, another casual '好的' does NOT re-trigger
  const secondCasual = runHook(
    'hooks/pre-invocation.mjs',
    { invocationNum: 0, conversationId: confirmConvId, lastUserInput: '好的' },
    env
  );
  assert.deepEqual(secondCasual, {});

  // Meta-discussion & quoted spans MUST NOT false-fire
  for (const phrase of [
    '这个「热交接」一般人不会说',
    '你刚说的“换个新窗继续”是什么意思',
    '关于交接功能的触发方式怎么设计',
    '热交接这个词一般人不会说',
    '帮我解释一下交接功能',
  ]) {
    const res = runHook('hooks/pre-invocation.mjs', { invocationNum: 0, lastUserInput: phrase }, env);
    assert.deepEqual(res, {}, `Expected NO trigger for meta phrase: ${phrase}`);
  }

  // Resume intent still wins over handoff phrasing
  const resumeWins = runHook(
    'hooks/pre-invocation.mjs',
    { invocationNum: 0, lastUserInput: '接着刚才的进度继续，不用管换个新窗' },
    env
  );
  assert.match(resumeWins.injectSteps[0].systemMessage.systemMessage, /handoff_catalog/);
});

function encodeVarint(num) {
  const bytes = [];
  let n = BigInt(num);
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeFieldBytes(fieldNum, payloadBuf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payloadBuf.length), payloadBuf]);
}

function encodeFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function makeFakeGenMetadata({ uncachedIn, cachedIn, maxContextTokens, modelName }) {
  const usage = Buffer.concat([encodeFieldVarint(2, uncachedIn), encodeFieldVarint(5, cachedIn)]);
  const maxCtxHolder = encodeFieldVarint(4, maxContextTokens);
  const modelConfig = encodeFieldBytes(10, maxCtxHolder);
  const model = Buffer.concat([
    encodeFieldBytes(4, usage),
    encodeFieldBytes(9, modelConfig),
    encodeFieldBytes(21, Buffer.from(modelName, 'utf8')),
  ]);
  return encodeFieldBytes(1, model);
}

test('heaviness: evaluateHeaviness, SQLite read-only reader, transcript fallback & cooldown', (t) => {
  const dir = makeTempDir(t);
  const convDir = path.join(dir, 'conversations');
  const brainDir = path.join(dir, 'brain');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  // Adaptive evaluation thresholds: paired with AGY Plus vs standalone Pass On
  assert.equal(evaluateHeaviness({ compactionCount: 0, usagePct: 79, hasAgyPlus: true }).heavy, false);
  assert.equal(evaluateHeaviness({ compactionCount: 1, usagePct: 74, hasAgyPlus: true }).heavy, false);
  assert.equal(evaluateHeaviness({ compactionCount: 2, usagePct: 60, hasAgyPlus: true }).heavy, false);
  assert.deepEqual(evaluateHeaviness({ compactionCount: 2, usagePct: 72, hasAgyPlus: true }).tier, 'compacted');
  assert.equal(evaluateHeaviness({ compactionCount: 3, usagePct: 45, hasAgyPlus: true }).heavy, false);
  assert.deepEqual(evaluateHeaviness({ compactionCount: 3, usagePct: 55, hasAgyPlus: true }).tier, 'compacted');
  assert.deepEqual(evaluateHeaviness({ compactionCount: 3, usagePct: null, hasAgyPlus: true }).tier, 'compacted');
  assert.deepEqual(evaluateHeaviness({ compactionCount: 4, usagePct: 10, hasAgyPlus: true }).tier, 'ceiling');
  assert.deepEqual(evaluateHeaviness({ compactionCount: 0, usagePct: 85, hasAgyPlus: true }).tier, 'ceiling');

  // Standalone Pass On (no AGY Plus)
  assert.equal(evaluateHeaviness({ compactionCount: 0, usagePct: 77, hasAgyPlus: false }).heavy, false);
  assert.equal(evaluateHeaviness({ compactionCount: 0, usagePct: 78, hasAgyPlus: false }).tier, 'first_high');
  assert.equal(evaluateHeaviness({ compactionCount: 1, usagePct: 72, hasAgyPlus: false }).tier, 'compacted');
  assert.equal(evaluateHeaviness({ compactionCount: 2, usagePct: 60, hasAgyPlus: false }).tier, 'compacted');
  assert.equal(evaluateHeaviness({ compactionCount: 3, usagePct: 20, hasAgyPlus: false }).tier, 'ceiling');
  assert.equal(evaluateHeaviness({ compactionCount: 0, usagePct: 85, hasAgyPlus: false }).tier, 'ceiling');

  // AGY Plus detection override
  assert.equal(detectAgyPlusInstalled({ homeDir: dir, env: {} }), false);
  assert.equal(detectAgyPlusInstalled({ homeDir: dir, env: { PASS_ON_HAS_AGY_PLUS: '1' } }), true);
  assert.equal(detectAgyPlusInstalled({ homeDir: dir, env: { PASS_ON_HAS_AGY_PLUS: '0' } }), false);

  // All 4 approved reminder templates + clean null usagePct handling
  assert.match(
    formatHeavyReminderMessage({ tier: 'first_high', compactionCount: 0, usagePct: 79, codexMode: false }),
    /Pass On 提醒你：当前对话已经占到 79%.*忽略这句就行/
  );
  assert.match(
    formatHeavyReminderMessage({ tier: 'compacted', compactionCount: 2, usagePct: 73, codexMode: false }),
    /Pass On 提醒你：这个窗口已经压缩过 2 次，上下文又涨到 73%，再压容易丢细节/
  );
  assert.match(
    formatHeavyReminderMessage({ tier: 'compacted', compactionCount: 3, usagePct: null, codexMode: false }),
    /Pass On 提醒你：这个窗口已经压缩过 3 次，再压容易丢细节/
  );
  assert.match(
    formatHeavyReminderMessage({ tier: 'ceiling', compactionCount: 4, usagePct: 86, codexMode: false }),
    /Pass On 提醒你：当前窗口已经接近上限（当前已占 86% \/ 已压缩 4 次）/
  );
  assert.match(
    formatHeavyReminderMessage({ tier: 'ceiling', compactionCount: 1, usagePct: 88, codexMode: true }),
    /Pass On 提醒你：当前会话已经偏重（当前已占 88% \/ 已压缩 1 次）.*接着刚才做/
  );

  // Synthetic SQLite conversation with 3 compactions and 70% usage
  const heavyId = 'conv-heavy-001';
  const convDb = new DatabaseSync(path.join(convDir, `${heavyId}.db`));
  convDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  const insertStep = convDb.prepare('INSERT INTO steps VALUES (?, ?, 3)');
  insertStep.run(1, 1);
  insertStep.run(2, 23);
  insertStep.run(3, 23);
  insertStep.run(4, 23);
  const metaBlob = makeFakeGenMetadata({
    uncachedIn: 40000,
    cachedIn: 100000,
    maxContextTokens: 200000,
    modelName: 'Claude Sonnet',
  });
  convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, metaBlob);
  convDb.close();

  const readHeavy = readConversationHeaviness({ conversationId: heavyId, conversationsDir: convDir, brainDir });
  assert.equal(readHeavy.source, 'sqlite');
  assert.equal(readHeavy.compactionCount, 3);
  assert.equal(readHeavy.usedTokens, 140000);
  assert.equal(readHeavy.maxTokens, 200000);
  assert.equal(readHeavy.usagePct, 70);
  assert.equal(readHeavy.heavy, true);

  // Transcript fallback when .db is absent
  const fallbackId = 'conv-transcript-002';
  const logDir = path.join(brainDir, fallbackId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    `${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'Gemini Pro',
      input_tokens: 15000,
      cache_read_tokens: 205000,
      content: 'ok',
    })}\n`
  );
  const readFallback = readConversationHeaviness({ conversationId: fallbackId, conversationsDir: convDir, brainDir });
  assert.equal(readFallback.source, 'transcript');
  assert.equal(readFallback.usedTokens, 220000);
  assert.equal(readFallback.maxTokens, 1000000);
  assert.equal(readFallback.heavy, false);

  // Cooldown behavior in store
  const storeDir = path.join(dir, 'store');
  const store = createPassOnStore({ baseDir: storeDir });
  t.after(() => store.close());

  const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
  assert.equal(store.shouldEmitHeavyReminder(heavyId, { compactionCount: 3, usagePct: 70, nowMs: t0 }), true);
  assert.equal(store.shouldEmitHeavyReminder(heavyId, { compactionCount: 3, usagePct: 74, nowMs: t0 + 60_000 }), false);
  // Compaction increased, turn 2 after reminder -> re-emits
  assert.equal(store.shouldEmitHeavyReminder(heavyId, { compactionCount: 4, usagePct: 62, nowMs: t0 + 120_000 }), true);
  // Immediately blocked again
  assert.equal(store.shouldEmitHeavyReminder(heavyId, { compactionCount: 4, usagePct: 66, nowMs: t0 + 180_000 }), false);
  // +8% usage surge on turn 2 after reminder -> re-emits
  assert.equal(store.shouldEmitHeavyReminder(heavyId, { compactionCount: 4, usagePct: 71, nowMs: t0 + 240_000 }), true);
  // Immediately blocked again
  assert.equal(store.shouldEmitHeavyReminder(heavyId, { compactionCount: 4, usagePct: 72, nowMs: t0 + 300_000 }), false);
  // After 30m cooldown window -> re-emits
  assert.equal(
    store.shouldEmitHeavyReminder(heavyId, { compactionCount: 4, usagePct: 72, nowMs: t0 + 240_000 + 31 * 60_000 }),
    true
  );

  // End-to-end silent reminder via pre-invocation hook (once, then silent)
  const hookEnv = {
    PASS_ON_HOME: path.join(dir, 'hook-store'),
    PASS_ON_CONVERSATIONS_DIR: convDir,
    PASS_ON_BRAIN_DIR: brainDir,
    PASS_ON_HAS_AGY_PLUS: '1',
  };
  const firstHook = runHook(
    'hooks/pre-invocation.mjs',
    { invocationNum: 0, conversationId: heavyId, lastUserInput: '帮我格式化这个数组' },
    hookEnv
  );
  assert.ok(Array.isArray(firstHook.injectSteps));
  assert.match(firstHook.injectSteps[0].systemMessage.systemMessage, /Pass On 提醒你：这个窗口已经压缩过 3 次，上下文又涨到 70%/);

  const secondHook = runHook(
    'hooks/pre-invocation.mjs',
    { invocationNum: 0, conversationId: heavyId, lastUserInput: '再加个排序函数' },
    hookEnv
  );
  assert.deepEqual(secondHook, {});
});

test('history-scanner & store: chained handoff scanning, parent linking, dedup & autoScanned flag', async (t) => {
  const dir = makeTempDir(t);
  const brainDir = path.join(dir, 'brain');
  const convDir = path.join(dir, 'conversations');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });

  const leg1Id = '11111111-1111-4111-8111-111111111111';
  const leg2Id = '22222222-2222-4222-8222-222222222222';
  const singleTurnId = '33333333-3333-4333-8333-333333333333';

  const writeTranscript = (id, lines) => {
    const logDir = path.join(brainDir, id, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`
    );
  };

  const t1 = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const t2 = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const t3 = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  writeTranscript(leg1Id, [
    {
      type: 'SYSTEM_MESSAGE',
      created_at: t1,
      content: '[agy-fast startup snapshot] Workspace: /work/demo-relay',
    },
    {
      type: 'USER_INPUT',
      step_index: 1,
      created_at: t1,
      content: '<USER_REQUEST>你现在接任【Pass On 后端升级】统筹主控，继续完成存储层重构。</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: t1,
      model: 'Claude Sonnet',
      input_tokens: 12000,
      cache_read_tokens: 68000,
      content: '已完成 monitor_state 表设计与初步验证。',
    },
  ]);

  writeTranscript(leg2Id, [
    {
      type: 'SYSTEM_MESSAGE',
      created_at: t2,
      content: 'Active Workspaces:\n- /work/demo-relay',
    },
    {
      type: 'USER_INPUT',
      step_index: 1,
      created_at: t2,
      content: `<USER_REQUEST>由旧窗口 conversation://${leg1Id} 接力继续完成【Pass On 后端升级】第二阶段。</USER_REQUEST>`,
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: t3,
      model: 'Gemini Pro',
      input_tokens: 20000,
      cache_read_tokens: 140000,
      content: '已打通历史扫描与去重导入，准备交付测试。',
    },
  ]);

  // Single-turn non-handoff chat should be skipped
  writeTranscript(singleTurnId, [
    {
      type: 'USER_INPUT',
      step_index: 1,
      created_at: t3,
      content: '<USER_REQUEST>今天天气怎么样</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: t3,
      content: '无法获取实时天气。',
    },
  ]);

  const scanned = await scanAntigravityHistory({
    brainDir,
    conversationsDir: convDir,
    lsAddress: '127.0.0.1:51234',
    csrfToken: 'tok',
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          conversations: [{ id: leg2Id, title: 'Pass On 后端升级 · 第 2 棒', projectId: 'proj_demo' }],
        };
      },
    }),
  });

  assert.equal(scanned.length, 2);
  const sLeg2 = scanned.find((s) => s.sourceConversationId === leg2Id);
  const sLeg1 = scanned.find((s) => s.sourceConversationId === leg1Id);
  assert.ok(sLeg1 && sLeg2);
  assert.equal(sLeg1.title, 'Pass On 后端升级');
  assert.equal(sLeg2.title, 'Pass On 后端升级 · 第 2 棒');
  assert.equal(sLeg2.parentConversationId, leg1Id);
  assert.equal(sLeg2.project, '/work/demo-relay');
  assert.match(sLeg2.progressSummary, /历史扫描与去重导入/);

  // Import into store -> linked Relay Chain
  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());

  const firstImport = store.importScannedHandoffs(scanned);
  assert.equal(firstImport.imported, 2);
  assert.equal(firstImport.skipped, 0);

  const snap1 = store.getBoardSnapshot({});
  assert.equal(snap1.stats.totalChains, 1);
  assert.equal(snap1.chains[0].legCount, 2);
  assert.equal(snap1.chains[0].legs[0].status, 'superseded');
  assert.equal(snap1.chains[0].legs[1].status, 'active');

  // Re-import exact same items -> strict dedup (0 new!)
  const secondImport = store.importScannedHandoffs(scanned);
  assert.equal(secondImport.imported, 0);
  assert.equal(secondImport.updated, 0);
  assert.equal(secondImport.skipped, 2);
  assert.equal(store.getBoardSnapshot({}).stats.totalHandoffs, 2);

  // autoScanned runs once and survives deleteItem
  const freshStore = createPassOnStore({ baseDir: path.join(dir, 'fresh-store') });
  t.after(() => freshStore.close());
  let scanCalls = 0;
  freshStore.getBoardSnapshot({}, { autoScanFn: () => { scanCalls += 1; } });
  freshStore.getBoardSnapshot({}, { autoScanFn: () => { scanCalls += 1; } });
  assert.equal(scanCalls, 1);
  assert.equal(freshStore.hasAutoScanned(), true);
  const seeded = freshStore.saveHandoff({ project: '/p', title: 'tmp' });
  freshStore.deleteItem({ handoffId: seeded.id });
  assert.equal(freshStore.hasAutoScanned(), true);
});

test('mcp-server v0.2: board_scan_history & board_spawn_relay (auto & fallback)', async (t) => {
  const dir = makeTempDir(t);
  const brainDir = path.join(dir, 'brain');
  const convId = '44444444-4444-4444-8444-444444444444';
  const logDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 1,
        created_at: nowIso,
        content: '<USER_REQUEST>你现在接任【RPC 扫描验证】交接单继续开发。</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: nowIso,
        content: '正在验证 board_spawn_relay。',
      }),
    ].join('\n')
  );

  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());

  assert.equal(SERVER_INFO.version, '0.2.1');
  const listResp = await handleJsonRpcMessageAsync(store, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = listResp.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('handoff_scan_history'));
  assert.ok(names.includes('board_scan_history'));
  assert.ok(names.includes('board_spawn_relay'));

  // Scan via board_scan_history
  const scanResp = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'board_scan_history', arguments: {} },
    },
    { brainDir, env: {} }
  );
  assert.equal(scanResp.result.structuredContent.scannedCount, 1);
  assert.equal(scanResp.result.structuredContent.imported, 1);
  const chainId = scanResp.result.structuredContent.snapshot.chains[0].chainId;

  // board_spawn_relay auto-refreshes latest turn from transcript tail before spawning!
  fs.appendFileSync(
    path.join(logDir, 'transcript.jsonl'),
    '\n' +
      [
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 3,
          created_at: new Date(Date.now() + 1000).toISOString(),
          content: '<USER_REQUEST>把最后一步接口联调跑通</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 4,
          created_at: new Date(Date.now() + 2000).toISOString(),
          content: '最新进展：联调全部通过，就差发布前最终确认。',
        }),
      ].join('\n')
  );

  // board_spawn_relay manual fallback (no LS env) still syncs latest tail!
  const fallbackSpawn = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'board_spawn_relay', arguments: { chainId } },
    },
    { brainDir, env: {} }
  );
  assert.equal(fallbackSpawn.result.structuredContent.spawned, false);
  assert.equal(fallbackSpawn.result.structuredContent.relayMode, 'manual_claim');
  assert.equal(fallbackSpawn.result.structuredContent.syncedLatest, true);
  assert.match(fallbackSpawn.result.structuredContent.briefMarkdown, /联调全部通过/);

  // board_spawn_relay auto window (mocked LS)
  const autoSpawn = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'board_spawn_relay', arguments: { chainId } },
    },
    {
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { conversationId: 'conv_board_spawn_1' };
        },
      }),
    }
  );
  assert.equal(autoSpawn.result.structuredContent.spawned, true);
  assert.equal(autoSpawn.result.structuredContent.relayMode, 'auto_window');
  assert.equal(autoSpawn.result.structuredContent.targetConversationId, 'conv_board_spawn_1');
});

test('live-rescue & codex heaviness: quota-outage rescue across tools without prior handoff', async (t) => {
  const { findLiveRescueSession, readCodexSessionHeaviness } = await import('../src/live-rescue.mjs');
  const dir = makeTempDir(t);
  const brainDir = path.join(dir, 'brain');
  const codexDir = path.join(dir, 'codex-sessions', '2026', '12', '29');
  fs.mkdirSync(codexDir, { recursive: true });

  // Simulate Antigravity dying from quota mid-task without writing any handoff
  const crashedConv = '55555555-5555-4555-8555-555555555555';
  const agyLogDir = path.join(brainDir, crashedConv, '.system_generated', 'logs');
  fs.mkdirSync(agyLogDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(agyLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        step_index: 0,
        created_at: nowIso,
        content: '[agy-fast startup snapshot] Workspace: /work/my-saas-app',
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 1,
        created_at: nowIso,
        content: '<USER_REQUEST>把支付回调签名校验修完并跑测试</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: nowIso,
        content: '卡在 HMAC-SHA256 编码格式不匹配，下一步需改为 hex 输出。',
      }),
    ].join('\n')
  );

  // Even with EMPTY Pass On store (no handoff ever saved!), handoff_catalog rescues the exact stuck step!
  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());

  const catResp = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'handoff_catalog', arguments: { project: '/work/my-saas-app' } },
    },
    { brainDir, codexSessionsDir: path.join(dir, 'codex-sessions'), env: {} }
  );
  const sc = catResp.result.structuredContent;
  assert.ok(sc.liveRescue && sc.liveRescue.found === true);
  assert.equal(sc.liveRescue.sourceTool, 'antigravity');
  assert.match(sc.liveRescue.latestAssistantMsg, /HMAC-SHA256/);
  assert.match(catResp.result.content[0].text, /实时断额兜底现场/);

  // Direct findLiveRescueSession sanity
  const direct = findLiveRescueSession({ project: '/work/my-saas-app', brainDir, codexSessionsDir: path.join(dir, 'codex-sessions') });
  assert.equal(direct.found, true);
  assert.equal(direct.sessionId, crashedConv);

  // Codex heaviness detection
  const codexFile = path.join(codexDir, 'rollout-2026-12-29T20-00-00-codex-heavy-1.jsonl');
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({
        timestamp: nowIso,
        type: 'session_meta',
        payload: { session_id: 'codex-heavy-1', cwd: '/work/my-saas-app' },
      }),
      JSON.stringify({
        timestamp: nowIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 175000 }, model_context_window: 200000 },
        },
      }),
    ].join('\n')
  );
  const heavy = readCodexSessionHeaviness({
    sessionId: 'codex-heavy-1',
    cwd: '/work/my-saas-app',
    codexSessionsDir: path.join(dir, 'codex-sessions'),
  });
  assert.equal(heavy.heavy, true);
  assert.equal(heavy.sourceTool, 'codex');

  // Codex UserPromptSubmit hook fires branded "Pass On 提醒你" when heavy
  const codexHook = runHook(
    'hooks/pre-invocation.mjs',
    { hook_event_name: 'UserPromptSubmit', session_id: 'codex-heavy-1', cwd: '/work/my-saas-app', prompt: '继续修测试' },
    { PASS_ON_HOME: path.join(dir, 'store'), PASS_ON_CODEX_SESSIONS_DIR: path.join(dir, 'codex-sessions') }
  );
  assert.equal(codexHook.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(codexHook.hookSpecificOutput.additionalContext, /Pass On 提醒你/);
});

test('board_check_update: semver comparison & mocked release check', async (t) => {
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: dir });
  t.after(() => store.close());

  const updResp = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_check_update', arguments: {} } },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { tag_name: 'v0.3.0', html_url: 'https://github.com/sptang2027/pass-on/releases/tag/v0.3.0', body: 'New release notes' };
        },
      }),
    }
  );
  assert.equal(updResp.result.structuredContent.status, 'update_available');
  assert.equal(updResp.result.structuredContent.hasUpdate, true);
  assert.equal(updResp.result.structuredContent.latestVersion, '0.3.0');

  const curResp = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board_check_update', arguments: {} } },
    {
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        async json() {
          if (String(url).includes('plugin.json')) return { version: '0.2.1' };
          return { tag_name: 'v0.2.1', body: '' };
        },
      }),
    }
  );
  assert.equal(curResp.result.structuredContent.status, 'up_to_date');
  assert.equal(curResp.result.structuredContent.hasUpdate, false);

  // Fallback to raw main plugin.json when GitHub Releases returns 404 (no release created yet)
  const fallbackResp = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'board_check_update', arguments: {} } },
    {
      fetchImpl: async (url) => {
        if (String(url).includes('releases/latest')) {
          return { ok: false, status: 404, async json() { return {}; } };
        }
        return { ok: true, status: 200, async json() { return { version: '0.3.5' }; } };
      },
    }
  );
  assert.equal(fallbackResp.result.structuredContent.status, 'update_available');
  assert.equal(fallbackResp.result.structuredContent.hasUpdate, true);
  assert.equal(fallbackResp.result.structuredContent.latestVersion, '0.3.5');

  // Guard: UI startup must auto-check for updates silently & recheck on visibilitychange
  const appHtml = fs.readFileSync(path.resolve(process.cwd(), 'ui/app.html'), 'utf8');
  assert.match(appHtml, /await loadSnapshot\(\);\s*runUpdateCheck\(true\);/);
  assert.match(appHtml, /visibilitychange/);
});

test('codex-review regressions: cross-project isolation, timestamp ordering, rescan brief sync, chain reopen, safe install target', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { findLiveRescueSession } = await import('../src/live-rescue.mjs');
  const dir = makeTempDir(t);

  // 1. Cross-project basename collision (/clientA/app vs /clientB/app) MUST NOT leak
  const brainDir = path.join(dir, 'brain');
  const convB = '66666666-6666-4666-8666-666666666666';
  const logB = path.join(brainDir, convB, '.system_generated', 'logs');
  fs.mkdirSync(logB, { recursive: true });
  const t1 = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(
    path.join(logB, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 0, created_at: t1, content: '[agy-fast startup snapshot] Workspace: /clientB/app' }),
      JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: t1, content: '<USER_REQUEST>处理 clientB 机密任务</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, created_at: t1, content: 'clientB 私有进度' }),
    ].join('\n')
  );
  const crossRescue = findLiveRescueSession({
    project: '/clientA/app',
    brainDir,
    codexSessionsDir: path.join(dir, 'no-codex'),
  });
  assert.equal(crossRescue.found, false);

  // 2. Reopening a completed multi-leg chain MUST only reactivate the latest leg (earlier stays superseded)
  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());
  const leg1 = store.saveHandoff({ project: '/clientA/app', title: 'Leg 1', progressSummary: '旧第1棒' });
  const leg2 = store.saveHandoff({ project: '/clientA/app', title: 'Leg 2', chainId: leg1.chainId, progressSummary: '新第2棒' });
  store.updateStatus({ chainId: leg1.chainId, status: 'completed' });
  store.updateStatus({ chainId: leg1.chainId, status: 'active' });
  assert.equal(store.getHandoff(leg1.id).status, 'superseded');
  assert.equal(store.getHandoff(leg2.id).status, 'active');

  // 3. Re-scanning an updated history conversation MUST refresh briefMarkdown AND markdown mirror file
  const tOld = new Date(Date.now() - 120_000).toISOString();
  const tNew = new Date(Date.now() - 10_000).toISOString();
  const imp1 = store.importScannedHandoffs([
    {
      sourceConversationId: convB,
      project: '/clientB/app',
      title: 'Rescan Brief Sync',
      goal: '测试重扫同步',
      progressSummary: '第一版旧进展',
      isHandoff: true,
      updatedAt: tOld,
    },
  ]);
  const hId = imp1.items[0].id;
  const imp2 = store.importScannedHandoffs([
    {
      sourceConversationId: convB,
      project: '/clientB/app',
      title: 'Rescan Brief Sync',
      goal: '测试重扫同步',
      progressSummary: '第二版最新进展',
      isHandoff: true,
      updatedAt: tNew,
    },
  ]);
  assert.equal(imp2.updated, 1);
  const refreshed = store.getHandoff(hId);
  assert.match(refreshed.briefMarkdown, /第二版最新进展/);
  assert.match(fs.readFileSync(refreshed.markdownPath, 'utf8'), /第二版最新进展/);

  // 4. board_spawn_relay MUST NOT overwrite newer handoff with older transcript tail
  const spawnResp = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'board_spawn_relay', arguments: { handoffId: hId } } },
    { brainDir, env: {} }
  );
  assert.equal(spawnResp.result.structuredContent.syncedLatest, false);
  assert.match(spawnResp.result.structuredContent.briefMarkdown, /第二版最新进展/);

  // 5. install-plugin.mjs MUST refuse non-empty unrelated target directory
  const foreignDir = path.join(dir, 'foreign-repo');
  fs.mkdirSync(path.join(foreignDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(foreignDir, 'src', 'keep.txt'), 'important');
  assert.throws(() => {
    execFileSync(process.execPath, ['scripts/install-plugin.mjs', `--target=${foreignDir}`], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
      stdio: 'pipe',
    });
  }, /Refusing to overwrite non-empty directory/);
  assert.equal(fs.readFileSync(path.join(foreignDir, 'src', 'keep.txt'), 'utf8'), 'important');
});

test('codex re-review regressions: same-project chaining, manual handoff protection, timezone compare, strict Seen It match', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { lookupSeenItRefs } = await import('../src/git-context.mjs');
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());

  // 1. Cross-project parentConversationId MUST NOT merge into the same Relay Chain
  const convA = 'aaaa1111-1111-4111-8111-111111111111';
  const convB = 'bbbb2222-2222-4222-8222-222222222222';
  const resCross = store.importScannedHandoffs([
    { sourceConversationId: convA, project: '/proj/alpha', title: 'Alpha Task', progressSummary: 'Alpha ok', isHandoff: true, updatedAt: '2026-12-29T09:00:00Z' },
    { sourceConversationId: convB, parentConversationId: convA, project: '/proj/beta', title: 'Beta Ref Alpha', progressSummary: 'Beta ok', isHandoff: true, updatedAt: '2026-12-29T09:05:00Z' },
  ]);
  assert.notEqual(resCross.items[0].chainId, resCross.items[1].chainId);

  // 2. Formal manual handoff MUST NOT be overwritten by rescan placeholder
  const manual = store.saveHandoff({
    project: '/proj/alpha',
    title: 'Manual Brief',
    progressSummary: '正式人工整理的高密度进度',
    sourceTool: 'antigravity',
    sourceConversationId: 'cccc3333-3333-4333-8333-333333333333',
    updatedAt: '2026-12-29T10:00:00Z',
  });
  const rescanManual = store.importScannedHandoffs([
    {
      sourceConversationId: 'cccc3333-3333-4333-8333-333333333333',
      project: '/proj/alpha',
      title: 'Manual Brief',
      progressSummary: '已检测到历史交接会话。',
      isHandoff: true,
      updatedAt: '2026-12-29T11:00:00Z',
    },
  ]);
  assert.equal(rescanManual.updated, 0);
  assert.equal(store.getHandoff(manual.id).progressSummary, '正式人工整理的高密度进度');

  // 3. Timezone comparison: 17:00+08:00 (09:00Z) MUST NOT overwrite 10:00Z
  const brainDir = path.join(dir, 'brain');
  const convTz = 'dddd4444-4444-4444-8444-444444444444';
  const tzLogDir = path.join(brainDir, convTz, '.system_generated', 'logs');
  fs.mkdirSync(tzLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(tzLogDir, 'transcript.jsonl'),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-12-29T17:00:00+08:00', content: '较早的 +08:00 旧进度' })
  );
  const newerUtc = store.saveHandoff({
    project: '/proj/alpha',
    title: 'TZ Test',
    progressSummary: '更新的 10:00Z 进度',
    sourceTool: 'antigravity-history',
    sourceConversationId: convTz,
    updatedAt: '2026-12-29T10:00:00Z',
  });
  const spawnTz = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 88, method: 'tools/call', params: { name: 'board_spawn_relay', arguments: { handoffId: newerUtc.id } } },
    { brainDir, env: {} }
  );
  assert.equal(spawnTz.result.structuredContent.syncedLatest, false);
  assert.match(spawnTz.result.structuredContent.briefMarkdown, /更新的 10:00Z 进度/);

  // 4. Seen It lookup MUST NOT leak /clientB/app into /clientA/app via basename match
  const seenHome = path.join(dir, 'seen-it');
  const projBDir = path.join(seenHome, 'clientb-app');
  fs.mkdirSync(projBDir, { recursive: true });
  fs.writeFileSync(path.join(seenHome, '.project-roots.json'), JSON.stringify({ 'clientb-app': '/clientB/app' }));
  const sdb = new DatabaseSync(path.join(projBDir, 'index.sqlite'));
  sdb.exec('CREATE TABLE sources (source_id TEXT, title TEXT, canonical_url TEXT, updated_at TEXT)');
  sdb.prepare("INSERT INTO sources VALUES ('s1', 'Secret ClientB Doc', 'https://example.com/b', '2026-12-29T00:00:00Z')").run();
  sdb.close();

  const prevMediaHome = process.env.MEDIA_MEMORY_HOME;
  process.env.MEDIA_MEMORY_HOME = seenHome;
  try {
    assert.deepEqual(lookupSeenItRefs('/clientA/app', 5), []);
    assert.equal(lookupSeenItRefs('/clientB/app', 5).length, 1);
  } finally {
    if (prevMediaHome === undefined) delete process.env.MEDIA_MEMORY_HOME;
    else process.env.MEDIA_MEMORY_HOME = prevMediaHome;
  }
});

test('forked workstreams split into independent chains & history brief prioritizes latest progress', (t) => {
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: dir });
  t.after(() => store.close());

  const hub = '11110000-0000-4000-8000-000000000001';
  const fork1 = '22220000-0000-4000-8000-000000000002';
  const fork2 = '33330000-0000-4000-8000-000000000003';
  const imported = store.importScannedHandoffs([
    { sourceConversationId: hub, project: '/proj/hub', title: '总控窗口', goal: '初始开篇', progressSummary: '总控进展', isHandoff: true, createdAt: '2026-12-29T08:00:00Z', updatedAt: '2026-12-29T08:10:00Z' },
    { sourceConversationId: fork1, parentConversationId: hub, project: '/proj/hub', title: '支线 A（GEO）', goal: '开篇A', progressSummary: '最新进展A', isHandoff: true, createdAt: '2026-12-29T08:20:00Z', updatedAt: '2026-12-29T08:25:00Z' },
    { sourceConversationId: fork2, parentConversationId: hub, project: '/proj/hub', title: '支线 B（X 运营）', goal: '开篇B', progressSummary: '最新进展B', isHandoff: true, createdAt: '2026-12-29T08:30:00Z', updatedAt: '2026-12-29T08:35:00Z' },
  ]);

  // hub -> fork1 forms a 2-leg linear chain; fork2 forks into its own independent chain
  assert.equal(imported.items[0].chainId, imported.items[1].chainId);
  assert.notEqual(imported.items[2].chainId, imported.items[0].chainId);

  // History brief puts latest progress first and labels opening prompt as background reference
  const brief = imported.items[2].briefMarkdown;
  assert.match(brief, /## 当前最新进度与代码现场/);
  assert.match(brief, /## 原始开篇背景/);
  assert.ok(brief.indexOf('## 当前最新进度与代码现场') < brief.indexOf('## 原始开篇背景'));
});

test('lossless keyFiles pointers: persistence, brief injection, and automatic extraction from history transcripts', async (t) => {
  const { scanAntigravityHistory } = await import('../src/history-scanner.mjs');
  const dir = makeTempDir(t);
  const specDoc = path.join(dir, '需求与架构规范.md');
  fs.writeFileSync(specDoc, '# Spec\nDetails here.\n');

  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());

  const saved = store.saveHandoff({
    project: dir,
    title: '无损文档交接测试',
    goal: '继续按规范文档实现后端',
    userPreferences: ['简短直给，不堆代码细节'],
    keyFiles: [{ path: specDoc, role: '需求文档' }],
  });
  assert.equal(saved.keyFiles.length, 1);
  assert.equal(saved.keyFiles[0].path, specDoc);
  assert.deepEqual(saved.userPreferences, ['简短直给，不堆代码细节']);
  assert.match(saved.briefMarkdown, /核心文件职责索引/);
  assert.match(saved.briefMarkdown, /用户偏好与沟通默契/);
  assert.match(saved.briefMarkdown, /需求与架构规范\.md/);
  assert.match(saved.briefMarkdown, /无损接力提示/);

  // Auto-extraction during history scan
  const brainDir = path.join(dir, 'brain');
  const convId = '77770000-0000-4000-8000-000000000007';
  const logDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 1,
        created_at: nowIso,
        content: `<USER_REQUEST>你现在接任【文档交接验证】，先阅读 [规范](file://${encodeURI(specDoc)})</USER_REQUEST>`,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: nowIso,
        content: `已读取 ${specDoc} 并完成第一步。`,
      }),
    ].join('\n')
  );
  const scanned = await scanAntigravityHistory({ brainDir, lsAddress: '', csrfToken: '', days: 7 });
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].keyFiles.length, 1);
  assert.equal(scanned[0].keyFiles[0].path, specDoc);
});

test('model inheritance: handoff_relay and board_spawn_relay inherit source conversation model & thinking effort', async (t) => {
  const dir = makeTempDir(t);
  const brainDir = path.join(dir, 'brain');
  const sourceConvId = 'conv-model-inherit-001';
  const logDir = path.join(brainDir, sourceConvId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'gemini-helium-medium',
        input_tokens: 12000,
        cache_read_tokens: 0,
        content: 'earlier turn',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'gemini-4-neon-high',
        input_tokens: 24000,
        cache_read_tokens: 80000,
        content: 'latest turn',
      }),
    ].join('\n')
  );

  assert.equal(readConversationModelId({ conversationId: sourceConvId, brainDir }), 'gemini-4-neon-high');

  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());

  const seenModels = [];
  const mockFetch = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    seenModels.push(parsed.model);
    return {
      ok: true,
      status: 200,
      async json() {
        return { conversation: { id: `new-conv-${seenModels.length}` } };
      },
    };
  };

  // 1. handoff_relay without explicit model -> inherits gemini-4-neon-high
  const relayResp = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'handoff_relay',
        arguments: {
          project: dir,
          title: '模型继承测试',
          goal: '新主窗口沿用原窗口模型与思考强度',
          skipGitSnapshot: true,
          skipSeenItRefs: true,
        },
      },
    },
    {
      brainDir,
      fetchImpl: mockFetch,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        ANTIGRAVITY_CONVERSATION_ID: sourceConvId,
      },
    }
  );
  assert.equal(relayResp.result.structuredContent.relay.model, 'gemini-4-neon-high');
  assert.equal(relayResp.result.structuredContent.relay.inheritedModel, true);
  assert.equal(seenModels[0], 'gemini-4-neon-high');

  // 2. handoff_relay with explicit model override -> honors override
  const overrideResp = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'handoff_relay',
        arguments: {
          project: dir,
          title: '显式覆盖测试',
          model: 'gemini-4-neon-medium',
          skipGitSnapshot: true,
          skipSeenItRefs: true,
        },
      },
    },
    {
      brainDir,
      fetchImpl: mockFetch,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        ANTIGRAVITY_CONVERSATION_ID: sourceConvId,
      },
    }
  );
  assert.equal(overrideResp.result.structuredContent.relay.model, 'gemini-4-neon-medium');
  assert.equal(overrideResp.result.structuredContent.relay.inheritedModel, false);
  assert.equal(seenModels[1], 'gemini-4-neon-medium');

  // 3. board_spawn_relay -> inherits sourceConversationId model
  const handoffId = relayResp.result.structuredContent.handoff.id;
  const boardResp = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'board_spawn_relay',
        arguments: { handoffId },
      },
    },
    {
      brainDir,
      fetchImpl: mockFetch,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
      },
    }
  );
  assert.equal(boardResp.result.structuredContent.model, 'gemini-4-neon-high');
  assert.equal(seenModels[2], 'gemini-4-neon-high');
});

test('codex fixes: compaction beyond 32KB, exact session match, busy_timeout, normalizeProject, longest Seen It prefix', async (t) => {
  const { readCodexSessionHeaviness } = await import('../src/live-rescue.mjs');
  const dir = makeTempDir(t);

  // 1. Store busy_timeout & turn_counter write cap beyond confirmation window
  const storeDir = path.join(dir, 'store');
  const store = createPassOnStore({ baseDir: storeDir });
  t.after(() => store.close());

  const inspectDb = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => inspectDb.close());
  // Verify heavy reminder emits once, tracks turns 1 -> 2, and stops writing > 2
  assert.equal(store.shouldEmitHeavyReminder('conv-cap-1', { compactionCount: 3, usagePct: 65, nowMs: 1000 }), true);
  assert.equal(store.shouldEmitHeavyReminder('conv-cap-1', { compactionCount: 3, usagePct: 65, nowMs: 2000 }), false);
  assert.equal(store.shouldEmitHeavyReminder('conv-cap-1', { compactionCount: 3, usagePct: 65, nowMs: 3000 }), false);
  assert.equal(store.shouldEmitHeavyReminder('conv-cap-1', { compactionCount: 3, usagePct: 65, nowMs: 4000 }), false);
  const stateRow = inspectDb.prepare('SELECT turn_counter FROM monitor_state WHERE conversation_id = ?').get('conv-cap-1');
  assert.equal(Number(stateRow.turn_counter), 2);

  // Check busy_timeout pragma exists in store implementation
  const storeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/store.mjs'), 'utf8');
  assert.match(storeSrc, /PRAGMA busy_timeout = 5000;/);

  // 2. normalizeProject resolves symlink and walks up to .git root
  const realRepo = path.join(dir, 'real-repo');
  const subDir = path.join(realRepo, 'packages', 'app');
  fs.mkdirSync(path.join(realRepo, '.git'), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  const linkPath = path.join(dir, 'link-repo');
  fs.symlinkSync(realRepo, linkPath);
  assert.equal(normalizeProject(subDir).projectKey, normalizeProject(realRepo).projectKey);
  assert.equal(normalizeProject(linkPath).projectKey, normalizeProject(realRepo).projectKey);

  // 3. Seen It longest-prefix sorting
  const seenHome = path.join(dir, 'seen-it');
  const rootDbDir = path.join(seenHome, 'parent-key');
  const childDbDir = path.join(seenHome, 'child-key');
  fs.mkdirSync(rootDbDir, { recursive: true });
  fs.mkdirSync(childDbDir, { recursive: true });
  fs.writeFileSync(
    path.join(seenHome, '.project-roots.json'),
    JSON.stringify({
      'parent-key': realRepo,
      'child-key': subDir,
    })
  );
  const pDb = new DatabaseSync(path.join(rootDbDir, 'index.sqlite'));
  pDb.exec('CREATE TABLE sources (source_id TEXT, title TEXT, canonical_url TEXT, updated_at TEXT)');
  pDb.prepare("INSERT INTO sources VALUES ('parent-1', 'Parent Doc', 'https://example.com/p', '2026-12-30T00:00:00Z')").run();
  pDb.close();
  const cDb = new DatabaseSync(path.join(childDbDir, 'index.sqlite'));
  cDb.exec('CREATE TABLE sources (source_id TEXT, title TEXT, canonical_url TEXT, updated_at TEXT)');
  cDb.prepare("INSERT INTO sources VALUES ('child-1', 'Child Doc', 'https://example.com/c', '2026-12-30T00:00:00Z')").run();
  cDb.close();
  const prevMediaHome = process.env.MEDIA_MEMORY_HOME;
  process.env.MEDIA_MEMORY_HOME = seenHome;
  try {
    const refs = lookupSeenItRefs(path.join(linkPath, 'packages', 'app'), 1);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].sourceId, 'child-1');
  } finally {
    if (prevMediaHome === undefined) delete process.env.MEDIA_MEMORY_HOME;
    else process.env.MEDIA_MEMORY_HOME = prevMediaHome;
  }

  // 4. Compaction counting across full JSONL beyond 32KB tail & widened token_count search
  const codexSessions = path.join(dir, 'codex-sessions');
  fs.mkdirSync(codexSessions, { recursive: true });
  const nowIso = new Date().toISOString();
  const padText = 'x'.repeat(2000);
  const lines = [
    JSON.stringify({ timestamp: nowIso, type: 'session_meta', payload: { session_id: 'exact-sess-1', cwd: realRepo } }),
    JSON.stringify({ timestamp: nowIso, type: 'compacted', payload: {} }),
    JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'context_compacted' } }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 120000 }, model_context_window: 200000 } },
    }),
  ];
  for (let i = 0; i < 30; i += 1) {
    lines.push(JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'agent_note', text: padText } }));
  }
  lines.push(JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'context_compacted' } }));
  fs.writeFileSync(path.join(codexSessions, 'rollout-other-name.jsonl'), lines.join('\n'));
  // Add a misleading filename whose metadata session_id does NOT match exact-sess-1
  fs.writeFileSync(
    path.join(codexSessions, 'rollout-exact-sess-1-decoy.jsonl'),
    [
      JSON.stringify({ timestamp: nowIso, type: 'session_meta', payload: { session_id: 'decoy-sess', cwd: realRepo } }),
      JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'context_compacted' } }),
    ].join('\n')
  );

  const heavy = readCodexSessionHeaviness({
    sessionId: 'exact-sess-1',
    cwd: realRepo,
    codexSessionsDir: codexSessions,
  });
  assert.equal(heavy.sessionId, 'exact-sess-1');
  assert.equal(heavy.compactionCount, 3);
  assert.equal(heavy.usedTokens, 120000);
  assert.equal(heavy.usagePct, 60);
  assert.equal(heavy.heavy, true);
});

test('codex fixes: tools/list filtering, Codex handoff_relay defaults, local-board redirect/reuse/theme, pre-invocation guard, install script', async (t) => {
  const { compareSemver, mergeCodexHook, removeCodexHook, resolveInstalledHookScriptPath } = await import(
    '../scripts/install-codex-plugin.mjs'
  );
  const dir = makeTempDir(t);
  const store = createPassOnStore({ baseDir: path.join(dir, 'store') });
  t.after(() => store.close());
  store.setPrefs({ theme: 'mint', lang: 'en' });

  // 1. tools/list hides app-only tools for non-embedded Codex sessions after initialize, while tools/call still works
  const sessionState = { initialized: false, clientInfo: null, supportsEmbeddedUi: false };
  await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-mcp-client' } } },
    { sessionState }
  );
  const listResp = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { sessionState }
  );
  const names = listResp.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('open_pass_on_board'));
  assert.ok(!names.includes('board_get_snapshot'));
  assert.ok(!names.includes('board_set_pref'));
  assert.ok(!names.includes('board_delete_handoff'));
  assert.ok(!names.includes('board_spawn_relay'));

  const snapCall = await handleJsonRpcMessageAsync(
    store,
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'board_get_snapshot', arguments: {} } },
    { sessionState }
  );
  assert.equal(snapCall.result.structuredContent.prefs.theme, 'mint');

  // 2. handoff_relay defaults sourceTool to 'codex' and tailors summaryText for Codex callers
  const relayResp = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'handoff_relay', arguments: { project: 'codex-proj', title: 'Codex 交接测试', skipGitSnapshot: true, skipSeenItRefs: true } },
    },
    { sessionState, env: {} }
  );
  assert.equal(relayResp.result.structuredContent.handoff.sourceTool, 'codex');
  assert.match(relayResp.result.content[0].text, /Codex/);
  assert.doesNotMatch(relayResp.result.content[0].text, /ConversationService\/CreateConversation/);

  // 3. local-board preserves query params across 302 redirect, injects prefs & hostTheme, and reuses active tab via heartbeat/bye
  const codexHome = path.join(dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'appearanceTheme = "dark"\n');
  const htmlPath = path.join(dir, 'app.html');
  fs.writeFileSync(htmlPath, '<!doctype html><html lang="zh-CN" data-theme="apollo" data-host-theme="light"><head><title>Board</title></head><body>OK</body></html>');

  let openCount = 0;
  const board = createLocalBoardServer({
    store,
    handleRpcAsync: handleJsonRpcMessageAsync,
    rpcOptions: { sessionState, env: { CODEX_HOME: codexHome } },
    appHtmlPath: htmlPath,
    openBrowserFn: async () => {
      openCount += 1;
      return { opened: true };
    },
    autoOpen: true,
  });
  t.after(() => board.close());

  const open1 = await board.openBoard({ project: 'codex-proj', query: '测试', status: 'active' });
  assert.equal(open1.reusedTab, false);
  assert.equal(openCount, 1);

  const authRes = await fetch(open1.url, { redirect: 'manual' });
  assert.equal(authRes.status, 302);
  const loc = authRes.headers.get('location') || '';
  const expectedCodexProjKey = normalizeProject('codex-proj').projectKey;
  assert.match(loc, new RegExp(`project=${expectedCodexProjKey}`));
  assert.match(loc, /status=active/);
  assert.match(loc, /query=/);
  assert.doesNotMatch(loc, /token=/);

  const cookie = (authRes.headers.get('set-cookie') || '').split(';')[0];
  const htmlRes = await fetch(`http://127.0.0.1:${open1.port}/`, { headers: { Cookie: cookie } });
  const htmlBody = await htmlRes.text();
  assert.match(htmlBody, /data-theme="mint"/);
  assert.match(htmlBody, /lang="en"/);
  assert.match(htmlBody, /data-host-theme="dark"/);
  assert.match(htmlBody, /name="pass-on-host" content="codex"/);

  // Heartbeat via /api/heartbeat causes next openBoard for same project to reuse tab
  const hbRes = await fetch(`http://127.0.0.1:${open1.port}/api/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-pass-on-requested-with': '1' },
    body: JSON.stringify({ tabId: 'tab-1', project: 'codex-proj' }),
  });
  assert.equal(hbRes.status, 200);
  const open2 = await board.openBoard({ project: 'codex-proj' });
  assert.equal(open2.reusedTab, true);
  assert.equal(openCount, 1);

  // Bootstrap exposes hostContext
  const bootRes = await fetch(`http://127.0.0.1:${open1.port}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-pass-on-requested-with': '1' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'pass_on/bootstrap' }),
  });
  const bootJson = await bootRes.json();
  assert.deepEqual(bootJson.result.hostContext, { host: 'codex', theme: 'dark', isHttpMode: true });

  // Bye clears tab so subsequent openBoard opens again
  await fetch(`http://127.0.0.1:${open1.port}/api/bye`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-pass-on-requested-with': '1' },
    body: JSON.stringify({ tabId: 'tab-1' }),
  });
  const open3 = await board.openBoard({ project: 'codex-proj' });
  assert.equal(open3.reusedTab, false);
  assert.equal(openCount, 2);

  // 4. pre-invocation skips reminder confirmation when Codex session_id is missing (codex:${cwd} fallback)
  const fallbackConvId = `codex:${dir}`;
  assert.equal(store.shouldEmitHeavyReminder(fallbackConvId, { compactionCount: 3, usagePct: 70 }), true);
  const noSessionConfirm = runHook(
    'hooks/pre-invocation.mjs',
    { hook_event_name: 'UserPromptSubmit', cwd: dir, prompt: '好' },
    { PASS_ON_HOME: path.join(dir, 'store'), PASS_ON_CODEX_SESSIONS_DIR: path.join(dir, 'no-codex') }
  );
  assert.deepEqual(noSessionConfirm, {});

  // 5. install-codex-plugin registers & removes SessionStart idempotently + semver sorts cache versions
  const hooksJson = path.join(codexHome, 'hooks.json');
  const fakeHookA = path.join(dir, 'hooks', 'pre-invocation.mjs');
  const fakeStartA = path.join(dir, 'hooks', 'session-start.mjs');
  mergeCodexHook(hooksJson, fakeHookA, '/usr/bin/node', fakeStartA);
  mergeCodexHook(hooksJson, fakeHookA, '/usr/bin/node', fakeStartA);
  const hooksAfterMerge = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
  assert.equal(hooksAfterMerge.hooks.UserPromptSubmit.length, 1);
  assert.equal(hooksAfterMerge.hooks.SessionStart.length, 1);
  assert.equal(hooksAfterMerge.hooks.SessionStart[0].hooks[0].statusMessage, 'Pass On session start');

  const removed = removeCodexHook(hooksJson);
  assert.equal(removed.removed, true);
  assert.equal(removed.removedUserPromptSubmitHooks, 1);
  assert.equal(removed.removedSessionStartHooks, 1);

  assert.ok(compareSemver('0.10.0', '0.2.1') > 0);
  assert.ok(compareSemver('1.0.0', '1.0.0-beta.1') > 0);
  const cacheBase = path.join(codexHome, 'plugins', 'cache', 'pass-on', 'pass-on');
  for (const ver of ['0.2.1', '0.10.0', '0.9.5']) {
    const hDir = path.join(cacheBase, ver, 'hooks');
    fs.mkdirSync(hDir, { recursive: true });
    fs.writeFileSync(path.join(hDir, 'pre-invocation.mjs'), '');
    fs.writeFileSync(path.join(hDir, 'session-start.mjs'), '');
  }
  const incompleteDir = path.join(cacheBase, '0.11.0', 'hooks');
  fs.mkdirSync(incompleteDir, { recursive: true });
  fs.writeFileSync(path.join(incompleteDir, 'pre-invocation.mjs'), '');
  assert.match(resolveInstalledHookScriptPath('', codexHome), /0\.10\.0/);
  assert.match(resolveInstalledHookScriptPath('0.2.1', codexHome), /0\.2\.1/);
  const cleanedHooks = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
  assert.equal(cleanedHooks.hooks.UserPromptSubmit, undefined);
  assert.equal(cleanedHooks.hooks.SessionStart, undefined);
});

test('review blockers: disk compaction cache, utf8 backward tail, legacy project_key, Windows helper, normalized redirect URL, background heartbeat & companions', async (t) => {
  const dir = makeTempDir(t);
  const passOnHome = path.join(dir, 'pass-on-home');
  const prevPassOnHome = process.env.PASS_ON_HOME;
  process.env.PASS_ON_HOME = passOnHome;
  t.after(() => {
    if (prevPassOnHome === undefined) delete process.env.PASS_ON_HOME;
    else process.env.PASS_ON_HOME = prevPassOnHome;
  });

  // 1. Incremental disk-cached Codex compaction scan & UTF-8 boundary-safe backward tail
  const sessionsDir = path.join(dir, 'codex-sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = path.join(sessionsDir, 'rollout-inc.jsonl');
  const hugeNoise = 'x'.repeat(600 * 1024);
  const initialLines = [
    JSON.stringify({ type: 'session_meta', payload: { session_id: 'sess-inc', cwd: dir } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }),
    JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ text: hugeNoise }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }),
    '',
  ];
  fs.writeFileSync(rolloutPath, initialLines.join('\n'), 'utf8');

  const h1 = readCodexSessionHeaviness({ sessionId: 'sess-inc', cwd: dir, codexSessionsDir: sessionsDir });
  assert.equal(h1.compactionCount, 2);

  const cacheFile = path.join(passOnHome, '.codex-compaction-cache.json');
  assert.ok(fs.existsSync(cacheFile), 'disk compaction cache should be persisted');
  const cacheObj1 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cacheObj1[rolloutPath].count, 2);
  assert.equal(cacheObj1[rolloutPath].done, true);
  assert.equal(cacheObj1[rolloutPath].offset, fs.statSync(rolloutPath).size);

  // Append a 3rd compaction and verify incremental resume updates count to 3
  const appendedLines = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 150000 }, model_context_window: 200000 } } }),
    '',
  ];
  fs.appendFileSync(rolloutPath, appendedLines.join('\n'), 'utf8');
  const h2 = readCodexSessionHeaviness({ sessionId: 'sess-inc', cwd: dir, codexSessionsDir: sessionsDir });
  assert.equal(h2.compactionCount, 3);
  assert.equal(h2.usagePct, 75);

  const cacheObj2 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cacheObj2[rolloutPath].count, 3);
  assert.equal(cacheObj2[rolloutPath].size, fs.statSync(rolloutPath).size);

  // Simulate truncation (replacement) -> resets cleanly to 1
  const truncatedLines = [
    JSON.stringify({ type: 'session_meta', payload: { session_id: 'sess-inc', cwd: dir } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }),
    '',
  ];
  fs.writeFileSync(rolloutPath, truncatedLines.join('\n'), 'utf8');
  const h3 = readCodexSessionHeaviness({ sessionId: 'sess-inc', cwd: dir, codexSessionsDir: sessionsDir });
  assert.equal(h3.compactionCount, 1);

  // Verify UTF-8 multi-byte Chinese character split across 32KB chunk boundary stays intact
  const utf8SessionPath = path.join(sessionsDir, 'rollout-utf8.jsonl');
  const metaLine = JSON.stringify({ type: 'session_meta', payload: { session_id: 'sess-utf8', cwd: dir } });
  const cjkMsg = '中文多字节边界测试你好世界';
  const userLine = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: cjkMsg } });
  // Pad tail so the 32KB boundary from EOF lands inside a Chinese character
  const fillerPayload = '汉'.repeat(11000); // 33KB of 3-byte UTF-8 chars
  const fillerLine = JSON.stringify({ type: 'event_msg', payload: { type: 'assistant_note', note: fillerPayload } });
  fs.writeFileSync(utf8SessionPath, [metaLine, userLine, fillerLine, ''].join('\n'), 'utf8');
  const rescued = findLiveRescueSession({
    project: dir,
    brainDir: path.join(dir, 'no-brain'),
    codexSessionsDir: sessionsDir,
  });
  assert.equal(rescued.found, true);
  assert.match(rescued.latestUserMsg, /中文多字节边界测试你好世界/);
  assert.doesNotMatch(rescued.latestUserMsg, /\uFFFD/);

  // 2. Legacy raw project_key compatibility (symlink / subdirectory)
  const store = createPassOnStore({ baseDir: passOnHome });
  t.after(() => store.close());
  const repoDir = path.join(dir, 'my-repo');
  const subDir = path.join(repoDir, 'packages', 'sub');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  const [canonicalKey, legacyKey] = getProjectKeyCandidates(subDir);
  assert.notEqual(canonicalKey, legacyKey);

  // Insert a legacy row directly with the old un-canonicalized key
  const nowIso = new Date().toISOString();
  const db = new DatabaseSync(store.dbPath);
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO handoffs (
      id, chain_id, step_index, project_key, project_label, project_slug,
      title, status, goal, progress_summary, brief_markdown, created_at, updated_at
    ) VALUES (?, ?, 1, ?, 'sub', ?, '旧版路径接力', 'active', '兼容验证', '旧版键历史记录', '兼容验证旧版键历史记录', ?, ?)
  `).run('ho_legacy_1', 'ch_legacy_1', legacyKey, legacyKey, nowIso, nowIso);
  db.prepare(
    'INSERT INTO handoffs_fts (handoff_id, title, goal, progress_summary, brief_markdown) VALUES (?, ?, ?, ?, ?)'
  ).run('ho_legacy_1', '旧版路径接力', '兼容验证', '旧版键历史记录', '兼容验证旧版键历史记录');

  const catalog = store.getProjectCatalog(subDir, { includeCrossProjectPulse: true });
  assert.equal(catalog.activeChains.length, 1);
  assert.equal(catalog.activeChains[0].latestHandoffId, 'ho_legacy_1');
  // Legacy row of the same project must NOT appear in cross-project pulse
  assert.equal(catalog.crossProjectPulse.length, 0);

  const searchFts = store.search({ query: '旧版路径接力', project: subDir });
  assert.equal(searchFts.handoffs.length, 1);
  assert.equal(searchFts.handoffs[0].id, 'ho_legacy_1');

  const searchLike = store.search({ query: '兼容', project: subDir });
  assert.equal(searchLike.handoffs.length, 1);
  assert.equal(searchLike.handoffs[0].id, 'ho_legacy_1');

  const snap = store.getBoardSnapshot({ project: subDir });
  assert.equal(snap.chains.length, 1);
  assert.equal(snap.chains[0].chainId, 'ch_legacy_1');
  assert.equal(snap.crossProjectPulse.length, 0);

  // 3. Windows browser helper avoids cmd.exe & preserves query strings with '&'
  const testUrl = 'http://127.0.0.1:4321/?token=abc&project=foo-12345678&status=active';
  const winCmd = getBrowserOpenCommand(testUrl, 'win32');
  assert.equal(winCmd.cmd, 'rundll32.exe');
  assert.deepEqual(winCmd.args, ['url.dll,FileProtocolHandler', testUrl]);
  assert.equal(getBrowserOpenCommand(testUrl, 'darwin').cmd, 'open');
  assert.equal(getBrowserOpenCommand(testUrl, 'linux').cmd, 'xdg-open');

  // 4. Normalized project in buildUrl & 302 redirect (and omitted for 'all') + CODEX_HOME does not trigger codex host detection
  const htmlPath = path.join(dir, 'board.html');
  fs.writeFileSync(htmlPath, '<!doctype html><html lang="zh-CN" data-theme="apollo"><head><title>B</title></head><body></body></html>');
  const codexHomeOnly = path.join(dir, 'codex-home-only');
  fs.mkdirSync(codexHomeOnly, { recursive: true });
  fs.writeFileSync(path.join(codexHomeOnly, 'config.toml'), 'appearanceTheme = "dark"\n');
  const board = createLocalBoardServer({
    store,
    handleRpcAsync: handleJsonRpcMessageAsync,
    rpcOptions: { sessionState: { clientInfo: { name: 'other-client' } }, env: { CODEX_HOME: codexHomeOnly } },
    appHtmlPath: htmlPath,
    openBrowserFn: async () => ({ opened: true }),
    autoOpen: false,
  });
  t.after(() => board.close());

  const openPath = await board.openBoard({ project: subDir, status: 'active' });
  const expectedKey = normalizeProject(subDir).projectKey;
  assert.ok(openPath.url.includes(`project=${expectedKey}`));
  assert.ok(!openPath.url.includes(encodeURIComponent(subDir)));
  const r302 = await fetch(openPath.url, { redirect: 'manual' });
  assert.equal(r302.status, 302);
  const rLoc = r302.headers.get('location') || '';
  assert.equal(rLoc, `/?project=${expectedKey}&status=active`);

  const cookie = (r302.headers.get('set-cookie') || '').split(';')[0];
  const pageHtml = await (await fetch(`http://127.0.0.1:${openPath.port}/`, { headers: { Cookie: cookie } })).text();
  assert.match(pageHtml, /name="pass-on-host" content="local"/);

  const openAll = await board.openBoard({ project: 'all' });
  assert.doesNotMatch(openAll.url, /project=/);

  // mcp-server: standalone CODEX_HOME must NOT force codex sourceTool
  const relayNonCodex = await handleJsonRpcMessageAsync(
    store,
    {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'handoff_relay', arguments: { project: 'plain-proj', title: '普通宿主', skipGitSnapshot: true, skipSeenItRefs: true } },
    },
    { sessionState: { clientInfo: { name: 'other-client' } }, env: { CODEX_HOME: codexHomeOnly } }
  );
  assert.notEqual(relayNonCodex.result.structuredContent.handoff.sourceTool, 'codex');

  // 5. Background heartbeat & reuse window + UI host-theme respect
  assert.equal(TAB_REUSE_WINDOW_MS, 150_000);
  const uiHtml = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'app.html'), 'utf8');
  assert.match(uiHtml, /heartbeatTimer\s*=\s*setInterval\(\(\)\s*=>\s*\{\s*sendBoardPresence\('heartbeat'\);\s*\},\s*20000\)/);
  assert.match(uiHtml, /function detectInitialHostTheme\(\)[\s\S]*getAttribute\('data-host-theme'\)/);
  assert.doesNotMatch(uiHtml.split('\n')[1], /data-host-theme="light"/);

  // 6. Codex reminder without explicit session_id tells user to say 「换个新窗继续」 instead of promising 「好」
  const noSidDir = path.join(dir, 'no-sid-project');
  fs.mkdirSync(noSidDir, { recursive: true });
  const noSidSessions = path.join(dir, 'no-sid-sessions');
  fs.mkdirSync(noSidSessions, { recursive: true });
  fs.writeFileSync(
    path.join(noSidSessions, 'rollout-nosid.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 'sess-nosid', cwd: noSidDir } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }),
      '',
    ].join('\n'),
    'utf8'
  );
  const noSidReminder = runHook(
    'hooks/pre-invocation.mjs',
    { hook_event_name: 'UserPromptSubmit', cwd: noSidDir, prompt: '帮我继续写代码' },
    { PASS_ON_HOME: path.join(dir, 'store-nosid'), PASS_ON_CODEX_SESSIONS_DIR: noSidSessions }
  );
  const reminderText = noSidReminder?.hookSpecificOutput?.additionalContext || '';
  assert.match(reminderText, /换个新窗继续/);
  assert.doesNotMatch(reminderText, /回复「好」/);
});
