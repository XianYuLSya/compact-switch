#!/usr/bin/env node
// Installer for compact-switch (Antigravity App/CLI + Codex CLI/App + Claude Code):
// 1) Deploys plugin + inline MCP App UI + CLI daemon to ~/.gemini/config/plugins/compact-switch/
// 2) Installs strictly pure-ASCII CLI shims (`compact-switch.cmd` & `compact-switch.ps1`) in ~/.local/bin/
// 3) Repairs garbled `~/.local/bin/agy.cmd` (`C:\Users\??\...`) to pure-ASCII `%LOCALAPPDATA%\agy\bin\agy.exe` when applicable
// 4) Idempotently mounts `[mcp_servers.compact-switch]` in `~/.codex/config.toml` and syncs `~/.codex/skills/compact-switch`
//    (when `~/.codex` exists; NEVER touches `~/.agents/mcp.json` to avoid duplicate mounting!)
// 5) Hot-reloads `compact-switch_compact-switch` via `RefreshMcpServers` when Antigravity LS env vars are present.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PLUGIN_VERSION, appCompactManifestPath, parseLoopbackLsAddress, writeJsonAtomically } from './src/core.mjs';
import { buildAppCompactManifest } from './src/mcp-runtime.mjs';
import { enableAppCompactSidecar } from './install-sidecar-config.mjs';

const SRC_ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLAUDE_EVENTS = ['SessionStart', 'PreCompact', 'UserPromptSubmit', 'Stop', 'SessionEnd'];
const LEGACY_CLAUDE_PLUGIN = 'compact-switch@work-workflow';
const LEGACY_CLAUDE_VERSION = '0.2.0';
const CLAUDE_HOOK = 'hooks/claude-hook.mjs';
const SKILL_FILE = 'skills/compact-switch/SKILL.md';
const CLAUDE_RUNTIME_FILES = [
  'src/core.mjs', 'src/app-handover.mjs', 'src/mcp-server.mjs', 'src/mcp-runtime.mjs',
  CLAUDE_HOOK, 'bin/cli-auto-compact.mjs', 'ui/compact-card.html',
];

function isPureAscii(str) {
  return typeof str === 'string' && str.length > 0 && /^[\x20-\x7E]+$/.test(str);
}

export function buildCliShims({ nodeExec = process.execPath } = {}) {
  const cmdNode = isPureAscii(nodeExec) ? `"${nodeExec}"` : 'node';
  const psNode = isPureAscii(nodeExec) ? `'${nodeExec.replace(/'/g, "''")}'` : 'node';

  // Strictly pure ASCII using %USERPROFILE% / $env:USERPROFILE so Windows cmd.exe & PowerShell 5.1
  // NEVER garble non-ASCII usernames (e.g. CJK characters in home directory paths).
  const cmdContent = [
    '@echo off',
    `${cmdNode} "%USERPROFILE%\\.gemini\\config\\plugins\\compact-switch\\bin\\compact-cli.mjs" %*`,
    '',
  ].join('\r\n');

  const ps1Content = [
    '#!/usr/bin/env pwsh',
    "$cli = Join-Path $env:USERPROFILE '.gemini\\config\\plugins\\compact-switch\\bin\\compact-cli.mjs'",
    `& ${psNode} $cli @args`,
    'exit $LASTEXITCODE',
    '',
  ].join('\n');

  return { cmdContent, ps1Content };
}

function isTomlTableHeader(line) {
  const stripped = String(line || '').replace(/\s+#.*$/, '').trim();
  if (!stripped.startsWith('[') || !stripped.endsWith(']')) return false;
  if (stripped.includes(',')) return false;
  return /^\[{1,2}\s*(?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+')(\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+'))*\s*\]{1,2}$/.test(
    stripped
  );
}

