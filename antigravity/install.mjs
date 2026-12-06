#!/usr/bin/env node
// Installer for compact-switch (Antigravity App/CLI + Codex CLI/App + Claude Code):
// 1) Deploys the runtime (code, MCP App UI, CLI daemon, skill) once to the host-neutral
//    ~/.agents/compact-switch/plugin/; every host references that copy.
// 2) Registers the Antigravity plugin in ~/.gemini/config/plugins/compact-switch/, the only place Antigravity
//    discovers plugins, with manifests and display files only (plugin.json, logo, skill, hooks.json,
//    mcp_config.json, sidecars/app-auto-compact/sidecar.json) that point at the neutral runtime.
// 3) Installs strictly pure-ASCII CLI shims (`compact-switch.cmd` & `compact-switch.ps1`) in ~/.local/bin/
// 4) Repairs garbled `~/.local/bin/agy.cmd` (`C:\Users\??\...`) to pure-ASCII `%LOCALAPPDATA%\agy\bin\agy.exe` when applicable
// 5) Idempotently mounts `[mcp_servers.compact-switch]` in `~/.codex/config.toml` and syncs `~/.codex/skills/compact-switch`
//    (when `~/.codex` exists; NEVER touches `~/.agents/mcp.json` to avoid duplicate mounting!)
// 6) Claude Code (when ~/.claude or ~/.claude.json exists) runs the in-process plugin at the repository root: it is
//    validated, mirrored to ~/.claude/local-plugins/compact-switch/, listed in that local marketplace and enabled as
//    compact-switch@work-workflow. The Node hook, MCP server and skill earlier releases registered for Claude go.
// 7) Migrates earlier releases: once every host points at the neutral runtime, the code copies they kept in
//    ~/.gemini/config/plugins/compact-switch/ and ~/.claude/compact-switch/ move to
//    ~/.agents/compact-switch-install-backups/.
// 8) Hot-reloads `compact-switch_compact-switch` via `RefreshMcpServers` when Antigravity LS env vars are present.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  PLUGIN_VERSION, appCompactManifestPath, parseLoopbackLsAddress, resolveClaudeExecutable, writeJsonAtomically,
} from './src/core.mjs';
import { buildAppCompactManifest, compactSwitchRoots } from './src/mcp-runtime.mjs';
import { enableAppCompactSidecar } from './install-sidecar-config.mjs';

