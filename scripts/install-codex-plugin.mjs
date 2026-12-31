#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const MARKETPLACE_NAME = 'pass-on';
const PLUGIN_NAME = 'pass-on';
const PLUGIN_SPEC = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
const HOOK_STATUS_TAG = 'Pass On working memory pre-check';
const SESSION_START_STATUS_TAG = 'Pass On session start';

const args = process.argv.slice(2);
const uninstallMode = args.includes('--uninstall');
const skipCli = args.includes('--skip-codex-cli');
const codexHomeArg = args.find((a) => a.startsWith('--codex-home='));
const CODEX_HOME = codexHomeArg
  ? path.resolve(codexHomeArg.slice('--codex-home='.length))
  : path.join(os.homedir(), '.codex');
const HOOKS_JSON_PATH = path.join(CODEX_HOME, 'hooks.json');

function validateAssets() {
  const required = [
    '.codex-plugin/plugin.json',
    '.agents/plugins/marketplace.json',
    '.mcp.json',
    'skills/pass-on/SKILL.md',
    'hooks/pre-invocation.mjs',
    'src/cli.mjs',
    'ui/app.html',
    'assets/logo.svg',
  ];
  for (const rel of required) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required Codex plugin asset: ${abs}`);
    }
  }
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.codex-plugin', 'plugin.json'), 'utf8'));
}

export function compareSemver(a, b) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
    if (!match) return null;
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ? match[4].split('.') : null,
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa && !pb) return String(a || '').localeCompare(String(b || ''));
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function resolveInstalledHookScriptPath(preferredVersion = '', codexHome = CODEX_HOME) {
  const cacheBase = path.join(codexHome, 'plugins', 'cache', MARKETPLACE_NAME, PLUGIN_NAME);
  if (fs.existsSync(cacheBase)) {
    const entries = fs
      .readdirSync(cacheBase, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({
        version: d.name,
        hookPath: path.join(cacheBase, d.name, 'hooks', 'pre-invocation.mjs'),
        sessionStartPath: path.join(cacheBase, d.name, 'hooks', 'session-start.mjs'),
      }))
      .filter((e) => fs.existsSync(e.hookPath) && fs.existsSync(e.sessionStartPath));
    if (entries.length > 0) {
      if (preferredVersion) {
        const exact = entries.find((e) => e.version === preferredVersion);
        if (exact) return exact.hookPath;
      }
      entries.sort((a, b) => compareSemver(a.version, b.version));
      return entries[entries.length - 1].hookPath;
    }
  }
  return path.join(REPO_ROOT, 'hooks', 'pre-invocation.mjs');
}

function stripOwnHooks(entries, statusTag) {
  let removedCount = 0;
  const preserved = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) {
      preserved.push(entry);
      continue;
    }
    const kept = entry.hooks.filter((h) => {
      if (h && typeof h === 'object' && h.statusMessage === statusTag) {
        removedCount += 1;
        return false;
      }
      return true;
    });
    if (kept.length > 0) preserved.push({ ...entry, hooks: kept });
  }
  return { preserved, removedCount };
}

function readHooksJsonSafe(hooksPath) {
  if (!fs.existsSync(hooksPath)) return { hooks: {} };
  const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid hooks.json structure at ${hooksPath}`);
  }
  if (!parsed.hooks || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks)) {
    parsed.hooks = {};
  }
  return parsed;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function mergeCodexHook(
  hooksPath,
  hookScriptPath,
  nodeBin = process.execPath,
  sessionStartScriptPath = path.join(path.dirname(hookScriptPath), 'session-start.mjs')
) {
  const data = readHooksJsonSafe(hooksPath);
  const resolvedNode = typeof nodeBin === 'string' && nodeBin.trim() ? nodeBin.trim() : 'node';

  const existingPrompt = Array.isArray(data.hooks.UserPromptSubmit) ? data.hooks.UserPromptSubmit : [];
  const { preserved: preservedPrompt } = stripOwnHooks(existingPrompt, HOOK_STATUS_TAG);
  const promptEntry = {
    hooks: [
      {
        type: 'command',
        command: `${JSON.stringify(resolvedNode)} ${JSON.stringify(hookScriptPath)}`,
        timeout: 5,
        statusMessage: HOOK_STATUS_TAG,
      },
    ],
  };
  data.hooks.UserPromptSubmit = [...preservedPrompt, promptEntry];

  const existingStart = Array.isArray(data.hooks.SessionStart) ? data.hooks.SessionStart : [];
  const { preserved: preservedStart } = stripOwnHooks(existingStart, SESSION_START_STATUS_TAG);
  const startScript =
    typeof sessionStartScriptPath === 'string' && sessionStartScriptPath.trim()
      ? sessionStartScriptPath.trim()
      : path.join(path.dirname(hookScriptPath), 'session-start.mjs');
  const startEntry = {
    hooks: [
      {
        type: 'command',
        command: `${JSON.stringify(resolvedNode)} ${JSON.stringify(startScript)}`,
        timeout: 5,
        statusMessage: SESSION_START_STATUS_TAG,
      },
    ],
  };
  data.hooks.SessionStart = [...preservedStart, startEntry];

  writeJsonAtomic(hooksPath, data);
  return {
    hooksPath,
    hookScriptPath,
    sessionStartScriptPath: startScript,
    nodeBin: resolvedNode,
    preservedCount: preservedPrompt.length,
    totalUserPromptSubmitHooks: data.hooks.UserPromptSubmit.length,
    totalSessionStartHooks: data.hooks.SessionStart.length,
  };
}

