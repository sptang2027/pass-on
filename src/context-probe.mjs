const CREATE_CONVERSATION_PATH = '/product.v1.ConversationService/CreateConversation';
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Attempt to spawn a fresh Antigravity conversation window via the local LS HTTP API.
 * Falls back gracefully to manual_claim mode on Codex / Claude Code / missing credentials.
 */
export async function spawnAntigravityConversation({
  title,
  promptText,
  projectId,
  model,
  fetchImpl = globalThis.fetch,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  const csrf = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';

  if (!addr || !csrf) {
    return {
      spawned: false,
      relayMode: 'manual_claim',
      reason: 'antigravity_ls_unavailable',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      spawned: false,
      relayMode: 'manual_claim',
      reason: 'fetch_unavailable',
    };
  }

  const baseUrl = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr.replace(/\/+$/, '')}`;
  const url = `${baseUrl}${CREATE_CONVERSATION_PATH}`;

  const body = {
    title: typeof title === 'string' && title.trim() ? title.trim() : 'Pass On Relay',
    prompt: [{ text: String(promptText ?? '') }],
    ...(projectId ? { projectId } : {}),
    ...(model ? { model } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res || !res.ok) {
      const status = res && typeof res.status === 'number' ? res.status : 'unknown';
      return {
        spawned: false,
        relayMode: 'manual_claim',
        reason: `http_${status}`,
      };
    }

    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }

    const targetConversationId = String(
      data?.conversationId || data?.conversation_id || data?.id || data?.conversation?.id || ''
    );

    return {
      spawned: true,
      relayMode: 'auto_window',
      targetConversationId,
      title: body.title,
    };
  } catch (err) {
    const msg =
      err && err.name === 'AbortError'
        ? 'timeout'
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      spawned: false,
      relayMode: 'manual_claim',
      reason: msg || 'request_failed',
    };
  } finally {
    clearTimeout(timer);
  }
}
