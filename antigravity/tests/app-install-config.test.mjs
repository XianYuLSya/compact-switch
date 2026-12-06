import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  installAntigravityAppPlugin, installAntigravityCompactSwitch, installCompactSwitch, repointLegacyMcpServers,
  retireLegacyAppRuntime,
} from '../install.mjs';
import { editCompactSwitchSidecar, enableAppCompactSidecar } from '../install-sidecar-config.mjs';

const name = 'compact-switch/app-auto-compact';
const SOURCE = fileURLToPath(new URL('..', import.meta.url));
const CODE = ['src/core.mjs', 'src/app-handover.mjs', 'src/mcp-server.mjs', 'src/mcp-runtime.mjs', 'hooks/hook-runner.mjs',
  'hooks/claude-hook.mjs', 'bin/compact-cli.mjs', 'bin/cli-auto-compact.mjs', 'bin/app-auto-compact.mjs',
  'bin/handover-reconciler.mjs', 'ui/compact-card.html'];
const LEGACY_REFERENCE = /\.gemini[\\/]+config[\\/]+plugins[\\/]+compact-switch[\\/]+(?:src|bin|hooks|ui)[\\/]/i;
const tree = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort();
const snapshot = root => Object.fromEntries(tree(root).map(rel => [rel, fs.readFileSync(path.join(root, rel), 'utf8')]));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function fixture(t, text) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-config-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const file = path.join(homeDir, '.gemini', 'config', 'config.json');
  if (text !== undefined) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  return { homeDir, file };
}

test('creates a missing config and is idempotent', t => {
  const { homeDir, file } = fixture(t);
  assert.equal(enableAppCompactSidecar({ homeDir }).changed, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sidecars[name].enabled, true);
  const before = fs.statSync(file);
  assert.equal(enableAppCompactSidecar({ homeDir }).changed, false);
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
});

test('full installation writes the Antigravity and Codex skills without overwriting a shared skill', t => {
  const { homeDir } = fixture(t);
  const skillFile = path.join('skills', 'compact-switch', 'SKILL.md');
  const sharedSkill = path.join(homeDir, '.agents', skillFile);
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  fs.mkdirSync(path.dirname(sharedSkill), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'));
  fs.writeFileSync(sharedSkill, 'the existing shared skill\n');

  const result = installAntigravityCompactSwitch({ homeDir, localAppData });
  assert.equal(result.codexMounted, true);
  assert.match(fs.readFileSync(result.codexConfigPath, 'utf8'), /\[mcp_servers\.compact-switch\]/);
  assert.deepEqual(fs.readFileSync(result.codexSkillPath), fs.readFileSync(path.join(result.targetRoot, skillFile)));
  assert.equal(fs.readFileSync(sharedSkill, 'utf8'), 'the existing shared skill\n');
});

// Lay out a home as the releases that kept their code beside the Antigravity manifests left it.
function seedLegacyInstall(homeDir) {
  const legacy = path.join(homeDir, '.gemini', 'config', 'plugins', 'compact-switch');
  const put = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  for (const rel of [...CODE, 'plugin.json', 'assets/logo.svg', 'skills/compact-switch/SKILL.md']) {
    put(path.join(legacy, rel), fs.readFileSync(path.join(SOURCE, rel)));
  }
  put(path.join(legacy, 'repo-meta.json'), JSON.stringify({ name: 'compact-switch', version: '1.4.0', sourceRoot: 'old' }));
  put(path.join(legacy, 'src', 'notes.txt'), 'not installed by compact-switch');
  const node = process.execPath;
  const server = path.join(legacy, 'src', 'mcp-server.mjs');
  put(path.join(legacy, 'hooks.json'), JSON.stringify({ 'compact-switch-guard': Object.fromEntries(
    ['SessionStart', 'PreInvocation', 'Stop'].map(event =>
      [event, [{ type: 'command', command: `"${node}" hooks/hook-runner.mjs --event ${event}`, timeout: 5 }]])) }));
  put(path.join(legacy, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'compact-switch': { command: node, args: [server] } } }));
  put(path.join(legacy, 'sidecars', 'app-auto-compact', 'sidecar.json'), JSON.stringify({
    command: node, args: [path.join(legacy, 'bin', 'app-auto-compact.mjs')],
    env: { COMPACT_SWITCH_SIDECAR_REV: '1.4.0-legacy' }, restart_policy: 'on-failure',
    display_name: 'Compact Switch App Auto Compact', description: 'Process the App compact requests for this plugin.',
  }));
  put(path.join(homeDir, '.gemini', 'config', 'config.json'), JSON.stringify({ plugins: { 'compact-switch': { enabled: true } },
    sidecars: { [name]: { enabled: true, projectId: 'fixture-project', schemaVersion: 1 } } }));
  const claudeHook = { type: 'command', command: node, args: [path.join(legacy, 'hooks', 'claude-hook.mjs')], timeout: 5 };
  put(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [claudeHook] }] } }));
  put(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {
    'compact-switch': { type: 'stdio', command: node, args: [server, '--host', 'claude'] }, other: { command: 'other' },
  } }));
  const codexBlock = ['[mcp_servers.compact-switch]', `command = ${JSON.stringify(node)}`,
    `args = [${JSON.stringify(server)}, "--host", "codex"]`];
  put(path.join(homeDir, '.codex', 'config.toml'),
    ['model = "fixture"', '', ...codexBlock, '', '[mcp_servers.other]', 'command = "other"', ''].join('\n'));
  // A FutureAide Codex home that also runs the old copy.
  put(path.join(homeDir, '.agents', 'codex-homes', 'codex1', 'config.toml'), ['model = "pooled"', '', ...codexBlock, ''].join('\n'));
  put(path.join(homeDir, '.local', 'bin', 'compact-switch.cmd'),
    '@echo off\r\n"node" "%USERPROFILE%\\.gemini\\config\\plugins\\compact-switch\\bin\\compact-cli.mjs" %*\r\n');
  return legacy;
}