function isCompactSwitchMcpHeader(line) {
  const stripped = String(line || '').replace(/\s+#.*$/, '').trim();
  return /^\[mcp_servers\.(?:compact-switch|"compact-switch"|'compact-switch')\]$/.test(stripped);
}

/**
  * Idempotently update or append `[mcp_servers.compact-switch]` inside `~/.codex/config.toml`
  * without disturbing any other sections, comments, or keys.
  */
export function upsertCodexConfigToml(existingToml, { nodeExec = process.execPath, mcpServerPath }) {
  const raw = String(existingToml || '');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.length > 0 ? raw.split(/\r?\n/) : [];

  const desiredBlock = [
    '[mcp_servers.compact-switch]',
    `command = ${JSON.stringify(nodeExec)}`,
    `args = [${JSON.stringify(mcpServerPath)}, "--host", "codex"]`,
  ];

  const out = [];
  let replaced = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isCompactSwitchMcpHeader(line)) {
      let nextHeader = i + 1;
      while (nextHeader < lines.length && !isTomlTableHeader(lines[nextHeader])) {
        nextHeader += 1;
      }
      if (!replaced) {
        out.push(...desiredBlock);
        if (nextHeader < lines.length) {
          out.push('');
        }
        replaced = true;
      }
      i = nextHeader;
      continue;
    }
    out.push(line);
    i += 1;
  }

  if (!replaced) {
    while (out.length > 0 && out[out.length - 1].trim() === '') {
      out.pop();
    }
    if (out.length > 0) {
      out.push('');
    }
    out.push(...desiredBlock);
  }

  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }
  return out.join(eol) + eol;
}

