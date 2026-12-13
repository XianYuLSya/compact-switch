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
  appCompactManifestPath, parseLoopbackLsAddress, resolveClaudeExecutable, writeJsonAtomically,
} from './src/core.mjs';
import { buildAppCompactManifest, compactSwitchRoots, inspectAppCompactRegistration } from './src/mcp-runtime.mjs';
import { enableAppCompactSidecar, enabledSidecarConfig } from './install-sidecar-config.mjs';

const SRC_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIGEST_FILES = ['bin/app-auto-compact.mjs', 'src/app-handover.mjs', 'src/core.mjs', 'src/mcp-runtime.mjs'];
export function runtimeDigest(root) {
  const digest = createHash('sha256');
  for (const rel of DIGEST_FILES) {
    const bytes = fs.readFileSync(path.join(root, rel));
    digest.update(rel).update('\0').update(String(bytes.length), 'ascii').update('\0').update(bytes);
  }
  return digest.digest('hex');
}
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

function repairedAgyBytes(bytes, localAppData) {
  if (!bytes || !localAppData || !fs.statSync(path.join(localAppData, 'agy', 'bin', 'agy.exe'), { throwIfNoEntry: false })?.isFile()) return bytes;
  const text = bytes.toString('utf8');
  return text.includes('??') && /agy[\\/]bin[\\/]agy\.exe/i.test(text)
    ? Buffer.from('@echo off\r\n"%LOCALAPPDATA%\\agy\\bin\\agy.exe" %*\r\n', 'ascii') : bytes;
}

export function repairBrokenAgyCmd({ binDir, localAppData }) {
  if (!binDir || !localAppData) return false;
  const file = path.join(binDir, 'agy.cmd');
  const original = readOptional(file);
  const next = repairedAgyBytes(original, localAppData);
  return !sameBytes(original, next) && publishFile(file, next);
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

const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const hashBytes = bytes => bytes === undefined ? null : createHash('sha256').update(bytes).digest('hex');
const locked = err => ['EACCES', 'EPERM', 'EBUSY'].includes(err.code);

function checkPhysical(home, file, allowHardlink = false) {
  const relative = path.relative(home, file);
  const anchor = relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ? path.parse(file).root : home;
  let current = anchor;
  for (const part of path.relative(anchor, file).split(path.sep)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info) break;
    if (samePath(current, file) ? !info.isFile() || (!allowHardlink && info.nlink > 1) : !info.isDirectory()) {
      throw Object.assign(new Error('Linked or non-regular installation path: ' + current), { code: 'ELINK' });
    }
  }
}

// Materialize the whole write set before publishing its first file. The journal also survives
// an interrupted process. A conflicting user edit is preserved on both commit and restore.
class InstallPlan {
  constructor(home) {
    this.home = home;
    this.entries = new Map();
    this.applied = new Set();
    this.backupPath = null;
  }

  add(file, after, options = {}) {
    file = path.resolve(file);
    checkPhysical(this.home, file, options.hardlink);
    const before = Object.hasOwn(options, 'before') ? options.before : readOptional(file);
    const edit = typeof after === 'function' ? after : undefined;
    if (edit) after = edit(before);
    if (sameBytes(before, after)) return false;
    const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode;
    this.entries.set(file, { file, before, after, mode, edit, ...options });
    return true;
  }