// What migration tests pass: no $CODEX_HOME, and no running process from the old copy (one test drives the real listing).
const quiet = { env: {}, listProcesses: () => [] };

test('full installation moves a Gemini-hosted install to the neutral runtime and is idempotent', t => {
  const homeDir = path.join(fixture(t).homeDir, '中文用户');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const legacy = seedLegacyInstall(homeDir);
  const oldCodex = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'));
  const pooledPath = path.join(homeDir, '.agents', 'codex-homes', 'codex1', 'config.toml');
  const oldPooled = fs.readFileSync(pooledPath, 'utf8');
  const result = installCompactSwitch({ homeDir, localAppData, nodeExec: process.execPath, claudeExe: false, ...quiet });
  const runtime = path.join(homeDir, '.agents', 'compact-switch', 'plugin');
  assert.equal(result.targetRoot, runtime);
  assert.equal(result.registrationRoot, legacy);
  // Antigravity keeps its manifests, logo and skill there; a file the installer never wrote stays too.
  assert.deepEqual(tree(legacy), ['assets/logo.svg', 'hooks.json', 'mcp_config.json', 'plugin.json',
    'sidecars/app-auto-compact/sidecar.json', 'skills/compact-switch/SKILL.md', 'src/notes.txt']);
  for (const rel of [...CODE, 'skills/compact-switch/SKILL.md']) {
    assert.deepEqual(fs.readFileSync(path.join(runtime, rel)), fs.readFileSync(path.join(SOURCE, rel)));
  }
  const node = fs.realpathSync(process.execPath);
  const server = path.join(runtime, 'src', 'mcp-server.mjs');
  assert.deepEqual(readJson(path.join(legacy, 'mcp_config.json')).mcpServers['compact-switch'], { command: node, args: [server] });
  const sidecar = readJson(result.manifestPath);
  assert.deepEqual(sidecar.args, [path.join(runtime, 'bin', 'app-auto-compact.mjs')]);
  assert.equal(sidecar.env.COMPACT_SWITCH_SIDECAR_REV, '1.4.0-legacy');
  assert.deepEqual(readJson(path.join(homeDir, '.gemini', 'config', 'config.json')).sidecars[name],
    { enabled: true, projectId: 'fixture-project', schemaVersion: 1 });
  // Codex, the FutureAide Codex home and the CLI shims use the neutral runtime; replaced configs are backed up.
  const codex = fs.readFileSync(result.codexConfigPath, 'utf8');
  assert.match(codex, /^model = "fixture"$/m);
  assert.match(codex, /^\[mcp_servers\.other\]$/m);
  assert.ok(codex.includes(`args = [${JSON.stringify(server)}, "--host", "codex"]`));
  const legacyServer = JSON.stringify(path.join(legacy, 'src', 'mcp-server.mjs'));
  assert.equal(fs.readFileSync(pooledPath, 'utf8'), oldPooled.replace(legacyServer, JSON.stringify(server)));
  assert.deepEqual(result.codexHomes, [{ file: pooledPath, changed: true }]);
  assert.deepEqual(fs.readFileSync(path.join(result.codexBackupPath, 'files', '.codex', 'config.toml')), oldCodex);
  assert.equal(fs.readFileSync(path.join(result.codexBackupPath, 'files', path.relative(homeDir, pooledPath)), 'utf8'), oldPooled);
  assert.match(fs.readFileSync(result.cmdShimPath, 'utf8'), /"%USERPROFILE%\\\.agents\\compact-switch\\plugin\\bin\\compact-cli\.mjs"/);
  // Claude runs the in-process plugin; the Node hook and server registered from the old copy are gone.
  const settings = readJson(path.join(homeDir, '.claude', 'settings.json'));
  assert.equal(settings.hooks, undefined);
  assert.equal(settings.enabledPlugins['compact-switch@work-workflow'], true);
  assert.deepEqual(readJson(path.join(homeDir, '.claude.json')).mcpServers, { other: { command: 'other' } });
  const market = path.join(homeDir, '.claude', 'local-plugins');
  assert.deepEqual(result.claude.registration, { status: 'skipped', reason: 'disabled',
    command: `claude plugin install compact-switch --marketplace ${/\s/.test(market) ? `"${market}"` : market} --scope user` });
  // Nothing managed names the old copy any more, so it moved to a recoverable backup.
  for (const file of [path.join(homeDir, '.claude', 'settings.json'), path.join(homeDir, '.claude.json'), pooledPath,
    result.codexConfigPath, result.cmdShimPath, result.ps1ShimPath, path.join(legacy, 'mcp_config.json'), result.manifestPath]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), LEGACY_REFERENCE);
  }
  assert.deepEqual(result.legacyRuntime.deferred, []);
  assert.deepEqual(result.legacyRuntime.pending, []);
  assert.deepEqual([...result.legacyRuntime.retired].sort(), [...CODE, 'repo-meta.json'].sort());
  for (const rel of CODE) {
    const backup = path.join(result.legacyRuntime.backupPath, 'files', path.relative(homeDir, legacy), ...rel.split('/'));
    assert.deepEqual(fs.readFileSync(backup), fs.readFileSync(path.join(SOURCE, rel)));
  }
  // Antigravity runs each hook from its plugin folder through the platform shell.
  const hooks = readJson(path.join(legacy, 'hooks.json'))['compact-switch-guard'];
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:FUTUREAIDE_|COMPACT_SWITCH_|ANTIGRAVITY_)/i.test(key))), HOME: homeDir, USERPROFILE: homeDir };
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
    assert.match(hooks[event][0].command, new RegExp(` \\.\\./\\.\\./\\.\\./\\.\\./\\.agents/compact-switch/plugin/hooks/hook-runner\\.mjs --event ${event}$`));
    const output = childProcess.execSync(hooks[event][0].command, {
      cwd: legacy, env, input: '{}', encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    assert.equal(typeof JSON.parse(output), 'object');
  }
  const before = snapshot(homeDir);
  const again = installCompactSwitch({ homeDir, localAppData, nodeExec: process.execPath, claudeExe: false, ...quiet });
  assert.deepEqual(again.legacyRuntime.retired, []);
  assert.equal(again.claude.changed, false);
  assert.equal(again.codexBackupPath, null);
  assert.deepEqual(snapshot(homeDir), before);
});