export function repairBrokenAgyCmd({ binDir, localAppData }) {
  if (!binDir || !localAppData) return false;
  const agyCmdPath = path.join(binDir, 'agy.cmd');
  const realAgyExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
  try {
    if (!fs.existsSync(realAgyExe) || !fs.statSync(realAgyExe).isFile()) return false;
    if (!fs.existsSync(agyCmdPath) || !fs.statSync(agyCmdPath).isFile()) return false;
    const content = fs.readFileSync(agyCmdPath, 'utf8');
    if (content.includes('??') && /agy[\\/]bin[\\/]agy\.exe/i.test(content)) {
      const fixed = '@echo off\r\n"%LOCALAPPDATA%\\agy\\bin\\agy.exe" %*\r\n';
      fs.writeFileSync(agyCmdPath, fixed, 'ascii');
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function refreshAntigravityMcpServer(
  env = process.env,
  serverName = 'compact-switch_compact-switch'
) {
  return new Promise((resolve) => {
    const addr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!addr || !csrf) {
      resolve({ attempted: false, refreshed: false, reason: 'missing_ls_env' });
      return;
    }

    let endpoint;
    try {
      endpoint = parseLoopbackLsAddress(addr);
    } catch (err) {
      resolve({ attempted: true, refreshed: false, error: err?.message || 'invalid_ls_address' });
      return;
    }

    const payload = JSON.stringify({ serverName });
    const transport = endpoint.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        host: endpoint.host,
        port: endpoint.port,
        path: `${endpoint.basePath}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'connect-protocol-version': '1',
          'x-codeium-csrf-token': csrf,
          'x-antigravity-csrf-token': csrf,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
          resolve({
            attempted: true,
            refreshed: ok,
            statusCode: res.statusCode,
            ...(ok ? {} : { error: bodyText.slice(0, 300) }),
          });
        });
      }
    );

    req.setTimeout(5000, () => {
      req.destroy(new Error('RefreshMcpServers timeout'));
    });
    req.once('error', (err) => {
      resolve({ attempted: true, refreshed: false, error: err?.message || 'request_failed' });
    });
    req.end(payload);
  });
}

export function installAntigravityAppPlugin({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  nodeExec = process.execPath,
} = {}) {
  const targetRoot = path.resolve(homeDir, '.gemini', 'config', 'plugins', 'compact-switch');
  if (!path.isAbsolute(nodeExec)) throw new TypeError('App installation requires an absolute Node executable path');
  nodeExec = safeRealpath(nodeExec);

  const copyRelFiles = [
    'plugin.json',
    'assets/logo.svg',
    'src/core.mjs',
    'src/app-handover.mjs',
    'src/mcp-server.mjs',
    'src/mcp-runtime.mjs',
    'hooks/hook-runner.mjs',
    CLAUDE_HOOK,
    'bin/compact-cli.mjs',
    'bin/cli-auto-compact.mjs',
    'bin/app-auto-compact.mjs',
    'bin/handover-reconciler.mjs',
    'ui/compact-card.html',
    SKILL_FILE,
  ];

  fs.mkdirSync(targetRoot, { recursive: true });
  for (const rel of copyRelFiles) {
    const from = path.join(SRC_ROOT, ...rel.split('/'));
    const to = path.join(targetRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  writeJsonAtomically(path.join(targetRoot, 'repo-meta.json'), {
    name: 'compact-switch',
    version: PLUGIN_VERSION,
    sourceRoot: path.resolve(SRC_ROOT, '..'),
  });

  // Write hooks.json using explicit nodeExec so Windows cmd /c works regardless of GUI PATH
  const hookCmd = `"${nodeExec}" hooks/hook-runner.mjs`;
  const hooksJson = {
    'compact-switch-guard': {
      SessionStart: [{ type: 'command', command: `${hookCmd} --event SessionStart`, timeout: 5 }],
      PreInvocation: [{ type: 'command', command: `${hookCmd} --event PreInvocation`, timeout: 5 }],
      Stop: [{ type: 'command', command: `${hookCmd} --event Stop`, timeout: 5 }],
    },
  };
  fs.writeFileSync(path.join(targetRoot, 'hooks.json'), JSON.stringify(hooksJson, null, 2) + '\n', 'utf8');

  // Write mcp_config.json with absolute paths
  const mcpServerPath = path.join(targetRoot, 'src', 'mcp-server.mjs');
  const mcpConfig = {
    mcpServers: {
      'compact-switch': {
        command: nodeExec,
        args: [mcpServerPath],
      },
    },
  };
  fs.writeFileSync(path.join(targetRoot, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');

  const manifestPath = appCompactManifestPath(targetRoot);
  const manifest = buildAppCompactManifest({ pluginRoot: targetRoot, nodeExec });
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  const revision = previous?.env?.COMPACT_SWITCH_SIDECAR_REV;
  if (typeof revision === 'string') manifest.env.COMPACT_SWITCH_SIDECAR_REV = revision;
  const sidecarConfig = enableAppCompactSidecar({ homeDir });
  if (JSON.stringify(previous) !== JSON.stringify(manifest)) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    writeJsonAtomically(manifestPath, manifest);
  }
  return { ok: true, version: PLUGIN_VERSION, targetRoot, nodeExec, mcpServerPath, manifestPath, sidecarConfig };
}

export function installClaudeCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  nodeExec = process.execPath,
} = {}) {
  if (!path.isAbsolute(nodeExec)) throw new TypeError('Claude installation requires an absolute Node executable path');
  nodeExec = safeRealpath(nodeExec);
  const home = path.resolve(homeDir);
  const claude = path.join(home, '.claude');
  const standaloneRoot = path.join(claude, 'compact-switch');
  const appRoot = path.join(home, '.gemini', 'config', 'plugins', 'compact-switch');
  const configPath = path.join(home, '.claude.json');
  const settingsPath = path.join(claude, 'settings.json');
  const registryPath = path.join(claude, 'plugins', 'installed_plugins.json');
  const legacyCache = path.join(claude, 'plugins', 'cache', 'work-workflow', 'compact-switch', LEGACY_CLAUDE_VERSION);
  const skillDir = path.join(claude, 'skills', 'compact-switch');
  const skillPath = path.join(skillDir, 'SKILL.md');
  const edits = [];

  function checkParents(file) {
    let dir = home;
    for (const component of path.relative(home, path.dirname(file)).split(path.sep).filter(Boolean)) {
      dir = path.join(dir, component);
      const info = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (info && !info.isDirectory()) throw new Error(`Claude installation parent is not a real directory: ${dir}`);
    }
  }

  function readExisting(file) {
    checkParents(file);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile()) throw new Error(`Claude installation path is not a regular file: ${file}`);
    return fs.readFileSync(file);
  }

  function planFile(file, contents, previous = readExisting(file)) {
    if (!contents.equals(previous ?? Buffer.alloc(0))) edits.push({ file, contents, previous });
  }

  function planConfig(file, edit) {
    const previous = readExisting(file);
    const before = previous === undefined ? {} : JSON.parse(previous.toString('utf8').replace(/^\uFEFF/, ''));
    if (!before || typeof before !== 'object' || Array.isArray(before)) throw new Error(`Expected a JSON object: ${file}`);
    const after = structuredClone(before);
    edit(after);
    if (!isDeepStrictEqual(before, after)) planFile(file, Buffer.from(JSON.stringify(after, null, 2) + '\n'), previous);
  }

  const bundled = CLAUDE_RUNTIME_FILES.map(rel => [rel, fs.readFileSync(path.join(SRC_ROOT, rel))]);
  const skillSource = fs.readFileSync(path.join(SRC_ROOT, SKILL_FILE));
  const sharedRuntime = fs.existsSync(appCompactManifestPath(appRoot)) &&
    readExisting(path.join(appRoot, SKILL_FILE))?.equals(skillSource) &&
    bundled.every(([rel, contents]) => readExisting(path.join(appRoot, rel))?.equals(contents));
  const targetRoot = sharedRuntime ? appRoot : standaloneRoot;
  const hookPath = path.join(targetRoot, CLAUDE_HOOK);
  const mcpServerPath = path.join(targetRoot, 'src', 'mcp-server.mjs');
  const ownHookPaths = [hookPath, path.join(standaloneRoot, CLAUDE_HOOK), path.join(appRoot, CLAUDE_HOOK)];

  checkParents(legacyCache);
  const cache = fs.lstatSync(legacyCache, { throwIfNoEntry: false });
  let legacy = Boolean(cache);
  let anotherVersion = false;
  planConfig(registryPath, registry => {
    const plugins = registry.plugins;
    const stored = plugins?.[LEGACY_CLAUDE_PLUGIN];
    if (!stored) return;
    const rows = Array.isArray(stored) ? stored : [stored];
    const remaining = rows.filter(row => row?.version !== LEGACY_CLAUDE_VERSION);
    legacy ||= remaining.length !== rows.length;
    anotherVersion = remaining.length > 0;
    if (remaining.length === rows.length) return;
    if (!anotherVersion) delete plugins[LEGACY_CLAUDE_PLUGIN];
    else plugins[LEGACY_CLAUDE_PLUGIN] = remaining;
  });

  planConfig(configPath, config => {
    config.mcpServers ??= {};
    config.mcpServers['compact-switch'] = { type: 'stdio', command: nodeExec, args: [mcpServerPath, '--host', 'claude'] };
  });
  planConfig(settingsPath, settings => {
    if (legacy && !anotherVersion && settings.enabledPlugins) delete settings.enabledPlugins[LEGACY_CLAUDE_PLUGIN];
    settings.hooks ??= {};
    for (const event of CLAUDE_EVENTS) {
      const groups = (settings.hooks[event] ?? []).map(group => ({
        ...group,
        hooks: group.hooks.filter(hook => hook.type !== 'command' || !ownHookPaths.includes(hook.args?.[0])),
      })).filter(group => group.hooks.length > 0);
      const registration = { hooks: [{ type: 'command', command: nodeExec, args: [hookPath], timeout: 5 }] };
      if (event === 'SessionStart') registration.matcher = 'startup|resume|clear|compact|fork';
      settings.hooks[event] = [...groups, registration];
    }
  });

  if (!sharedRuntime) {
    for (const [rel, contents] of bundled) planFile(path.join(targetRoot, rel), contents);
  } else if (fs.lstatSync(standaloneRoot, { throwIfNoEntry: false })?.isDirectory()) {
    // Retire the standalone files after both registrations point to the App release.
    for (const [rel] of bundled) {
      const file = path.join(standaloneRoot, rel);
      const previous = readExisting(file);
      if (previous !== undefined) edits.push({ file, previous });
    }
  }
  checkParents(skillDir);
  const skill = fs.lstatSync(skillDir, { throwIfNoEntry: false });
  const skillLink = skill?.isSymbolicLink() ? fs.readlinkSync(skillDir) : undefined;
  if (skillLink !== undefined) edits.push({ file: skillPath, contents: skillSource });
  else planFile(skillPath, skillSource);

  let backupPath = null;
  if (cache || skillLink !== undefined || edits.some(edit => edit.previous !== undefined)) {
    const backups = path.join(home, '.agents', 'compact-switch-install-backups');
    checkParents(path.join(backups, 'placeholder'));
    fs.mkdirSync(backups, { recursive: true });
    backupPath = fs.mkdtempSync(path.join(backups, 'claude-'));
    const preserved = [];
    for (const { file, previous } of edits) {
      if (previous === undefined) continue;
      const relative = path.relative(home, file);
      const backup = path.join(backupPath, 'files', relative);
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.writeFileSync(backup, previous, { mode: 0o600 });
      if (!fs.readFileSync(backup).equals(previous)) throw new Error(`Claude backup verification failed: ${file}`);
      preserved.push(relative);
    }
    writeJsonAtomically(path.join(backupPath, 'restore.json'), {
      files: preserved,
      ...(skillLink !== undefined && {
        skillLink: { path: path.relative(home, skillDir), target: skillLink },
      }),
      ...(cache && { legacyCache: path.relative(home, legacyCache) }),
    });
    // Move the exact legacy cache as a unit. Its contents and any links remain intact in backup.
    if (cache) fs.renameSync(legacyCache, path.join(backupPath, 'legacy-cache'));
    if (skillLink !== undefined) fs.unlinkSync(skillDir);
  }

  for (const { file, contents } of edits) {
    if (contents === undefined) {
      fs.unlinkSync(file);
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomUUID()}.install`;
    try {
      fs.writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  return { ok: true, version: PLUGIN_VERSION, targetRoot, nodeExec, mcpServerPath, configPath, settingsPath,
    skillPath, backupPath, sharedRuntime, legacyRemoved: legacy, changed: edits.length > 0 || Boolean(cache) };
}

export function installAntigravityCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'),
  nodeExec = process.execPath,
} = {}) {
  const app = installAntigravityAppPlugin({ homeDir, nodeExec });
  const { mcpServerPath, targetRoot } = app;
  nodeExec = app.nodeExec;
  const binDir = path.join(homeDir, '.local', 'bin');

  // Write pure-ASCII CLI shims in ~/.local/bin/
  fs.mkdirSync(binDir, { recursive: true });
  const { cmdContent, ps1Content } = buildCliShims({ nodeExec });
  const cmdShimPath = path.join(binDir, 'compact-switch.cmd');
  const ps1ShimPath = path.join(binDir, 'compact-switch.ps1');
  fs.writeFileSync(cmdShimPath, cmdContent, 'ascii');
  fs.writeFileSync(ps1ShimPath, ps1Content, 'ascii');

  // Repair garbled ~/.local/bin/agy.cmd (`C:\Users\??\AppData\Local\agy\bin\agy.exe`) if present
  const agyCmdRepaired = repairBrokenAgyCmd({ binDir, localAppData });

  // Mount in ~/.codex/config.toml + sync ~/.codex/skills/compact-switch ONLY when ~/.codex exists
  // (NEVER touch ~/.agents/mcp.json to avoid duplicate mounting in Antigravity / Claude!)
  const codexDir = path.join(homeDir, '.codex');
  let codexMounted = false;
  let codexConfigPath = null;
  let codexSkillPath = null;
  try {
    if (fs.existsSync(codexDir) && fs.statSync(codexDir).isDirectory()) {
      codexConfigPath = path.join(codexDir, 'config.toml');
      const existingToml = fs.existsSync(codexConfigPath)
        ? fs.readFileSync(codexConfigPath, 'utf8')
        : '';
      const updatedToml = upsertCodexConfigToml(existingToml, { nodeExec, mcpServerPath });
      if (updatedToml !== existingToml) {
        fs.writeFileSync(codexConfigPath, updatedToml, 'utf8');
      }

      codexSkillPath = path.join(codexDir, 'skills', 'compact-switch', 'SKILL.md');
      fs.mkdirSync(path.dirname(codexSkillPath), { recursive: true });
      fs.copyFileSync(path.join(targetRoot, SKILL_FILE), codexSkillPath);
      codexMounted = true;
    }
  } catch {
    codexMounted = false;
  }

  return {
    ...app,
    binDir,
    cmdShimPath,
    ps1ShimPath,
    agyCmdRepaired,
    codexMounted,
    codexConfigPath,
    codexSkillPath,
    nodeExec,
  };
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) &&
  (() => {
    const a = safeRealpath(process.argv[1]);
    const b = safeRealpath(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  })();

if (invokedDirectly) {
  if (process.argv.includes('--claude-only')) {
    process.stdout.write(`${JSON.stringify(installClaudeCompactSwitch(), null, 2)}\n`);
  } else {
    const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const res = installAntigravityCompactSwitch({ homeDir });
    const claude = fs.existsSync(path.join(homeDir, '.claude')) || fs.existsSync(path.join(homeDir, '.claude.json'))
      ? installClaudeCompactSwitch({ homeDir }) : undefined;
    const refresh = await refreshAntigravityMcpServer(process.env);
    process.stdout.write(`${JSON.stringify({ ...res, claude, mcpRefresh: refresh }, null, 2)}\n`);
  }
}
