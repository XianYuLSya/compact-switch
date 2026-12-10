import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildResident } from '../../hooks/resident.ts';
import { runCliAutoCompact } from '../bin/cli-auto-compact.mjs';
import { runClaudeHook } from '../hooks/claude-hook.mjs';
import { installClaudeCompactSwitch, installCompactSwitchRuntime } from '../install.mjs';
import * as core from '../src/core.mjs';
import { createMcpRuntime } from '../src/mcp-runtime.mjs';

const keep = '  原样\r\n下一步 🧪\n ';
const goal = ' 原始目标\n逐字保留 ';
const highContextNotice = '上下文偏高（14.0万/100万，14%，余 86.0万）：手头这步做完后，只把后续所需写入 keep 自调 compact_switch_compact 压缩，禁让用户执行 /compact；没做完别压。';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

function sandbox(t, { trackWorkers = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-c-'));
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'cwd');
  fs.mkdirSync(cwd);
  const env = {
    USERPROFILE: home, HOME: home, COMPACT_SWITCH_CLI_POLL_MS: '5', COMPACT_SWITCH_CLI_MAX_POLLS: '8',
    COMPACT_SWITCH_CLAUDE_EXE: fileURLToPath(new URL('fixtures/claude-cli.mjs', import.meta.url)),
    COMPACT_SWITCH_TEST_CALLS: path.join(base, 'cli.jsonl'),
  };
  const workerLog = path.join(base, 'workers.jsonl');
  const workers = () => fs.existsSync(workerLog)
    ? fs.readFileSync(workerLog, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : [];
  if (trackWorkers) {
    const observe = path.join(base, 'observe-worker.mjs');
    fs.writeFileSync(observe, `
      import { appendFileSync } from 'node:fs';
      import { basename } from 'node:path';
      if (basename(process.argv[1] || '') === 'cli-auto-compact.mjs') {
        const ticket = process.argv[process.argv.indexOf('--ticket') + 1];
        appendFileSync(process.env.FIXTURE_WORKERS, JSON.stringify({ ticket, pid: process.pid }) + '\\n');
      }
    `);
    env.NODE_OPTIONS = `--import=${pathToFileURL(observe).href}`;
    env.FIXTURE_WORKERS = workerLog;
  }
  t.after(async () => {
    // A detached worker can report its result before Windows releases its working directory.
    const running = () => workers().some(({ pid }) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error.code === 'ESRCH') return false;
        throw error;
      }
    });
    const deadline = Date.now() + 5000;
    while (trackWorkers && running() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (trackWorkers) assert.equal(running(), false, 'Detached fixture worker still running after completion');
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  return { base, home, cwd, env, workers };
}

// Claude Code runs the in-process plugin; these cases drive the Node hook and MCP server, registered by hand.
function registerNodeClaude(home) {
  const { targetRoot } = installCompactSwitchRuntime({ homeDir: home });
  const command = fs.realpathSync(process.execPath);
  const args = [path.join(targetRoot, 'hooks', 'claude-hook.mjs')];
  writeJson(path.join(home, '.claude', 'settings.json'), { hooks: Object.fromEntries(
    ['SessionStart', 'PreCompact', 'UserPromptSubmit', 'Stop', 'SessionEnd'].map(event => [event, [{
      ...(event === 'SessionStart' && { matcher: 'startup|resume|clear|compact|fork' }),
      hooks: [{ type: 'command', command, args, timeout: 5 }],
    }]])) });
  return { targetRoot, mcpServerPath: path.join(targetRoot, 'src', 'mcp-server.mjs') };
}

function session(box, id = randomUUID(), { delayedInput = false } = {}) {
  const { cwd, home, env } = box;
  const host = 'claude';
  const transcriptPath = core.resolveClaudeTranscriptPath({ id, cwd, env, home });
  const args = { host, conversationId: id, cwd, transcriptPath, env };
  const hook = (event, data) => runClaudeHook({
    hook_event_name: event, cwd, session_id: id, transcript_path: transcriptPath, ...data,
  }, env);
  const append = row => {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.appendFileSync(transcriptPath, JSON.stringify({
      sessionId: id, cwd, timestamp: new Date().toISOString(), uuid: randomUUID(), ...row,
    }) + '\n');
  };
  const load = () => core.loadSessionState(id, env, host);
  const arm = () => {
    const state = load();
    Object.assign(state, { goal, keep });
    const pending = core.armPendingCompactTicket({
      host, state, transcript: core.inspectHostTranscript(args), continuePrompt: '继续第一件事', env,
    });
    core.saveSessionState(id, state, env, host);
    return pending.ticket;
  };
  hook('SessionStart', { source: 'startup' });
  const init = hook('UserPromptSubmit', { prompt: 'seed' });
  if (!delayedInput) append({ type: 'user', message: { content: 'seed' } });
  return { args, id, hook, append, load, arm, init };
}

test('Claude resident discovery and stage lookup both reject the same real off-root junction', async t => {
  const { base, home } = sandbox(t);
  const root = path.join(base, 'skill');
  const outside = path.join(base, 'outside');
  const roleDir = path.join(root, 'team', 'reviewer');
  const board = path.join(base, 'board.md');
  fs.mkdirSync(path.dirname(roleDir), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, '角色.md'), 'OUTSIDE-ROLE');
  fs.writeFileSync(path.join(outside, 'doing.md'), 'OUTSIDE-STAGE');
  fs.symlinkSync(outside, roleDir, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(board, '# 项目-doing阶段');
  assert.equal(fs.readFileSync(path.join(roleDir, '角色.md'), 'utf8'), 'OUTSIDE-ROLE');
  assert.equal(fs.readFileSync(path.join(roleDir, 'doing.md'), 'utf8'), 'OUTSIDE-STAGE');

  const env = { COMPACT_SWITCH_SKILL_DIR: root, USERPROFILE: home };
  const accesses = [];
  const engine = {
    env: { get: async name => env[name] },
    fs: {
      read: async (file, options) => {
        accesses.push(file);
        if (options?.as === 'bytes') return { base64: fs.readFileSync(file).toString('base64') };
        return fs.readFileSync(file, 'utf8');
      },
      list: async dir => {
        accesses.push(dir);
        return fs.readdirSync(dir, { withFileTypes: true }).map(entry => ({
          name: entry.name,
          kind: fs.statSync(path.join(dir, entry.name)).isDirectory() ? 'dir' : 'file',
          isLink: entry.isSymbolicLink(),
        }));
      },
    },
  };
  const restore = () => buildResident(engine, { role: 'reviewer', board }, 0, { restore: true });
  const discovered = await restore();
  assert.match(discovered.text, /【文档与地图】\n进度看板:/);
  assert.doesNotMatch(discovered.text, /角色卡:|OUTSIDE-ROLE/);

  // A safe flat role card makes stage lookup eligible through the same junction.
  fs.mkdirSync(path.join(root, 'roles'));
  fs.writeFileSync(path.join(root, 'roles', 'reviewer.md'), 'SAFE-ROLE');
  const staged = await restore();
  assert.match(staged.text, /【角色】\nreviewer（角色卡: .*roles\/reviewer\.md）/);
  assert.doesNotMatch(staged.text, /当前关:|SAFE-ROLE|OUTSIDE-STAGE/);
  assert.equal(accesses.some(file => file === roleDir || file.startsWith(roleDir + path.sep)), false);
});

test('Claude compact boundary does not unsolicitedly scan .map/maps/ and first prompt shows one-shot init hint', t => {
  const box = sandbox(t);
  writeJson(path.join(box.cwd, '.map', 'maps', 'tasks.json'), { summary: 'Current tasks' });
  const a = session(box);
  assert.equal(a.init.hookSpecificOutput.additionalContext, core.INIT_HINT);
  assert.deepEqual(a.hook('UserPromptSubmit', { prompt: 'second' }), {});
  a.append({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } });
  assert.equal(a.hook('SessionStart', { source: 'compact' }).hookSpecificOutput, undefined);
});

const pluginSource = rel => fs.readFileSync(new URL(`../../${rel}`, import.meta.url));
const pluginFiles = ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.ts', 'hooks/resident.ts',
  'types/index.d.ts', 'README.md', 'LICENSE'];
const nodeSkill = () => fs.readFileSync(new URL('../skills/compact-switch/SKILL.md', import.meta.url));
const listFiles = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort();