test('the old copy stays while a managed host config still names it', t => {
  const homeDir = path.join(fixture(t).homeDir, 'home');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const legacy = seedLegacyInstall(homeDir);
  installAntigravityAppPlugin({ homeDir, nodeExec: process.execPath });
  const deferred = retireLegacyAppRuntime({ homeDir, ...quiet });
  assert.deepEqual(deferred.retired, []);
  assert.equal(deferred.backupPath, null);
  assert.deepEqual(deferred.deferred, ['references']);
  assert.deepEqual(deferred.references.map(file => path.relative(homeDir, file)).sort(), [path.join('.claude', 'settings.json'),
    '.claude.json', path.join('.codex', 'config.toml'), path.join('.agents', 'codex-homes', 'codex1', 'config.toml'),
    path.join('.local', 'bin', 'compact-switch.cmd')].sort());
  for (const rel of CODE) assert.ok(fs.existsSync(path.join(legacy, rel)));
  // A hooks.json that still runs the hook relative to the old copy counts as well.
  const relativeHook = { g: { Stop: [{ type: 'command', command: 'node hooks/hook-runner.mjs --event Stop' }] } };
  fs.writeFileSync(path.join(legacy, 'hooks.json'), JSON.stringify(relativeHook));
  installCompactSwitch({ homeDir, localAppData, nodeExec: process.execPath, claudeExe: false, ...quiet });
  fs.writeFileSync(path.join(legacy, 'src', 'core.mjs'), 'reappeared');
  fs.writeFileSync(path.join(legacy, 'hooks.json'), JSON.stringify(relativeHook));
  assert.deepEqual(retireLegacyAppRuntime({ homeDir, ...quiet }).references, [path.join(legacy, 'hooks.json')]);
  const done = installCompactSwitch({ homeDir, localAppData, nodeExec: process.execPath, claudeExe: false, ...quiet });
  assert.deepEqual(done.legacyRuntime.retired, ['src/core.mjs']);
  assert.deepEqual(fs.readdirSync(path.join(legacy, 'src')), ['notes.txt']);
  for (const dir of ['bin', 'hooks', 'ui']) assert.equal(fs.existsSync(path.join(legacy, dir)), false);
});