export function removeCodexHook(hooksPath) {
  if (!fs.existsSync(hooksPath)) return { hooksPath, removed: false };
  const data = readHooksJsonSafe(hooksPath);
  const existingPrompt = Array.isArray(data.hooks.UserPromptSubmit) ? data.hooks.UserPromptSubmit : [];
  const { preserved: preservedPrompt, removedCount: removedPrompt } = stripOwnHooks(existingPrompt, HOOK_STATUS_TAG);
  const existingStart = Array.isArray(data.hooks.SessionStart) ? data.hooks.SessionStart : [];
  const { preserved: preservedStart, removedCount: removedStart } = stripOwnHooks(existingStart, SESSION_START_STATUS_TAG);

  const totalRemoved = removedPrompt + removedStart;
  if (totalRemoved > 0) {
    if (preservedPrompt.length > 0) {
      data.hooks.UserPromptSubmit = preservedPrompt;
    } else {
      delete data.hooks.UserPromptSubmit;
    }
    if (preservedStart.length > 0) {
      data.hooks.SessionStart = preservedStart;
    } else {
      delete data.hooks.SessionStart;
    }
    writeJsonAtomic(hooksPath, data);
  }
  return {
    hooksPath,
    removed: totalRemoved > 0,
    removedUserPromptSubmitHooks: removedPrompt,
    removedSessionStartHooks: removedStart,
    remainingUserPromptSubmitHooks: preservedPrompt.length,
    remainingSessionStartHooks: preservedStart.length,
  };
}

function runCodexCli(cliArgs) {
  return execFileSync('codex', cliArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (uninstallMode) {
    let pluginRemoved = 'skipped';
    let marketplaceRemoved = 'skipped';
    if (!skipCli) {
      try {
        pluginRemoved = runCodexCli(['plugin', 'remove', PLUGIN_SPEC]).trim() || 'removed';
      } catch {
        pluginRemoved = 'not_installed';
      }
      try {
        marketplaceRemoved = runCodexCli(['plugin', 'marketplace', 'remove', MARKETPLACE_NAME]).trim() || 'removed';
      } catch {
        marketplaceRemoved = 'not_registered';
      }
    }
    const hookInfo = removeCodexHook(HOOKS_JSON_PATH);
    process.stdout.write(`${JSON.stringify({ uninstalled: true, pluginRemoved, marketplaceRemoved, hook: hookInfo }, null, 2)}\n`);
  } else {
    const manifest = validateAssets();
    for (const relExec of ['src/cli.mjs', 'hooks/session-start.mjs', 'hooks/pre-invocation.mjs']) {
      const abs = path.join(REPO_ROOT, relExec);
      if (fs.existsSync(abs)) fs.chmodSync(abs, 0o755);
    }
    let marketplaceResult = 'skipped';
    let pluginAddResult = 'skipped';
    if (!skipCli) {
      try {
        runCodexCli(['plugin', 'marketplace', 'remove', MARKETPLACE_NAME]);
      } catch {
        // not registered
      }
      marketplaceResult = runCodexCli(['plugin', 'marketplace', 'add', REPO_ROOT]).trim();
      try {
        runCodexCli(['plugin', 'remove', PLUGIN_SPEC]);
      } catch {
        // not installed
      }
      pluginAddResult = runCodexCli(['plugin', 'add', PLUGIN_SPEC]).trim();
    }
    const hookScriptPath = resolveInstalledHookScriptPath(manifest.version);
    const sessionStartScriptPath = path.join(path.dirname(hookScriptPath), 'session-start.mjs');
    const hookInfo = mergeCodexHook(HOOKS_JSON_PATH, hookScriptPath, process.execPath, sessionStartScriptPath);
    const trustReminder =
      'If Codex prompts to trust the plugin or hook files (or after upgrading plugin versions), please confirm/re-trust Pass On in Codex.';
    const nodeBinNote = `Hooks reference Node binary: ${hookInfo.nodeBin}. After upgrading Node via nvm/fnm/volta, re-run scripts/install-codex-plugin.mjs so hooks stay executable.`;
    process.stderr.write(`[Pass On] ${trustReminder}\n[Pass On] ${nodeBinNote}\n`);
    process.stdout.write(
      `${JSON.stringify(
        {
          installed: true,
          target: 'codex',
          plugin: PLUGIN_SPEC,
          version: manifest.version,
          marketplace: marketplaceResult,
          pluginInstall: pluginAddResult,
          hook: hookInfo,
          trustReminder,
          nodeBinNote,
        },
        null,
        2
      )}\n`
    );
  }
}
