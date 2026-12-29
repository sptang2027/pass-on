#!/usr/bin/env node
import { createPassOnStore } from '../src/store.mjs';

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

function isCodexSessionStart(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.hook_event_name === 'SessionStart') return true;
  return typeof payload.cwd === 'string' && !Array.isArray(payload.workspacePaths) && !Array.isArray(payload.workspace_roots);
}

function formatHookOutput(message, isCodex) {
  if (isCodex) {
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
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

function main(rawInput) {
  let payload;
  try {
    payload = JSON.parse(rawInput || '{}');
  } catch {
    return {};
  }

  const workspaceList = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths
    : Array.isArray(payload.workspace_roots)
      ? payload.workspace_roots
      : [];
  const cwdPath = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : '';
  const project = workspaceList[0] || cwdPath || 'default';
  const codexMode = isCodexSessionStart(payload);

  const store = createPassOnStore();
  try {
    const catalog = store.getProjectCatalog(project, { includeCrossProjectPulse: true, limit: 3 });
    if (!catalog.catalogText) {
      return {};
    }
    return formatHookOutput(catalog.catalogText, codexMode);
  } finally {
    store.close();
  }
}

readStdin()
  .then((raw) => {
    const out = main(raw);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  })
  .catch(() => {
    process.stdout.write('{}\n');
  });