test('other Codex homes only have the entries that run the old copy re-pointed, each backed up first', t => {
  const base = fixture(t).homeDir;
  const homeDir = path.join(base, 'home');
  const legacy = path.join(homeDir, '.gemini', 'config', 'plugins', 'compact-switch');
  const runtime = path.join(homeDir, '.agents', 'compact-switch', 'plugin');
  const put = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const escaped = file => JSON.stringify(file).slice(1, -1);
  const pool = path.join(homeDir, '.agents', 'codex-homes');
  // A FutureAide Codex home: escaped paths, a sub-table, CRLF line ends and a server of its own.
  const pooled = ['model = "x"', '', '[mcp_servers.compact-switch]', 'command = "node"',
    `args = ["${escaped(path.join(legacy, 'src', 'mcp-server.mjs'))}", "--host", "codex"]`, 'startup_timeout_sec = 30', '',
    '[mcp_servers.compact-switch.env]', `COMPACT_SWITCH_CARD_HTML = "${escaped(path.join(legacy, 'ui', 'compact-card.html'))}"`, '',
    '[mcp_servers.other]', 'command = "other"', `args = ["${escaped(path.join(base, 'elsewhere', 'tool.mjs'))}"]`, ''].join('\r\n');
  put(path.join(pool, 'codex1', 'config.toml'), pooled);
  // A home whose compact-switch runs something else, and a home without a config.
  const foreign = ['[mcp_servers.compact-switch]', 'command = "node"', 'args = ["/opt/other/mcp-server.mjs"]', ''].join('\n');
  put(path.join(pool, 'codex2', 'config.toml'), foreign);
  fs.mkdirSync(path.join(pool, 'empty'), { recursive: true });
  // $CODEX_HOME outside the home, spelling the path with forward slashes.
  const codexHome = path.join(base, 'codex-home');
  const slash = file => file.split(path.sep).join('/');
  const slashed = ['[mcp_servers.compact-switch]', 'command = "node"',
    `args = ["${slash(path.join(legacy, 'src', 'mcp-server.mjs'))}"]`, ''].join('\n');
  put(path.join(codexHome, 'config.toml'), slashed);
  const options = { homeDir, localAppData: path.join(homeDir, 'AppData', 'Local'), env: { CODEX_HOME: codexHome } };

  const result = installAntigravityCompactSwitch(options);
  assert.equal(fs.readFileSync(path.join(pool, 'codex1', 'config.toml'), 'utf8'), pooled.split(escaped(legacy)).join(escaped(runtime)));
  assert.equal(fs.readFileSync(path.join(pool, 'codex2', 'config.toml'), 'utf8'), foreign);
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), slashed.replace(slash(legacy), slash(runtime)));
  assert.deepEqual(result.codexHomes, [
    { file: path.join(codexHome, 'config.toml'), changed: true },
    { file: path.join(pool, 'codex1', 'config.toml'), changed: true },
    { file: path.join(pool, 'codex2', 'config.toml'), changed: false },
  ]);
  const restore = readJson(path.join(result.codexBackupPath, 'restore.json'));
  assert.deepEqual(restore.files, [path.join(codexHome, 'config.toml'), path.join('.agents', 'codex-homes', 'codex1', 'config.toml')]);
  assert.equal(fs.readFileSync(path.join(result.codexBackupPath, 'files', path.relative(homeDir, path.join(pool, 'codex1', 'config.toml'))),
    'utf8'), pooled);
  assert.equal(fs.readFileSync(path.join(result.codexBackupPath, 'files', 'outside-home',
    path.join(codexHome, 'config.toml').replace(/^([A-Za-z]):/, '$1')), 'utf8'), slashed);
  for (const file of [path.join(pool, 'codex1', 'config.toml'), path.join(codexHome, 'config.toml')]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), LEGACY_REFERENCE);
  }
  const again = installAntigravityCompactSwitch(options);
  assert.equal(again.codexBackupPath, null);
  assert.ok(again.codexHomes.every(row => row.changed === false));
});