  prepare() {
    if (!this.entries.size && !this.skillLink) return;
    checkPhysical(this.home, path.join(this.home, '.agents', 'compact-switch-install-backups', 'placeholder'));
    this.backupPath = installBackupDir(this.home, 'install-');
    const entries = [];
    for (const item of this.entries.values()) {
      if (item.edit) {
        checkPhysical(this.home, item.file, item.hardlink);
        item.mode = fs.statSync(item.file, { throwIfNoEntry: false })?.mode;
        item.before = readOptional(item.file);
        item.after = item.edit(item.before);
        if (sameBytes(item.before, item.after)) { this.entries.delete(item.file); continue; }
      }
      const { file, before, after, mode, hardlink } = item;
      if (before !== undefined) backupFile(this.home, this.backupPath, file, before);
      entries.push({ file, before: hashBytes(before), after: hashBytes(after), mode, hardlink });
    }
    // Verify the saved set together, including the manifest, before the first publish.
    const manifest = { home: this.home, entries, skillLink: this.skillLink, externalCodexHome: this.externalCodexHome ?? null };
    const file = path.join(this.backupPath, 'install.json');
    fs.writeFileSync(file, jsonBytes(manifest), { flag: 'wx', mode: 0o600 });
    if (!isDeepStrictEqual(readJsonFile(file), JSON.parse(JSON.stringify(manifest)))) throw new Error('Invalid install journal');
    verifyInstallBackups(this.backupPath, manifest);
  }

  check(item) {
    checkPhysical(this.home, item.file, item.hardlink);
    if (!sameBytes(readOptional(item.file), item.before)) throw new Error('Install target changed: ' + item.file);
  }

  publish(file) {
    const item = this.entries.get(file);
    if (!item) return false;
    this.check(item);
    const changed = publishFile(file, item.after, item.mode ?? item.sourceMode);
    if (changed) this.applied.add(file);
    return changed;
  }
}

function verifyInstallBackups(dir, { home, entries }) {
  for (const { file, before } of entries) {
    if (before === null) continue;
    const copy = path.join(dir, 'files', backupName(home, file).name);
    checkPhysical(dir, copy);
    if (hashBytes(fs.readFileSync(copy)) !== before) throw new Error('Install backup verification failed: ' + file);
  }
}

export function restoreInstall(dir, homeDir = os.homedir(), env = process.env, applied) {
  const home = path.resolve(homeDir);
  dir = path.resolve(dir);
  const base = path.join(home, '.agents', 'compact-switch-install-backups');
  if (!samePath(path.dirname(dir), base)) throw new Error('Expected an installation backup under ' + base);
  checkPhysical(home, path.join(dir, 'install.json'));
  const manifest = readJsonFile(path.join(dir, 'install.json'));
  if (!manifest || !samePath(home, manifest.home) || !Array.isArray(manifest.entries)) throw new Error('Invalid install journal');
  // Older journals relied on the caller's environment. New journals bind the only external
  // target to the exact config.toml beneath the Codex home selected at installation time.
  const outside = new Set();
  if (!Object.hasOwn(manifest, 'externalCodexHome')) {
    for (const file of extraCodexConfigs(home, env)) outside.add(pathKey(file));
  } else if (manifest.externalCodexHome !== null) {
    const root = manifest.externalCodexHome;
    if (typeof root !== 'string' || !path.isAbsolute(root) || !samePath(root, path.resolve(root))) {
      throw new Error('Invalid external Codex home in install journal');
    }
    outside.add(pathKey(path.join(root, 'config.toml')));
  }
  for (const { file } of manifest.entries) {
    const relative = path.relative(home, file);
    if ((!relative || relative.startsWith('..') || path.isAbsolute(relative)) && !outside.has(pathKey(file))) {
      throw new Error('Restore target outside installation: ' + file);
    }
  }
  verifyInstallBackups(dir, manifest);
  const restored = [], pending = [];
  for (const { file, before, after, mode, hardlink } of [...manifest.entries].reverse()) {
    if (applied && !applied.has(file)) continue;
    try {
      checkPhysical(home, file, hardlink);
      const current = hashBytes(readOptional(file));
      if (current === before) continue;
      if (current !== after) throw new Error('File changed after installation');
      if (before === null) fs.unlinkSync(file);
      else {
        const bytes = fs.readFileSync(path.join(dir, 'files', backupName(home, file).name));
        if (hashBytes(bytes) !== before) throw new Error('Backup changed during restoration');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        replaceBytes(file, bytes, mode & 0o777);
      }
      if (hashBytes(readOptional(file)) !== before) throw new Error('Restore verification failed');
      restored.push(file);
    } catch (err) {
      pending.push({ file, reason: err.message });
    }
  }
  if (manifest.skillLink && (!applied || applied.has(manifest.skillLink.file))) {
    const { file, target } = manifest.skillLink;
    if (!samePath(file, path.join(home, '.claude', 'skills', 'compact-switch'))) throw new Error('Invalid Claude skill link');
    try {
      checkPhysical(home, path.join(path.dirname(file), 'placeholder'));
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
        fs.symlinkSync(target, file, process.platform === 'win32' ? 'junction' : 'dir');
        restored.push(file);
      }
      if (!samePath(fs.readlinkSync(file), target)) throw new Error('Skill link changed');
    } catch (err) { pending.push({ file, reason: err.message }); }
  }
  return { ok: !pending.length, backupPath: dir, restored, pending };
}