const SRC_ROOT = path.dirname(fileURLToPath(import.meta.url));
// The in-process Claude Code plugin lives at the repository root and is served from a local marketplace.
const CLAUDE_PLUGIN_SOURCE = path.resolve(SRC_ROOT, '..');
const CLAUDE_MARKETPLACE = 'work-workflow';
const CLAUDE_PLUGIN = `compact-switch@${CLAUDE_MARKETPLACE}`;
const CLAUDE_HOOK = 'hooks/claude-hook.mjs';
// Markers a running Claude Code hands its children; a nested `claude` must not take them for its own session.
const CLAUDE_SESSION_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SSE_PORT', 'CLAUDE_PID'];
const SKILL_FILE = 'skills/compact-switch/SKILL.md';
// Every SKILL.md this project has released (from its git history: LF line endings, SHA-256), and the descriptions
// those releases used, so a skill an earlier release put in ~/.claude/skills is recognised even when its text
// names no tool. The description of the skill shipped beside this installer is added at run time.
const OWN_SKILL_HASHES = new Set([
  'f37eb0aff3fa803d79a0f4596c0ac5cd4c4ac2c95786f425bac5710deaef53ae', '294f60b319ac932e8c6ada4eb08f6483d9c4bcd5ba42646d28e677cc37d2e3c4',
  '3619495cf2684e592291b77033bc0ff3790299060553cd906ddfb2621a571e39', '53596e13cf8c1b67c59c5918825c4b3467da2647b2a73097286489eb39748651',
  '0d56c0edbd81ddf49c0d2fdda09b2fe3b6bb9dfce6723a185d0fd50dcb8db961', '772ca603e435fe928e7c2c2d5e9445953cb96a486d1708b94e7eddba80cb59a2',
  'd53858618d2defffd0bc7385f31225114d1cfe90ee1ba1a5fbc6c3ceef115226', '6dcb2a3c8e218fb80359c6288d2aeb77f6a16eb1ff58521de269a2cc5d557116',
  'a6c7a0a4befa61bed64f0fd69ede3f221b988263e8dd3eb8d423cf4ffb030eb7', '32593b75c7ad773e1219e508d86da28f3d16e5f65d5ea83c0f232f360d933f23',
  '9b2d6b3d54723f501f9e657b5293e6458dc12e5df80acf8c2e7f5409c074396f', '3bbff6acc4060ed0c17ea27740f6ce05d7156ca84c10a8a25d7b448cc47411ed',
]);
const OWN_SKILL_DESCRIPTIONS = new Set([
  '压缩上下文并原样恢复极简指针记忆',
  '压缩上下文并原样恢复进展',
  '长对话压缩续跑，原样恢复 keep 留言。',
  '防压缩失忆与全角色自主压缩留言工具（适配 Antigravity App/CLI 与 Codex CLI/App）。长对话或团队协作时，用它直读真实上下文 Token 用量、' +
    '锁定总目标与进度看板（可选绑定团队角色卡）、写下压缩后必须一字不改原样保留的留言（keep），并在上下文过重时由各角色自主触发原地 /compact 续跑或一键恢复。',
  '防反重力压缩失忆与自主压缩留言工具。长对话或团队协作时，用它查看真实上下文 Token 用量、锁定总目标与进度看板（可选绑定团队角色卡）、' +
    '写下压缩后必须一字不改原样保留的留言（keep），并在上下文过重时原地装填 /compact 护盾或主动换新会话接力。',
]);
// The complete runtime every host loads from the neutral root.
const RUNTIME_FILES = [
  'src/core.mjs', 'src/app-handover.mjs', 'src/mcp-server.mjs', 'src/mcp-runtime.mjs',
  'hooks/hook-runner.mjs', CLAUDE_HOOK,
  'bin/compact-cli.mjs', 'bin/cli-auto-compact.mjs', 'bin/app-auto-compact.mjs', 'bin/handover-reconciler.mjs',
  'ui/compact-card.html', SKILL_FILE,
];
// Files Antigravity reads from the plugin folder itself; hooks.json, mcp_config.json and sidecar.json are generated.
const REGISTRATION_FILES = ['plugin.json', 'assets/logo.svg', SKILL_FILE];
// Code that earlier releases copied beside the Antigravity manifests or into ~/.claude/compact-switch/.
const LEGACY_APP_FILES = [...RUNTIME_FILES.filter(rel => rel !== SKILL_FILE), 'repo-meta.json'];
const LEGACY_CLAUDE_FILES = [
  'src/core.mjs', 'src/app-handover.mjs', 'src/mcp-server.mjs', 'src/mcp-runtime.mjs',
  CLAUDE_HOOK, 'bin/cli-auto-compact.mjs', 'ui/compact-card.html',
];
// The CLI shims name the old copy through %USERPROFILE% / $env:USERPROFILE ...
const LEGACY_SHIM_REFERENCE = /\.gemini[\\/]+config[\\/]+plugins[\\/]+compact-switch[\\/]+bin[\\/]/i;
// ... and an old hooks.json runs the hook relative to its own folder.
const LEGACY_HOOK_REFERENCE = /(?:^|[\s"'])hooks[\\/]+hook-runner\.mjs/;
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const fromRel = (root, rel) => path.join(root, ...rel.split('/'));
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The old copy under this home's ~/.gemini as a config or command line may spell it: either separator, doubled
// (escaped) backslashes, any letter case. Group 1 is the home as written, group 2 the separator after it.
function legacyRootPattern(home, flags = 'i') {
  const prefix = path.resolve(home).split(/[\\/]+/).filter(Boolean).map(escapeRegExp).join('[\\\\/]+');
  // The name must end there: a sibling such as compact-switch-dev is another directory.
  return new RegExp(`(${prefix})([\\\\/]+)\\.gemini[\\\\/]+config[\\\\/]+plugins[\\\\/]+compact-switch(?=[\\\\/"'\\s]|$)`, flags);
}

// Code inside the old copy, which is what hosts and processes load from it.
function legacyCodePattern(home) {
  return new RegExp(`${legacyRootPattern(home).source}[\\\\/]+(?:src|bin|hooks|ui)[\\\\/]`, 'i');
}

function readOptional(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

const sameBytes = (a, b) => a === undefined ? b === undefined : b !== undefined && a.equals(b);

function pathKey(value) {
  if (typeof value !== 'string' || !value) return value;
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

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
    `${cmdNode} "%USERPROFILE%\\.agents\\compact-switch\\plugin\\bin\\compact-cli.mjs" %*`,
    '',
  ].join('\r\n');

  const ps1Content = [
    '#!/usr/bin/env pwsh',
    "$cli = Join-Path $env:USERPROFILE '.agents\\compact-switch\\plugin\\bin\\compact-cli.mjs'",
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

/**
  * Point every `[mcp_servers.*]` entry that runs the old copy under `homeDir` at the neutral runtime, keeping the
  * spelling it used and every other byte of the file.
  */
export function repointLegacyMcpServers(existingToml, { homeDir }) {
  const pattern = legacyRootPattern(homeDir, process.platform === 'win32' ? 'gi' : 'g');
  let servers = false;
  return String(existingToml || '').split(/(?<=\n)/).map(line => {
    if (isTomlTableHeader(line)) servers = /^\[\s*mcp_servers\s*\./.test(line.trim());
    return servers ? line.replace(pattern, (_, home, sep) => [home, '.agents', 'compact-switch', 'plugin'].join(sep)) : line;
  }).join('');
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

function renameWithRetry(from, to) {
  // Windows can briefly refuse the replacement while another process reads the destination.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

// Replace a file only when its bytes differ. Hooks and hot-reloading MCP servers read these files while
// they run, so publish each one whole through a rename.
function publishFile(file, contents, mode) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info?.isFile() && fs.readFileSync(file).equals(contents)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.install`;
  try {
    fs.writeFileSync(temp, contents, { flag: 'wx', ...(mode !== undefined && { mode: (mode & 0o777) | 0o600 }) });
    renameWithRetry(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return true;
}

// Publish edit(current bytes) through a rename. The file is read again just before the write: when another writer
// changed it meanwhile, the same edit is applied to their bytes instead, so their change is kept. `save` receives
// the bytes being replaced first. `edit` returns undefined for no change.
function rewriteFile(file, edit, save) {
  let previous = readOptional(file);
  for (let attempt = 0; attempt < 5; attempt++) {
    const next = edit(previous);
    if (next === undefined || sameBytes(next, previous)) return { changed: false, previous };
    const current = readOptional(file);
    if (!sameBytes(current, previous)) {
      previous = current;
      continue;
    }
    if (previous !== undefined) save?.(file, previous);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceBytes(file, next, previous === undefined ? 0o600 : fs.statSync(file).mode & 0o777);
    return { changed: true, previous, written: next };
  }
  throw new Error(`${file} kept changing during installation and was left as it was`);
}

// A linked file (a symlink, or a hard link as dotfile managers make) is written in place, so the link and the
// file it shares stay one. Anything else is published whole through a rename.
function replaceBytes(file, bytes, mode) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (info.isSymbolicLink() || info.nlink > 1)) {
    fs.writeFileSync(file, bytes);
    return;
  }
  const temp = `${file}.${randomUUID()}.install`;
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode });
    renameWithRetry(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function deployRuntime(home) {
  const root = compactSwitchRoots(home).runtimeRoot;
  let changed = false;
  for (const rel of RUNTIME_FILES) {
    const source = fromRel(SRC_ROOT, rel);
    changed = publishFile(fromRel(root, rel), fs.readFileSync(source), fs.statSync(source).mode) || changed;
  }
  const meta = { name: 'compact-switch', version: PLUGIN_VERSION, sourceRoot: path.resolve(SRC_ROOT, '..') };
  changed = publishFile(path.join(root, 'repo-meta.json'), Buffer.from(JSON.stringify(meta, null, 2) + '\n')) || changed;
  return { root, changed };
}

// Antigravity runs hooks through `cmd /c` (Windows) or `sh -c` from the folder holding hooks.json. A relative,
// pure-ASCII script path keeps the Node path the only quoted token and the user name out of the command line.
function antigravityHookScript(registrationRoot, runtimeRoot) {
  const script = path.join(runtimeRoot, 'hooks', 'hook-runner.mjs');
  const relative = path.relative(registrationRoot, script);
  try {
    const reached = fs.realpathSync(path.resolve(fs.realpathSync(registrationRoot), relative));
    if (isPureAscii(relative) && samePath(reached, fs.realpathSync(script))) return relative.split(path.sep).join('/');
  } catch {
    // A linked ~/.gemini or ~/.agents resolves elsewhere; fall back to the absolute path.
  }
  return /\s/.test(script) ? `"${script}"` : script;
}

// Drop the directories an earlier release created once they are empty; a running process may still hold one.
function pruneEmptyDirs(root, files, { includeRoot = false } = {}) {
  const dirs = [...new Set(files.map(rel => path.posix.dirname(rel)).filter(dir => dir !== '.'))]
    .sort((a, b) => b.split('/').length - a.split('/').length);
  for (const dir of includeRoot ? [...dirs, '.'] : dirs) {
    try {
      fs.rmdirSync(fromRel(root, dir));
    } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM', 'EACCES', 'ENOTDIR'].includes(err.code)) throw err;
    }
  }
}

function installBackupDir(home, prefix) {
  const backups = path.join(home, '.agents', 'compact-switch-install-backups');
  fs.mkdirSync(backups, { recursive: true });
  return fs.mkdtempSync(path.join(backups, prefix));
}

// Where a backup keeps a file: its path under the home, or under outside-home/ for a file elsewhere.
function backupName(home, file) {
  const relative = path.relative(home, file);
  const inside = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  return { name: inside ? relative : path.join('outside-home', file.replace(/^([A-Za-z]):/, '$1')), listed: inside ? relative : file };
}

function backupFile(home, backupPath, file, previous) {
  const backup = path.join(backupPath, 'files', backupName(home, file).name);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.writeFileSync(backup, previous, { mode: 0o600 });
  if (!fs.readFileSync(backup).equals(previous)) throw new Error(`Install backup verification failed: ${file}`);
}

// One backup folder per install step, made on first use, with restore.json listing what it holds.
function backupRecorder(home, prefix, prepare) {
  let dir = null;
  const files = [];
  const notes = {};
  const open = () => {
    if (dir) return;
    prepare?.();
    dir = installBackupDir(home, prefix);
  };
  const list = () => writeJsonAtomically(path.join(dir, 'restore.json'), { files, ...notes });
  return {
    get path() { return dir; },
    save(file, previous) {
      open();
      backupFile(home, dir, file, previous);
      files.push(backupName(home, file).listed);
      list();
    },
    note(key, value) {
      open();
      notes[key] = value;
      list();
    },
  };
}

export function installAntigravityAppPlugin({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  nodeExec = process.execPath,
} = {}) {
  if (!path.isAbsolute(nodeExec)) throw new TypeError('App installation requires an absolute Node executable path');
  nodeExec = safeRealpath(nodeExec);
  const home = path.resolve(homeDir);
  const { root: targetRoot } = deployRuntime(home);
  const registrationRoot = compactSwitchRoots(home).antigravityRoot;
  for (const rel of REGISTRATION_FILES) publishFile(fromRel(registrationRoot, rel), fs.readFileSync(fromRel(SRC_ROOT, rel)));
  const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

  // Write hooks.json using explicit nodeExec so Windows cmd /c works regardless of GUI PATH
  const hookCmd = `"${nodeExec}" ${antigravityHookScript(registrationRoot, targetRoot)}`;
  publishFile(path.join(registrationRoot, 'hooks.json'), json({
    'compact-switch-guard': {
      SessionStart: [{ type: 'command', command: `${hookCmd} --event SessionStart`, timeout: 5 }],
      PreInvocation: [{ type: 'command', command: `${hookCmd} --event PreInvocation`, timeout: 5 }],
      Stop: [{ type: 'command', command: `${hookCmd} --event Stop`, timeout: 5 }],
    },
  }));

  // Write mcp_config.json with absolute paths into the neutral runtime
  const mcpServerPath = path.join(targetRoot, 'src', 'mcp-server.mjs');
  publishFile(path.join(registrationRoot, 'mcp_config.json'), json({
    mcpServers: {
      'compact-switch': {
        command: nodeExec,
        args: [mcpServerPath],
      },
    },
  }));

  const manifestPath = appCompactManifestPath(registrationRoot);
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
  return {
    ok: true, version: PLUGIN_VERSION, targetRoot, registrationRoot, nodeExec, mcpServerPath, manifestPath, sidecarConfig,
  };
}

// Regular files under a folder, without following links or junctions into other trees.
function listTree(root) {
  const files = [];
  const dirs = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push(full);
        walk(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  walk(root);
  return { files, dirs };
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return undefined;
  }
}

function isNewerVersion(candidate, baseline) {
  const parts = version => String(version ?? '').split('.').map(part => Number.parseInt(part, 10) || 0);
  const a = parts(candidate);
  const b = parts(baseline);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

// What the in-process Claude plugin ships: its manifest, hook modules and types, README and license.
function claudePluginFiles() {
  if (!fs.statSync(fromRel(CLAUDE_PLUGIN_SOURCE, '.claude-plugin/plugin.json'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('The Claude Code plugin (.claude-plugin/plugin.json) is missing next to the installer');
  }
  const files = ['.claude-plugin/plugin.json', 'README.md', 'LICENSE']
    .map(rel => fromRel(CLAUDE_PLUGIN_SOURCE, rel)).filter(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  for (const dir of ['hooks', 'types']) files.push(...listTree(fromRel(CLAUDE_PLUGIN_SOURCE, dir)).files);
  return files.map(file => ({
    rel: path.relative(CLAUDE_PLUGIN_SOURCE, file).split(path.sep).join('/'),
    contents: fs.readFileSync(file),
  }));
}

// The environment for a nested `claude`: no markers of the Claude Code session that may be running this installer.
function claudeEnv(overrides) {
  const env = { ...process.env };
  for (const key of [...CLAUDE_SESSION_ENV, 'CLAUDE_CONFIG_DIR']) delete env[key];
  return { ...env, ...overrides };
}

const claudeExecutable = (claudeExe, home) =>
  claudeExe ?? resolveClaudeExecutable({ ...process.env, USERPROFILE: home, HOME: home });

// Check exactly the files to publish with Claude Code's own validator. It runs with a throwaway config directory so
// the check leaves the user's Claude config alone; without a Claude Code executable the check is skipped.
function validateClaudePlugin(files, claudeExe, home) {
  if (claudeExe === false) return { status: 'skipped', reason: 'disabled' };
  const executable = claudeExecutable(claudeExe, home);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-switch-validate-'));
  try {
    const plugin = path.join(scratch, 'compact-switch');
    const config = path.join(scratch, 'config');
    for (const { rel, contents } of files) {
      fs.mkdirSync(path.dirname(fromRel(plugin, rel)), { recursive: true });
      fs.writeFileSync(fromRel(plugin, rel), contents);
    }
    fs.mkdirSync(config);
    const result = spawnSync(executable, ['plugin', 'validate', plugin], {
      cwd: scratch, env: claudeEnv({ CLAUDE_CONFIG_DIR: config }), encoding: 'utf8', timeout: 120000, windowsHide: true,
    });
    if (result.error?.code === 'ENOENT') {
      return { status: 'skipped', reason: 'claude_not_found',
        hint: 'Claude Code was not found, so `claude plugin validate` did not run; the plugin was published unchecked.' };
    }
    if (result.error || result.status !== 0) {
      const detail = result.error?.message ?? `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
      throw new Error(`claude plugin validate rejected the compact-switch plugin; Claude Code was left unchanged.\n${detail}`);
    }
    return { status: 'passed', claude: executable };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

// Mirror the plugin into the local marketplace: replace changed files and drop what earlier publications left.
function publishClaudePlugin(pluginRoot, files) {
  let changed = false;
  for (const { rel, contents } of files) changed = publishFile(fromRel(pluginRoot, rel), contents) || changed;
  const shipped = new Set(files.map(({ rel }) => pathKey(fromRel(pluginRoot, rel))));
  const { files: present, dirs } = listTree(pluginRoot);
  for (const file of present) {
    if (shipped.has(pathKey(file))) continue;
    fs.rmSync(file);
    changed = true;
  }
  for (const dir of dirs.sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(dir);
    } catch (err) {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
    }
  }
  return changed;
}

// Settings name the marketplace and enable the plugin, but the `claude plugin` commands of a fresh Claude Code know
// neither until the plugin is installed, and installing by `name@marketplace` fails while the marketplace is not
// added. So a new install names the marketplace folder, which adds it first; an existing one is updated. This runs
// with the user's real Claude config; a failure is reported, never thrown.
function registerClaudePlugin(claudeExe, home, marketRoot) {
  const quote = text => /\s/.test(text) ? `"${text}"` : text;
  const install = ['plugin', 'install', 'compact-switch', '--marketplace', marketRoot, '--scope', 'user'];
  const command = args => `claude ${args.map(quote).join(' ')}`;
  if (claudeExe === false) return { status: 'skipped', reason: 'disabled', command: command(install) };
  const registry = readJsonFile(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
  const args = registry?.plugins?.[CLAUDE_PLUGIN] ? ['plugin', 'update', CLAUDE_PLUGIN, '--scope', 'user'] : install;
  const result = spawnSync(claudeExecutable(claudeExe, home), args, {
    cwd: home, env: claudeEnv({ USERPROFILE: home, HOME: home }), encoding: 'utf8', timeout: 120000, windowsHide: true,
  });
  if (result.error?.code === 'ENOENT') return { status: 'not_run', reason: 'claude_not_found', command: command(install) };
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-600);
    return { status: 'failed', action: args[1], detail, command: command(args) };
  }
  return { status: 'ok', action: args[1] };
}

let ownSkillDescriptions;
// A skill this project put in ~/.claude/skills in any release: named compact-switch, with a description a release
// used (the current one included) or the exact text of a released SKILL.md.
function isOwnSkill(bytes) {
  const text = bytes.toString('utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1];
  if (front === undefined) return false;
  const field = (source, key) => new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, 'm').exec(source)?.[1]
    .replace(/^(["'])(.*)\1$/, '$2');
  if (field(front, 'name') !== 'compact-switch') return false;
  ownSkillDescriptions ??= new Set([...OWN_SKILL_DESCRIPTIONS,
    field(fs.readFileSync(fromRel(SRC_ROOT, SKILL_FILE), 'utf8').replace(/\r\n/g, '\n'), 'description')]);
  return ownSkillDescriptions.has(field(front, 'description')) ||
    OWN_SKILL_HASHES.has(createHash('sha256').update(text).digest('hex'));
}

/**
 * Claude Code runs the in-process plugin at the repository root, served from a local directory marketplace
 * (~/.claude/local-plugins) and enabled as compact-switch@work-workflow. The Node hook, MCP server and skill earlier
 * releases registered for Claude are removed: a second `compact-switch` server would clash with the plugin's own
 * `mcp__compact-switch__*` tools and repeat its reminders, and the skill would take its /compact-switch command.
 * The plugin is checked before any Claude config is read. Each config is read again right before it is written, so
 * a change Claude Code makes meanwhile is kept, and a failed second write puts the first file back.
 */
export function installClaudeCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  claudeExe,
  allowDowngrade = false,
} = {}) {
  const home = path.resolve(homeDir);
  const claude = path.join(home, '.claude');
  const { runtimeRoot, antigravityRoot } = compactSwitchRoots(home);
  const standaloneRoot = path.join(claude, 'compact-switch');
  const configPath = path.join(home, '.claude.json');
  const settingsPath = path.join(claude, 'settings.json');
  const marketRoot = path.join(claude, 'local-plugins');
  const pluginRoot = path.join(marketRoot, 'compact-switch');
  const marketplacePath = path.join(marketRoot, '.claude-plugin', 'marketplace.json');
  const skillDir = path.join(claude, 'skills', 'compact-switch');
  const skillPath = path.join(skillDir, 'SKILL.md');
  const backups = path.join(home, '.agents', 'compact-switch-install-backups');
  const backup = backupRecorder(home, 'claude-', () => checkParents(path.join(backups, 'placeholder')));
  const rolledBack = [];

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

  // An edit of a JSON object file, as a function of the bytes it is applied to (undefined: nothing to change).
  function jsonEdit(file, mutate) {
    return bytes => {
      const before = bytes === undefined ? {} : JSON.parse(bytes.toString('utf8').replace(/^﻿/, ''));
      if (!isObject(before)) throw new Error(`Expected a JSON object: ${file}`);
      const after = structuredClone(before);
      mutate(after);
      return isDeepStrictEqual(before, after) ? undefined : Buffer.from(JSON.stringify(after, null, 2) + '\n');
    };
  }

  function restore(file, previous) {
    if (previous === undefined) {
      fs.rmSync(file, { force: true });
      return;
    }
    replaceBytes(file, previous, 0o600);
  }

  function install() {
    for (const file of [configPath, settingsPath, marketplacePath]) checkParents(file);

    // The plugin itself: keep a copy that is linked in place or newer than this one, otherwise validate it now,
    // before any config is read, so a Claude Code writing them during the check loses nothing.
    const files = claudePluginFiles();
    const manifest = readJsonFile(fromRel(CLAUDE_PLUGIN_SOURCE, '.claude-plugin/plugin.json'));
    const publishedVersion = readJsonFile(path.join(pluginRoot, '.claude-plugin', 'plugin.json'))?.version;
    const kept = fs.lstatSync(pluginRoot, { throwIfNoEntry: false })?.isSymbolicLink() ? 'linked'
      : !allowDowngrade && publishedVersion && isNewerVersion(publishedVersion, manifest?.version) ? 'newer_published'
        : undefined;
    const validation = kept ? { status: 'skipped', reason: kept } : validateClaudePlugin(files, claudeExe, home);

    // Where earlier releases ran the Node hook and MCP server for Claude: this runtime, the standalone copy and
    // the copy beside the Antigravity manifests.
    const nodeRoots = [runtimeRoot, standaloneRoot, antigravityRoot];
    const nodeHooks = nodeRoots.map(root => pathKey(fromRel(root, CLAUDE_HOOK)));
    const nodeServers = nodeRoots.map(root => pathKey(path.join(root, 'src', 'mcp-server.mjs')));
    const removed = { hooks: 0, mcpServer: false, skill: false, standalone: 0 };
    const configEdit = jsonEdit(configPath, config => {
      removed.mcpServer = isObject(config.mcpServers) &&
        nodeServers.includes(pathKey(config.mcpServers['compact-switch']?.args?.[0]));
      if (removed.mcpServer) delete config.mcpServers['compact-switch'];
    });
    const settingsEdit = jsonEdit(settingsPath, settings => {
      removed.hooks = 0;
      if (isObject(settings.hooks)) {
        for (const [event, groups] of Object.entries(settings.hooks)) {
          if (!Array.isArray(groups)) continue;
          let dropped = 0;
          const remaining = groups.flatMap(group => {
            if (!Array.isArray(group?.hooks)) return [group];
            const hooks = group.hooks.filter(hook => hook?.type !== 'command' || !nodeHooks.includes(pathKey(hook.args?.[0])));
            dropped += group.hooks.length - hooks.length;
            return hooks.length === group.hooks.length ? [group] : hooks.length > 0 ? [{ ...group, hooks }] : [];
          });
          if (dropped === 0) continue;
          removed.hooks += dropped;
          if (remaining.length > 0) settings.hooks[event] = remaining;
          else delete settings.hooks[event];
        }
        if (removed.hooks > 0 && Object.keys(settings.hooks).length === 0) delete settings.hooks;
      }
      if (!isObject(settings.extraKnownMarketplaces)) settings.extraKnownMarketplaces = {};
      const known = settings.extraKnownMarketplaces[CLAUDE_MARKETPLACE];
      settings.extraKnownMarketplaces[CLAUDE_MARKETPLACE] = {
        ...(isObject(known) && known), source: { source: 'directory', path: marketRoot },
      };
      if (!isObject(settings.enabledPlugins)) settings.enabledPlugins = {};
      settings.enabledPlugins[CLAUDE_PLUGIN] = true;
    });
    // Refuse a config that is not a JSON object before anything changes.
    configEdit(readExisting(configPath));
    settingsEdit(readExisting(settingsPath));

    // Files earlier releases installed for Claude, retired once the configs no longer name them.
    const retire = [];
    const standalone = fs.lstatSync(standaloneRoot, { throwIfNoEntry: false })?.isDirectory();
    if (standalone) {
      for (const rel of LEGACY_CLAUDE_FILES) {
        const file = fromRel(standaloneRoot, rel);
        const previous = readExisting(file);
        if (previous !== undefined) retire.push({ file, previous });
      }
      removed.standalone = retire.length;
    }
    // A user skill named compact-switch takes the plugin's /compact-switch command, and the plugin then fails to
    // register it at session start. Remove the skill a release of this project wrote and report any other skill of
    // that name. A linked skill folder is unlinked without touching its target; nothing goes through a linked
    // skills folder.
    let skillLink;
    let skillConflict = null;
    const skillBytes = readOptional(skillPath);
    if (skillBytes !== undefined) {
      if (!isOwnSkill(skillBytes) || !fs.lstatSync(path.dirname(skillDir)).isDirectory()) {
        skillConflict = skillPath;
      } else if (fs.lstatSync(skillDir).isSymbolicLink()) {
        skillLink = fs.readlinkSync(skillDir);
        removed.skill = true;
      } else if (fs.lstatSync(skillPath).isFile()) {
        retire.push({ file: skillPath, previous: skillBytes });
        removed.skill = true;
      } else {
        skillConflict = skillPath;
      }
    }

    // Publish the plugin and its marketplace before settings enable it.
    const pluginChanged = kept ? false : publishClaudePlugin(pluginRoot, files);
    const market = readJsonFile(marketplacePath);
    const entries = Array.isArray(market?.plugins) ? market.plugins : [];
    const index = entries.findIndex(item => item?.name === 'compact-switch');
    const others = entries.filter(item => item?.name !== 'compact-switch');
    const ours = { ...entries[index], name: 'compact-switch', source: './compact-switch' };
    const nextMarket = {
      ...(isObject(market) && market),
      name: CLAUDE_MARKETPLACE,
      owner: market?.owner ?? { name: manifest?.author?.name },
      plugins: index < 0 ? [...others, ours] : [...others.slice(0, index), ours, ...others.slice(index)],
    };
    const marketChanged = !isDeepStrictEqual(market, nextMarket) &&
      publishFile(marketplacePath, Buffer.from(JSON.stringify(nextMarket, null, 2) + '\n'));

    // The configs, each read again just before its write. When the second write fails, the first is put back
    // unless something else has written it since.
    const written = [];
    try {
      for (const [file, edit] of [[configPath, configEdit], [settingsPath, settingsEdit]]) {
        const result = rewriteFile(file, edit, (target, previous) => backup.save(target, previous));
        if (result.changed) written.push({ file, previous: result.previous, ours: result.written });
      }
    } catch (error) {
      for (const { file, previous, ours } of written.reverse()) {
        if (!sameBytes(readOptional(file), ours)) continue;
        restore(file, previous);
        rolledBack.push(file);
      }
      throw error;
    }

    for (const { file, previous } of retire) {
      backup.save(file, previous);
      fs.unlinkSync(file);
    }
    if (skillLink !== undefined) {
      backup.note('skillLink', { path: path.relative(home, skillDir), target: skillLink });
      fs.unlinkSync(skillDir);
    }
    if (standalone) pruneEmptyDirs(standaloneRoot, LEGACY_CLAUDE_FILES, { includeRoot: true });
    if (removed.skill && skillLink === undefined) pruneEmptyDirs(skillDir, [], { includeRoot: true });

    return {
      ok: true, plugin: CLAUDE_PLUGIN, version: manifest?.version, pluginRoot,
      publishedVersion: kept ? publishedVersion : manifest?.version, kept: kept ?? null, validation,
      registration: registerClaudePlugin(claudeExe, home, marketRoot), marketplacePath, configPath, settingsPath,
      backupPath: backup.path, removed, skillConflict,
      changed: written.length > 0 || retire.length > 0 || skillLink !== undefined || pluginChanged || marketChanged,
    };
  }

  try {
    return install();
  } catch (error) {
    if (error !== null && typeof error === 'object') Object.assign(error, { backupPath: backup.path, rolledBack });
    throw error;
  }
}

// Codex homes beside ~/.codex that may run compact-switch: $CODEX_HOME and FutureAide's ~/.agents/codex-homes/*.
function extraCodexConfigs(home, env) {
  const homes = [];
  if (env.CODEX_HOME?.trim()) homes.push(path.resolve(env.CODEX_HOME.trim()));
  const pool = path.join(home, '.agents', 'codex-homes');
  try {
    for (const entry of fs.readdirSync(pool, { withFileTypes: true })) {
      if (entry.isDirectory()) homes.push(path.join(pool, entry.name));
    }
  } catch {
    // No FutureAide Codex homes.
  }
  const seen = new Set([pathKey(path.join(home, '.codex'))]);
  return homes.filter(dir => !seen.has(pathKey(dir)) && seen.add(pathKey(dir))).map(dir => path.join(dir, 'config.toml'));
}

export function installAntigravityCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'),
  nodeExec = process.execPath,
  env = process.env,
} = {}) {
  const app = installAntigravityAppPlugin({ homeDir, nodeExec });
  const { mcpServerPath, targetRoot } = app;
  nodeExec = app.nodeExec;
  const home = path.resolve(homeDir);
  const binDir = path.join(homeDir, '.local', 'bin');

  // Write pure-ASCII CLI shims in ~/.local/bin/
  const { cmdContent, ps1Content } = buildCliShims({ nodeExec });
  const cmdShimPath = path.join(binDir, 'compact-switch.cmd');
  const ps1ShimPath = path.join(binDir, 'compact-switch.ps1');
  publishFile(cmdShimPath, Buffer.from(cmdContent, 'ascii'));
  publishFile(ps1ShimPath, Buffer.from(ps1Content, 'ascii'));

  // Repair garbled ~/.local/bin/agy.cmd (`C:\Users\??\AppData\Local\agy\bin\agy.exe`) if present
  const agyCmdRepaired = repairBrokenAgyCmd({ binDir, localAppData });

  // Mount in ~/.codex/config.toml + sync ~/.codex/skills/compact-switch ONLY when ~/.codex exists
  // (NEVER touch ~/.agents/mcp.json to avoid duplicate mounting in Antigravity / Claude!)
  // Other Codex homes only get their entries that still run the old copy pointed at the neutral runtime.
  // Every replaced config is kept in one backup first, and each is read again just before it is written.
  const codexBackup = backupRecorder(home, 'codex-');
  const save = (file, previous) => codexBackup.save(file, previous);
  const toml = transform => bytes => {
    const text = bytes?.toString('utf8') ?? '';
    const next = transform(text);
    return next === text ? undefined : Buffer.from(next, 'utf8');
  };
  const codexDir = path.join(homeDir, '.codex');
  let codexMounted = false;
  let codexConfigPath = null;
  let codexSkillPath = null;
  try {
    if (fs.existsSync(codexDir) && fs.statSync(codexDir).isDirectory()) {
      codexConfigPath = path.join(codexDir, 'config.toml');
      rewriteFile(codexConfigPath, toml(text => repointLegacyMcpServers(
        upsertCodexConfigToml(text, { nodeExec, mcpServerPath }), { homeDir: home })), save);
      codexSkillPath = path.join(codexDir, 'skills', 'compact-switch', 'SKILL.md');
      publishFile(codexSkillPath, fs.readFileSync(fromRel(targetRoot, SKILL_FILE)));
      codexMounted = true;
    }
  } catch {
    codexMounted = false;
  }
  const codexHomes = extraCodexConfigs(home, env).filter(file => fs.existsSync(file)).map(file => {
    try {
      return { file, changed: rewriteFile(file, toml(text => repointLegacyMcpServers(text, { homeDir: home })), save).changed };
    } catch (err) {
      return { file, changed: false, error: err.message };
    }
  });

  return {
    ...app,
    binDir,
    cmdShimPath,
    ps1ShimPath,
    agyCmdRepaired,
    codexMounted,
    codexConfigPath,
    codexSkillPath,
    codexHomes,
    codexBackupPath: codexBackup.path,
    nodeExec,
  };
}

// The running processes as { pid, name, command }, or undefined when they cannot be listed.
export function listProcessCommandLines() {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    // ASCII only and base64 out: the console code page cannot garble a non-ASCII command line on the way back.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$rows = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ' +
        'name = [string]$_.Name; command = [string]$_.CommandLine } })',
      '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $rows -Compress)))',
    ].join('; ');
    const result = spawnSync(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 28, windowsHide: true });
    if (result.error || result.status !== 0) return undefined;
    try {
      const rows = JSON.parse(Buffer.from(result.stdout.trim(), 'base64').toString('utf8'));
      return Array.isArray(rows) ? rows : undefined;
    } catch {
      return undefined;
    }
  }
  const result = spawnSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='],
    { encoding: 'utf8', timeout: 30000, maxBuffer: 1 << 28, windowsHide: true });
  if (result.error || result.status !== 0) return undefined;
  return result.stdout.split('\n').map(line => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
    .map(([, pid, command]) => ({ pid: Number(pid), name: command.split(/\s/)[0], command }));
}