test('re-pointing leaves a sibling directory whose name only starts with compact-switch', () => {
  const homeDir = path.join(os.tmpdir(), 'cs-sibling-home');
  const plugins = path.join(homeDir, '.gemini', 'config', 'plugins');
  const escaped = file => JSON.stringify(file).slice(1, -1);
  const sibling = escaped(path.join(plugins, 'compact-switch-dev', 'src', 'server.mjs'));
  const text = ['[mcp_servers.compact-switch]', 'command = "node"',
    `args = ["${escaped(path.join(plugins, 'compact-switch', 'src', 'mcp-server.mjs'))}"]`, '',
    '[mcp_servers.dev]', 'command = "node"', `args = ["${sibling}"]`, ''].join('\n');
  const out = repointLegacyMcpServers(text, { homeDir });
  assert.ok(out.includes(escaped(path.join(homeDir, '.agents', 'compact-switch', 'plugin', 'src', 'mcp-server.mjs'))));
  assert.ok(out.includes(`args = ["${sibling}"]`));
});

test('a hard-linked Codex config is re-pointed in place, so the file it shares changes too', t => {
  const base = fixture(t).homeDir;
  const homeDir = path.join(base, 'home');
  const legacy = path.join(homeDir, '.gemini', 'config', 'plugins', 'compact-switch');
  const escaped = file => JSON.stringify(file).slice(1, -1);
  const dotfiles = path.join(base, 'dotfiles', 'codex1.toml');
  fs.mkdirSync(path.dirname(dotfiles), { recursive: true });
  fs.writeFileSync(dotfiles, ['[mcp_servers.compact-switch]', 'command = "node"',
    `args = ["${escaped(path.join(legacy, 'src', 'mcp-server.mjs'))}"]`, ''].join('\n'));
  const linked = path.join(homeDir, '.agents', 'codex-homes', 'codex1', 'config.toml');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.linkSync(dotfiles, linked);
  installAntigravityCompactSwitch({ homeDir, localAppData: path.join(homeDir, 'AppData', 'Local'), env: {} });
  assert.equal(fs.statSync(linked).nlink, 2);
  assert.doesNotMatch(fs.readFileSync(dotfiles, 'utf8'), LEGACY_REFERENCE);
  assert.equal(fs.readFileSync(dotfiles, 'utf8'), fs.readFileSync(linked, 'utf8'));
});

