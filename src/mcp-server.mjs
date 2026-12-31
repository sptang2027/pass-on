import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { spawnAntigravityConversation } from './context-probe.mjs';
import { captureGitSnapshot, lookupSeenItRefs } from './git-context.mjs';
import { readConversationModelId } from './heaviness.mjs';
import { readLatestConversationTail, scanAntigravityHistory } from './history-scanner.mjs';
import { findLiveRescueSession } from './live-rescue.mjs';
import { createLocalBoardServer } from './local-board.mjs';
import { VALID_LANGS, VALID_STATUSES, VALID_THEMES } from './store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_HTML_PATH = path.resolve(__dirname, '../ui/app.html');
const PLUGIN_MANIFEST_PATH = path.resolve(__dirname, '../plugin.json');
const PACKAGE_JSON_PATH = path.resolve(__dirname, '../package.json');
const MAX_RESOURCE_BYTES = 10 * 1024 * 1024;
const SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

export function readInstalledVersion() {
  for (const manifestPath of [PLUGIN_MANIFEST_PATH, PACKAGE_JSON_PATH]) {
    try {
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      const match = typeof parsed?.version === 'string' && parsed.version.trim().match(SEMVER_RE);
      if (match) return match[1];
    } catch {
      // Try next manifest
    }
  }
  return '0.2.1';
}

export const PROTOCOL_VERSION = '2024-11-05';
export const APP_RESOURCE_URI = 'ui://pass-on/app.html';
export const APP_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
export const SERVER_INFO = {
  name: 'pass-on-mcp',
  version: readInstalledVersion(),
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const BOARD_TOOL_META = {
  ui: { resourceUri: APP_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Pass On' },
      { type: 'global', title: 'Pass On' },
    ],
  },
};

export const RESOURCE_DEFINITIONS = [
  {
    uri: APP_RESOURCE_URI,
    name: 'Pass On',
    description: 'Pass On 接力链可视化面板（单文件、零外部依赖、符合默认严格 CSP）',
    mimeType: APP_RESOURCE_MIME_TYPE,
    _meta: {
      ui: { prefersBorder: false },
    },
  },
];

const DECISION_ITEM_SCHEMA = {
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        decision: { type: 'string' },
        rationale: { type: 'string' },
      },
      required: ['decision'],
    },
  ],
};

const DEAD_END_ITEM_SCHEMA = {
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        attempt: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['attempt'],
    },
  ],
};