test('Claude install publishes and enables the in-process plugin, keeps foreign config and unlinks a linked skill', t => {
  const { base, home } = sandbox(t);
  const configPath = path.join(home, '.claude.json');
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const plugins = path.join(home, '.claude', 'plugins');
  const registryPath = path.join(plugins, 'installed_plugins.json');
  const cache = path.join(plugins, 'cache', 'work-workflow', 'compact-switch', '0.2.0', 'plugin.json');
  const skillDir = path.join(home, '.claude', 'skills', 'compact-switch');
  const linked = path.join(base, 'keep-original');
  fs.mkdirSync(linked);
  fs.writeFileSync(path.join(linked, 'SKILL.md'), nodeSkill());
  fs.mkdirSync(path.dirname(skillDir), { recursive: true });
  fs.symlinkSync(linked, skillDir, process.platform === 'win32' ? 'junction' : 'dir');
  writeJson(cache, { version: '0.2.0' });
  const other = { type: 'command', command: 'independent' };
  const futureaide = { source: { source: 'directory', path: path.join(base, 'elsewhere') } };
  const oldSettings = { env: { ACCEPT: 'yes' }, enabledPlugins: { 'other@work-workflow': true },
    extraKnownMarketplaces: { futureaide }, hooks: { UserPromptSubmit: [{ hooks: [other] }] } };
  const oldConfig = { custom: { abc: 1 }, mcpServers: { other: { command: 'other' } } };
  const oldRegistry = { version: 2, plugins: { 'compact-switch@work-workflow': [{ version: '0.2.0' }] } };
  writeJson(configPath, oldConfig);
  writeJson(settingsPath, oldSettings);
  writeJson(registryPath, oldRegistry);

  const install = installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
  const local = path.join(home, '.claude', 'local-plugins');
  assert.equal(install.plugin, 'compact-switch@work-workflow');
  assert.equal(install.pluginRoot, path.join(local, 'compact-switch'));
  assert.deepEqual(install.validation, { status: 'skipped', reason: 'disabled' });
  assert.deepEqual(readJson(settingsPath), { ...oldSettings,
    enabledPlugins: { 'other@work-workflow': true, 'compact-switch@work-workflow': true },
    extraKnownMarketplaces: { futureaide, 'work-workflow': { source: { source: 'directory', path: local } } } });
  // No Node server or hook for Claude, and the plugin's own registration and cache stay as they were.
  assert.deepEqual(readJson(configPath), oldConfig);
  assert.deepEqual(readJson(registryPath), oldRegistry);
  assert.equal(readJson(cache).version, '0.2.0');
  // The skill would take the plugin's /compact-switch command: the link goes, its target stays.
  assert.equal(fs.existsSync(skillDir), false);
  assert.deepEqual(fs.readFileSync(path.join(linked, 'SKILL.md')), nodeSkill());
  assert.equal(install.removed.skill, true);
  assert.equal(install.skillConflict, null);
  // The published plugin is the in-process plugin only, listed in the local marketplace.
  assert.deepEqual(listFiles(install.pluginRoot), [...pluginFiles].sort());
  for (const rel of pluginFiles) assert.deepEqual(fs.readFileSync(path.join(install.pluginRoot, rel)), pluginSource(rel));
  assert.deepEqual(readJson(install.marketplacePath), {
    name: 'work-workflow', owner: { name: JSON.parse(pluginSource('.claude-plugin/plugin.json')).author.name },
    plugins: [{ name: 'compact-switch', source: './compact-switch' }],
  });
  assert.equal(install.version, JSON.parse(pluginSource('.claude-plugin/plugin.json')).version);
  assert.deepEqual(readJson(path.join(install.backupPath, 'files', '.claude', 'settings.json')), oldSettings);
  const restore = readJson(path.join(install.backupPath, 'restore.json'));
  assert.deepEqual(restore.files, [path.join('.claude', 'settings.json')]);
  assert.ok(core.sameClaudePath(restore.skillLink.target, linked));
  for (const item of ['.gemini', path.join('.agents', 'compact-switch')]) assert.equal(fs.existsSync(path.join(home, item)), false);
  assert.equal(installClaudeCompactSwitch({ homeDir: home, claudeExe: false }).changed, false);
});

test('Claude install removes the Node hook, server and skill of earlier releases and retires the standalone copy', t => {
  const { home } = sandbox(t);
  const standaloneRoot = path.join(home, '.claude', 'compact-switch');
  const appRoot = path.join(home, '.gemini', 'config', 'plugins', 'compact-switch');
  const previousServer = Buffer.from('// standalone server from an earlier release\n');
  fs.mkdirSync(standaloneRoot, { recursive: true });
  fs.writeFileSync(path.join(standaloneRoot, 'unrelated.txt'), 'keep');
  fs.mkdirSync(path.join(standaloneRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(standaloneRoot, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(standaloneRoot, 'src', 'mcp-server.mjs'), previousServer);
  fs.writeFileSync(path.join(standaloneRoot, 'hooks', 'claude-hook.mjs'), '// standalone hook\n');
  const other = { type: 'command', command: 'independent' };
  const node = hook => ({ type: 'command', command: process.execPath, args: [hook], timeout: 5 });
  const standaloneHook = node(path.join(standaloneRoot, 'hooks', 'claude-hook.mjs'));
  // The App copy as an earlier release stored it, here in a different letter case.
  const appHookPath = path.join(appRoot, 'hooks', 'claude-hook.mjs');
  const appHook = node(process.platform === 'win32' ? appHookPath.toUpperCase() : appHookPath);
  const settingsPath = path.join(home, '.claude', 'settings.json');
  writeJson(settingsPath, { hooks: {
    SessionStart: [{ matcher: 'startup', hooks: [appHook, other] }],
    Stop: [{ hooks: [standaloneHook] }],
    SessionEnd: [{ hooks: [appHook] }],
    UserPromptSubmit: [{ hooks: [other] }],
    PreCompact: [],
  } });
  const configPath = path.join(home, '.claude.json');
  const appServer = { type: 'stdio', command: process.execPath,
    args: [path.join(appRoot, 'src', 'mcp-server.mjs'), '--host', 'claude'] };
  writeJson(configPath, { mcpServers: { 'compact-switch': appServer, other: { command: 'other' } } });
  const skillPath = path.join(home, '.claude', 'skills', 'compact-switch', 'SKILL.md');
  const oldSkill = nodeSkill();
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, oldSkill);
  // An older publication of the plugin, with files this release no longer ships.
  const pluginRoot = path.join(home, '.claude', 'local-plugins', 'compact-switch');
  writeJson(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), { name: 'compact-switch', version: '0.0.1' });
  writeJson(path.join(pluginRoot, '.claude-plugin', 'marketplace.json'), { name: 'inner' });
  fs.mkdirSync(path.join(pluginRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'tests', 'old.test.ts'), 'stale');

  const install = installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
  assert.deepEqual(install.removed, { hooks: 3, mcpServer: true, skill: true, standalone: 2 });
  assert.deepEqual(readJson(settingsPath).hooks, {
    SessionStart: [{ matcher: 'startup', hooks: [other] }],
    UserPromptSubmit: [{ hooks: [other] }],
    PreCompact: [],
  });
  assert.deepEqual(readJson(configPath).mcpServers, { other: { command: 'other' } });
  assert.equal(fs.existsSync(path.dirname(skillPath)), false);
  for (const dir of ['src', 'hooks']) assert.equal(fs.existsSync(path.join(standaloneRoot, dir)), false);
  assert.equal(fs.readFileSync(path.join(standaloneRoot, 'unrelated.txt'), 'utf8'), 'keep');
  const backup = rel => fs.readFileSync(path.join(install.backupPath, 'files', rel));
  assert.deepEqual(backup(path.join('.claude', 'compact-switch', 'src', 'mcp-server.mjs')), previousServer);
  assert.deepEqual(backup(path.join('.claude', 'skills', 'compact-switch', 'SKILL.md')), oldSkill);
  assert.deepEqual(JSON.parse(backup('.claude.json')).mcpServers['compact-switch'], appServer);
  assert.deepEqual(listFiles(pluginRoot), [...pluginFiles].sort());
  assert.equal(readJson(settingsPath).enabledPlugins['compact-switch@work-workflow'], true);
  assert.equal(installClaudeCompactSwitch({ homeDir: home, claudeExe: false }).changed, false);
});

