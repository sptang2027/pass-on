#!/usr/bin/env node
import {
  detectAgyPlusInstalled,
  formatHeavyReminderMessage,
  readConversationHeaviness,
} from '../src/heaviness.mjs';
import { readCodexSessionHeaviness } from '../src/live-rescue.mjs';
import { createPassOnStore } from '../src/store.mjs';

const RESUME_TRIGGER_RE =
  /(?:接着刚才|继续昨天|接手交接单|上个窗口|之前踩过的坑|继续上次|接着上次|续上刚才|\bresume\s+handoff\b|\bcontinue\s+previous\b)/i;

const HANDOFF_ACTION_RE =
  /(?:换个?新窗|开个?新窗|新开一个?窗|新开窗口|换个?窗口|换窗口继续|换个?新对话|开个?新对话|重开一个?对话|重开一个?窗口|重开窗口|另开一个?窗口|另开新窗|另起一个?窗口|窗口太长|上下文太长|对话太长|太卡了.{0,8}新窗|太重了.{0,8}新窗|打包.{0,8}进度|整理.{0,8}交接|把进度.{0,8}(?:新窗|带走|打包)|帮我.{0,8}交接|热交接|交接一下|交接吧|接力开新窗|接力继续|换新窗|开新窗继续|续到新窗|\bstart\s+a\s+fresh\s+(?:window|chat)\b|\bswitch\s+to\s+a\s+new\s+(?:chat|window)\b|\bnew\s+(?:chat|window)\s+and\s+continue\b|\bcontext\s+is\s+too\s+long\b|\bpass\s+on\s+this\b|\bhandoff\s+this\b|\bhand\s+off\s+to\s+a\s+new\b)/i;

const CONFIRM_AFTER_REMINDER_RE =
  /^\s*(?:好|好的|好啊|行|行吧|可以|嗯|嗯嗯|同意|换吧|换新窗|换个新窗|开吧|开新窗|交接吧|那就换|那就交接|来吧|执行吧|ok|okay|yes|yep|sure|go\s+ahead|do\s+it)[\s!！。,.，～~]*$/i;

const META_DISCUSSION_RE =
  /(?:关于交接|什么是交接|交接怎么|交接功能|热交接.*不会说|触发方式|触发条件|什么叫.*交接|交接.*是什么意思|批注：.*(?:触发|提醒|不会说|开新窗|按钮|交接)|如果当任务量.*提醒|增加它触发|开新窗接着干|开心窗接着干|复制交接单|删除整链|删除整列|移除记录|有啥区别|什么区别)/i;

