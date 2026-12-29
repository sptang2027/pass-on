const DEFAULT_MODEL_CONTEXT_WINDOW = 200000;
const DEFAULT_TOKENS_SAVED = 24000;

function truncate(text, maxLen) {
  const clean = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Estimate how many tokens are saved by relaying work into a fresh context window.
 */
export function estimateTokensSaved({
  contextPercentBefore,
  modelContextWindow = DEFAULT_MODEL_CONTEXT_WINDOW,
  briefChars = 0,
} = {}) {
  if (contextPercentBefore === 0) return 0;
  if (typeof contextPercentBefore === 'number' && Number.isFinite(contextPercentBefore) && contextPercentBefore > 0) {
    const windowSize =
      typeof modelContextWindow === 'number' && Number.isFinite(modelContextWindow) && modelContextWindow > 0
        ? modelContextWindow
        : DEFAULT_MODEL_CONTEXT_WINDOW;
    const safeBriefChars =
      typeof briefChars === 'number' && Number.isFinite(briefChars) && briefChars > 0 ? briefChars : 0;
    const clampedPct = Math.min(100, contextPercentBefore);
    return Math.max(0, Math.round((clampedPct / 100) * windowSize - safeBriefChars * 0.6));
  }
  return DEFAULT_TOKENS_SAVED;
}

function normalizeDecision(item) {
  if (typeof item === 'string') {
    const d = truncate(item, 220);
    return d ? `- ${d}` : '';
  }
  if (!item || typeof item !== 'object') return '';
  const decision = truncate(item.decision || item.title || item.summary || '', 160);
  const rationale = truncate(item.rationale || item.reason || '', 220);
  if (!decision) return '';
  return rationale ? `- ${decision}（${rationale}）` : `- ${decision}`;
}

function normalizeDeadEnd(item) {
  if (typeof item === 'string') {
    const d = truncate(item, 220);
    return d ? `- ❌ ${d}` : '';
  }
  if (!item || typeof item !== 'object') return '';
  const attempt = truncate(item.attempt || item.what || item.action || '', 120);
  const reason = truncate(item.reason || item.why || '', 150);
  if (!attempt && !reason) return '';
  if (attempt && reason) return `- ❌ ${attempt} → ${reason}`;
  return `- ❌ ${attempt || reason}`;
}

function normalizePreference(item) {
  if (typeof item === 'string') {
    const p = truncate(item, 140);
    return p ? `- ${p}` : '';
  }
  if (!item || typeof item !== 'object') return '';
  const p = truncate(item.preference || item.rule || item.summary || item.text || '', 140);
  return p ? `- ${p}` : '';
}

function normalizeKeyFile(item) {
  if (typeof item === 'string') {
    const p = item.trim();
    return p ? `- \`${p}\`` : '';
  }
  if (!item || typeof item !== 'object') return '';
  const p = String(item.path || item.filePath || '').trim();
  if (!p) return '';
  const note = truncate(item.note || item.role || '', 96);
  return note ? `- \`${p}\`（${note}）` : `- \`${p}\``;
}

function normalizeSeenItRef(ref) {
  if (!ref || typeof ref !== 'object') return '';
  const title = truncate(ref.title || ref.sourceId || ref.url || '', 80);
  const url = truncate(ref.url || '', 120);
  if (!title && !url) return '';
  if (url) return `- ${title}（${url}）`;
  return `- ${title}`;
}

/**
 * Build a deterministic, convergence-first lossless Markdown handoff brief
 * targeting ~1200-1800 chars (<0.5% context) without chopping key decisions.
 */
export function buildHandoffBrief(record = {}) {
  const title = truncate(record.title || '未命名交接', 72);
  const stepIndex = Math.max(1, Math.floor(Number(record.stepIndex) || 1));
  const projectLabel = truncate(record.projectLabel || record.projectKey || 'default', 40);
  const git = record.gitSnapshot && typeof record.gitSnapshot === 'object' ? record.gitSnapshot : {};
  const branchText = git.isGitRepo && git.branch ? ` | 分支：${truncate(git.branch, 40)}` : '';
  const dirtyCount = Array.isArray(git.dirtyFiles) ? git.dirtyFiles.length : 0;

  const isHistoryScan = record.sourceTool === 'antigravity-history';
  const progress = truncate(record.progressSummary || '已完成上一阶段准备。', 420);
  const gitLine = git.isGitRepo
    ? `代码现场：分支 \`${truncate(git.branch || 'HEAD', 40)}\`，未提交改动 ${dirtyCount} 个文件。`
    : '代码现场：非 Git 目录或未采集。';

  const lines = [
    `# Pass On 交接单 · ${title}`,
    `第 ${stepIndex} 棒接力 | 项目：${projectLabel}${branchText}`,
  ];

  if (isHistoryScan) {
    lines.push(
      '',
      '## 当前最新进度与代码现场',
      progress,
      gitLine,
      '',
      '## 原始开篇背景（历史自动抓取，仅作起点参考）',
      truncate(record.goal || '无开篇背景记录。', 240)
    );
  } else {
    lines.push(
      '',
      '## 最终收敛的真实意图与背景',
      truncate(record.goal || '延续上一窗口已确认的当前目标。', 420)
    );
  }

  const userPreferences = (Array.isArray(record.userPreferences) ? record.userPreferences : [])
    .slice(0, 6)
    .map(normalizePreference)
    .filter(Boolean);
  if (userPreferences.length > 0) {
    lines.push('', '## 用户偏好与沟通默契', ...userPreferences);
  }

  const decisions = (Array.isArray(record.decisions) ? record.decisions : [])
    .slice(0, 8)
    .map(normalizeDecision)
    .filter(Boolean);
  if (!isHistoryScan || decisions.length > 0) {
    lines.push('', '## 已拍板决定');
    if (decisions.length > 0) {
      lines.push(...decisions);
    } else {
      lines.push('- （暂无新增拍板决定）');
    }
  }

  const deadEnds = (Array.isArray(record.deadEnds) ? record.deadEnds : [])
    .slice(0, 8)
    .map(normalizeDeadEnd)
    .filter(Boolean);
  if (!isHistoryScan || deadEnds.length > 0) {
    lines.push('', '## 已排除方案与防重踩死路');
    if (deadEnds.length > 0) {
      lines.push(...deadEnds);
    } else {
      lines.push('- （暂无记录）');
    }
  }

  if (!isHistoryScan) {
    lines.push('', '## 当前进度与代码现场', progress, gitLine);
  }

  const keyFiles = (Array.isArray(record.keyFiles) ? record.keyFiles : [])
    .slice(0, 12)
    .map(normalizeKeyFile)
    .filter(Boolean);
  if (keyFiles.length > 0) {
    lines.push('', '## 核心文件职责索引（按需直达，不提前全读）', ...keyFiles);
  }

  const refs = (Array.isArray(record.seenItRefs) ? record.seenItRefs : [])
    .slice(0, 5)
    .map(normalizeSeenItRef)
    .filter(Boolean);
  if (refs.length > 0) {
    lines.push('', '## 关联资料（Seen It）', ...refs);
  }

  const nextSteps = (Array.isArray(record.nextSteps) ? record.nextSteps : [])
    .slice(0, 8)
    .map((step) => truncate(step, 180))
    .filter(Boolean);
  lines.push('', '## 下一步动作');
  if (nextSteps.length > 0) {
    nextSteps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
  } else {
    lines.push('1. 确认当前工作区状态并推进下一步。');
  }

  lines.push(
    '',
    keyFiles.length > 0
      ? '> 无损接力提示：请先用 1 句话确认已接手本交接单；上方「核心文件职责索引」仅作按需定位地图，切勿开局盲目全读，遇到需要修改或核对细节的模块再直接读取对应原件，无需重读旧对话转录。'
      : '> 接力提示：请先用 1 句话简短确认已接手本交接单，随后直接从「下一步动作」继续执行，无需重读旧对话转录。'
  );

  return lines.join('\n');
}