test('Claude plugin publication stops on a failed check, runs unchecked without Claude Code and keeps a newer copy', t => {
  const { base, home } = sandbox(t);
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const pluginRoot = path.join(home, '.claude', 'local-plugins', 'compact-switch');
  writeJson(settingsPath, {});
  // Node stands in for a validator that rejects the plugin.
  assert.throws(() => installClaudeCompactSwitch({ homeDir: home, claudeExe: process.execPath }),
    /plugin validate rejected/);
  assert.deepEqual(readJson(settingsPath), {});
  assert.equal(fs.existsSync(path.join(home, '.claude', 'local-plugins')), false);

  const unchecked = installClaudeCompactSwitch({ homeDir: home, claudeExe: path.join(base, 'missing', 'claude.exe') });
  assert.equal(unchecked.validation.status, 'skipped');
  assert.equal(unchecked.validation.reason, 'claude_not_found');
  assert.deepEqual(fs.readFileSync(path.join(pluginRoot, 'hooks', 'register.ts')), pluginSource('hooks/register.ts'));

  const manifest = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
  const newer = { ...readJson(manifest), version: '999.0.0' };
  writeJson(manifest, newer);
  const kept = installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
  assert.equal(kept.kept, 'newer_published');
  assert.equal(kept.publishedVersion, '999.0.0');
  assert.deepEqual(readJson(manifest), newer);
  assert.equal(readJson(settingsPath).enabledPlugins['compact-switch@work-workflow'], true);
  installClaudeCompactSwitch({ homeDir: home, claudeExe: false, allowDowngrade: true });
  assert.deepEqual(fs.readFileSync(manifest), pluginSource('.claude-plugin/plugin.json'));
});

test('Claude install removes its skill under either tool naming and reports a foreign one holding /compact-switch', t => {
  const { home } = sandbox(t);
  const skillPath = path.join(home, '.claude', 'skills', 'compact-switch', 'SKILL.md');
  const write = text => {
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, text);
  };
  // The skill with the tool names adjusted to the plugin's, as hand-edited after the switch.
  write(nodeSkill().toString().replaceAll('compact_switch_status', 'mcp__compact-switch__status')
    .replaceAll('compact_switch_compact', 'mcp__compact-switch__compact'));
  const adjusted = installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
  assert.equal(adjusted.removed.skill, true);
  assert.equal(adjusted.skillConflict, null);
  assert.equal(fs.existsSync(path.dirname(skillPath)), false);
  const foreign = ['---', 'name: compact-switch', 'description: something else', '---', '', 'Unrelated instructions.', '']
    .join('\n');
  write(foreign);
  const kept = installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
  assert.equal(kept.removed.skill, false);
  assert.equal(kept.skillConflict, skillPath);
  assert.equal(kept.changed, false);
  assert.equal(fs.readFileSync(skillPath, 'utf8'), foreign);
});

// Node, preloaded with this module, stands in for claude.exe: it logs each call with the home and config dir it ran
// with, writes the Claude configs during `plugin validate` the way a running Claude Code would when asked to, and
// fails the subcommand named in FAKE_CLAUDE_FAIL.
function fakeClaude(t, base, env = {}) {
  const log = path.join(base, 'fake-claude.jsonl');
  const script = path.join(base, 'fake-claude.mjs');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const call = [path.basename(process.argv[1] ?? ''), ...process.argv.slice(2)];",
    'fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ call, home: process.env.USERPROFILE,',
    '  config: process.env.CLAUDE_CONFIG_DIR ?? null, session: process.env.CLAUDE_CODE_SESSION_ID ?? null }) + "\\n");',
    "const touch = process.env.FAKE_CLAUDE_TOUCH;",
    "if (call[1] === 'validate' && touch) {",
    "  const configFile = path.join(touch, '.claude.json');",
    "  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));",
    '  config.numStartups += 1;',
    "  config.mcpServers.addedDuringValidation = { command: 'added-by-claude' };",
    '  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));',
    "  const settingsFile = path.join(touch, '.claude', 'settings.json');",
    "  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));",
    "  settings.model = 'changed-during-validation';",
    '  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));',
    '}',
    'process.exit(call[1] === process.env.FAKE_CLAUDE_FAIL ? 1 : 0);',
  ].join('\n'));
  const keys = ['NODE_OPTIONS', 'FAKE_CLAUDE_LOG', 'FAKE_CLAUDE_TOUCH', 'FAKE_CLAUDE_FAIL', 'CLAUDE_CODE_SESSION_ID'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  // A session marker the nested claude must not inherit.
  Object.assign(process.env, { NODE_OPTIONS: `--import=${pathToFileURL(script).href}`, FAKE_CLAUDE_LOG: log,
    CLAUDE_CODE_SESSION_ID: randomUUID(), ...env });
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  return { calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('Claude config changes made while the plugin is checked are kept and the same edits applied', t => {
  const { base, home } = sandbox(t);
  const legacy = path.join(home, '.gemini', 'config', 'plugins', 'compact-switch');
  const configPath = path.join(home, '.claude.json');
  const settingsPath = path.join(home, '.claude', 'settings.json');
  writeJson(configPath, { numStartups: 7, mcpServers: {
    'compact-switch': { type: 'stdio', command: process.execPath, args: [path.join(legacy, 'src', 'mcp-server.mjs'), '--host', 'claude'] },
    other: { command: 'other' } } });
  writeJson(settingsPath, { model: 'opus', hooks: { Stop: [{ hooks: [
    { type: 'command', command: process.execPath, args: [path.join(legacy, 'hooks', 'claude-hook.mjs')], timeout: 5 }] }] } });
  fakeClaude(t, base, { FAKE_CLAUDE_TOUCH: home });

  const install = installClaudeCompactSwitch({ homeDir: home, claudeExe: process.execPath });
  assert.equal(install.validation.status, 'passed');
  const config = readJson(configPath);
  assert.equal(config.numStartups, 8);
  assert.deepEqual(config.mcpServers, { other: { command: 'other' }, addedDuringValidation: { command: 'added-by-claude' } });
  const settings = readJson(settingsPath);
  assert.equal(settings.model, 'changed-during-validation');
  assert.equal(settings.hooks, undefined);
  assert.equal(settings.enabledPlugins['compact-switch@work-workflow'], true);
  // Each backup is the version the write replaced.
  assert.equal(readJson(path.join(install.backupPath, 'files', '.claude.json')).numStartups, 8);
  assert.equal(readJson(path.join(install.backupPath, 'files', '.claude', 'settings.json')).model, 'changed-during-validation');
});

test('a failed settings.json write puts .claude.json back and names the backup', t => {
  const { home } = sandbox(t);
  const legacy = path.join(home, '.gemini', 'config', 'plugins', 'compact-switch');
  const configPath = path.join(home, '.claude.json');
  const settingsPath = path.join(home, '.claude', 'settings.json');
  writeJson(configPath, { mcpServers: {
    'compact-switch': { type: 'stdio', command: process.execPath, args: [path.join(legacy, 'src', 'mcp-server.mjs'), '--host', 'claude'] } } });
  writeJson(settingsPath, { hooks: { Stop: [{ hooks: [
    { type: 'command', command: process.execPath, args: [path.join(legacy, 'hooks', 'claude-hook.mjs')], timeout: 5 }] }] } });
  const configBytes = fs.readFileSync(configPath);
  const settingsBytes = fs.readFileSync(settingsPath);
  // A reader holds settings.json without delete sharing for longer than the installer retries.
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.resolve(String(to)) === settingsPath) throw Object.assign(new Error('settings.json is held open'), { code: 'EPERM' });
    return rename(from, to);
  });
  let error;
  try {
    installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
  } catch (err) {
    error = err;
  }
  t.mock.restoreAll();
  assert.equal(error?.code, 'EPERM');
  assert.deepEqual(error.rolledBack, [configPath]);
  assert.deepEqual(fs.readFileSync(configPath), configBytes);
  assert.deepEqual(fs.readFileSync(settingsPath), settingsBytes);
  assert.deepEqual(fs.readFileSync(path.join(error.backupPath, 'files', '.claude.json')), configBytes);
  // Nothing was half migrated, so the next run completes it.
  installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
  assert.equal(readJson(configPath).mcpServers['compact-switch'], undefined);
  assert.equal(readJson(settingsPath).hooks, undefined);
});

