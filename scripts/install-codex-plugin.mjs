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

function resolveInstalledHookScriptPath() {
  const cacheBase = path.join(CODEX_HOME, 'plugins', 'cache', MARKETPLACE_NAME, PLUGIN_NAME);
  if (fs.existsSync(cacheBase)) {
    const versions = fs
      .readdirSync(cacheBase, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(cacheBase, d.name, 'hooks', 'pre-invocation.mjs'))
      .filter((p) => fs.existsSync(p));
    if (versions.length > 0) return versions[versions.length - 1];
  }
  return path.join(REPO_ROOT, 'hooks', 'pre-invocation.mjs');
}

function stripOwnHooks(entries) {
  let removedCount = 0;
  const preserved = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) {
      preserved.push(entry);
      continue;
    }
    const kept = entry.hooks.filter((h) => {
      if (h && typeof h === 'object' && h.statusMessage === HOOK_STATUS_TAG) {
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

export function mergeCodexHook(hooksPath, hookScriptPath, nodeBin = process.execPath) {
  const data = readHooksJsonSafe(hooksPath);
  const existing = Array.isArray(data.hooks.UserPromptSubmit) ? data.hooks.UserPromptSubmit : [];
  const { preserved } = stripOwnHooks(existing);
  const resolvedNode = typeof nodeBin === 'string' && nodeBin.trim() ? nodeBin.trim() : 'node';
  const entry = {
    hooks: [
      {
        type: 'command',
        command: `${JSON.stringify(resolvedNode)} ${JSON.stringify(hookScriptPath)}`,
        timeout: 5,
        statusMessage: HOOK_STATUS_TAG,
      },
    ],
  };
  data.hooks.UserPromptSubmit = [...preserved, entry];
  writeJsonAtomic(hooksPath, data);
  return {
    hooksPath,
    hookScriptPath,
    preservedCount: preserved.length,
    totalUserPromptSubmitHooks: data.hooks.UserPromptSubmit.length,
  };
}

export function removeCodexHook(hooksPath) {
  if (!fs.existsSync(hooksPath)) return { hooksPath, removed: false };
  const data = readHooksJsonSafe(hooksPath);
  const existing = Array.isArray(data.hooks.UserPromptSubmit) ? data.hooks.UserPromptSubmit : [];
  const { preserved, removedCount } = stripOwnHooks(existing);
  if (removedCount > 0) {
    data.hooks.UserPromptSubmit = preserved;
    writeJsonAtomic(hooksPath, data);
  }
  return { hooksPath, removed: removedCount > 0, remainingUserPromptSubmitHooks: preserved.length };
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
    const hookInfo = mergeCodexHook(HOOKS_JSON_PATH, resolveInstalledHookScriptPath());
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
        },
        null,
        2
      )}\n`
    );
  }
}