/**
 * Move the code copy earlier releases kept beside the Antigravity manifests into a recoverable backup.
 * It runs after every host was re-pointed. The copy stays while a host config this installer knows still names it,
 * while a running process was started from it (an MCP server or sidecar loads more of it later), or when the
 * running processes cannot be listed; `deferred` gives the reasons, and a later run retires it.
 */
export function retireLegacyAppRuntime({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  env = process.env,
  listProcesses = listProcessCommandLines,
} = {}) {
  const home = path.resolve(homeDir);
  const legacyRoot = compactSwitchRoots(home).antigravityRoot;
  const files = LEGACY_APP_FILES.filter(rel =>
    fs.lstatSync(fromRel(legacyRoot, rel), { throwIfNoEntry: false })?.isFile());
  const result = { retired: [], pending: [], references: [], processes: [], deferred: [], backupPath: null };
  if (files.length === 0) {
    pruneEmptyDirs(legacyRoot, LEGACY_APP_FILES);
    return result;
  }
  const code = legacyCodePattern(home);
  const shims = [path.join(home, '.local', 'bin', 'compact-switch.cmd'), path.join(home, '.local', 'bin', 'compact-switch.ps1')];
  const hooks = path.join(legacyRoot, 'hooks.json');
  result.references = [
    path.join(home, '.claude', 'settings.json'), path.join(home, '.claude.json'), path.join(home, '.codex', 'config.toml'),
    ...extraCodexConfigs(home, env), ...shims, path.join(legacyRoot, 'mcp_config.json'), appCompactManifestPath(legacyRoot), hooks,
  ].filter(file => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
    return code.test(text) || (shims.includes(file) && LEGACY_SHIM_REFERENCE.test(text)) ||
      (file === hooks && LEGACY_HOOK_REFERENCE.test(text));
  });
  if (result.references.length > 0) result.deferred.push('references');
  const running = listProcesses();
  if (!Array.isArray(running)) {
    result.deferred.push('process_check_failed');
  } else {
    const root = legacyRootPattern(home);
    result.processes = running.filter(row => row?.pid !== process.pid && typeof row?.command === 'string' &&
      root.test(row.command)).map(({ pid, name, command }) => ({ pid, name, command: command.slice(0, 300) }));
    if (result.processes.length > 0) result.deferred.push('processes');
  }
  if (result.deferred.length > 0) return result;

  result.backupPath = installBackupDir(home, 'antigravity-');
  const copies = files.map(rel => {
    const file = fromRel(legacyRoot, rel);
    backupFile(home, result.backupPath, file, fs.readFileSync(file));
    return { rel, file };
  });
  writeJsonAtomically(path.join(result.backupPath, 'restore.json'), { files: copies.map(({ file }) => path.relative(home, file)) });
  for (const { rel, file } of copies) {
    try {
      fs.unlinkSync(file);
      result.retired.push(rel);
    } catch (err) {
      // A file in use stays until the next run; its copy is already in the backup.
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      result.pending.push(rel);
    }
  }
  pruneEmptyDirs(legacyRoot, LEGACY_APP_FILES);
  return result;
}