test('a Codex config changed while it is being re-pointed keeps that change', t => {
  const homeDir = path.join(fixture(t).homeDir, 'home');
  const legacy = path.join(homeDir, '.gemini', 'config', 'plugins', 'compact-switch');
  const file = path.join(homeDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ['[mcp_servers.compact-switch]', 'command = "node"',
    `args = [${JSON.stringify(path.join(legacy, 'src', 'mcp-server.mjs'))}]`, ''].join('\n'));
  // Codex writes its config right after the installer first reads it.
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    const bytes = read(target, ...rest);
    if (path.resolve(String(target)) === file && ++reads === 1) {
      fs.writeFileSync(file, `${bytes.toString()}\n[projects.'trusted-during-install']\ntrust_level = "trusted"\n`);
    }
    return bytes;
  });
  const result = installAntigravityCompactSwitch({ homeDir, localAppData: path.join(homeDir, 'AppData', 'Local'), env: {} });
  t.mock.restoreAll();
  const toml = fs.readFileSync(file, 'utf8');
  assert.match(toml, /\[projects\.'trusted-during-install'\]\ntrust_level = "trusted"/);
  assert.ok(toml.includes(JSON.stringify(path.join(result.targetRoot, 'src', 'mcp-server.mjs'))));
  assert.doesNotMatch(toml, LEGACY_REFERENCE);
  assert.ok(reads >= 2);
  assert.match(fs.readFileSync(path.join(result.codexBackupPath, 'files', '.codex', 'config.toml'), 'utf8'), /trusted-during-install/);
});

test('the old copy stays while a running process loads it or the processes cannot be listed', async t => {
  const homeDir = path.join(fixture(t).homeDir, 'home');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const legacy = seedLegacyInstall(homeDir);
  const unlisted = installCompactSwitch({ homeDir, localAppData, nodeExec: process.execPath, claudeExe: false, env: {},
    listProcesses: () => undefined });
  assert.deepEqual(unlisted.legacyRuntime.deferred, ['process_check_failed']);
  assert.equal(unlisted.legacyRuntime.backupPath, null);
  // A process started from the old copy, as a host's MCP server would be, found through the real process listing.
  const server = path.join(legacy, 'src', 'mcp-server.mjs');
  const holder = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', server],
    { stdio: 'ignore', windowsHide: true });
  const exited = once(holder, 'exit');
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await exited;
  });
  await once(holder, 'spawn');
  const held = retireLegacyAppRuntime({ homeDir, env: {} });
  assert.deepEqual(held.deferred, ['processes']);
  assert.deepEqual(held.processes.map(row => row.pid), [holder.pid]);
  assert.ok(held.processes[0].command.includes('mcp-server.mjs'));
  assert.ok(fs.existsSync(server));
  holder.kill();
  await exited;
  const freed = retireLegacyAppRuntime({ homeDir, env: {} });
  assert.deepEqual(freed.deferred, []);
  assert.ok(freed.retired.includes('src/mcp-server.mjs'));
  assert.equal(fs.existsSync(server), false);
});

test('a failing Claude Code step is reported while Antigravity, Codex and the retirement check still run', t => {
  const homeDir = path.join(fixture(t).homeDir, 'home');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const legacy = seedLegacyInstall(homeDir);
  const runtime = path.join(homeDir, '.agents', 'compact-switch', 'plugin');
  // Node stands in for a Claude Code whose `plugin validate` fails.
  const failed = installCompactSwitch({ homeDir, localAppData, nodeExec: process.execPath, claudeExe: process.execPath, ...quiet });
  assert.equal(failed.claude.ok, false);
  assert.match(failed.claude.error, /plugin validate rejected/);
  assert.equal(failed.claude.backupPath, null);
  assert.deepEqual(failed.claude.rolledBack, []);
  assert.deepEqual(readJson(path.join(legacy, 'mcp_config.json')).mcpServers['compact-switch'].args,
    [path.join(runtime, 'src', 'mcp-server.mjs')]);
  assert.doesNotMatch(fs.readFileSync(failed.codexConfigPath, 'utf8'), LEGACY_REFERENCE);
  // The Claude configs still name the old copy, so it stays for a later run.
  assert.deepEqual(failed.legacyRuntime.deferred, ['references']);
  assert.deepEqual(failed.legacyRuntime.references.map(file => path.relative(homeDir, file)).sort(),
    ['.claude.json', path.join('.claude', 'settings.json')].sort());
  const skipped = installCompactSwitch({ homeDir, localAppData, nodeExec: process.execPath, skipClaude: true, ...quiet });
  assert.deepEqual(skipped.claude, { skipped: true });
});