test('Claude install recognises the skill of every release by its description or exact text', t => {
  const released = [
    // 9763d53 and e076f1c named no tool at all.
    '---\nname: compact-switch\ndescription: 压缩上下文并原样恢复进展\n---\n\n旧上下文无助后续时，存目标与进展并压缩\n',
    '---\nname: compact-switch\ndescription: 压缩上下文并原样恢复进展\n---\n\n旧记录无用时，只存目标与后续所需并压缩\n',
    // An earlier wording, edited by hand.
    '---\nname: compact-switch\ndescription: 长对话压缩续跑，原样恢复 keep 留言。\n---\n\n- 自己改过的一行\n',
    // The current skill as a Windows checkout wrote it.
    nodeSkill().toString().replace(/\r?\n/g, '\r\n'),
  ];
  for (const text of released) {
    const { home } = sandbox(t);
    const skillPath = path.join(home, '.claude', 'skills', 'compact-switch', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, text);
    const install = installClaudeCompactSwitch({ homeDir: home, claudeExe: false });
    assert.equal(install.removed.skill, true, text);
    assert.equal(install.skillConflict, null);
    assert.equal(fs.existsSync(path.dirname(skillPath)), false);
    assert.equal(fs.readFileSync(path.join(install.backupPath, 'files', '.claude', 'skills', 'compact-switch', 'SKILL.md'), 'utf8'), text);
  }
});

test('Claude install registers the plugin with Claude Code and reports the command when it cannot', t => {
  const { base, home } = sandbox(t);
  writeJson(path.join(home, '.claude', 'settings.json'), {});
  const fake = fakeClaude(t, base);
  const first = installClaudeCompactSwitch({ homeDir: home, claudeExe: process.execPath });
  assert.deepEqual(first.registration, { status: 'ok', action: 'install' });
  const [validate, install] = fake.calls();
  assert.deepEqual(validate.call.slice(0, 2), ['plugin', 'validate']);
  assert.notEqual(validate.config, null);
  // A new install names the marketplace folder so a fresh Claude Code adds it first; it runs against this home's real
  // Claude config, outside the caller's Claude session.
  const market = path.join(home, '.claude', 'local-plugins');
  assert.deepEqual(install, { call: ['plugin', 'install', 'compact-switch', '--marketplace', market, '--scope', 'user'], home,
    config: null, session: null });
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
    { version: 2, plugins: { 'compact-switch@work-workflow': [{ scope: 'user' }] } });
  assert.deepEqual(installClaudeCompactSwitch({ homeDir: home, claudeExe: process.execPath }).registration,
    { status: 'ok', action: 'update' });
  process.env.FAKE_CLAUDE_FAIL = 'update';
  const failed = installClaudeCompactSwitch({ homeDir: home, claudeExe: process.execPath });
  assert.equal(failed.ok, true);
  assert.equal(failed.registration.status, 'failed');
  assert.equal(failed.registration.command, 'claude plugin update compact-switch@work-workflow --scope user');
  const missing = installClaudeCompactSwitch({ homeDir: home, claudeExe: path.join(base, 'missing', 'claude.exe') });
  assert.deepEqual(missing.registration, { status: 'not_run', reason: 'claude_not_found',
    command: `claude plugin install compact-switch --marketplace ${/\s/.test(market) ? `"${market}"` : market} --scope user` });
});

test('Claude MCP uses its own session and restores the exact goal and keep once, per native boundary', async t => {
  const box = sandbox(t);
  const roleDir = path.join(box.base, 'work-workflow', 'team', 'planner-lead');
  const rolePath = path.join(roleDir, '角色.md');
  const stagePath = path.join(roleDir, 'end.md');
  const board = path.join(box.base, '索引.md');
  fs.mkdirSync(roleDir, { recursive: true });
  fs.writeFileSync(rolePath, '示例角色卡');
  fs.writeFileSync(stagePath, '收尾原话');
  fs.writeFileSync(board, '# 当前处于交付-end阶段');
  box.env.COMPACT_SWITCH_SKILL_DIR = path.join(box.base, 'work-workflow');
  box.env.COMPACT_SWITCH_ROLE_PATTERN = 'team/{role}/角色.md';
  const a = session(box);
  const b = session(box);
  const runtime = createMcpRuntime(core, {
    argv: ['--host', 'claude'], cwd: box.cwd, env: {
      ...box.env, CLAUDE_CODE_SESSION_ID: a.id, COMPACT_SWITCH_DISABLE_CLI_DAEMON: '1',
    },
  });
  await runtime.handleToolCall('compact_switch_compact', { keep, goal, role: 'planner-lead', board, mode: 'inject_now' },
    { params: { _meta: { 'antigravity.google/conversation_id': b.id } } });
  assert.equal(a.load().keep, keep);
  assert.equal(b.load().keep, undefined);
  assert.equal(b.init.hookSpecificOutput.additionalContext, core.INIT_HINT);
  assert.equal(b.hook('UserPromptSubmit', { prompt: 'unrelated' }).hookSpecificOutput, undefined);
  assert.match(a.hook('PreCompact', { trigger: 'manual' }), /compaction summary/);
  a.append({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } });
  const first = a.hook('SessionStart', { source: 'compact' }).hookSpecificOutput;
  assert.ok(first.additionalContext.includes(goal));
  assert.ok(first.additionalContext.includes(keep));
  assert.ok(first.additionalContext.includes(`${core.ROLE_MARK}\nplanner-lead（角色卡: ${rolePath.replaceAll('\\', '/')}；当前关: ${stagePath.replaceAll('\\', '/')}）`));
  assert.ok(first.additionalContext.includes(`${core.DOCS_MARK}\n进度看板: ${board.replaceAll('\\', '/')}`));
  for (const body of ['示例角色卡', '收尾原话', '# 当前处于交付-end阶段']) assert.ok(!first.additionalContext.includes(body));
  assert.equal(a.hook('SessionStart', { source: 'compact' }).hookSpecificOutput, undefined);
  assert.equal(a.hook('UserPromptSubmit', { prompt: 'next' }).hookSpecificOutput, undefined);

  const env = { ...box.env, CLAUDE_CODE_SESSION_ID: a.id };
  a.hook('SessionEnd', { reason: 'clear' });
  assert.equal(core.resolveClaudeCallerSession({ cwd: box.cwd, env, pid: 101 }), undefined);
  writeJson(path.join(box.home, '.claude', 'sessions', '101.json'), { cwd: box.cwd, pid: 101, sessionId: b.id });
  assert.equal(core.resolveClaudeCallerSession({ cwd: box.cwd, env, pid: 101 }), b.id);
  assert.equal(core.resolveClaudeCallerSession({ cwd: box.base, env, pid: 101 }), undefined);
});

test('Claude UserPromptSubmit warns above 140k and on a further 60k, then resets on native compaction', async t => {
  const box = sandbox(t);
  const { hook, append, load, id } = session(box);
  const runtime = createMcpRuntime(core, {
    argv: ['--host', 'claude'], cwd: box.cwd, env: { ...box.env, CLAUDE_CODE_SESSION_ID: id },
  });
  const status = async args => (await runtime.handleToolCall('compact_switch_status', args)).content[0].text;
  const usage = input_tokens => append({ type: 'assistant', message: { usage: { input_tokens } } });
  const submit = (prompt = '继续') => hook('UserPromptSubmit', { prompt });
  const warning = { hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit', additionalContext: highContextNotice,
  } };
  usage(140000);
  assert.deepEqual(submit(), {});
  assert.equal(await status(), '未保存');
  usage(140001);
  assert.deepEqual(submit(), warning);
  assert.equal(load().highWaterWarnedTokens, 140001);
  assert.deepEqual(submit(), {});
  usage(200000);
  assert.deepEqual(submit(), {});
  const at200k = core.highContextWarning(200000, 'claude', undefined, box.env);
  assert.equal((await status()).split('\n')[0], at200k);
  assert.equal((await status({ diagnose: true })).split('\n')[0], at200k);
  usage(200001);
  assert.equal(submit().hookSpecificOutput.additionalContext,
    '上下文超线（20.0万/100万，20%，余 80.0万）：当前步骤收口后立即写 keep 自调 compact_switch_compact 压缩，禁让用户执行 /compact。');
  assert.deepEqual(submit(), {});
  usage(140000);
  assert.deepEqual(submit(), {});
  assert.equal(load().highWaterWarnedTokens, 0);
  usage(140001);
  assert.deepEqual(submit(), warning);
  assert.deepEqual(submit('/compact'), {});
  hook('PreCompact', { trigger: 'auto' });
  usage(140003);
  assert.deepEqual(submit(), {});
  assert.equal(load().highWaterWarnedTokens, 140001);
  append({ type: 'system', subtype: 'compact_boundary' });
  usage(140004);
  assert.equal(submit().hookSpecificOutput.additionalContext, highContextNotice);
  assert.equal(load().highWaterWarnedTokens, 140004);
  assert.deepEqual(submit(), {});
});