/**
 * Install for every host found, then retire the code copies earlier releases left in host folders. A failure on
 * the Claude Code side is reported as `claude: { ok: false, ... }` and the rest of the installation continues.
 */
export function installCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  localAppData,
  nodeExec = process.execPath,
  claudeExe,
  allowDowngrade = false,
  skipClaude = false,
  env = process.env,
  listProcesses,
} = {}) {
  const res = installAntigravityCompactSwitch({ homeDir, localAppData, nodeExec, env });
  let claude;
  if (skipClaude) {
    claude = { skipped: true };
  } else if (fs.existsSync(path.join(homeDir, '.claude')) || fs.existsSync(path.join(homeDir, '.claude.json'))) {
    try {
      claude = installClaudeCompactSwitch({ homeDir, claudeExe, allowDowngrade });
    } catch (error) {
      claude = { ok: false, error: error?.message ?? String(error), backupPath: error?.backupPath ?? null,
        rolledBack: error?.rolledBack ?? [] };
    }
  }
  return { ...res, claude, legacyRuntime: retireLegacyAppRuntime({ homeDir, env, listProcesses }) };
}

/** Publish only the host-neutral runtime, e.g. to run its Node entry points directly. */
export function installCompactSwitchRuntime({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
} = {}) {
  const { root, changed } = deployRuntime(path.resolve(homeDir));
  return { targetRoot: root, changed };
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
  const allowDowngrade = process.argv.includes('--allow-downgrade');
  if (process.argv.includes('--claude-only')) {
    let res;
    try {
      res = installClaudeCompactSwitch({ allowDowngrade });
    } catch (error) {
      res = { ok: false, error: error?.message ?? String(error), backupPath: error?.backupPath ?? null,
        rolledBack: error?.rolledBack ?? [] };
      process.exitCode = 1;
    }
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const res = installCompactSwitch({ allowDowngrade, skipClaude: process.argv.includes('--skip-claude') });
    const refresh = await refreshAntigravityMcpServer(process.env);
    process.stdout.write(`${JSON.stringify({ ...res, mcpRefresh: refresh }, null, 2)}\n`);
  }
}