test('the CLI prints its JSON result when Claude Code fails, and --skip-claude and --claude-only behave', t => {
  const homeDir = path.join(fixture(t).homeDir, 'home');
  seedLegacyInstall(homeDir);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(?:FUTUREAIDE_|COMPACT_SWITCH_|ANTIGRAVITY_|CODEX_HOME$|CLAUDE)/i.test(key))),
    HOME: homeDir, USERPROFILE: homeDir, LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    // Node stands in for a Claude Code whose `plugin validate` fails.
    COMPACT_SWITCH_CLAUDE_EXE: process.execPath,
  };
  const cli = (...args) => childProcess.spawnSync(process.execPath, [path.join(SOURCE, 'install.mjs'), ...args],
    { env, cwd: homeDir, encoding: 'utf8', timeout: 120000, windowsHide: true });
  const full = cli();
  assert.equal(full.status, 0, full.stderr);
  const res = JSON.parse(full.stdout);
  assert.equal(res.claude.ok, false);
  assert.match(res.claude.error, /plugin validate rejected/);
  assert.equal(typeof res.codexBackupPath, 'string');
  assert.ok(fs.existsSync(res.codexBackupPath));
  assert.ok(res.legacyRuntime.deferred.includes('references'));
  assert.equal(res.mcpRefresh.attempted, false);
  const only = cli('--claude-only');
  assert.equal(only.status, 1);
  assert.equal(JSON.parse(only.stdout).ok, false);
  const skipped = cli('--skip-claude');
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.deepEqual(JSON.parse(skipped.stdout).claude, { skipped: true });
});

test('preserves BOM, CRLF, nested data and unrelated bytes; backups are exact', t => {
  const source = '\ufeff{\r\n  "other": {"enabled": false, "text": "中文😀"},\r\n  "sidecars": {\r\n    "other/x": { "enabled": false },\r\n    "compact-switch/app-auto-compact": { "enabled" : false, "nested": {"enabled": false} }\r\n  }\r\n}\r\n';
  const { homeDir, file } = fixture(t, source);
  const result = enableAppCompactSidecar({ homeDir });
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), source);
  assert.equal(fs.readFileSync(file, 'utf8'), source.replace('"enabled" : false', '"enabled" : true'));
  assert.equal(enableAppCompactSidecar({ homeDir }).changed, false);
  assert.equal(fs.readdirSync(path.dirname(result.backupPath)).length, 1);
});

test('adds missing structures and preserves existing entry members', t => {
  for (const source of ['{}', '{"sidecars":{}}', '{"sidecars":{"compact-switch/app-auto-compact":{"x":{"a":1}}}}']) {
    const { homeDir, file } = fixture(t, source);
    enableAppCompactSidecar({ homeDir });
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(value.sidecars[name].enabled, true);
    if (source.includes('"x"')) assert.deepEqual(value.sidecars[name].x, { a: 1 });
  }
});

test('namespace helper adds and removes one entry without touching others', () => {
  const source = '{\r\n "sidecars": {"other/a": {"x":1}, "compact-switch/a": {"v":"多字节"}, "compact-switch/b": {"v":2}}\r\n}';
  const removed = editCompactSwitchSidecar(source, 'compact-switch/a', undefined);
  assert.deepEqual(JSON.parse(removed).sidecars, { 'other/a': { x: 1 }, 'compact-switch/b': { v: 2 } });
  const added = editCompactSwitchSidecar(removed, 'compact-switch/c', { enabled: true });
  assert.equal(JSON.parse(added).sidecars['compact-switch/c'].enabled, true);
  assert.throws(() => editCompactSwitchSidecar(source, 'other/a', undefined));
});