const HANDOFF_INPUT_PROPERTIES = {
  project: { type: 'string', description: 'Project directory path or identifier (项目路径或标识)' },
  title: { type: 'string', description: 'Concise task / relay title (交接单标题)' },
  goal: {
    type: 'string',
    description:
      'Final converged intent, scope & acceptance criteria — discard superseded early exploration and capture what the user truly wants now (最终收敛的真实意图、全貌背景与验收边界)',
  },
  userPreferences: {
    type: 'array',
    items: { type: 'string' },
    description:
      'User preferences, aesthetic tastes, red lines, and communication habits established in this session so the fresh window matches the user seamlessly (用户偏好、审美、红线与沟通默契)',
  },
  decisions: {
    type: 'array',
    items: DECISION_ITEM_SCHEMA,
    description: 'Confirmed decisions with rationale (已拍板决定)',
  },
  deadEnds: {
    type: 'array',
    items: DEAD_END_ITEM_SCHEMA,
    description:
      'Rejected directions during alignment and failed approaches to avoid repeating (已排除方案与防重踩死路)',
  },
  progressSummary: {
    type: 'string',
    description: 'Completed milestones so far and current working state (本窗口已完成成果与当前进度)',
  },
  nextSteps: {
    type: 'array',
    items: { type: 'string' },
    description: 'Concrete next steps for the fresh window (下一步动作列表)',
  },
  keyFiles: {
    type: 'array',
    items: {
      oneOf: [
        { type: 'string' },
        {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute path to authoritative Markdown/spec/code file' },
            role: { type: 'string', description: 'One-line role e.g. 需求文档 / 核心提醒逻辑 / 四主题面板渲染' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      ],
    },
    description:
      'Up to 12 authoritative docs and key code files touched/relied on in this session with concise role notes so the fresh window locates any module on demand without scanning the whole repo (核心文件职责索引，按需直达).',
  },
  chainId: { type: 'string', description: 'Optional existing Relay Chain ID (延续已有接力链)' },
  parentHandoffId: { type: 'string', description: 'Optional parent handoff ID (上一棒交接单 ID)' },
  sourceTool: { type: 'string', description: 'Host tool name such as antigravity / codex / claude-code' },
  sourceConversationId: { type: 'string', description: 'Current conversation ID if known' },
  contextPercentBefore: {
    type: 'number',
    minimum: 0,
    maximum: 100,
    description: 'Context window usage percent before handoff (交接前上下文占用百分比)',
  },
  modelContextWindow: {
    type: 'number',
    minimum: 1000,
    description: 'Optional model context window size in tokens (默认 200000)',
  },
  skipGitSnapshot: { type: 'boolean', default: false },
  skipSeenItRefs: { type: 'boolean', default: false },
};

export const TOOL_DEFINITIONS = [
  {
    name: 'handoff_save',
    description:
      '保存一张紧凑的工作记忆交接单（自动采集 Git 现场与可选 Seen It 资料引用，自动顶替同接力链上的旧 active 记录，并同步写入 Markdown 镜像）。',
    inputSchema: {
      type: 'object',
      properties: HANDOFF_INPUT_PROPERTIES,
      required: ['project', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_relay',
    description:
      '发起热交接：先保存紧凑交接单（Relay Chain 自动续棒），再尝试通过本地 Antigravity 接口拉起新窗口；若宿主不支持（如 Codex），优雅降级为 manual_claim 并返回可粘贴的接力简报。',
    inputSchema: {
      type: 'object',
      properties: {
        ...HANDOFF_INPUT_PROPERTIES,
        projectId: { type: 'string', description: 'Optional Antigravity project ID for new window' },
        model: { type: 'string', description: 'Optional model override for new window' },
      },
      required: ['project', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_catalog',
    description:
      '获取指定项目的极简活跃接力目录（<100 词）及近期跨项目 48 小时动态脉冲，供新窗口低开销恢复上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project path or identifier' },
        includeCrossProjectPulse: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
      },
      required: ['project'],
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_get',
    description: '按 handoffId 读取单张交接单详情，或按 chainId 读取整条接力链全部棒次。',
    inputSchema: {
      type: 'object',
      properties: {
        handoffId: { type: 'string', description: 'Specific handoff ID (与 chainId 二选一)' },
        chainId: { type: 'string', description: 'Relay Chain ID (与 handoffId 二选一)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_search',
    description:
      '检索历史交接单、防重踩死路与跨项目经验（长词走 FTS5 trigram，1–2 字中文/短词自动走 LIKE 兜底）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (中英文关键词)' },
        project: { type: 'string', description: 'Optional project filter' },
        includeOtherProjects: { type: 'boolean', default: false },
        includeLessons: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_update_status',
    description: '更新指定交接单或整条接力链的状态（active / superseded / completed / archived）。',
    inputSchema: {
      type: 'object',
      properties: {
        handoffId: { type: 'string' },
        chainId: { type: 'string' },
        status: { type: 'string', enum: VALID_STATUSES },
      },
      required: ['status'],
      additionalProperties: false,
    },
  },
  {
    name: 'lesson_save',
    description: '保存一条跨项目或项目级经验教训，避免后续窗口重复踩坑。',
    inputSchema: {
      type: 'object',
      properties: {
        originProject: { type: 'string', description: 'Origin project path or identifier' },
        title: { type: 'string', description: 'Short lesson title' },
        summary: { type: 'string', description: 'Actionable lesson summary' },
        tags: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['global', 'project'], default: 'global' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_pass_on_board',
    description:
      '打开 Pass On 接力链可视化面板（查看接力棒、防重踩死路、节省 Token 统计与跨项目经验）。支持 {} 空参启动。',
    _meta: BOARD_TOOL_META,
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional initial project filter' },
        query: { type: 'string', description: 'Optional initial search query' },
        status: { type: 'string', enum: ['all', ...VALID_STATUSES], default: 'all' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_get_snapshot',
    description: '获取 Pass On 可视化面板完整数据快照（仅面板调用）。',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        query: { type: 'string' },
        status: { type: 'string', enum: ['all', ...VALID_STATUSES], default: 'all' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_set_pref',
    description: '更新 Pass On 面板主题或语言偏好（仅面板调用）。',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        theme: { type: 'string', enum: VALID_THEMES },
        lang: { type: 'string', enum: VALID_LANGS },
        onboardingDismissed: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_delete_handoff',
    description: '删除指定交接单、接力链或经验条目及其镜像文件（仅面板调用）。',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        handoffId: { type: 'string' },
        chainId: { type: 'string' },
        lessonId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_seed_demo',
    description: '幂等写入示例 3 棒接力链与跨项目经验，便于首次体验可视化面板（仅面板调用）。',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_scan_history',
    description: '零 Token 扫描本机 Antigravity 历史对话与交接链并自动去重导入 Pass On。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 0, maximum: 365, default: 14 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 25 },
        includeRecentActive: { type: 'boolean', default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_scan_history',
    description: '从可视化面板触发扫描本机 Antigravity 历史交接单并刷新快照（仅面板调用）。',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 0, maximum: 365, default: 14 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 25 },
        includeRecentActive: { type: 'boolean', default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_spawn_relay',
    description: '从可视化面板一键拉起新窗口继续指定交接单或接力链（仅面板调用）。',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        handoffId: { type: 'string' },
        chainId: { type: 'string' },
        model: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_check_update',
    description: '检查 GitHub (sptang2027/pass-on) 最新发布版本与更新说明（仅面板调用）。',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function toolSuccess(payload, summaryText = null) {
  return {
    content: [{ type: 'text', text: summaryText ?? JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function toolFailure(message) {
  return {
    content: [{ type: 'text', text: String(message) }],
    isError: true,
  };
}

function readAppHtml(options = {}) {
  const htmlPath = options.appHtmlPath || process.env.PASS_ON_APP_HTML || DEFAULT_APP_HTML_PATH;
  const resolved = path.resolve(htmlPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`MCP App HTML resource not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_RESOURCE_BYTES) {
    throw new Error(`Invalid MCP App HTML resource: ${resolved}`);
  }
  return fs.readFileSync(resolved, 'utf8');
}

export function detectEmbeddedUiSupport(initParams) {
  const override = String(process.env.PASS_ON_BOARD_MODE || '').trim().toLowerCase();
  if (override === 'embedded') return true;
  if (override === 'browser') return false;
  if (!initParams || typeof initParams !== 'object') return false;
  const caps = initParams.capabilities;
  if (caps && typeof caps === 'object') {
    if (caps.extensions && typeof caps.extensions === 'object' && caps.extensions['io.modelcontextprotocol/ui']) {
      return true;
    }
    if (caps.experimental && typeof caps.experimental === 'object' && caps.experimental['io.modelcontextprotocol/ui']) {
      return true;
    }
  }
  const clientName = String(initParams.clientInfo?.name || '');
  if (/antigravity/i.test(clientName)) {
    return true;
  }
  return false;
}

function enrichHandoffInput(args = {}) {
  const project = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : 'default';
  const isLocalPath = project.includes('/') || project.includes('\\');
  const gitSnapshot =
    !args.skipGitSnapshot && isLocalPath
      ? captureGitSnapshot(project)
      : { isGitRepo: false, branch: '', dirtyFiles: [], recentCommits: [] };
  const seenItRefs = !args.skipSeenItRefs && isLocalPath ? lookupSeenItRefs(project, 5) : [];

  return {
    ...args,
    project,
    gitSnapshot,
    seenItRefs,
  };
}

function dispatchSyncTool(store, name, args, options = {}) {
  switch (name) {
    case 'handoff_save': {
      const saved = store.saveHandoff(enrichHandoffInput(args));
      return {
        payload: saved,
        summaryText: `已保存交接单「${saved.title}」（第 ${saved.stepIndex} 棒，ID: ${saved.id}，预计节省 ${saved.estimatedTokensSaved} Token）。`,
      };
    }

    case 'handoff_catalog': {
      const catalog = store.getProjectCatalog(args.project, {
        includeCrossProjectPulse: args.includeCrossProjectPulse !== false,
        limit: args.limit,
      });
      const rescue = findLiveRescueSession({
        project: args.project,
        ...(options.brainDir ? { brainDir: options.brainDir } : {}),
        ...(options.codexSessionsDir ? { codexSessionsDir: options.codexSessionsDir } : {}),
        excludeConversationId: (options.env || process.env).ANTIGRAVITY_CONVERSATION_ID || '',
      });
      const latestSavedAt = catalog.activeChains[0]?.updatedAt || '';
      const rescueIsFresher = Boolean(
        rescue.found && (!latestSavedAt || isTimestampNewer(rescue.updatedAt, latestSavedAt))
      );
      const liveRescue = rescueIsFresher ? rescue : null;
      const payload = { ...catalog, liveRescue };
      const parts = [];
      if (catalog.catalogText) parts.push(catalog.catalogText);
      if (liveRescue) {
        parts.push(
          `[Pass On 实时断额兜底现场 · ${liveRescue.sourceTool}]\n` +
            `最近更新时间：${liveRescue.updatedAt}\n` +
            (liveRescue.latestUserMsg ? `上一步指令：${liveRescue.latestUserMsg}\n` : '') +
            (liveRescue.latestAssistantMsg ? `最后停留进展：${liveRescue.latestAssistantMsg}\n` : '') +
            (liveRescue.gitSnapshot?.isGitRepo
              ? `代码现场：分支 ${liveRescue.gitSnapshot.branch}，未提交改动 ${liveRescue.gitSnapshot.dirtyFiles.length} 处`
              : '')
        );
      }
      return {
        payload,
        summaryText: parts.join('\n\n') || '当前项目暂无活跃接力单。',
      };
    }

    case 'handoff_get': {
      if (args.handoffId) {
        const handoff = store.getHandoff(args.handoffId);
        if (!handoff) {
          throw new Error(`Handoff not found: ${args.handoffId}`);
        }
        return { payload: { found: true, handoff }, summaryText: handoff.briefMarkdown };
      }
      if (args.chainId) {
        const chain = store.getRelayChain(args.chainId);
        if (!chain) {
          throw new Error(`Relay chain not found: ${args.chainId}`);
        }
        return {
          payload: { found: true, chain },
          summaryText: `接力链「${chain.title}」共 ${chain.legCount} 棒，当前状态：${chain.status}。`,
        };
      }
      throw new Error('Either handoffId or chainId is required');
    }

    case 'handoff_search': {
      const result = store.search({
        query: args.query,
        project: args.project,
        includeOtherProjects: Boolean(args.includeOtherProjects),
        includeLessons: args.includeLessons !== false,
        limit: args.limit,
      });
      return {
        payload: result,
        summaryText: `检索「${result.query}」（${result.mode}）命中 ${result.handoffs.length} 条交接单、${result.lessons.length} 条经验。`,
      };
    }

    case 'handoff_update_status': {
      const result = store.updateStatus({
        handoffId: args.handoffId,
        chainId: args.chainId,
        status: args.status,
      });
      return {
        payload: result,
        summaryText: `已更新 ${result.updated} 条记录状态为 ${args.status}。`,
      };
    }

    case 'lesson_save': {
      const lesson = store.saveLesson({
        originProject: args.originProject,
        title: args.title,
        summary: args.summary,
        tags: args.tags,
        scope: args.scope,
      });
      return {
        payload: lesson,
        summaryText: `已保存经验「${lesson.title}」（作用域：${lesson.scope}）。`,
      };
    }

    case 'open_pass_on_board':
    case 'board_get_snapshot': {
      const snapshot = store.getBoardSnapshot({
        project: args.project,
        query: args.query,
        status: args.status || 'all',
      });
      return {
        payload: { ...snapshot, version: readInstalledVersion() },
        summaryText:
          name === 'open_pass_on_board'
            ? `Pass On 面板已就绪：共 ${snapshot.stats.totalChains} 条接力链（${snapshot.stats.activeChains} 条活跃），累计节省 ${snapshot.stats.totalTokensSaved} Token。`
            : null,
      };
    }

    case 'board_set_pref': {
      const prefs = store.setPrefs({ theme: args.theme, lang: args.lang });
      let onboardingDismissed = store.hasDismissedOnboarding();
      if (typeof args.onboardingDismissed === 'boolean') {
        onboardingDismissed = store.setOnboardingDismissed(args.onboardingDismissed);
      }
      return { payload: { prefs, onboardingDismissed }, summaryText: JSON.stringify({ prefs, onboardingDismissed }) };
    }

    case 'board_delete_handoff': {
      const res = store.deleteItem({
        handoffId: args.handoffId,
        chainId: args.chainId,
        lessonId: args.lessonId,
      });
      return { payload: res, summaryText: JSON.stringify(res) };
    }

    case 'board_seed_demo': {
      const res = store.seedDemoData();
      return {
        payload: res,
        summaryText: res.seeded ? '已写入示例 3 棒接力链与 2 条经验。' : '示例数据已存在，跳过重复写入。',
      };
    }

    default: {
      const err = new Error(`Unknown tool: ${name}`);
      err.code = 'UNKNOWN_TOOL';
      throw err;
    }
  }
}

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

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

async function checkLatestRelease(fetchImpl = globalThis.fetch) {
  const currentVersion = readInstalledVersion();
  const repoUrl = 'https://github.com/sptang2027/pass-on';
  const apiUrl = 'https://api.github.com/repos/sptang2027/pass-on/releases/latest';
  const rawManifestUrl = `https://raw.githubusercontent.com/sptang2027/pass-on/main/plugin.json?t=${Date.now()}`;
  if (typeof fetchImpl !== 'function') {
    return { status: 'offline', currentVersion, latestVersion: currentVersion, hasUpdate: false, repoUrl, notes: '' };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    let releaseVersion = '';
    let releaseUrl = repoUrl;
    let releaseNotes = '';
    let publishedAt = null;
    let sawNetworkSuccess = false;
    let sawNotFound = false;

    try {
      const resp = await fetchImpl(apiUrl, {
        signal: ac.signal,
        headers: {
          Accept: 'application/vnd.github+json',
          'Cache-Control': 'no-cache',
          'User-Agent': `pass-on/${currentVersion}`,
        },
      });
      if (resp.status === 404) {
        sawNotFound = true;
      } else if (resp.ok) {
        sawNetworkSuccess = true;
        const data = await resp.json();
        const rawTag = String(data?.tag_name || '').trim();
        const tagMatch = rawTag.match(SEMVER_RE);
        if (tagMatch) {
          releaseVersion = tagMatch[1];
          releaseUrl = data.html_url || repoUrl;
          releaseNotes = typeof data.body === 'string' ? data.body.slice(0, 1200) : '';
          publishedAt = data.published_at || null;
        }
      }
    } catch {
      // Fall through to raw main manifest check
    }

    let rawVersion = '';
    try {
      const rawResp = await fetchImpl(rawManifestUrl, {
        signal: ac.signal,
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
          'User-Agent': `pass-on/${currentVersion}`,
        },
      });
      if (rawResp && rawResp.ok) {
        const rawData = await rawResp.json();
        const match = typeof rawData?.version === 'string' && rawData.version.trim().match(SEMVER_RE);
        if (match) {
          rawVersion = match[1];
          sawNetworkSuccess = true;
        }
      }
    } catch {
      // Ignore secondary fallback failure
    }

    let latestVersion = releaseVersion;
    let finalUrl = releaseUrl;
    let finalNotes = releaseNotes;
    if (rawVersion && (!latestVersion || compareSemver(rawVersion, latestVersion) > 0)) {
      latestVersion = rawVersion;
      if (!releaseVersion || compareSemver(rawVersion, releaseVersion) > 0) {
        finalUrl = repoUrl;
        finalNotes = releaseNotes || `GitHub main 分支已更新至 v${rawVersion}，可执行下方命令立即同步。`;
      }
    }

    if (!latestVersion) {
      return {
        status: sawNotFound ? 'no_release' : 'offline',
        currentVersion,
        latestVersion: currentVersion,
        hasUpdate: false,
        repoUrl,
        notes: '',
      };
    }

    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    return {
      status: hasUpdate ? 'update_available' : 'up_to_date',
      currentVersion,
      latestVersion,
      hasUpdate,
      repoUrl: finalUrl,
      notes: finalNotes,
      publishedAt,
    };
  } catch {
    return { status: 'offline', currentVersion, latestVersion: currentVersion, hasUpdate: false, repoUrl, notes: '' };
  } finally {
    clearTimeout(timer);
  }
}

async function runHistoryScanAndImport(store, args = {}, options = {}) {
  const env = options.env || process.env;
  const scanned = await scanAntigravityHistory({
    ...(options.brainDir ? { brainDir: options.brainDir } : {}),
    ...(options.conversationsDir ? { conversationsDir: options.conversationsDir } : {}),
    lsAddress: env.ANTIGRAVITY_LS_ADDRESS || '',
    csrfToken: env.ANTIGRAVITY_CSRF_TOKEN || '',
    days: args.days ?? 14,
    limit: args.limit ?? 25,
    includeRecentActive: Boolean(args.includeRecentActive),
    fetchImpl: options.fetchImpl,
  });
  const importRes = store.importScannedHandoffs(scanned);
  store.markAutoScanned();
  return {
    scannedCount: scanned.length,
    ...importRes,
  };
}

async function maybeAutoScanOnEmpty(store, options = {}) {
  if (!store.shouldAutoScan()) return;
  if (typeof options.autoScanFn === 'function') {
    try {
      await Promise.resolve(options.autoScanFn());
    } catch {
      // Ignore auto-scan errors
    } finally {
      store.markAutoScanned();
    }
    return;
  }
  if (!options.disableAutoScan && (options.enableAutoScan || options.brainDir)) {
    try {
      await runHistoryScanAndImport(store, {}, options);
    } catch {
      store.markAutoScanned();
    }
  }
}

function isCodexSession(sessionState, envObj = process.env) {
  const clientName = String(sessionState?.clientInfo?.name || '');
  if (/antigravity/i.test(clientName)) return false;
  if (/codex/i.test(clientName)) return true;
  return Boolean(
    envObj?.CODEX_THREAD_ID ||
    envObj?.CODEX_SANDBOX ||
    envObj?.CODEX_CI ||
    envObj?.CODEX_MANAGED_BY_NPM
  );
}

function getVisibleTools(options = {}) {
  const sessionState = options.sessionState;
  if (sessionState && sessionState.initialized && !sessionState.supportsEmbeddedUi) {
    return TOOL_DEFINITIONS.filter((tool) => {
      const visibility = tool?._meta?.ui?.visibility;
      return !(Array.isArray(visibility) && visibility.includes('app'));
    });
  }
  return TOOL_DEFINITIONS;
}

export async function handleJsonRpcMessageAsync(store, message, options = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    const id = message && typeof message === 'object' && Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : null;
    return jsonRpcError(id, -32600, 'Invalid Request');
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
  const { id, method, params } = message;

  if (method === 'initialize' && options.sessionState && typeof options.sessionState === 'object') {
    options.sessionState.initialized = true;
    options.sessionState.clientInfo = params?.clientInfo || null;
    options.sessionState.supportsEmbeddedUi = detectEmbeddedUiSupport(params);
  }

  // Notifications carry no id and must not receive a response
  if (!hasId) {
    return null;
  }

  switch (method) {
    case 'initialize':
      return jsonRpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: SERVER_INFO,
      });

    case 'ping':
      return jsonRpcResult(id, {});

    case 'tools/list':
      return jsonRpcResult(id, { tools: getVisibleTools(options) });

    case 'resources/list':
      return jsonRpcResult(id, { resources: RESOURCE_DEFINITIONS });

    case 'resources/read': {
      if (!params || typeof params !== 'object' || typeof params.uri !== 'string') {
        return jsonRpcError(id, -32602, 'Invalid params: resource uri is required');
      }
      if (params.uri !== APP_RESOURCE_URI) {
        return jsonRpcError(id, -32002, `Resource not found: ${params.uri}`);
      }
      try {
        const html = readAppHtml(options);
        return jsonRpcResult(id, {
          contents: [
            {
              uri: APP_RESOURCE_URI,
              mimeType: APP_RESOURCE_MIME_TYPE,
              text: html,
              _meta: {
                ui: { prefersBorder: false },
              },
            },
          ],
        });
      } catch (err) {
        return jsonRpcError(id, -32603, err instanceof Error ? err.message : String(err));
      }
    }

    case 'tools/call': {
      if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
        return jsonRpcError(id, -32602, 'Invalid params: tool name is required');
      }
      const toolName = params.name;
      const toolArgs = params.arguments === undefined ? {} : params.arguments;
      if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        return jsonRpcResult(id, toolFailure('Tool arguments must be an object'));
      }

      if (toolName === 'handoff_relay') {
        try {
          const envObj = options.env || process.env;
          const resolvedSourceConvId =
            (typeof toolArgs.sourceConversationId === 'string' && toolArgs.sourceConversationId.trim()) ||
            (typeof envObj?.ANTIGRAVITY_CONVERSATION_ID === 'string' && envObj.ANTIGRAVITY_CONVERSATION_ID.trim()) ||
            '';
          const inheritedModel =
            !toolArgs.model && resolvedSourceConvId
              ? readConversationModelId({
                  conversationId: resolvedSourceConvId,
                  ...(options.brainDir ? { brainDir: options.brainDir } : {}),
                })
              : '';
          const effectiveModel =
            (typeof toolArgs.model === 'string' && toolArgs.model.trim()) || inheritedModel || undefined;

          const codexCaller = isCodexSession(options.sessionState, envObj);
          let handoff = store.saveHandoff(
            enrichHandoffInput({
              ...toolArgs,
              ...(!toolArgs.sourceTool && codexCaller ? { sourceTool: 'codex' } : {}),
              ...(resolvedSourceConvId && !toolArgs.sourceConversationId
                ? { sourceConversationId: resolvedSourceConvId }
                : {}),
            })
          );
          const relayResult = await spawnAntigravityConversation({
            title: handoff.title,
            promptText: handoff.briefMarkdown,
            projectId: toolArgs.projectId,
            model: effectiveModel,
            fetchImpl: options.fetchImpl,
            env: options.env,
          });
          if (relayResult.spawned && relayResult.targetConversationId) {
            handoff = store.updateTargetConversation(handoff.id, relayResult.targetConversationId) || handoff;
          }
          const payload = {
            handoff,
            relay: {
              ...relayResult,
              ...(effectiveModel ? { model: effectiveModel } : {}),
              inheritedModel: Boolean(!toolArgs.model && inheritedModel),
            },
          };
          const modelHint = effectiveModel
            ? `（主窗口默认沿用原模型与思考强度 \`${effectiveModel}\`；后续派发子 Agent 仍按任务难度独立选型）`
            : '（新窗口请默认传入与当前窗口一致的模型与思考强度；后续派发子 Agent 仍按任务难度独立选型）';
          const summaryText = relayResult.spawned
            ? `热交接成功！已自动打开新窗口（${relayResult.targetConversationId || handoff.title}）并传入第 ${handoff.stepIndex} 棒交接单${modelHint}（预计节省 ${handoff.estimatedTokensSaved} Token）。`
            : codexCaller
              ? `已保存第 ${handoff.stepIndex} 棒交接单（ID: ${handoff.id}，预计节省 ${handoff.estimatedTokensSaved} Token）。请在新的 Codex 会话中直接发送「接手交接单 ${handoff.id}」（新窗口启动时 SessionStart 也会自动提示活跃接力），或直接粘贴下方简报：\n\n${handoff.briefMarkdown}`
              : `已保存第 ${handoff.stepIndex} 棒交接单（ID: ${handoff.id}，预计节省 ${handoff.estimatedTokensSaved} Token）。若当前处于 Antigravity 且终端具备 ANTIGRAVITY_LS_ADDRESS，请立即调用 ConversationService/CreateConversation 在当前项目自动拉起同名新窗口${modelHint}并将下方简报作为首条消息传入；若在 Codex / Claude Code 中，请在新窗口发送「接手交接单 ${handoff.id}」或粘贴下方简报：\n\n${handoff.briefMarkdown}`;
          return jsonRpcResult(id, toolSuccess(payload, summaryText));
        } catch (err) {
          return jsonRpcResult(id, toolFailure(err instanceof Error ? err.message : String(err)));
        }
      }

      if (toolName === 'handoff_scan_history' || toolName === 'board_scan_history') {
        try {
          const scanResult = await runHistoryScanAndImport(store, toolArgs, options);
          const snapshot = store.getBoardSnapshot({});
          const payload = {
            scannedCount: scanResult.scannedCount,
            imported: scanResult.imported,
            updated: scanResult.updated,
            skipped: scanResult.skipped,
            totalProcessed: scanResult.totalProcessed,
            snapshot,
          };
          const summaryText = `历史扫描完成：扫描 ${scanResult.scannedCount} 条，新增 ${scanResult.imported} 条，更新 ${scanResult.updated} 条，跳过重复 ${scanResult.skipped} 条。`;
          return jsonRpcResult(id, toolSuccess(payload, summaryText));
        } catch (err) {
          return jsonRpcResult(id, toolFailure(err instanceof Error ? err.message : String(err)));
        }
      }

      if (toolName === 'board_check_update') {
        try {
          const checker =
            typeof options.checkUpdateFn === 'function'
              ? options.checkUpdateFn
              : () => checkLatestRelease(options.fetchImpl);
          const info = await Promise.resolve(checker());
          return jsonRpcResult(id, toolSuccess(info, JSON.stringify(info)));
        } catch {
          const curVer = readInstalledVersion();
          const fallback = {
            status: 'offline',
            currentVersion: curVer,
            latestVersion: curVer,
            hasUpdate: false,
            repoUrl: 'https://github.com/sptang2027/pass-on',
            notes: '',
          };
          return jsonRpcResult(id, toolSuccess(fallback, JSON.stringify(fallback)));
        }
      }

      if (toolName === 'board_spawn_relay') {
        try {
          let handoff = null;
          if (toolArgs.handoffId) {
            handoff = store.getHandoff(toolArgs.handoffId);
          } else if (toolArgs.chainId) {
            const chain = store.getRelayChain(toolArgs.chainId);
            handoff = chain?.legs?.[chain.legs.length - 1] || null;
          }
          if (!handoff) {
            return jsonRpcResult(id, toolFailure('未找到对应的交接单或接力链。'));
          }
          let syncedLatest = false;
          if (handoff.sourceConversationId) {
            const tail = readLatestConversationTail(handoff.sourceConversationId, {
              ...(options.brainDir ? { brainDir: options.brainDir } : {}),
            });
            const tailIsNewer = Boolean(
              tail.found && (!handoff.updatedAt || isTimestampNewer(tail.updatedAt, handoff.updatedAt))
            );
            if (tailIsNewer) {
              const refreshed = store.refreshHandoffProgress(handoff.id, {
                progressSummary: tail.progressSummary,
                updatedAt: tail.updatedAt,
                contextPercentBefore: tail.contextPercentBefore,
              });
              if (refreshed) {
                handoff = refreshed;
                syncedLatest = true;
              }
            }
          }
          const inheritedModel =
            !toolArgs.model && handoff.sourceConversationId
              ? readConversationModelId({
                  conversationId: handoff.sourceConversationId,
                  ...(options.brainDir ? { brainDir: options.brainDir } : {}),
                })
              : '';
          const effectiveModel =
            (typeof toolArgs.model === 'string' && toolArgs.model.trim()) || inheritedModel || undefined;
          const relayResult = await spawnAntigravityConversation({
            title: handoff.title,
            promptText: handoff.briefMarkdown,
            model: effectiveModel,
            fetchImpl: options.fetchImpl,
            env: options.env,
          });
          if (relayResult.spawned && relayResult.targetConversationId) {
            handoff = store.updateTargetConversation(handoff.id, relayResult.targetConversationId) || handoff;
          }
          const payload = {
            spawned: relayResult.spawned,
            relayMode: relayResult.relayMode,
            syncedLatest,
            handoffId: handoff.id,
            title: handoff.title,
            targetConversationId: relayResult.targetConversationId || '',
            ...(effectiveModel ? { model: effectiveModel } : {}),
            briefMarkdown: handoff.briefMarkdown,
            message: relayResult.spawned
              ? `已同步最新进度并拉起新窗口继续「${handoff.title}」`
              : syncedLatest
                ? '已自动同步该对话最新一轮进度并更新交接单。'
                : '已准备好最新交接单。',
          };
          return jsonRpcResult(id, toolSuccess(payload, payload.message));
        } catch (err) {
          return jsonRpcResult(id, toolFailure(err instanceof Error ? err.message : String(err)));
        }
      }

      if (toolName === 'open_pass_on_board' || toolName === 'board_get_snapshot') {
        await maybeAutoScanOnEmpty(store, options);
      }

      if (
        toolName === 'open_pass_on_board' &&
        !options.disableLocalBoard &&
        options.localBoard &&
        !(options.sessionState && options.sessionState.supportsEmbeddedUi)
      ) {
        try {
          const boardInfo = await options.localBoard.openBoard(toolArgs);
          const snapshot = store.getBoardSnapshot({
            project: toolArgs.project,
            query: toolArgs.query,
            status: toolArgs.status || 'all',
          });
          const safePayload = {
            openedInBrowser: boardInfo.openedInBrowser,
            reusedTab: Boolean(boardInfo.reusedTab),
            boardOrigin: boardInfo.safeOrigin,
            stats: snapshot.stats,
          };
          const summaryText = boardInfo.reusedTab
            ? `已在现有浏览器标签页复用 Pass On 面板（无需新开标签，共 ${snapshot.stats.totalChains} 条接力链）。`
            : boardInfo.openedInBrowser
              ? `已在本地浏览器打开 Pass On 面板（共 ${snapshot.stats.totalChains} 条接力链）。`
              : boardInfo.safeOrigin
                ? `Pass On 本地服务已运行于 ${boardInfo.safeOrigin}（共 ${snapshot.stats.totalChains} 条接力链），但未能自动唤起浏览器；请直接切换回已打开的标签页，无需重复启动第二个服务。`
                : `Pass On 本地服务已就绪，但未能自动打开浏览器，可运行 \`node src/cli.mjs --board\` 查看。`;
          return jsonRpcResult(id, toolSuccess(safePayload, summaryText));
        } catch (err) {
          return jsonRpcResult(id, toolFailure(err instanceof Error ? err.message : String(err)));
        }
      }

      try {
        const { payload, summaryText } = dispatchSyncTool(store, toolName, toolArgs, options);
        return jsonRpcResult(id, toolSuccess(payload, summaryText));
      } catch (err) {
        if (err && err.code === 'UNKNOWN_TOOL') {
          return jsonRpcError(id, -32602, err.message);
        }
        return jsonRpcResult(id, toolFailure(err instanceof Error ? err.message : String(err)));
      }
    }

    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

export function startStdioMcpServer({
  store,
  input = process.stdin,
  output = process.stdout,
  onClose,
  appHtmlPath,
  enableLocalBoard = false,
  enableAutoScan = true,
  brainDir,
  conversationsDir,
  openBrowserFn,
  autoOpenBoard = true,
  fetchImpl,
  env,
}) {
  const sessionState = {
    initialized: false,
    clientInfo: null,
    supportsEmbeddedUi: false,
  };
  const baseRpcOptions = {
    ...(appHtmlPath ? { appHtmlPath } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(env ? { env } : {}),
    ...(brainDir ? { brainDir } : {}),
    ...(conversationsDir ? { conversationsDir } : {}),
    enableAutoScan,
    sessionState,
  };
  const localBoard = enableLocalBoard
    ? createLocalBoardServer({
        store,
        handleRpcAsync: handleJsonRpcMessageAsync,
        rpcOptions: baseRpcOptions,
        appHtmlPath,
        ...(typeof openBrowserFn === 'function' ? { openBrowserFn } : {}),
        autoOpen: autoOpenBoard,
      })
    : null;
  const options = {
    ...baseRpcOptions,
    ...(localBoard ? { localBoard } : {}),
  };

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  const writeResponse = (resp) => {
    if (!resp) return;
    output.write(`${JSON.stringify(resp)}\n`);
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(jsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    if (Array.isArray(parsed)) {
      Promise.all(parsed.map((item) => handleJsonRpcMessageAsync(store, item, options)))
        .then((responses) => {
          const nonNull = responses.filter(Boolean);
          if (nonNull.length > 0) {
            output.write(`${JSON.stringify(nonNull)}\n`);
          }
        })
        .catch((err) => {
          writeResponse(jsonRpcError(null, -32603, err instanceof Error ? err.message : String(err)));
        });
      return;
    }

    handleJsonRpcMessageAsync(store, parsed, options)
      .then((resp) => writeResponse(resp))
      .catch((err) => {
        const errId =
          parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'id')
            ? parsed.id
            : null;
        writeResponse(jsonRpcError(errId, -32603, err instanceof Error ? err.message : String(err)));
      });
  });

  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    try {
      rl.close();
    } catch {
      // Ignore
    }
    try {
      if (localBoard) localBoard.close();
    } catch {
      // Ignore
    }
    try {
      store.close();
    } catch {
      // Ignore
    }
    if (typeof onClose === 'function') onClose();
  };

  rl.on('close', shutdown);
  return { close: shutdown };
}