test('Claude UserPromptSubmit can emit the first warning when its state cannot be written', t => {
  const box = sandbox(t);
  const { hook, append, id, load } = session(box);
  const statePath = core.sessionFilePath(id, box.env, 'claude');
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (dir, options) => {
    if (dir === path.dirname(statePath)) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    return mkdir(dir, options);
  });
  append({ type: 'assistant', message: { usage: { input_tokens: 140001 } } });
  assert.equal(hook('UserPromptSubmit', { prompt: '继续' }).hookSpecificOutput.additionalContext, highContextNotice);
  assert.equal(load().highWaterWarnedTokens, undefined);
});

test('installed Claude MCP replies to empty compact with saved progress and refuses a closed session', async t => {
  let stopMcp;
  t.after(() => stopMcp?.());
  const box = sandbox(t);
  const a = session(box);
  const b = session(box);
  const { mcpServerPath } = registerNodeClaude(box.home);
  const child = spawn(process.execPath, [mcpServerPath, '--host', 'claude'], {
    cwd: box.cwd, env: { ...box.env, CLAUDE_CODE_SESSION_ID: a.id, COMPACT_SWITCH_TEST_NATIVE: '1',
      COMPACT_SWITCH_CLI_POLL_MS: '20', COMPACT_SWITCH_CLI_MAX_POLLS: '80' },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const closed = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  stopMcp = async () => {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  let id = 0;
  const send = async (method, params) => {
    const response = once(lines, 'line', { signal: AbortSignal.timeout(4000) });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    return JSON.parse((await response)[0]).result;
  };
  await send('initialize', { capabilities: {} });
  const call = (name, args) => send('tools/call', {
    name, arguments: args, _meta: { 'antigravity.google/conversation_id': b.id },
  });
  const exact = (result, text) => assert.deepEqual(result, { content: [{ type: 'text', text }] });
  const unavailable = '暂不可用，继续工作稍后再试';
  exact(await call('compact_switch_compact', {}), unavailable);
  assert.equal(a.load().pendingCompact, undefined);
  exact(await call('compact_switch_status', { goal, keep }), '已保存');
  exact(await call('compact_switch_compact', {}), '停止后自动压缩续跑');
  assert.equal(a.load().goal, goal);
  assert.equal(a.load().keep, keep);
  assert.equal(b.load().keep, undefined);
  a.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
  a.hook('Stop');
  a.append({ type: 'system', subtype: 'turn_duration', durationMs: 12 });
  const deadline = Date.now() + 4000;
  let calls;
  while (Date.now() < deadline && a.load().pendingCompact?.reportStatus !== 'cli_claude_resume_continued') {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(a.load().pendingCompact?.reportStatus, 'cli_claude_resume_continued');
  calls = fs.readFileSync(box.env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls?.length, 2);
  assert.deepEqual(calls[0].argv.slice(0, 2), ['--resume', a.id]);
  assert.ok(calls[1].injected.includes(goal) && calls[1].injected.includes(keep));

  a.hook('SessionEnd', { reason: 'clear' });
  const root = path.join(core.resolveStateRoot(box.env, 'claude'), 'sessions');
  const before = fs.readdirSync(root);
  exact(await call('compact_switch_compact', { keep: 'ORPHAN-WRITE', goal: 'ORPHAN-GOAL' }), unavailable);
  assert.deepEqual(fs.readdirSync(root), before);
  assert.equal(a.load().keep, keep);
  assert.equal(b.load().keep, undefined);
  assert.equal(fs.existsSync(core.resolveStateRoot(box.env, 'antigravity')), false);
});

test('Claude tickets require both the bound Stop and a later turn end, and a new input invalidates a ticket', t => {
  const box = sandbox(t);
  const a = session(box);
  const ticket = a.arm();
  const consume = force => core.consumePendingCompactTicket({ ...a.args, ticket, force });
  a.hook('Stop');
  assert.equal(a.load().claudeLaunch.turn.stoppedAt, undefined);
  assert.ok(a.load().claudeLaunch.turn.stopObservation);
  assert.equal(consume(true).status, 'waiting');
  a.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
  assert.equal(consume().status, 'waiting');
  a.append({ type: 'system', subtype: 'turn_duration', durationMs: 12 });
  a.hook('SessionEnd', { reason: 'other' });
  assert.equal(consume().idleTrigger, 'claude_turn_done');
  assert.equal(consume().status, 'already_consumed');

  const b = session(box);
  const stale = b.arm();
  b.hook('UserPromptSubmit', { prompt: 'new source turn' });
  assert.equal(core.consumePendingCompactTicket({ ...b.args, ticket: stale }).reason, 'invalidated');
});

test('Claude print mode releases a ticket armed before its bound input reaches the transcript', t => {
  const box = sandbox(t);
  const sentAt = new Date(Date.now() - 50).toISOString();
  const a = session(box, randomUUID(), { delayedInput: true });
  const ticket = a.arm();
  assert.equal(a.load().pendingCompact.armedAtStepIndex, -1);
  a.append({ type: 'user', message: { content: 'seed' }, timestamp: sentAt });
  a.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
  a.hook('Stop');
  assert.equal(core.consumePendingCompactTicket({ ...a.args, ticket }).status, 'waiting');
  a.hook('SessionEnd', { reason: 'other' });
  assert.equal(core.consumePendingCompactTicket({ ...a.args, ticket }).idleTrigger, 'claude_turn_done');
});

test('Claude distinguishes consecutive identical prompts before and after transcript flush', t => {
  const box = sandbox(t);
  const addEnd = a => {
    a.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
    a.append({ type: 'system', subtype: 'turn_duration' });
  };
  for (const flushed of [false, true]) {
    const a = session(box);
    const input = () => a.append({ type: 'user', message: { content: 'seed' } });
    if (flushed) { addEnd(a); input(); }
    a.hook('UserPromptSubmit', { prompt: 'seed' });
    if (!flushed) {
      addEnd(a);
      a.hook('Stop');
      assert.equal(a.load().claudeLaunch.turn.stoppedAt, undefined);
      input();
    }
    const ticket = a.arm();
    addEnd(a);
    a.hook('Stop');
    assert.ok(a.load().claudeLaunch.turn.stoppedAt);
    assert.equal(core.consumePendingCompactTicket({ ...a.args, ticket }).status, 'ready');
  }
});

test('installed Claude hooks launch one interactive waiter after an early Stop and dispatch after its tail', async t => {
  const box = sandbox(t, { trackWorkers: true });
  Object.assign(box.env, { COMPACT_SWITCH_TEST_NATIVE: '1', COMPACT_SWITCH_CLI_MAX_POLLS: '320',
    COMPACT_SWITCH_CLI_POLL_MS: '15' });
  const installed = registerNodeClaude(box.home);
  const entry = path.join(installed.targetRoot, 'hooks', 'claude-hook.mjs');
  const a = session(box);
  const invoke = (event, fields, env = box.env, source = a) => JSON.parse(execFileSync(process.execPath, [entry], {
    env, cwd: box.cwd, input: JSON.stringify({ hook_event_name: event, session_id: source.id, cwd: box.cwd,
      transcript_path: source.args.transcriptPath, ...fields }), encoding: 'utf8', timeout: 5000, windowsHide: true,
  }));
  const usage = () => a.append({ type: 'assistant', message: { usage: { input_tokens: 210000 }, stop_reason: 'end_turn' } });
  for (let n = 1; n <= 2; n++) {
    a.append({ type: 'system', subtype: 'compact_boundary' });
    invoke('SessionStart', { source: 'compact' });
  }
  const oldAssistant = randomUUID();
  a.append({ uuid: oldAssistant, type: 'assistant', message: { usage: { input_tokens: 210000 }, stop_reason: 'end_turn' } });
  const previous = a.load().claudeLaunch.turn.id;
  const disabled = invoke('UserPromptSubmit', { prompt: 'disabled' }, { ...box.env, COMPACT_SWITCH_DISABLE_CLI_DAEMON: '1' });
  assert.match(disabled.hookSpecificOutput.additionalContext, /当前步骤收口后立即/);
  assert.equal(a.load().pendingCompact, undefined);
  const queued = invoke('UserPromptSubmit', { prompt: 'this turn' });
  assert.match(queued.hookSpecificOutput.additionalContext, /本轮结束自动压缩/);
  const ticket = a.load().pendingCompact;
  assert.equal(ticket.armedTurnId, a.load().claudeLaunch.turn.id);
  assert.notEqual(ticket.armedTurnId, previous);
  assert.equal(ticket.snapshot.keep, '');
  const mcp = createMcpRuntime(core, { argv: ['--host', 'claude'], cwd: box.cwd,
    env: { ...box.env, CLAUDE_CODE_SESSION_ID: a.id } });
  await mcp.handleToolCall('compact_switch_status', { keep, constraints: [' 约束 🧪 '] });
  const reused = await mcp.handleToolCall('compact_switch_compact', {});
  assert.equal(reused.content[0].text, '停止后自动压缩续跑');
  assert.equal(a.load().pendingCompact.ticket, ticket.ticket);
  assert.equal(fs.existsSync(box.env.COMPACT_SWITCH_TEST_CALLS), false);
  invoke('Stop');
  assert.equal(a.load().claudeLaunch.turn.stoppedAt, undefined);
  assert.equal(a.load().claudeLaunch.turn.stopObservation, undefined);
  a.append({ type: 'user', message: { content: 'this turn' } });
  a.append({ type: 'system', subtype: 'turn_duration', parentUuid: oldAssistant });
  a.append({ type: 'assistant', message: { usage: { input_tokens: 210000 }, stop_reason: 'tool_use' } });
  invoke('Stop', { stop_hook_active: true });
  assert.equal(a.load().claudeLaunch.turn.stopObservation, undefined);
  invoke('Stop');
  assert.equal(a.load().claudeLaunch.turn.stoppedAt, undefined);
  assert.ok(a.load().claudeLaunch.turn.stopObservation);
  const waiter = a.load().pendingCompact;
  assert.equal(waiter.workerState, 'launched');
  assert.equal(a.load().claudeLaunch.turn.workerClaimed, true);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fs.existsSync(box.env.COMPACT_SWITCH_TEST_CALLS), false);
  assert.equal(a.load().pendingCompact.consumedAt, null);
  usage();
  a.append({ type: 'system', subtype: 'turn_duration' });
  const end = Date.now() + 8000;
  while (!a.load().pendingCompact.reportStatus && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const finished = a.load().pendingCompact;
  assert.equal(finished.reportStatus, 'cli_claude_resume_continued', finished.reportDetail ?? 'No worker report');
  assert.equal(a.load().pendingCompact.idleTrigger, 'claude_turn_done');
  assert.equal(a.load().pendingCompact.ticket, waiter.ticket);
  const calls = fs.readFileSync(box.env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[0].argv.at(-1), /restore: true/);
  assert.match(calls[1].injected, /【用户硬约束与禁做项】\n 约束 🧪 /);
  assert.doesNotMatch(calls[1].injected, /换窗提醒|另开新会话/);
  assert.equal(a.load().confirmedCompactionCount, 3);
  assert.equal(calls[1].repeated, undefined);
  invoke('Stop');
  invoke('SessionEnd', { reason: 'other' });
  assert.equal(a.load().pendingCompact.ticket, waiter.ticket);

  const b = session(box);
  b.append({ type: 'user', message: { content: 'crossed late' } });
  assert.deepEqual(invoke('UserPromptSubmit', { prompt: 'crossed late' }, box.env, b), {});
  assert.equal(b.load().pendingCompact, undefined);
  b.append({ type: 'assistant', message: { usage: { input_tokens: 210000 }, stop_reason: 'end_turn' } });
  const endedAt = Date.now();
  b.append({ type: 'system', subtype: 'turn_duration', timestamp: new Date(endedAt).toISOString() });
  invoke('Stop', {}, box.env, b);
  assert.ok(b.load().pendingCompact.createdAtMs > endedAt);
  const stopDeadline = Date.now() + 8000;
  while (!b.load().pendingCompact.reportStatus && Date.now() < stopDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const stopped = b.load().pendingCompact;
  assert.equal(stopped.reportStatus, 'cli_claude_resume_continued', stopped.reportDetail ?? 'No worker report');
  assert.equal(fs.readFileSync(box.env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').length, 4);

  for (const reentry of ['no native tail', 'new native input']) await t.test(reentry, async () => {
    const c = session(box);
    const bounded = { ...box.env, COMPACT_SWITCH_CLI_MAX_POLLS: '25' };
    c.append({ type: 'assistant', message: { usage: { input_tokens: 210000 }, stop_reason: 'end_turn' } });
    invoke('UserPromptSubmit', { prompt: 'wait for my own turn' }, bounded, c);
    c.append({ type: 'user', message: { content: 'wait for my own turn' } });
    invoke('Stop', {}, bounded, c);
    assert.equal(c.load().pendingCompact.workerState, 'launched');
    if (reentry === 'no native tail') {
      for (const event of ['Stop', 'SessionEnd']) runClaudeHook({
        hook_event_name: event, session_id: c.id, cwd: box.cwd,
        transcript_path: c.args.transcriptPath, reason: 'other',
      }, bounded, { onWorker: () => assert.fail('The existing waiter owns the ticket') });
    } else {
      c.append({ type: 'user', message: { content: 'new input without a hook yet' } });
      c.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
      c.append({ type: 'system', subtype: 'turn_duration' });
    }
    const deadline = Date.now() + 5000;
    while (!c.load().pendingCompact.consumedAt && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(c.load().pendingCompact.idleTrigger, 'invalidated');
    assert.equal(c.load().pendingCompact.reportStatus, reentry === 'no native tail' ? 'cli_poll_timeout' : null);
    assert.equal(fs.readFileSync(box.env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').length, 4);
  });
});

test('Claude reentry keeps the Stop waiter when an earlier turn is interrupted', async t => {
  const box = sandbox(t, { trackWorkers: true });
  const installed = registerNodeClaude(box.home);
  const hook = path.join(installed.targetRoot, 'hooks', 'claude-hook.mjs');
  for (const mode of ['duplicate Stop', 'explicit compact', 'current turn interruption']) await t.test(mode, async () => {
    const launchesBefore = box.workers().length;
    const c = session(box, randomUUID(), { delayedInput: true });
    const env = { ...box.env,
      COMPACT_SWITCH_TEST_NATIVE: '1', COMPACT_SWITCH_TEST_CALLS: path.join(box.base, `${c.id}-calls`),
      COMPACT_SWITCH_CLI_MAX_POLLS: '200', COMPACT_SWITCH_CLI_POLL_MS: '15' };
    const invoke = (event, fields) => JSON.parse(execFileSync(process.execPath, [hook], {
      env, cwd: box.cwd, input: JSON.stringify({ hook_event_name: event, session_id: c.id, cwd: box.cwd,
        transcript_path: c.args.transcriptPath, ...fields }), encoding: 'utf8', timeout: 5000, windowsHide: true,
    }));
    const timestamp = Date.now() - 4000;
    const previousInput = randomUUID();
    const previousAssistant = randomUUID();
    const currentAssistant = randomUUID();
    c.append({ type: 'user', uuid: previousInput, timestamp: new Date(timestamp).toISOString(),
      message: { content: 'previous work' } });
    c.append({ type: 'assistant', uuid: previousAssistant, parentUuid: previousInput,
      timestamp: new Date(timestamp + 10).toISOString(),
      message: { stop_reason: 'end_turn', usage: { input_tokens: 210000 } } });
    const queued = invoke('UserPromptSubmit', { prompt: 'current work' });
    assert.match(queued.hookSpecificOutput.additionalContext, /本轮结束自动压缩/);
    const currentInput = randomUUID();
    c.append({ type: 'user', uuid: currentInput, message: { content: 'current work' } });
    c.append({ type: 'assistant', uuid: currentAssistant, parentUuid: currentInput,
      message: { stop_reason: 'tool_use', usage: { input_tokens: 216000 } } });
    invoke('Stop');
    const original = c.load().pendingCompact;
    assert.equal(original.workerState, 'launched');
    const current = mode === 'current turn interruption';
    c.append({ type: 'user', parentUuid: current ? currentAssistant : previousAssistant, isMeta: true,
      ...(current ? {} : { timestamp: new Date(timestamp + 20).toISOString() }),
      message: { content: '[Request interrupted by user]' } });
    if (mode === 'duplicate Stop') invoke('Stop');
    if (mode === 'explicit compact') {
      const runtime = createMcpRuntime(core, { argv: ['--host', 'claude'], cwd: box.cwd,
        env: { ...env, CLAUDE_CODE_SESSION_ID: c.id } });
      const result = await runtime.handleToolCall('compact_switch_compact', { goal, keep, constraints: ['仍遵守原话'] });
      assert.equal(result.content[0].text, '停止后自动压缩续跑');
      assert.equal(result.structuredContent.cliDaemonSpawned, false);
      assert.equal(c.load().pendingCompact.snapshot.keep, keep);
    }
    assert.equal(c.load().pendingCompact.ticket, original.ticket);
    assert.equal(fs.existsSync(env.COMPACT_SWITCH_TEST_CALLS), false);
    const tail = randomUUID();
    c.append({ type: 'assistant', uuid: tail, parentUuid: currentInput, message: { stop_reason: 'end_turn' } });
    c.append({ type: 'system', subtype: 'turn_duration', parentUuid: tail });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const pending = c.load().pendingCompact;
      if (pending.reportStatus || (current && pending.idleTrigger === 'invalidated')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const finished = c.load().pendingCompact;
    assert.equal(finished.ticket, original.ticket);
    assert.equal(finished.idleTrigger, current ? 'invalidated' : 'claude_turn_done');
    assert.deepEqual(box.workers().slice(launchesBefore).map(worker => worker.ticket), [original.ticket]);
    if (current) {
      assert.equal(fs.existsSync(env.COMPACT_SWITCH_TEST_CALLS), false);
    } else {
      assert.equal(finished.reportStatus, 'cli_claude_resume_continued', finished.reportDetail ?? 'No worker report');
      const calls = fs.readFileSync(env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(calls.map(call => call.stage), ['compact', 'resume']);
      if (mode === 'explicit compact') assert.match(calls[1].injected, /仍遵守原话/);
    }
  });
});

test('Claude native compact timeout keeps the dispatched freeze without a boundary', async t => {
  const box = sandbox(t);
  const bin = path.join(box.base, 'stalled-compact.mjs');
  const launched = path.join(box.base, 'launched.txt');
  fs.writeFileSync(bin, `import fs from 'node:fs'; fs.writeFileSync(process.env.FIXTURE_LAUNCHED, process.env.COMPACT_SWITCH_CLAUDE_STAGE); setTimeout(() => {}, 30000);`);
  Object.assign(box.env, { COMPACT_SWITCH_CLAUDE_EXE: bin, FIXTURE_LAUNCHED: launched });
  const a = session(box, randomUUID(), { delayedInput: true });
  const previous = randomUUID();
  const current = randomUUID();
  const start = Date.now() - 5000;
  a.hook('UserPromptSubmit', { prompt: 'previous work' });
  a.append({ type: 'user', uuid: previous, timestamp: new Date(start).toISOString(),
    message: { content: 'previous work' } });
  a.hook('UserPromptSubmit', { prompt: 'source work' });
  a.append({ type: 'user', uuid: current, timestamp: new Date(start + 3000).toISOString(),
    message: { content: 'source work' } });
  const ticket = a.arm();
  const originalAssistant = randomUUID();
  a.append({ type: 'assistant', uuid: originalAssistant, parentUuid: current, message: { stop_reason: 'end_turn' } });
  a.append({ type: 'system', subtype: 'turn_duration' });
  a.hook('Stop');
  const result = await runCliAutoCompact({ ...a.args, id: a.id, ticket, timeoutMs: 1200 });
  assert.deepEqual(result, { ok: false, reason: 'cli_timeout' });
  assert.equal(fs.readFileSync(launched, 'utf8'), 'compact');
  const state = a.load();
  const trace = core.inspectHostTranscript(a.args);
  assert.equal(state.pendingCompact.reportStatus, 'cli_claude_timeout');
  assert.equal(trace.compactBoundary, undefined);
  assert.equal(core.hasDispatchedCompact(state, trace, box.env, state.pendingCompact.expiresAtMs + 1), true);
  const runtime = createMcpRuntime(core, { argv: ['--host', 'claude'], cwd: box.cwd,
    env: { ...box.env, CLAUDE_CODE_SESSION_ID: a.id, COMPACT_SWITCH_DISABLE_CLI_DAEMON: '1' } });
  await runtime.handleToolCall('compact_switch_status', { keep: 'new value' });
  assert.equal(a.load().pendingCompact.snapshot.keep, keep);
  const cancelledAt = Date.parse(state.pendingCompact.consumedAt) + 1;
  const marker = '[Request interrupted by user]';
  const interrupted = (parentUuid, time) => a.append({ type: 'user', parentUuid, isMeta: true,
    timestamp: new Date(time).toISOString(), message: { content: marker } });
  const assertFenced = () => {
    assert.equal(a.load().pendingCompact.ticket, ticket);
    assert.equal(core.hasDispatchedCompact(a.load(), core.inspectHostTranscript(a.args), box.env), true);
  };
  for (const mode of ['late parentless assistant', 'explicit earlier parent']) await t.test(mode, async () => {
    const ancestor = randomUUID();
    const before = core.inspectHostTranscript(a.args).lifecycleEvents.length;
    const parentUuid = mode === 'explicit earlier parent' ? previous : undefined;
    a.append({ type: 'assistant', uuid: ancestor, parentUuid,
      timestamp: new Date(start + 100).toISOString(), message: { stop_reason: 'end_turn' } });
    interrupted(ancestor, cancelledAt);
    const events = core.inspectHostTranscript(a.args).lifecycleEvents.slice(before);
    assert.deepEqual(events.map(event => event.sourceInputId), parentUuid ? [previous] : []);
    await runtime.handleToolCall('compact_switch_compact', { keep: 'next attempt' });
    assertFenced();
  });
  a.hook('UserPromptSubmit', { prompt: 'a different native turn' });
  interrupted(undefined, cancelledAt);
  assertFenced();
  const differentInput = randomUUID();
  a.append({ type: 'user', uuid: differentInput, timestamp: new Date(cancelledAt + 50).toISOString(),
    message: { content: 'a different native turn' } });
  interrupted(differentInput, cancelledAt + 60);
  interrupted(originalAssistant, cancelledAt + 70);
  assertFenced();
  a.hook('UserPromptSubmit', { prompt: marker });
  a.append({ type: 'user', parentUuid: originalAssistant, timestamp: new Date(cancelledAt + 40).toISOString(),
    message: { content: marker } });
  await runtime.handleToolCall('compact_switch_compact', { keep: 'next attempt' });
  assertFenced();
  interrupted(originalAssistant, cancelledAt + 2);
  assert.equal(core.hasDispatchedCompact(a.load(), core.inspectHostTranscript(a.args), box.env), false);
  a.hook('UserPromptSubmit', { prompt: 'legal retry' });
  a.append({ type: 'user', message: { content: 'legal retry' } });
  await runtime.handleToolCall('compact_switch_compact', { keep: 'next attempt' });
  assert.notEqual(a.load().pendingCompact.ticket, ticket);
  assert.equal(a.load().pendingCompact.snapshot.keep, 'next attempt');
});

test('Claude counts native boundaries once without emitting new-session reminders', t => {
  const box = sandbox(t);
  const a = session(box);
  const state = a.load();
  state.constraints = ['约束保持原样'];
  state.keep = keep;
  core.saveSessionState(a.id, state, box.env, 'claude');
  for (let count = 1; count <= 4; count++) {
    const uuid = randomUUID();
    a.append({ type: 'system', subtype: 'compact_boundary', uuid });
    const result = a.hook('SessionStart', { source: 'compact' }).hookSpecificOutput.additionalContext;
    assert.match(result, /【用户硬约束与禁做项】\n约束保持原样/);
    assert.doesNotMatch(result, /换窗提醒|另开新会话/);
    a.append({ type: 'system', subtype: 'compact_boundary', uuid });
    assert.deepEqual(a.hook('UserPromptSubmit', { prompt: 'next' }), {});
    assert.equal(a.load().confirmedCompactionCount, count);
  }
});

test('Claude history backfill after completed ordinary turns counts without emitting reminders', t => {
  const box = sandbox(t);
  const a = session(box);
  for (let index = 0; index < 3; index++) {
    a.append({ type: 'system', subtype: 'compact_boundary' });
    a.append({ type: 'user', message: { content: `finished work ${index}` } });
    a.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
    a.append({ type: 'system', subtype: 'turn_duration' });
  }
  assert.deepEqual(a.hook('SessionStart', { source: 'resume' }), {});
  assert.deepEqual(a.hook('UserPromptSubmit', { prompt: 'ordinary work' }), {});
  assert.equal(a.load().confirmedCompactionCount, 3);
  a.append({ type: 'system', subtype: 'compact_boundary' });
  assert.deepEqual(a.hook('SessionStart', { source: 'resume' }), {});
  const current = a.hook('UserPromptSubmit', { prompt: 'first prompt after compaction' });
  assert.doesNotMatch(current.hookSpecificOutput?.additionalContext ?? '', /换窗提醒|另开新会话/);
  assert.equal(a.load().confirmedCompactionCount, 4);
  assert.deepEqual(a.hook('UserPromptSubmit', { prompt: 'another prompt' }), {});
});

for (const native of [true, false]) {
  test(`Claude daemon uses ${native ? 'verified native boundary' : 'same-cwd clean continuation without a boundary'}`, async t => {
    const box = sandbox(t);
    box.env.COMPACT_SWITCH_TEST_NATIVE = native ? '1' : '0';
    const a = session(box);
    const other = session(box);
    const ticket = a.arm();
    const args = { ...a.args, id: a.id, ticket };
    a.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
    a.append({ type: 'system', subtype: 'turn_duration', durationMs: 1 });
    assert.equal(core.consumePendingCompactTicket(a.args).status, 'already_consumed');
    assert.equal(core.consumePendingCompactTicket({ ...a.args, ticket }).status, 'waiting');
    a.hook('Stop');
    const results = await Promise.all([runCliAutoCompact(args), runCliAutoCompact(args)]);
    const result = results.find(r => r.ok);
    assert.ok(result, JSON.stringify(results));
    assert.equal(results.find(r => !r.ok).reason, 'already_consumed');
    assert.equal(result.stage, native ? 'resume' : 'clean');
    assert.equal(result.targetId === a.id, native);
    const calls = fs.readFileSync(box.env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].argv.slice(0, 2), ['--resume', a.id]);
    assert.match(calls[0].argv.at(-1), /^\/compact /);
    assert.equal(calls[1].cwd, box.cwd);
    assert.equal(calls[1].argv.at(-1), '继续第一件事');
    assert.ok(calls[1].injected.includes(goal));
    assert.ok(calls[1].injected.includes(keep));
    assert.equal(calls[1].repeated, undefined);
    assert.equal(other.load().keep, undefined);
  });
}

test('Claude keeps counting its launch transcript and binding turns after a Bash cd', t => {
  const box = sandbox(t);
  const moved = path.join(box.cwd, 'moved');
  fs.mkdirSync(moved);
  const a = session(box, randomUUID(), { delayedInput: true });
  const at = (cwd, fields) => {
    const uuid = randomUUID();
    a.append({ uuid, cwd, ...fields });
    return uuid;
  };
  const reply = (parentUuid, stop_reason, input_tokens) => ({ type: 'assistant', parentUuid,
    message: { stop_reason, usage: { input_tokens } } });
  const toolResult = parentUuid => ({ type: 'user', parentUuid,
    message: { content: [{ type: 'tool_result', tool_use_id: 'cd', content: '' }] } });
  const hook = (event, fields) => runClaudeHook({ hook_event_name: event, session_id: a.id, cwd: moved,
    transcript_path: a.args.transcriptPath, ...fields }, box.env);
  // Claude persists a Bash `cd`: later rows and hook payloads carry it, the file stays under the launch project.
  const seed = at(box.cwd, { type: 'user', message: { content: 'seed' } });
  let tail = at(box.cwd, reply(seed, 'tool_use', 1000));
  tail = at(moved, toolResult(tail));
  tail = at(moved, reply(tail, 'tool_use', 2000));
  tail = at(box.cwd, toolResult(tail));
  tail = at(box.cwd, reply(tail, 'end_turn', 3000));
  at(box.cwd, { type: 'system', subtype: 'turn_duration', parentUuid: tail });
  const first = core.inspectHostTranscript(a.args);
  assert.equal(first.latestContextTokens, 3000);
  assert.equal(first.lastAssistant?.stepIndex, first.lastTokenStepIndex);
  assert.ok(first.terminalStepIndex > first.lastTokenStepIndex);

  assert.deepEqual(hook('UserPromptSubmit', { prompt: 'question after cd' }), {});
  const question = at(moved, { type: 'user', parentUuid: tail, message: { content: 'question after cd' } });
  tail = at(moved, reply(question, 'end_turn', 4000));
  at(moved, { type: 'system', subtype: 'turn_duration', parentUuid: tail });
  for (const cwd of [box.cwd, moved]) {
    const view = core.inspectHostTranscript({ ...a.args, cwd });
    assert.equal(view.path, a.args.transcriptPath);
    assert.equal(view.latestContextTokens, 4000);
    assert.equal(view.lastClaudeInput.id, question);
    assert.equal(view.claudeTurn.id, a.load().claudeLaunch.turn.id);
    assert.equal(core.bindClaudeTurnInput(view.claudeTurn, view)?.id, question);
  }
  hook('Stop');
  assert.ok(a.load().claudeLaunch.turn.stoppedAt);
});

test('Claude Stop after a Bash cd claims the deferred ticket and resumes from the launch cwd', async t => {
  const box = sandbox(t);
  box.env.COMPACT_SWITCH_TEST_NATIVE = '1';
  const moved = path.join(box.cwd, 'moved');
  fs.mkdirSync(moved);
  writeJson(path.join(box.home, '.claude', 'settings.json'), { hooks: { Stop: [{ hooks: [{ type: 'command',
    command: process.execPath, args: [fileURLToPath(new URL('../hooks/claude-hook.mjs', import.meta.url))] }] }] } });
  const a = session(box);
  const state = a.load();
  Object.assign(state, { goal, keep });
  core.saveSessionState(a.id, state, box.env, 'claude');
  const workers = [];
  const hook = (event, fields) => runClaudeHook({ hook_event_name: event, session_id: a.id, cwd: moved,
    transcript_path: a.args.transcriptPath, ...fields }, box.env, { onWorker: worker => workers.push(worker) });
  const at = (cwd, fields) => a.append({ cwd, ...fields });
  at(box.cwd, { type: 'assistant', message: { stop_reason: 'tool_use', usage: { input_tokens: 150000 } } });
  at(moved, { type: 'assistant', message: { stop_reason: 'end_turn', usage: { input_tokens: 210000 } } });
  at(moved, { type: 'system', subtype: 'turn_duration' });
  const queued = hook('UserPromptSubmit', { prompt: 'continue after cd' });
  assert.match(queued.hookSpecificOutput.additionalContext, /本轮结束自动压缩/);
  const deferred = a.load().pendingCompact;
  assert.equal(deferred.workerState, 'deferred');
  assert.equal(deferred.armedTurnId, a.load().claudeLaunch.turn.id);
  at(moved, { type: 'user', message: { content: 'continue after cd' } });
  at(moved, { type: 'assistant', message: { stop_reason: 'end_turn', usage: { input_tokens: 215000 } } });
  at(moved, { type: 'system', subtype: 'turn_duration' });
  assert.deepEqual(hook('Stop'), {});
  assert.equal(workers.length, 1);
  assert.equal(workers[0].ticket, deferred.ticket);
  assert.equal(workers[0].cwd, box.cwd);
  assert.equal(workers[0].transcriptPath, a.args.transcriptPath);
  assert.equal(a.load().pendingCompact.workerState, 'starting');
  assert.equal(a.load().claudeLaunch.turn.workerClaimed, true);

  // `claude --resume` resolves the session from its working directory, so the waiter keeps the launch cwd.
  const result = await runCliAutoCompact({ host: 'claude', id: a.id, ticket: deferred.ticket,
    cwd: workers[0].cwd, transcriptPath: workers[0].transcriptPath, env: box.env });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stage, 'resume');
  assert.equal(a.load().pendingCompact.reportStatus, 'cli_claude_resume_continued');
  const calls = fs.readFileSync(box.env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(call => [call.stage, call.cwd]), [['compact', box.cwd], ['resume', box.cwd]]);
  assert.deepEqual(calls[0].argv.slice(0, 2), ['--resume', a.id]);
  assert.ok(calls[1].injected.includes(goal) && calls[1].injected.includes(keep));
});