test('rejects invalid and ambiguous config without changing it', t => {
  for (const source of ['{', '{"sidecars":null}', '{"sidecars":{},"sidecars":{}}', '{"sidecars":{"compact-switch/app-auto-compact":false}}']) {
    const { homeDir, file } = fixture(t, source);
    assert.throws(() => enableAppCompactSidecar({ homeDir }));
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
});

test('merges an update made immediately before atomic replacement and retains it', t => {
  const { homeDir, file } = fixture(t, '{"other":1}');
  const result = enableAppCompactSidecar({ homeDir, beforeCommit: () => fs.writeFileSync(file, '{"other":2}') });
  assert.equal(fs.readFileSync(result.backupPaths[0], 'utf8'), '{"other":2}');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(value.other, 2);
  assert.equal(value.sidecars[name].enabled, true);
});

test('exclusive first publication does not overwrite a file created at the commit point', t => {
  const { homeDir, file } = fixture(t);
  const rival = '{"other":"new"}';
  const result = enableAppCompactSidecar({ homeDir, beforeCommit: () => fs.writeFileSync(file, rival) });
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), rival);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(value.other, 'new');
  assert.equal(value.sidecars[name].enabled, true);
});

test('rejects an invalid config introduced before commit and leaves its bytes active', t => {
  const { homeDir, file } = fixture(t, '{}');
  const concurrent = Buffer.from('\ufeff{\r\n "sidecars": null,\r\n "other": {"text":"updated"}\r\n}\r\n');
  assert.throws(() => enableAppCompactSidecar({
    homeDir, beforeCommit: () => fs.writeFileSync(file, concurrent),
  }), /sidecars must be an object/);
  assert.deepEqual(fs.readFileSync(file), concurrent);
});

function interposeWindowsSwaps(t, file, ...revisions) {
  const spawnSync = childProcess.spawnSync;
  const spawn = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (options?.env?.CS_REPLACE_TARGET === file && revisions.length) {
      fs.writeFileSync(file, revisions.shift());
    }
    return spawnSync(command, args, { ...options, windowsHide: true });
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
}

function readBackups(file) {
  const backups = path.join(path.dirname(file), '.compact-switch-backups');
  return fs.readdirSync(backups).map(name => fs.readFileSync(path.join(backups, name)));
}

test('merges a Windows revision displaced after the preflight read', { skip: process.platform !== 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{"other":1}');
  const concurrent = Buffer.from('\ufeff{\r\n "other":2,\r\n "sidecars":{"other/x":{"enabled":false}}\r\n}\r\n');
  interposeWindowsSwaps(t, file, concurrent);
  const result = enableAppCompactSidecar({ homeDir });
  assert.deepEqual(fs.readFileSync(result.backupPaths[0]), concurrent);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(concurrent.toString().replace(
    '{"other/x":{"enabled":false}}', '{"other/x":{"enabled":false}, "compact-switch/app-auto-compact": {"enabled":true}}',
  )));
});

test('restores an invalid revision displaced by a Windows swap byte for byte', { skip: process.platform !== 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{"old":1}');
  const concurrent = Buffer.from('\ufeff{\r\n "sidecars": null,\r\n "other": {"text":"updated"}\r\n}\r\n');
  interposeWindowsSwaps(t, file, concurrent);
  assert.throws(() => enableAppCompactSidecar({ homeDir }), /sidecars must be an object/);
  assert.deepEqual(fs.readFileSync(file), concurrent);
  assert.ok(readBackups(file).some(bytes => bytes.equals(concurrent)));
});

test('preserves the newest writer when it races the Windows restoration', { skip: process.platform !== 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{"old":1}');
  const concurrent = Buffer.from('{"sidecars":null,"other":"before publication"}\r\n');
  const latest = Buffer.from('\ufeff{\r\n "other": "during restoration"\r\n}\r\n');
  interposeWindowsSwaps(t, file, concurrent, latest);
  assert.throws(() => enableAppCompactSidecar({ homeDir }), /sidecars must be an object/);
  assert.deepEqual(fs.readFileSync(file), latest);
  const backups = readBackups(file);
  assert.ok(backups.some(bytes => bytes.equals(concurrent)));
  assert.ok(backups.some(bytes => bytes.equals(latest)));
});