function stripQuotedSpans(text) {
  return String(text || '')
    .replace(/「[^」]*」/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/"[^"]*"/g, ' ')
    .replace(/`[^`]*`/g, ' ');
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function isCodexUserPromptSubmit(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.hook_event_name === 'UserPromptSubmit') return true;
  return (
    typeof payload.prompt === 'string' &&
    payload.invocationNum === undefined &&
    payload.lastUserInput === undefined
  );
}

function formatHookOutput(message, isCodex) {
  if (isCodex) {
    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: message,
      },
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}

function resolveConversationId(payload, codexMode = false) {
  if (codexMode) {
    return (
      (typeof payload?.session_id === 'string' && payload.session_id.trim()) ||
      (typeof payload?.sessionId === 'string' && payload.sessionId.trim()) ||
      (typeof payload?.cwd === 'string' && payload.cwd.trim() ? `codex:${payload.cwd.trim()}` : '')
    );
  }
  return (
    (typeof payload?.conversationId === 'string' && payload.conversationId.trim()) ||
    (typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string' && process.env.ANTIGRAVITY_CONVERSATION_ID.trim()) ||
    ''
  );
}

function getExplicitCodexSessionId(payload) {
  return (
    (typeof payload?.session_id === 'string' && payload.session_id.trim()) ||
    (typeof payload?.sessionId === 'string' && payload.sessionId.trim()) ||
    ''
  );
}

function checkReminderConfirmation(payload, text, codexMode = false) {
  if (!CONFIRM_AFTER_REMINDER_RE.test(text)) return false;
  if (codexMode && !getExplicitCodexSessionId(payload)) {
    return false;
  }
  const conversationId = resolveConversationId(payload, codexMode);
  if (!conversationId) return false;
  try {
    const store = createPassOnStore();
    try {
      if (store.hasRecentHeavyReminder(conversationId)) {
        store.consumeHeavyReminder(conversationId);
        return true;
      }
      return false;
    } finally {
      store.close();
    }
  } catch {
    return false;
  }
}

function checkHeavyConversation(payload, codexMode = false) {
  const conversationId = resolveConversationId(payload, codexMode);
  if (!conversationId) return null;

  try {
    const heaviness = codexMode
      ? readCodexSessionHeaviness({
          sessionId: typeof payload?.session_id === 'string' ? payload.session_id : typeof payload?.sessionId === 'string' ? payload.sessionId : '',
          cwd: typeof payload?.cwd === 'string' ? payload.cwd : '',
          ...(process.env.PASS_ON_CODEX_SESSIONS_DIR ? { codexSessionsDir: process.env.PASS_ON_CODEX_SESSIONS_DIR } : {}),
        })
      : readConversationHeaviness({
          conversationId,
          hasAgyPlus: detectAgyPlusInstalled(),
          ...(process.env.PASS_ON_CONVERSATIONS_DIR ? { conversationsDir: process.env.PASS_ON_CONVERSATIONS_DIR } : {}),
          ...(process.env.PASS_ON_BRAIN_DIR ? { brainDir: process.env.PASS_ON_BRAIN_DIR } : {}),
        });
    if (!heaviness.heavy) return null;

    const store = createPassOnStore();
    try {
      const shouldRemind = store.shouldEmitHeavyReminder(conversationId, {
        compactionCount: heaviness.compactionCount,
        usagePct: heaviness.usagePct,
      });
      if (!shouldRemind) return null;
      return formatHeavyReminderMessage({
        tier: heaviness.tier,
        compactionCount: heaviness.compactionCount,
        usagePct: heaviness.usagePct,
        codexMode,
        codexCanAutoConfirm: !codexMode || Boolean(getExplicitCodexSessionId(payload)),
      });
    } finally {
      store.close();
    }
  } catch {
    return null;
  }
}

function main(rawInput) {
  let payload;
  try {
    payload = JSON.parse(rawInput || '{}');
  } catch {
    return {};
  }

  const codexMode = isCodexUserPromptSubmit(payload);

  // For Antigravity PreInvocation, strictly gate to the first model call of a user turn
  if (!codexMode && Number(payload.invocationNum) !== 0) {
    return {};
  }

  const text = codexMode
    ? (typeof payload.prompt === 'string' ? payload.prompt : '')
    : (typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '');

  if (!text.trim()) {
    return {};
  }

  // Incoming Pass On handoff brief seeded into a fresh window must never re-trigger handoff/resume hooks
  if (/^\s*#\s*Pass On\s+交接单/m.test(text)) {
    return {};
  }

  if (checkReminderConfirmation(payload, text, codexMode)) {
    return formatHookOutput(
      '[Pass On] 用户已确认刚才的「Pass On 提醒你」换窗建议：请立即调用 handoff_relay 整理目标、已拍板决定、防重踩死路、当前进度与下一步，并交接至全新干净窗口继续执行。',
      codexMode
    );
  }

  const cleanedText = stripQuotedSpans(text);
  const wantsResume = RESUME_TRIGGER_RE.test(cleanedText);
  const isMetaDiscussion = META_DISCUSSION_RE.test(cleanedText) || META_DISCUSSION_RE.test(text);
  const wantsHandoff = !wantsResume && !isMetaDiscussion && HANDOFF_ACTION_RE.test(cleanedText);

  if (wantsResume) {
    return formatHookOutput(
      '[Pass On] 检测到接力/回溯意图：请先调用 handoff_catalog / handoff_get 读取活跃交接单，或调用 handoff_search 检索历史踩坑后再继续。',
      codexMode
    );
  }

  if (wantsHandoff) {
    return formatHookOutput(
      '[Pass On] 检测到换窗交接意图：请调用 handoff_relay 整理目标、已拍板决定、防重踩死路、当前进度与下一步并交接至新窗口（如只需存档用 handoff_save）。',
      codexMode
    );
  }

  const heavyMessage = checkHeavyConversation(payload, codexMode);
  if (heavyMessage) {
    return formatHookOutput(heavyMessage, codexMode);
  }

  return {};
}

readStdin()
  .then((raw) => {
    const out = main(raw);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  })
  .catch(() => {
    process.stdout.write('{}\n');
  });