function planRuntime(plan) {
  const root = compactSwitchRoots(plan.home).runtimeRoot;
  const digest = runtimeDigest(SRC_ROOT);
  for (const rel of RUNTIME_FILES) {
    const source = fromRel(SRC_ROOT, rel);
    plan.add(fromRel(root, rel), fs.readFileSync(source), { sourceMode: fs.statSync(source).mode });
  }
  const version = JSON.parse(fs.readFileSync(fromRel(SRC_ROOT, 'plugin.json'), 'utf8')).version;
  const meta = { name: 'compact-switch', version, runtimeDigest: digest, sourceRoot: path.resolve(SRC_ROOT, '..') };
  plan.add(path.join(root, 'repo-meta.json'), jsonBytes(meta));
  return { root, digest, version };
}

function publishRuntime(plan, { root, digest }) {
  for (const rel of [...RUNTIME_FILES, 'repo-meta.json']) plan.publish(fromRel(root, rel));
  if (runtimeDigest(root) !== digest) throw new Error('Deployed runtime digest differs from source');
}

// Antigravity runs hooks through `cmd /c` (Windows) or `sh -c` from the folder holding hooks.json. A relative,
// pure-ASCII script path keeps the Node path the only quoted token and the user name out of the command line.
function antigravityHookScript(registrationRoot, runtimeRoot) {
  const script = path.join(runtimeRoot, 'hooks', 'hook-runner.mjs');
  const relative = path.relative(registrationRoot, script);
  if (isPureAscii(relative)) return relative.split(path.sep).join('/');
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
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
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
  if (hashBytes(fs.readFileSync(backup)) !== hashBytes(previous)) throw new Error(`Install backup verification failed: ${file}`);
}

// One backup folder per install step, made on first use, with restore.json listing what it holds.
function backupRecorder(home, prefix, preparedDir) {
  let dir = null;
  const files = [];
  const notes = {};
  const open = () => {
    if (dir) return;
    dir = preparedDir ? preparedDir() : installBackupDir(home, prefix);
  };
  const list = () => writeJsonAtomically(path.join(dir, 'restore.json'), { files, ...notes });
  return {
    get path() { return dir; },
    save(file, previous) {
      open();
      if (!preparedDir) backupFile(home, dir, file, previous);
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

function planAntigravityApp(plan, nodeExec) {
  if (!path.isAbsolute(nodeExec)) throw new TypeError('App installation requires an absolute Node executable path');
  nodeExec = safeRealpath(nodeExec);
  const home = plan.home;
  const runtime = planRuntime(plan);
  const targetRoot = runtime.root;
  const registrationRoot = compactSwitchRoots(home).antigravityRoot;
  const registration = (rel, bytes) => plan.add(fromRel(registrationRoot, rel), bytes);
  for (const rel of REGISTRATION_FILES) registration(rel, fs.readFileSync(fromRel(SRC_ROOT, rel)));
  const hookCmd = `"${nodeExec}" ${antigravityHookScript(registrationRoot, targetRoot)}`;
  registration('hooks.json', jsonBytes({
    'compact-switch-guard': Object.fromEntries(['SessionStart', 'PreInvocation', 'Stop'].map(event =>
      [event, [{ type: 'command', command: `${hookCmd} --event ${event}`, timeout: 5 }]])),
  }));
  const mcpServerPath = path.join(targetRoot, 'src', 'mcp-server.mjs');
  registration('mcp_config.json', jsonBytes({ mcpServers: { 'compact-switch': { command: nodeExec, args: [mcpServerPath] } } }));
  const manifestPath = appCompactManifestPath(registrationRoot);
  const previous = readJsonFile(manifestPath);
  const installed = runtime.version + '-' + runtime.digest;
  const marker = previous?.env?.COMPACT_SWITCH_SIDECAR_REV;
  // A matching cold-start revision belongs to the already installed bytes. Repairing drift
  // returns to the deterministic installation revision even if the old manifest claims otherwise.
  const cold = typeof marker === 'string' && new RegExp('^\\d+-' + escapeRegExp(installed) + '-[A-Za-z0-9_-]+$').test(marker);
  const sameDeployment = DIGEST_FILES.every(rel => !plan.entries.has(fromRel(targetRoot, rel)));
  const revision = sameDeployment && cold ? marker : installed;
  const manifest = buildAppCompactManifest({ pluginRoot: targetRoot, nodeExec, revision });
  if (!isDeepStrictEqual(previous, manifest)) plan.add(manifestPath, jsonBytes(manifest));
  const config = path.join(home, '.gemini', 'config', 'config.json');
  checkPhysical(home, config);
  const original = readOptional(config);
  const text = original === undefined ? '{}' : original.toString('utf8');
  plan.add(config, Buffer.from(enabledSidecarConfig(text)));

  return () => {
    publishRuntime(plan, runtime);
    for (const rel of [...REGISTRATION_FILES, 'hooks.json', 'mcp_config.json']) plan.publish(fromRel(registrationRoot, rel));
    const item = plan.entries.get(config);
    if (item) plan.check(item);
    const sidecarConfig = enableAppCompactSidecar({ homeDir: home, plannedBytes: original ?? null });
    if (sidecarConfig.changed) plan.applied.add(config);
    plan.publish(manifestPath);
    return { ok: true, version: runtime.version, runtimeDigest: runtime.digest, revision,
      targetRoot, registrationRoot, nodeExec, mcpServerPath, manifestPath, sidecarConfig };
  };
}

function executePlan(plan, apply, env) {
  try { plan.prepare(); } catch (error) {
    error.backupPath = plan.backupPath;
    throw error;
  }
  try {
    return { ...apply(), backupPath: plan.backupPath };
  } catch (error) {
    error.backupPath = plan.backupPath;
    if (plan.backupPath) {
      try { error.recovery = restoreInstall(plan.backupPath, plan.home, env, plan.applied); }
      catch (restoreError) { error.recovery = { ok: false, error: restoreError.message }; }
    }
    throw error;
  }
}

export function installAntigravityAppPlugin({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  nodeExec = process.execPath,
} = {}) {
  const plan = new InstallPlan(path.resolve(homeDir));
  return executePlan(plan, planAntigravityApp(plan, nodeExec));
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

function parseJsonBytes(bytes) {
  try {
    return JSON.parse(bytes?.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

function readJsonFile(file) {
  try { return parseJsonBytes(fs.readFileSync(file)); } catch { return undefined; }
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
function planClaudePlugin(plan, pluginRoot, files) {
  const shipped = new Set(files.map(({ rel }) => pathKey(fromRel(pluginRoot, rel))));
  const changes = [];
  for (const { rel, contents } of files) {
    const file = fromRel(pluginRoot, rel);
    if (plan.add(file, contents)) changes.push(file);
  }
  if (fs.existsSync(pluginRoot)) {
    for (const file of listTree(pluginRoot).files) {
      if (!shipped.has(pathKey(file)) && plan.add(file, undefined)) changes.push(file);
    }
  }
  return () => {
    for (const file of changes) {
      const item = plan.entries.get(file);
      if (item.after !== undefined) plan.publish(file);
      else {
        plan.check(item);
        fs.unlinkSync(file);
        plan.applied.add(file);
      }
    }
    pruneEmptyDirs(pluginRoot, changes.map(file => path.relative(pluginRoot, file).split(path.sep).join('/')));
    return changes.length > 0;
  };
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
function planClaudeInstall(plan, { claudeExe, allowDowngrade = false }) {
  const home = plan.home;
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
  const backup = backupRecorder(home, 'claude-', () => plan.backupPath);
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
  for (const [file, edit] of [[configPath, configEdit], [settingsPath, settingsEdit]]) {
    plan.add(file, bytes => edit(bytes) ?? bytes);
  }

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
  const publishPlugin = kept ? () => false : planClaudePlugin(plan, pluginRoot, files);
  for (const { file } of retire) plan.add(file, undefined);
  if (skillLink !== undefined) plan.skillLink = { file: skillDir, target: skillLink };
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
    plan.add(marketplacePath, jsonBytes(nextMarket));

  return () => {
    try {
      const pluginChanged = publishPlugin();
      plan.publish(marketplacePath);

      // The configs, each read again just before its write. When the second write fails, the first is put back
      // unless something else has written it since.
      const written = [];
      try {
        for (const file of [configPath, settingsPath]) {
          const item = plan.entries.get(file);
          if (!item) continue;
          plan.check(item);
          if (item.before !== undefined) backup.save(file, item.before);
          plan.publish(file);
          written.push({ file, previous: item.before, ours: item.after });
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
        plan.check(plan.entries.get(file));
        backup.save(file, previous);
        fs.unlinkSync(file);
        plan.applied.add(file);
      }
      if (skillLink !== undefined) {
        if (!samePath(fs.readlinkSync(skillDir), skillLink)) throw new Error('Claude skill link changed during installation');
        backup.note('skillLink', { path: path.relative(home, skillDir), target: skillLink });
        fs.unlinkSync(skillDir);
        plan.applied.add(skillDir);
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
    } catch (error) {
      Object.assign(error, { backupPath: backup.path, rolledBack });
      throw error;
    }
  };
}

export function installClaudeCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(), ...options
} = {}) {
  const plan = new InstallPlan(path.resolve(homeDir));
  const apply = planClaudeInstall(plan, options);
  const result = executePlan(plan, () => ({ claude: apply() }));
  return { ...result.claude, backupPath: result.backupPath, installBackupPath: result.backupPath };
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

function planHostInstall(plan, { localAppData, nodeExec = process.execPath, env = process.env }) {
  const home = plan.home;
  const applyApp = planAntigravityApp(plan, nodeExec);
  nodeExec = safeRealpath(nodeExec);
  const { runtimeRoot } = compactSwitchRoots(home);
  const mcpServerPath = fromRel(runtimeRoot, 'src/mcp-server.mjs');
  const binDir = path.join(home, '.local', 'bin');
  const { cmdContent, ps1Content } = buildCliShims({ nodeExec });
  const cmdShimPath = path.join(binDir, 'compact-switch.cmd');
  const ps1ShimPath = path.join(binDir, 'compact-switch.ps1');
  plan.add(cmdShimPath, Buffer.from(cmdContent, 'ascii'));
  plan.add(ps1ShimPath, Buffer.from(ps1Content, 'ascii'));
  const agy = path.join(binDir, 'agy.cmd');
  plan.add(agy, bytes => repairedAgyBytes(bytes, localAppData ?? path.join(home, 'AppData', 'Local')));

  const codexDir = path.join(home, '.codex');
  const codexMounted = fs.statSync(codexDir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const codexConfigPath = codexMounted ? path.join(codexDir, 'config.toml') : null;
  const codexSkillPath = codexMounted ? fromRel(codexDir, SKILL_FILE) : null;
  const extra = extraCodexConfigs(home, env).filter(file => fs.existsSync(file));
  if (env.CODEX_HOME?.trim()) {
    const root = path.resolve(env.CODEX_HOME.trim());
    const relative = path.relative(home, root);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) plan.externalCodexHome = root;
  }
  const configs = [...(codexMounted ? [codexConfigPath] : []), ...extra];
  for (const file of configs) {
    plan.add(file, bytes => {
      let text = bytes?.toString('utf8') ?? '';
      if (file === codexConfigPath) text = upsertCodexConfigToml(text, { nodeExec, mcpServerPath });
      return Buffer.from(repointLegacyMcpServers(text, { homeDir: home }));
    }, { hardlink: true });
  }
  if (codexSkillPath) plan.add(codexSkillPath, fs.readFileSync(fromRel(SRC_ROOT, SKILL_FILE)));

  return () => {
    const app = applyApp();
    plan.publish(cmdShimPath);
    plan.publish(ps1ShimPath);
    const agyCmdRepaired = plan.publish(agy);
    const codexBackup = backupRecorder(home, 'codex-');
    for (const file of configs) {
      const item = plan.entries.get(file);
      if (!item) continue;
      plan.check(item);
      if (item.before !== undefined) codexBackup.save(file, item.before);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      replaceBytes(file, item.after, item.mode ?? 0o600);
      plan.applied.add(file);
    }
    if (codexSkillPath) plan.publish(codexSkillPath);
    return { ...app, binDir, cmdShimPath, ps1ShimPath, agyCmdRepaired, codexMounted, codexConfigPath, codexSkillPath,
      codexHomes: extra.map(file => ({ file, changed: plan.entries.has(file) })), codexBackupPath: codexBackup.path };
  };
}

export function installAntigravityCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(), ...options
} = {}) {
  const plan = new InstallPlan(path.resolve(homeDir));
  return executePlan(plan, planHostInstall(plan, options), options.env);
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
function planRetirement(plan, env, listProcesses) {
  const home = plan.home;
  const legacyRoot = compactSwitchRoots(home).antigravityRoot;
  // On a retirement-only retry, no host write needs a backup before checking the gates.
  const retirement = plan.entries.size || plan.skillLink ? plan : new InstallPlan(home);
  const result = { retired: [], pending: [], references: [], processes: [], deferred: [], backupPath: null, skipped: [] };
  const files = [];
  const skip = (rel, reason) => {
    result.pending.push(rel);
    result.skipped.push({ file: rel, reason });
  };
  for (const rel of LEGACY_APP_FILES) {
    const file = fromRel(legacyRoot, rel);
    try {
      if (retirement.add(file, undefined)) files.push({ file, rel });
    } catch (err) {
      if (!locked(err) && err.code !== 'ELINK') throw err;
      skip(rel, err.code);
    }
  }

  function blocked() {
    const code = legacyCodePattern(home);
    const shims = ['compact-switch.cmd', 'compact-switch.ps1'].map(name => path.join(home, '.local', 'bin', name));
    const hooks = path.join(legacyRoot, 'hooks.json');
    const mcp = path.join(legacyRoot, 'mcp_config.json');
    const sidecar = appCompactManifestPath(legacyRoot);
    const referencesLegacy = file => {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); }
      catch (err) { return err.code !== 'ENOENT' || [mcp, sidecar, hooks].includes(file); }
      if (code.test(text) || (shims.includes(file) && LEGACY_SHIM_REFERENCE.test(text))) return true;
      if (![mcp, sidecar, hooks].includes(file)) return false;
      try {
        const doc = JSON.parse(text);
        const runtime = compactSwitchRoots(home).runtimeRoot;
        const pointsTo = (entry, rel) => {
          if (typeof entry !== 'string') return false;
          const target = path.resolve(legacyRoot, entry);
          const expected = fromRel(runtime, rel);
          checkPhysical(home, expected);
          return samePath(target, expected) && fs.statSync(expected).isFile();
        };
        if (file === hooks) {
          const group = doc['compact-switch-guard'];
          for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
            const match = /^"[^"]+"\s+(?:"([^"]+)"|(\S+))\s+--event (\w+)$/.exec(group?.[event]?.[0]?.command);
            if (!match || match[3] !== event || !pointsTo(match[1] ?? match[2], 'hooks/hook-runner.mjs')) return true;
          }
          return Object.values(doc).some(group => Object.values(group).some(entries =>
            entries.some(entry => LEGACY_HOOK_REFERENCE.test(entry.command) || code.test(entry.command))));
        }
        if (file === sidecar && !pointsTo(doc.args?.[0], 'bin/app-auto-compact.mjs')) return true;
        if (file === mcp) {
          const server = doc.mcpServers?.['compact-switch'];
          if (!pointsTo(server?.args?.[0], 'src/mcp-server.mjs')) return true;
          const card = server.env?.COMPACT_SWITCH_CARD_HTML ?? path.resolve(path.dirname(server.args[0]), '../ui/compact-card.html');
          if (!pointsTo(card, 'ui/compact-card.html')) return true;
        }
        const servers = file === sidecar ? [doc] : Object.values(doc.mcpServers);
        return servers.some(server => [server.command, ...server.args ?? [], server.env?.COMPACT_SWITCH_CARD_HTML]
          .filter(arg => typeof arg === 'string').some(arg => code.test(path.resolve(legacyRoot, arg))));
      } catch { return true; }
    };
    result.references = [
      path.join(home, '.claude', 'settings.json'), path.join(home, '.claude.json'), path.join(home, '.codex', 'config.toml'),
      ...extraCodexConfigs(home, env), ...shims, mcp, sidecar, hooks,
    ].filter(referencesLegacy);
    if (result.references.length) {
      result.deferred.push('references');
      return true;
    }
    const running = listProcesses();
    if (!Array.isArray(running)) result.deferred.push('process_check_failed');
    else {
      const root = legacyRootPattern(home);
      result.processes = running.filter(row => row?.pid !== process.pid && typeof row?.command === 'string' &&
        root.test(row.command)).map(({ pid, name, command }) => ({ pid, name, command: command.slice(0, 300) }));
      if (result.processes.length) result.deferred.push('processes');
    }
    return result.deferred.length > 0;
  }

  return () => {
    if (!files.length || blocked()) return result;
    if (retirement !== plan) {
      try { retirement.prepare(); } finally { plan.backupPath = retirement.backupPath; }
      if (blocked()) return result;
    }
    result.backupPath = plan.backupPath;
    for (const { rel, file } of files) {
      try {
        retirement.check(retirement.entries.get(file));
        fs.unlinkSync(file);
        plan.applied.add(file);
        result.retired.push(rel);
      } catch (err) {
        skip(rel, err.code || err.message);
      }
    }
    pruneEmptyDirs(legacyRoot, result.retired);
    return result;
  };
}

export function retireLegacyAppRuntime({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(), env = process.env, listProcesses = listProcessCommandLines,
} = {}) {
  const plan = new InstallPlan(path.resolve(homeDir));
  const apply = planRetirement(plan, env, listProcesses);
  plan.prepare();
  return apply();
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
  const home = path.resolve(homeDir);
  let plan = new InstallPlan(home);
  let applyClaude;
  let claude;
  if (skipClaude) claude = { skipped: true };
  else if (fs.existsSync(path.join(home, '.claude')) || fs.existsSync(path.join(home, '.claude.json'))) {
    try { applyClaude = planClaudeInstall(plan, { claudeExe, allowDowngrade }); }
    catch (error) {
      plan = new InstallPlan(home);
      claude = { ok: false, error: error.message, backupPath: null, rolledBack: [] };
    }
  }
  const applyHosts = planHostInstall(plan, { localAppData, nodeExec, env });
  const retire = planRetirement(plan, env, listProcesses ?? listProcessCommandLines);
  return executePlan(plan, () => {
    const res = applyHosts();
    if (applyClaude) {
      const appliedHosts = new Set(plan.applied);
      try {
        claude = applyClaude();
      } catch (error) {
        const appliedClaude = new Set([...plan.applied].filter(file => !appliedHosts.has(file)));
        let recovery;
        if (appliedClaude.size) {
          try { recovery = restoreInstall(plan.backupPath, home, env, appliedClaude); }
          catch (restoreError) { recovery = { ok: false, error: restoreError.message }; }
        }
        claude = { ok: false, error: error.message, backupPath: plan.backupPath, recovery,
          rolledBack: [...new Set([...(error.rolledBack ?? []), ...(recovery?.restored ?? [])])] };
      }
    }
    const legacyRuntime = retire();
    const retry = legacyRuntime.pending.length || legacyRuntime.deferred.length || claude?.ok === false
      ? 'Resolve the listed failures or old references, reload affected hosts, then rerun node antigravity/install.mjs.' : null;
    return { ...res, claude, legacyRuntime, retry };
  }, env);
}

function planAntigravityRuntimeRevision(plan, runtime) {
  const { antigravityRoot } = compactSwitchRoots(plan.home);
  const pluginPath = path.join(antigravityRoot, 'plugin.json');
  const manifestPath = appCompactManifestPath(antigravityRoot);
  try {
    checkPhysical(plan.home, pluginPath);
    checkPhysical(plan.home, manifestPath);
  } catch (error) {
    if (error.code === 'ELINK') return;
    throw error;
  }
  const pluginBefore = readOptional(pluginPath);
  const manifestBefore = readOptional(manifestPath);
  const plugin = parseJsonBytes(pluginBefore);
  const manifest = parseJsonBytes(manifestBefore);
  const registration = inspectAppCompactRegistration({ manifest, plugin, runtimeRoot: runtime.root });
  if (!registration) return;
  const versionChanged = plugin.version !== runtime.version;
  if (versionChanged) plan.add(pluginPath, jsonBytes({ ...plugin, version: runtime.version }), { before: pluginBefore });
  const installed = `${runtime.version}-${runtime.digest}`;
  const runtimeChanged = DIGEST_FILES.some(rel => plan.entries.has(fromRel(runtime.root, rel)));
  if (registration.revision !== installed && (registration.deployment !== installed || versionChanged || runtimeChanged)) {
    manifest.env.COMPACT_SWITCH_SIDECAR_REV = installed;
    plan.add(manifestPath, jsonBytes(manifest), { before: manifestBefore });
  }
  if (!plan.entries.has(pluginPath) && !plan.entries.has(manifestPath)) return;
  return () => {
    plan.check({ file: pluginPath, before: pluginBefore });
    plan.check({ file: manifestPath, before: manifestBefore });
    plan.publish(pluginPath);
    plan.publish(manifestPath);
  };
}

/** Publish the host-neutral runtime and refresh its existing Antigravity registration. */
export function installCompactSwitchRuntime({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
} = {}) {
  const plan = new InstallPlan(path.resolve(homeDir));
  const runtime = planRuntime(plan);
  const publishRegistration = planAntigravityRuntimeRevision(plan, runtime);
  return executePlan(plan, () => {
    publishRuntime(plan, runtime);
    publishRegistration?.();
    return { targetRoot: runtime.root, changed: plan.applied.size > 0 };
  });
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
  let result;
  try {
    if (process.argv[2] === '--restore') {
      result = restoreInstall(process.argv[3], process.env.USERPROFILE || process.env.HOME || os.homedir());
      if (!result.ok) process.exitCode = 1;
    } else if (process.argv.includes('--claude-only')) result = installClaudeCompactSwitch({ allowDowngrade });
    else {
      result = installCompactSwitch({ allowDowngrade, skipClaude: process.argv.includes('--skip-claude') });
      result.mcpRefresh = await refreshAntigravityMcpServer(process.env);
      if (!result.mcpRefresh.refreshed) result.hostAction = 'Reload Antigravity and verify the running sidecar version and digest.';
    }
  } catch (error) {
    result = { ok: false, error: error.message, backupPath: error.backupPath ?? null, recovery: error.recovery,
      rolledBack: error.rolledBack, retry: 'Resolve the reported error and rerun the installer.' };
    process.exitCode = 1;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
