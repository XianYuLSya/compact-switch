import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PLUGIN_VERSION,
  BOARD_LIMIT,
  armPendingCompactTicket,
  buildResidentPayload,
  boardTop,
  consumePendingCompactTicket,
  detectHost,
  evaluateHookPayload,
  inspectCodexTranscript,
  inspectTranscript,
  loadSessionState,
  parseLoopbackLsAddress,
  performProactiveHandover,
  resolveCodexExecutable,
  resolveDefaultCallerRole,
  resolveFutureAideTurnSession,
  resolveSafeSubpath,
  resolveTranscriptCandidates,
  saveSessionState,
} from '../src/core.mjs';
import * as core from '../src/core.mjs';
import { appRuntimeDigest, appCompactAccess, buildAppCompactManifest, COMPACT_CARD_RESULT_META, createMcpRuntime } from '../src/mcp-runtime.mjs';
import {
  installAntigravityAppPlugin,
  installAntigravityCompactSwitch,
  refreshAntigravityMcpServer,
  upsertCodexConfigToml,
} from '../install.mjs';
import { runCliAutoCompact } from '../bin/cli-auto-compact.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(FUTUREAIDE_|COMPACT_SWITCH_|ANTIGRAVITY_|CODEX_(THREAD_ID|CI|HOME)$|CLAUDE_(CODE_SESSION_ID|CONFIG_DIR|PID|CODE_ENTRYPOINT|CODE_SESSION_ATTENDED)$)/i.test(key)));
const watermark = (tokens, host) => core.highContextWarning(tokens, host, undefined, {});
const highContextNotice = watermark(180001);
const codexSoftNotice = '上下文偏高（18.0万/未知，余 未知）：手头这步做完后，只把后续所需写入 keep 自调 compact_switch_compact 压缩，禁让用户执行 /compact；没做完别压。';
const queuedReply = '停止后自动压缩续跑';
const unavailableReply = '暂不可用，继续工作稍后再试';
const assertWireReply = (result, text) => {
  const { _meta, ...modelVisible } = result;
  assert.deepEqual(modelVisible, { content: [{ type: 'text', text }] });
};
const assertRecoveryWithoutBilling = body => {
  assert.doesNotMatch(body, /\d[\d,]* tokens|keep \d+ 字|【(?:压缩恢复|常驻内容)[｜】]/i);
};

function startWriter(t, env, cwd, source) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    env, cwd, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const reader = readline.createInterface({ input: child.stdout });
  const firstLine = once(reader, 'line', { signal: AbortSignal.timeout(5000) }).then(([line]) => line);
  const exited = once(child, 'exit').then(([code]) => code);
  t.after(async () => {
    reader.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return { child, exited, firstLine };
}

const heldStatusWriter = `
  import fs from 'node:fs';
  const core = await import(process.env.CS_CORE);
  const { createMcpRuntime } = await import(process.env.CS_RUNTIME);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === process.env.CS_DEST) {
      console.log('held');
      const until = Date.now() + 8000;
      while (!fs.existsSync(process.env.CS_RELEASE)) {
        if (Date.now() >= until) throw new Error('writer barrier timed out');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    return rename(from, to);
  };
  const runtime = createMcpRuntime(core, { argv: ['--host', 'antigravity'] });
  await runtime.handleToolCall('compact_switch_status', { goal: process.env.CS_GOAL });
`;

function testDirectory(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function workspaceText(role, files) {
  const versioned = files.map(([label, rel, body]) => ({ label, rel, body,
    version: createHash('sha256').update(body).digest('hex').slice(0, 8) }));
  return [
    `【已原样注入文件清单】角色：${role}｜` + versioned.map(({ label, rel, version }) =>
      `${label}（${rel}，版本 ${version}，完整）`).join('；'),
    ...versioned.map(({ label, rel, body, version }) => `――― ${label}（${rel}｜版本 ${version}｜完整）―――\n${body}`),
  ].join('\n\n');
}

test('minimal pointer recovery supports Chinese/English roles, incremental docs dedupe, omits blank fields, and skips unsolicited map scans', async t => {
  const workspaceRoot = testDirectory(t, 'cs-ptr-');
  const env = { ...fixtureEnv, HOME: workspaceRoot, USERPROFILE: workspaceRoot, COMPACT_SWITCH_AGY_DIR: path.join(workspaceRoot, 'state') };
  const maps = path.join(workspaceRoot, '.map', 'maps');
  fs.mkdirSync(maps, { recursive: true });
  fs.writeFileSync(path.join(maps, 'focus.json'), '{"summary":"Should not auto-dump"}');

  // Unsolicited .map/maps/ is never scanned into recovery
  assert.equal(buildResidentPayload({}, env, { workspaceRoot }).text, '');

  const runtime = createMcpRuntime(core, { env, cwd: workspaceRoot, argv: ['--host', 'codex'] });
  const call = (name, args) => runtime.handleToolCall(name, args);

  // Batch 1: save only Chinese role -> blank docs/goal/keep omitted
  assertWireReply(await call('compact_switch_status', { role: '示例角色' }), '已保存');
  assertWireReply(await call('compact_switch_status', { restore: true }), `${core.ROLE_MARK}\n示例角色`);

  // Batch 2: append labeled docs & goal
  assertWireReply(await call('compact_switch_status', {
    docs: ['目标真源图: .map/maps/期1/grill.json', '计划图: .map/maps/期1/plan.json'],
    goal: '完成极简指针改造',
  }), '已保存');

  // Batch 3: append new doc and update label for existing path (deduped by path)
  assertWireReply(await call('compact_switch_status', {
    docs: ['计划图: .map/maps/期1/plan.json', '任务单: X:\\ExampleWorkspace\\task.md'],
  }), '已保存');

  const expected = [
    `${core.ROLE_MARK}\n示例角色`,
    `${core.DOCS_MARK}\n目标真源图: .map/maps/期1/grill.json\n计划图: .map/maps/期1/plan.json\n任务单: X:\\ExampleWorkspace\\task.md`,
    `${core.GOAL_MARK}\n完成极简指针改造`,
  ].join('\n\n');
  assertWireReply(await call('compact_switch_status', { restore: true }), expected);
  assert.equal(expected.includes('Should not auto-dump'), false);

  // Compact succeeds with saved 3 essentials even without keep
  const compacted = await call('compact_switch_compact', { mode: 'arm' });
  assert.deepEqual(compacted.content, [{ type: 'text', text: '已保存' }]);

  // Reject invalid docs / invalid role without corrupting saved state
  await assert.rejects(call('compact_switch_status', { docs: ['非法\n换行'], goal: '不应覆盖' }), /docs/);
  await assert.rejects(call('compact_switch_status', { role: '../escape', goal: '不应覆盖' }), /role/);
  assertWireReply(await call('compact_switch_status', { restore: true }), expected);

  // A stage change is one validated write. Retain role and goal, never old paths.
  await assert.rejects(call('compact_switch_status', { docs: [], replaceDocs: [], goal: 'bad' }), /replaceDocs/);
  await assert.rejects(call('compact_switch_status', { replaceDocs: ['ok', 'a\nb'], keep: 'bad' }), /docs/);
  for (const tool of ['compact_switch_status', 'compact_switch_compact']) {
    await assert.rejects(call(tool, { replaceDocs: ['bad.md'], goal: 'bad', keep: 2 }), /keep/);
    assertWireReply(await call('compact_switch_status', { restore: true }), expected);
  }
  const replaceDocs = ['任务: next.md', '当前任务: next.md'];
  assertWireReply(await call('compact_switch_status', { replaceDocs, keep: 'K1' }), '已保存');
  const stage = [core.ROLE_MARK + '\n示例角色', core.DOCS_MARK + '\n当前任务: next.md',
    core.GOAL_MARK + '\n完成极简指针改造', core.KEEP_MARK + '\nK1'].join('\n\n');
  assertWireReply(await call('compact_switch_status', { restore: true }), stage);
  await call('compact_switch_compact', { mode: 'arm', replaceDocs: ['验收: check.md'] });
  assertWireReply(await call('compact_switch_status', { restore: true }), stage.replace('当前任务: next.md', '验收: check.md'));

  // Clear all fields individually -> blank result
  assertWireReply(await call('compact_switch_status', { role: '', docs: [], goal: '', keep: '' }), '已保存');
  assertWireReply(await call('compact_switch_status', { restore: true }), '');
  assertWireReply(await call('compact_switch_status', {}), '未保存');
});

test('stage changes retain valid links, user decisions and receipt keys without duplicating history', async t => {
  const home = testDirectory(t, 'cs-stage-');
  const links = ['回执: https://example.invalid/jobs/K17', '结果: https://example.invalid/jobs/k17',
    'https://a.invalid:8443/entry', 'https://b.invalid:8443/entry'];
  const keep = '用户决定仅离线，版本 r7，回执 K17，待答 Q9';
  for (const host of ['antigravity', 'codex']) {
    const env = { HOME: home, USERPROFILE: home, ANTIGRAVITY_CONVERSATION_ID: 'stage', CODEX_THREAD_ID: 'stage' };
    const runtime = createMcpRuntime(core, { env, cwd: home, argv: ['--host', host] });
    const status = async args => (await runtime.handleToolCall('compact_switch_status', args)).content[0].text;
    await status({ role: '验收员', goal: '验收导出功能', docs: ['约定: spec.md', '旧计划: plan.md'], keep });
    await status({ docs: ['新约定: spec.md', '进度: progress.md'] });
    assert.match(await status({ restore: true }), /新约定: spec.md\n旧计划: plan.md\n进度: progress.md/);
    const result = await status({ replaceDocs: ['新约定: spec.md', ...links, links[0]], restore: true });
    assert.equal(result, ['【角色】\n验收员', '【文档与地图】\n新约定: spec.md\n' + links.join('\n'),
      '【目标】\n验收导出功能', '【补充】\n' + keep].join('\n\n'));
    assert.equal(await status({ keep: '先接 K17', restore: true }), result.replace(keep, '先接 K17'));
  }
});

test('Codex lookup stops at foreign metadata and preserves split UTF-8, events and checkpoint indexes', t => {
  const home = testDirectory(t, 'cs-rollout-');
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: home };
  const dir = path.join(home, 'sessions');
  fs.mkdirSync(dir);
  const other = path.join(dir, 'foreign.jsonl');
  const file = path.join(dir, 'renamed.jsonl');
  const meta = id => JSON.stringify({ type: 'session_meta', payload: { id, cwd: home } });
  const header = '\uFEFF' + meta('original') + '\r\n\nbad-json\r\n';
  const start = '{"type":"event_msg","payload":{"type":"user_message","message":"';
  const padding = ' '.repeat(8191 - Buffer.byteLength(header + start));
  const request = '回执🧭';
  const body = header + padding + start + request + '"}}' +
    ' '.repeat(70000) + '\r\n{"type":"compacted"}\n' +
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 987 } } } });
  fs.writeFileSync(file, body);
  fs.writeFileSync(other, meta('other') + '\n' + 'z'.repeat(200000));
  fs.utimesSync(file, 1, 1);
  const reads = t.mock.method(fs, 'readSync');
  const view = inspectCodexTranscript({ threadId: 'original', cwd: home, env });
  const bytes = reads.mock.calls.reduce((sum, c) => sum + c.result, 0);
  assert.ok(bytes > Buffer.byteLength(body) && bytes <= Buffer.byteLength(body) + 8192);
  assert.equal(view.path, file);
  assert.equal(view.bytes, Buffer.byteLength(body));
  assert.equal(view.lineCount, 5);
  assert.equal(view.firstUserRequest, request);
  assert.equal(view.latestContextTokens, 987);
  assert.deepEqual(view.confirmedCheckpoints, [{ stepIndex: 3, id: 'record:3' }]);
  assert.deepEqual(inspectCodexTranscript({ explicitPath: file, env }), view);
  fs.writeFileSync(other, '\n'.repeat(30) + meta('late'));
  assert.equal(inspectCodexTranscript({ threadId: 'late', env }).exists, false);
});

test('Codex ID lookup skips conflicting rollouts and keeps explicit and legacy lookups', t => {
  const home = testDirectory(t, 'cs-rollout-id-');
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: home };
  const dir = path.join(home, 'sessions');
  fs.mkdirSync(dir);
  const id = 'a0000000-0000-4000-8000-000000000001';
  const foreignId = 'b0000000-0000-4000-8000-000000000002';
  const meta = (id, model) => ({ type: 'session_meta', payload: { id, cwd: home, model } });
  const token = input_tokens => ({ type: 'event_msg', payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens, cached_input_tokens: 99 },
  } } });
  const write = (name, mtime, ...rows) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
    fs.utimesSync(file, mtime, mtime);
    return file;
  };
  const standard = write(`rollout-2026-12-11T01-02-03-${id}.jsonl`, 400, meta(foreignId, 'foreign'), token(800));
  const pseudo = write(`rollout-2026-12-11T01-02-03-other-${id}.jsonl`, 300, meta(id, 'own'),
    ...Array(32).fill(token(10)), { type: 'session_meta', payload: { session_id: id, id: foreignId } }, token(900));
  const foreign = write(`rollout-2026-12-11T01-02-03-${foreignId}.jsonl`, 200, meta(foreignId, 'foreign'), token(800));
  const lookup = options => inspectCodexTranscript({ threadId: id, env, cwd: home, ...options });
  const managedEnv = { ...env, FUTUREAIDE_MANAGED_CLI: '1' };
  const open = t.mock.method(fs, 'openSync');

  for (const options of [{}, { explicitPath: foreign }, { explicitPath: standard, env: managedEnv }]) {
    const view = lookup(options);
    assert.equal(view.exists, false);
    assert.equal(view.threadId, id);
    assert.equal(view.model, undefined);
    assert.equal(view.latestContextTokens, 0);
  }
  open.mock.resetCalls();
  assert.equal(lookup({ explicitPath: pseudo, env: managedEnv }).exists, false);
  assert.deepEqual(open.mock.calls.map(call => call.arguments[0]), [standard]);
  assert.equal(inspectCodexTranscript({ explicitPath: foreign, env }).threadId, foreignId);

  const own = write(`rollout-2026-12-11T01-01-01-${id}.jsonl`, 100, meta(id, 'own'), token(123));
  for (const options of [{}, { explicitPath: foreign }, { env: managedEnv }, { threadId: id.toUpperCase() }]) {
    const view = lookup(options);
    assert.equal(view.path, own);
    assert.equal(view.model, 'own');
    assert.equal(view.latestContextTokens, 123);
  }

  fs.unlinkSync(own);
  const legacy = write(`rollout-${id}.jsonl`, 90, token(456));
  assert.equal(lookup().path, legacy);
  assert.equal(lookup().latestContextTokens, 456);
  assert.equal(lookup({ env: managedEnv }).exists, false);
  fs.unlinkSync(legacy);
  const renamed = write('renamed.jsonl', 90, meta(id, 'renamed'), token(789));
  assert.equal(lookup().path, renamed);
  assert.equal(lookup({ explicitPath: renamed }).latestContextTokens, 789);
});

test('Codex ID lookup prefers complete filenames to newer loose suffixes', t => {
  const home = testDirectory(t, 'cs-rollout-filename-');
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: home };
  const dir = path.join(home, 'sessions');
  fs.mkdirSync(dir);
  const id = '10000000-0000-4000-8000-000000000001';
  const write = (name, mtime, input_tokens, model) => {
    const file = path.join(dir, name);
    const rows = [{ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens } } } }];
    if (model) rows.unshift({ type: 'session_meta', payload: { id, cwd: home, model } });
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
    fs.utimesSync(file, mtime, mtime);
    return file;
  };
  const loose = write(`rollout-2026-12-11T02-02-03-other-${id}.jsonl`, 300, 777);
  const standard = write(`rollout-2026-12-11T01-02-03-${id}.jsonl`, 100, 555, 'own');
  const lookup = options => inspectCodexTranscript({ threadId: id, env, cwd: home, ...options });
  const open = t.mock.method(fs, 'openSync');
  const assertLookup = (file, tokens, options) => {
    open.mock.resetCalls();
    const view = lookup(options);
    assert.equal(view.path, file);
    assert.equal(view.latestContextTokens, tokens);
    assert.deepEqual(open.mock.calls.map(call => call.arguments[0]), [file]);
    return view;
  };

  assert.equal(assertLookup(standard, 555).model, 'own');
  assertLookup(loose, 777, { explicitPath: loose });
  assertLookup(standard, 555, { env: { ...env, FUTUREAIDE_MANAGED_CLI: '1' }, explicitPath: loose });

  const legacy = write(`rollout-${id}.jsonl`, 200, 406);
  assertLookup(legacy, 406);
  fs.unlinkSync(standard);
  fs.unlinkSync(legacy);
  assertLookup(loose, 777);
});

test('missing custom entry follows the routing index only on a safe missing path', t => {
  const home = testDirectory(t, 'cs-entry-');
  const skill = path.join(home, 'skill');
  const env = { HOME: home, USERPROFILE: home, COMPACT_SWITCH_SKILL_DIR: skill };
  const file = path.join(home, '.agents', 'compact-switch', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.join(skill, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), 'route index');
  fs.writeFileSync(path.join(skill, 'roles', 'reader.md'), 'role text');
  fs.writeFileSync(file, JSON.stringify({ entryFile: 'retired.md' }));
  const read = (role, options) => core.readRoleRecoveryFiles(role, env, options);
  assert.deepEqual(read('reader').map(item => item.label), ['角色卡 reader']);
  assert.equal(read('missing').at(-1).text, 'route index');
  assert.deepEqual(read('missing', { fallbackToEntry: false }).map(item => item.label), ['角色卡 missing']);
  fs.symlinkSync(path.dirname(skill), path.join(skill, 'linked'), 'junction');
  for (const entryFile of ['../bad.md', path.join(home, 'bad.md'), 'linked/missing.md', ...(process.platform === 'win32' ? ['old?.md'] : [])]) {
    fs.writeFileSync(file, JSON.stringify({ entryFile }));
    assert.match(read('reader').find(item => item.label === '入口')?.error || '', /越出|绝对路径|非法路径|符号链接/);
  }
});

test('first PreInvocation shows one-shot init hint when empty and stays silent when skipped or already saved', async t => {
  const home = testDirectory(t, 'cs-init-hint-');
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home, COMPACT_SWITCH_AGY_DIR: path.join(home, 'state') };
  const first = evaluateHookPayload({ conversationId: 'fresh-1', hookEventName: 'PreInvocation', lastUserInput: '开始干活' }, env);
  assert.equal(first.injectSteps[0].systemMessage.systemMessage, core.INIT_HINT);
  // Second turn stays silent even if agent skipped saving
  const second = evaluateHookPayload({ conversationId: 'fresh-1', hookEventName: 'PreInvocation', lastUserInput: '继续' }, env);
  assert.deepEqual(second, {});

  // Already-saved session never emits init hint
  saveSessionState('saved-1', { role: 'Boss', goal: '已设目标' }, env);
  const third = evaluateHookPayload({ conversationId: 'saved-1', hookEventName: 'PreInvocation', lastUserInput: '开始' }, env);
  assert.deepEqual(third, {});
});

test('running stdio server reloads core, runtime, and card changes without a restart', { timeout: 12000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-hot-'));
  const root = path.join(tmp, 'installed');
  const files = ['src/core.mjs', 'src/mcp-server.mjs', 'src/mcp-runtime.mjs', 'ui/compact-card.html'];
  for (const relative of files) {
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, fs.readFileSync(path.join(ROOT, relative)));
  }
  const child = spawn(process.execPath, [path.join(root, 'src', 'mcp-server.mjs'), '--host', 'antigravity'], {
    cwd: tmp, env: { HOME: tmp, USERPROFILE: tmp, COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state') },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const exit = once(child, 'exit');
  const messages = [];
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', line => messages.push(JSON.parse(line)));
  t.after(async () => {
    child.stdin.end();
    child.kill();
    await exit;
    lines.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  async function waitFor(predicate) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const found = messages.find(predicate);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail(`No matching MCP response: ${stderr}`);
  }
  let id = 0;
  function send(method, params, notification = false) {
    const requestId = notification ? undefined : ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    return notification ? undefined : waitFor(msg => msg.id === requestId);
  }
  const initial = await send('initialize');
  assert.equal(initial.result.serverInfo.version, '1.6.1');
  send('notifications/initialized', undefined, true);
  const published = (await send('tools/list')).result.tools;
  const roleSchema = { type: 'string', description: '角色名，中英文均可，可选；省略保留已存，空串清除' };
  const docsSchema = {
    type: 'array',
    items: { type: 'string' },
    description: '追加文档或地图，每项写「用途: 路径」。同路径更新用途，[] 清空。',
  };
  const goalSchema = { type: 'string', description: '一句话核心目标，可选；省略保留已存，空串清除' };
  const keepSchema = {
    type: 'string',
    description: '整段替换，省略保留，空串清除。简记用户决定、版本、回执键、待答 ID 和下一步，路径标用途，勿抄正文',
  };
  assert.deepEqual(published.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), [
    {
      name: 'compact_switch_status',
      description: '首次使用先存极简三要素（role/docs/goal），可分批补充或跳过，也可取回已保存内容',
      inputSchema: {
        type: 'object',
        properties: {
          role: roleSchema,
          docs: docsSchema,
          replaceDocs: { ...docsSchema, description: '换阶段列全有效入口（含沿用项），每项写「用途: 路径」。与 docs 互斥，[] 清空。' },
          goal: goalSchema,
          keep: keepSchema,
          restore: { type: 'boolean', description: '取回已保存内容' },
        },
      },
    },
    {
      name: 'compact_switch_compact',
      description: '可选更新角色、文档路径、目标或极简补充，并自动压缩续跑',
      inputSchema: {
        type: 'object',
        properties: {
          role: roleSchema,
          docs: docsSchema,
          replaceDocs: { ...docsSchema, description: '换阶段列全有效入口（含沿用项），每项写「用途: 路径」。与 docs 互斥，[] 清空。' },
          goal: goalSchema,
          keep: keepSchema,
        },
      },
    },
  ]);
  const goal = '  总目标 😀\r\n\t第二行  ';
  const keep = ' 原样进展 \n  尾部  ';
  const emptyQuery = await send('tools/call', { name: 'compact_switch_status' });
  assert.deepEqual(emptyQuery.result, { content: [{ type: 'text', text: '未保存' }] });
  const saved = await send('tools/call', { name: 'compact_switch_status', arguments: { goal, keep, paused: true } });
  assert.deepEqual(saved.result, { content: [{ type: 'text', text: '已保存' }] });
  const restored = await send('tools/call', { name: 'compact_switch_status', arguments: { restore: true } });
  assert.deepEqual(restored.result.content, [{ type: 'text', text: `${core.GOAL_MARK}\n${goal}\n\n${core.KEEP_MARK}\n${keep}` }]);
  assertRecoveryWithoutBilling(restored.result.content[0].text);
  const plainQuery = await send('tools/call', { name: 'compact_switch_status' });
  assert.deepEqual(plainQuery.result.content, restored.result.content);
  assertRecoveryWithoutBilling(plainQuery.result.content[0].text);
  const query = await send('tools/call', { name: 'compact_switch_status', arguments: { diagnose: true } });
  assert.match(query.result.content[0].text, /守护状态：已暂停/);
  await send('ping');

  const patchFile = (relative, oldText, newText) => {
    const file = path.join(root, relative);
    const source = fs.readFileSync(file, 'utf8');
    assert.ok(source.includes(oldText));
    fs.writeFileSync(file, source.replace(oldText, newText), 'utf8');
  };
  const updateMethods = [
    'notifications/resources/updated',
    'notifications/resources/list_changed',
    'notifications/tools/list_changed',
  ];
  const expectChange = (start, uris) => {
    const changes = messages.slice(start);
    for (const method of updateMethods.slice(1)) {
      assert.ok(changes.some(msg => msg.method === method), `Missing ${method}`);
    }
    assert.deepEqual(changes.filter(msg => msg.method === updateMethods[0]).map(msg => msg.params.uri), uris);
  };

  let start = messages.length;
  patchFile('src/core.mjs', "'1.6.1'", "'1.6.1-test-reload'");
  await new Promise(resolve => setTimeout(resolve, 750)); // Cross the former 500 ms poll interval.
  assert.deepEqual(messages.slice(start), [], 'An idle server must not emit reload notifications');
  const status = await send('tools/call', { name: 'compact_switch_status', arguments: { diagnose: true } });
  assert.match(status.result.content[0].text, /1\.6\.1-test-reload/);
  expectChange(start, []);

  const baseUri = 'ui://compact-switch/compact-card.html';
  const versionedUri = baseUri + '?v=9';
  for (const uri of [baseUri, versionedUri, versionedUri, 'ui://other/plugin.html']) {
    assert.deepEqual((await send('resources/subscribe', { uri })).result, {});
  }
  start = messages.length;
  patchFile('src/mcp-runtime.mjs', 'Compact Switch Card', 'Compact Switch Hot Reload Card');
  assert.equal((await send('resources/list')).result.resources[0].name, 'Compact Switch Hot Reload Card');
  expectChange(start, [baseUri, versionedUri]);

  assert.deepEqual((await send('resources/unsubscribe', { uri: baseUri })).result, {});
  start = messages.length;
  patchFile('ui/compact-card.html', '</html>', '<!-- hot reload fixture --></html>');
  const uri = 'ui://compact-switch/compact-card.html?v=hot';
  const read = await send('resources/read', { uri });
  assert.equal(read.result.contents[0].uri, uri);
  assert.match(read.result.contents[0].text, /hot reload fixture/);
  expectChange(start, [versionedUri]);

  assert.deepEqual((await send('resources/unsubscribe', { uri: versionedUri })).result, {});
  start = messages.length;
  patchFile('ui/compact-card.html', '</html>', '<!-- unsubscribed --> </html>');
  await send('resources/read', { uri: versionedUri });
  expectChange(start, []);
  const notifications = messages.filter(msg => updateMethods.includes(msg.method)).length;
  await send('tools/list');
  assert.equal(messages.filter(msg => updateMethods.includes(msg.method)).length, notifications);
  assert.equal(child.exitCode, null);
});

test('compact skill has a short description and three rules for minimal pointers and tool use', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'compact-switch', 'SKILL.md'), 'utf8');
  const match = /^---\r?\nname: compact-switch\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n([\s\S]*)$/.exec(skill);
  assert.ok(match);
  assert.ok([...match[1]].length <= 20);
  assert.equal(match[1], '压缩上下文并原样恢复极简指针记忆');
  const lines = match[2].trim().split(/\r?\n/);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /首次使用.*compact_switch_status.*role.*docs.*goal/);
  assert.match(lines[1], /docs.*keep.*用途/);
  assert.match(lines[2], /compact_switch_compact.*\/compact/);
});

test('status and restore work in a read-only process and an interleaved status update cannot replay a ticket', async t => {
  const tmp = testDirectory(t, 'cs-state-race-');
  const id = 'state-race';
  const env = { ...fixtureEnv, USERPROFILE: tmp, HOME: tmp, COMPACT_SWITCH_AGY_DIR: tmp, ANTIGRAVITY_CONVERSATION_ID: id };
  const [transcriptPath] = resolveTranscriptCandidates(id, undefined, env);
  const statePath = core.sessionFilePath(id, env);
  const state = loadSessionState(id, env);
  state.keep = 'read-only restore';
  const pending = armPendingCompactTicket({ state, env });
  saveSessionState(id, state, env);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 5, status: 'DONE', input_tokens: 180001,
      created_at: new Date().toISOString() }) + '\n'
  );
  const childEnv = {
    ...env,
    CS_CORE: new URL('../src/core.mjs', import.meta.url).href,
    CS_RUNTIME: new URL('../src/mcp-runtime.mjs', import.meta.url).href,
    CS_ARGS: JSON.stringify({ conversationId: id, ticket: pending.ticket, transcriptPath }),
    CS_DEST: statePath, CS_RELEASE: path.join(tmp, 'release'), CS_GOAL: 'updated while consuming',
  };
  const exec = (source, options = []) => execFileSync(process.execPath,
    [...options, '--input-type=module', '-e', source], { env: childEnv, cwd: tmp, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
  const readOnly = exec(`
    const core = await import(process.env.CS_CORE);
    const { createMcpRuntime } = await import(process.env.CS_RUNTIME);
    const run = createMcpRuntime(core, { argv: [] });
    const replies = [];
    for (const args of [{ restore: true }, { diagnose: true }, {}]) {
      const result = await run.handleToolCall('compact_switch_status', args);
      replies.push(result.content[0].text);
    }
    const hook = core.evaluateHookPayload(JSON.parse(process.env.CS_ARGS));
    console.log(JSON.stringify([...replies, hook.injectSteps[0].systemMessage.systemMessage]));
  `, ['--permission', '--allow-fs-read=*']);
  const replies = JSON.parse(readOnly);
  assert.deepEqual(replies.map(reply => reply.split('\n')[0]), Array(4).fill(highContextNotice));
  assert.equal(replies[0], `${highContextNotice}\n\n${core.KEEP_MARK}\nread-only restore`);
  assert.equal(loadSessionState(id, env).highWaterWarnedTokens, undefined);

  const writer = startWriter(t, childEnv, tmp, heldStatusWriter);
  assert.equal(await writer.firstLine, 'held');
  const consumer = startWriter(t, childEnv, tmp, `
    const { consumePendingCompactTicket } = await import(process.env.CS_CORE);
    console.log(JSON.stringify(consumePendingCompactTicket(JSON.parse(process.env.CS_ARGS))));
  `);
  fs.writeFileSync(childEnv.CS_RELEASE, 'release');
  const firstClaim = JSON.parse(await consumer.firstLine);
  assert.equal(await writer.exited, 0);
  assert.equal(await consumer.exited, 0);
  assert.equal(firstClaim.status, 'ready');
  assert.equal(firstClaim.snapshot.goal, 'updated while consuming');
  assert.equal(loadSessionState(id, env).goal, 'updated while consuming');
  assert.ok(loadSessionState(id, env).pendingCompact.consumedAt);
  assert.equal(consumePendingCompactTicket({ conversationId: id, ticket: pending.ticket, transcriptPath, env }).status,
    'already_consumed');

  const stale = loadSessionState(id, env);
  const runtime = createMcpRuntime(core, { env, argv: [] });
  await runtime.handleToolCall('compact_switch_compact', { keep: 'new keep', mode: 'arm' });
  stale.board = path.join(tmp, 'board.md');
  saveSessionState(id, stale, env);
  assert.equal(loadSessionState(id, env).keep, 'new keep');
  assert.equal(loadSessionState(id, env).board, stale.board);
});

test('PreInvocation restores a summary-only desktop turn and waits for an agy CHECKPOINT after /compact', async t => {
  const dir = testDirectory(t, 'cs-restore-');
  const env = {
    ...fixtureEnv, USERPROFILE: dir, HOME: dir,
    COMPACT_SWITCH_AGY_DIR: path.join(dir, 'state'),
    COMPACT_SWITCH_SKILL_DIR: path.join(dir, 'skills'),
    COMPACT_SWITCH_ROLE_PATTERN: '{role}.md',
  };
  fs.mkdirSync(env.COMPACT_SWITCH_SKILL_DIR);
  fs.writeFileSync(path.join(env.COMPACT_SWITCH_SKILL_DIR, 'builder.md'), '角色卡原话');
  const board = path.join(dir, 'BOARD.md');
  fs.writeFileSync(board, '# 进度\n第一段\n# 历史\n第二段');
  const keep = '  自留原话 😀\r\n\t换行保留  ';
  const continuePrompt = '下一步第一件事\n  继续核对原话';
  const goal = '总目标原话';
  const makeTranscript = (id, input_tokens = 200000) => {
    const file = path.join(dir, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 10, input_tokens }) + '\n');
    return file;
  };
  const hookRunner = path.join(ROOT, 'hooks', 'hook-runner.mjs');
  const runHook = (payload, hookEnv = env) => JSON.parse(execFileSync(process.execPath,
    [hookRunner, '--event', 'PreInvocation'], {
      input: JSON.stringify(payload), env: hookEnv, encoding: 'utf8', timeout: 5000, windowsHide: true,
    }));
  const assertResident = result => {
    const text = result.injectSteps[0].systemMessage.systemMessage;
    assertRecoveryWithoutBilling(text);
    for (const part of [goal, keep, '【续跑指令】\n' + continuePrompt, '角色卡:', '进度看板:']) {
      assert.ok(text.includes(part), `Missing recovery text: ${part}`);
    }
    assert.doesNotMatch(text, /角色卡原话|第一段|第二段/);
  };
  const runtime = createMcpRuntime(core, { env, argv: [] });
  const arm = (id, clientSupportsMcpUi) => runtime.handleToolCall('compact_switch_compact',
    { keep, continuePrompt, goal, board, role: 'builder' },
    { params: { _meta: { 'antigravity.google/conversation_id': id } } }, { clientSupportsMcpUi });

  const desktop = 'desktop-summary';
  const desktopLog = makeTranscript(desktop);
  await arm(desktop, true);
  const summaryPayload = {
    conversation_id: desktop, transcript_path: desktopLog, lastUserInput: '',
    contextSummary: '<CONTEXT_SUMMARY>仅有摘要</CONTEXT_SUMMARY>',
  };
  assertResident(runHook(summaryPayload));
  const afterDesktop = loadSessionState(desktop, env);
  assert.equal(afterDesktop.pendingContinuePrompt, undefined);
  assert.ok(afterDesktop.lastInjectedSummarySig);
  const restoreSummary = () => runtime.handleToolCall('compact_switch_status', { restore: true },
    { params: { _meta: { 'antigravity.google/conversation_id': desktop } } }).then(res => res.content[0].text);
  const beforeTokens = await restoreSummary();
  assert.ok(beforeTokens.includes(goal) && beforeTokens.includes(keep));
  assertRecoveryWithoutBilling(beforeTokens);
  assert.equal(afterDesktop.lastRecoveryTokenUsage.before, 200000);
  assert.deepEqual(runHook(summaryPayload), {});
  fs.appendFileSync(desktopLog, JSON.stringify({ type: 'CHECKPOINT', step_index: 11, input_tokens: 200000 }) + '\n');
  assert.deepEqual(runHook({ transcript_path: desktopLog, lastUserInput: '' }), {});
  assert.equal(loadSessionState(desktop, env).compactionCount, 1);
  fs.appendFileSync(desktopLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 12, input_tokens: 17000 }) + '\n');
  assert.equal(await restoreSummary(), beforeTokens);
  assert.equal(inspectTranscript(desktop, desktopLog, env).latestContextTokens, 17000);
  const handover = core.buildHandoverPrompt({ conversationId: desktop, state: loadSessionState(desktop, env), env });
  assert.ok(handover.includes(goal) && handover.includes(keep));
  assertRecoveryWithoutBilling(handover);
  assert.doesNotMatch(handover, /已压缩|已原样注回/);

  const agy = 'agy-checkpoint';
  const agyLog = makeTranscript(agy);
  const managedEnv = { ...env, COMPACT_SWITCH_MANAGED_CLI: '1' };
  const cliRuntime = createMcpRuntime(core, { env: managedEnv, argv: [] });
  await cliRuntime.handleToolCall('compact_switch_compact', { keep, continuePrompt, goal, board, role: 'builder' },
    { params: { _meta: { 'antigravity.google/conversation_id': agy } } });
  fs.appendFileSync(agyLog, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 11,
    content: '<USER_REQUEST> /compact 只是聊天普通文本 </USER_REQUEST>' }) + '\n');
  assert.equal(inspectTranscript(agy, agyLog, env).hasExplicitCompactStep, false);
  runHook({ session_id: agy, transcript_path: agyLog, lastUserInput: '/compact before checkpoint' }, managedEnv);
  const before = loadSessionState(agy, managedEnv);
  assert.equal(before.peakContextTokens, 200000);
  assert.equal(before.pendingContinuePrompt, continuePrompt);
  assert.equal(before.lastInjectedCompactStep, undefined);
  fs.appendFileSync(agyLog, JSON.stringify({ type: 'CHECKPOINT', step_index: 12, input_tokens: 201000 }) + '\n');
  assertResident(runHook({ sessionId: agy, transcriptPath: agyLog }, managedEnv));
  const after = loadSessionState(agy, env);
  assert.equal(after.lastInjectedCompactStep, 12);
  assert.equal(after.pendingContinuePrompt, undefined);
  assert.equal(after.peakContextTokens, 0);

  const heading = 'desktop-heading';
  const headingLog = makeTranscript(heading, 0);
  await arm(heading, true);
  assertResident(runHook({ transcript_path: headingLog, prompt: '# Resuming from a compaction\nSome summary' }));
});

test('bare compaction omits empty fields and explicit clears never resurrect scraped prompts', async t => {
  const home = testDirectory(t, 'cs-bare-goal-');
  const id = 'bare-goal';
  const env = { ...fixtureEnv, USERPROFILE: home, HOME: home, ANTIGRAVITY_CONVERSATION_ID: id };
  const transcriptPath = resolveTranscriptCandidates(id, undefined, env)[0];
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const append = entry => fs.appendFileSync(transcriptPath, JSON.stringify(entry) + '\n');
  const original = '首条请求，不应自动抓取';
  append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: original });
  append({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 100000 });
  const runtime = createMcpRuntime(core, { env, argv: [] });
  const status = args => runtime.handleToolCall('compact_switch_status', args).then(res => res.content[0].text);
  assert.equal(await status({ restore: true }), '');
  append({ type: 'CHECKPOINT', step_index: 2 });
  assert.deepEqual(evaluateHookPayload({ conversationId: id, transcriptPath }, env), {});
  assert.equal(await status({ restore: true }), '');
  assert.equal(loadSessionState(id, env).goal, undefined);

  const keep = ' 逐字恢复 😀\r\n\t第二行  ';
  await status({ goal: '待清除的显式目标' });
  const arm = args => runtime.handleToolCall('compact_switch_compact', { keep, mode: 'arm', ...args });
  await arm({});
  assert.equal(loadSessionState(id, env).goal, '待清除的显式目标');
  await arm({ goal: '' });
  assert.equal(loadSessionState(id, env).goal, '');
  await status({ goal: '再次设置' });
  await status({});
  assert.equal(loadSessionState(id, env).goal, '再次设置');
  await status({ goal: '' });
  const cleared = await status({ restore: true });
  assert.doesNotMatch(cleared, /再次设置|不应自动抓取/);
  assert.equal(cleared, `${core.KEEP_MARK}\n${keep}`);

  const source = loadSessionState('legacy-source', env);
  Object.assign(source, { keep, docs: ['任务单: docs/task.md'] });
  saveSessionState('legacy-source', source, env);
  const legacyPrompt = '【压缩开关 · 主动换新接力会话】（接棒自原会话 `legacy-source`）\n\n' +
    `${core.GOAL_MARK}\n${original}\n\n${core.KEEP_MARK}\n${keep}`;
  const summary = evaluateHookPayload({
    conversationId: 'legacy-target', lastUserInput: legacyPrompt, contextSummary: '<CONTEXT_SUMMARY>接力摘要</CONTEXT_SUMMARY>',
  }, env).injectSteps[0].systemMessage.systemMessage;
  const inherited = loadSessionState('legacy-target', env);
  assert.equal(inherited.goal, undefined);
  assert.deepEqual(inherited.docs, ['任务单: docs/task.md']);
  assert.doesNotMatch(summary, /不应自动抓取/);
  assert.ok(summary.endsWith(keep));
  const appJob = core.issueAppCompactJob({ conversationId: 'native-source', state: source, env });
  assert.doesNotMatch(core.buildAppHandoverPrompt({ job: appJob }), /不应自动抓取/);
});

test('Codex MCP and CLI restore omit billing across rollout compaction while status retains metered input', async t => {
  const home = testDirectory(t, 'cs-codex-ledger-');
  const id = 'codex-ledger-thread';
  const codex = path.join(home, '.codex');
  const env = { ...fixtureEnv, USERPROFILE: home, HOME: home, CODEX_HOME: codex, CODEX_THREAD_ID: id };
  const file = path.join(codex, 'sessions', `rollout-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const append = entry => fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  const tokens = input_tokens => append({
    type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens, cached_input_tokens: 5000 } } },
  });
  const meta = { type: 'session_meta', payload: { id, cwd: home } };
  append(meta);
  append({ type: 'event_msg', payload: { type: 'user_message', message: 'PLAIN-INITIAL-REQUEST' } });
  tokens(373000);
  const runtime = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: home });
  const keep = '  Keep exact 🤝\r\n\tTrailing spaces  ';
  await runtime.handleToolCall('compact_switch_compact', { keep, mode: 'arm' });
  const restore = () => runtime.handleToolCall('compact_switch_status', { restore: true }).then(res => res.content[0].text);
  const cliRestore = () => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'compact-cli.mjs'), 'restore', '--host', 'codex'],
    { env, cwd: home, encoding: 'utf8', timeout: 5000, windowsHide: true });
  const assertRestored = async expectedCurrent => {
    const body = await restore();
    const recovery = `${core.KEEP_MARK}\n${keep}`;
    assert.equal(body, [watermark(expectedCurrent, 'codex'), recovery].filter(Boolean).join('\n\n'));
    assert.equal(cliRestore(), body + '\n');
    assertRecoveryWithoutBilling(body);
    const transcript = inspectCodexTranscript({ threadId: id, cwd: home, env });
    assert.equal(transcript.latestContextTokens, expectedCurrent);
    const plainQuery = await runtime.handleToolCall('compact_switch_status');
    assert.equal(plainQuery.content[0].text, body);
    assertRecoveryWithoutBilling(plainQuery.content[0].text);
    const query = await runtime.handleToolCall('compact_switch_status', { diagnose: true });
    if (expectedCurrent) assert.match(query.content[0].text, new RegExp(`${expectedCurrent.toLocaleString('en-US')} tokens`));
  };
  await assertRestored(373000);
  append({ type: 'event_msg', payload: { type: 'user_message', message: '/compact' } });
  await assertRestored(373000);
  append({ type: 'compacted', payload: { message: 'A summary of completed work' } });
  await assertRestored(0);
  tokens(19000);
  await assertRestored(19000);

  fs.writeFileSync(file, JSON.stringify(meta) + '\n');
  append({ type: 'event_msg', payload: { type: 'context_compacted' } });
  await assertRestored(0);
  tokens(19000);
  await assertRestored(19000);
});

test('Codex status and restore report current usage above 180k after keep is written', async t => {
  const home = testDirectory(t, 'cs-codex-high-water-');
  const id = 'codex-high-water';
  const codex = path.join(home, '.codex');
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: codex, CODEX_THREAD_ID: id };
  const file = path.join(codex, 'sessions', `rollout-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const append = (type, payload) => fs.appendFileSync(file, `${JSON.stringify({ type, payload })}\n`);
  const tokens = input_tokens => append('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens } } });
  append('session_meta', { id, cwd: home });
  const runtime = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: home });
  const status = args => runtime.handleToolCall('compact_switch_status', args);
  const warned = text => `${codexSoftNotice}\n\n${text}`;
  const keep = '  刚写下的原话\r\n下一步  ';
  const recovery = `${core.KEEP_MARK}\n${keep}`;
  tokens(180000);
  assertWireReply(await status(), '未保存');
  assertWireReply(await status({ keep: '' }), '已保存');
  tokens(180001);
  assertWireReply(await status(), warned('未保存'));
  assertWireReply(await status({ keep }), warned('已保存'));
  assertWireReply(await status(), warned(recovery));
  assertWireReply(await status({ restore: true }), warned(recovery));
  assert.equal((await status({ diagnose: true })).content[0].text.split('\n')[0], codexSoftNotice);
  append('event_msg', { type: 'user_message', message: '/compact' });
  assertWireReply(await status({ restore: true }), warned(recovery));
  append('compacted', { message: 'Completed summary' });
  assertWireReply(await status({ restore: true }), recovery);
  tokens(180000);
  assertWireReply(await status(), recovery);
});

test('Codex reads both window events, and restore claims each confirmed checkpoint once', async t => {
  const home = testDirectory(t, 'cs-codex-window-');
  const id = 'window';
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CODEX_THREAD_ID: id };
  const file = path.join(env.CODEX_HOME, 'sessions', `rollout-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = (type, payload) => fs.appendFileSync(file, `${JSON.stringify({ type, payload })}\n`);
  const event = (type, payload) => row('event_msg', { type, ...payload });
  const runtime = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: home });
  const status = async (args = {}) => (await runtime.handleToolCall('compact_switch_status', args)).content[0].text;
  row('session_meta', { id, cwd: home });
  const tokens = window => event('token_count', { info: { model_context_window: window,
    last_token_usage: { input_tokens: 260000, cached_input_tokens: 100000 } } });
  tokens();
  assert.match(await status(), /^上下文超线（26\.0万\/未知，余 未知）：当前步骤收口后立即/);
  event('task_started', { model_context_window: 512000 });
  assert.match(await status(), /26\.0万\/51\.2万，51%，余 25\.2万/);
  tokens(300000);
  tokens(0);
  assert.match(await status(), /26\.0万\/30万，87%，余 4\.0万/);
  assert.equal(await status({ constraints: ['  禁止迁移数据 🧪 ', '  禁止迁移数据 🧪 ', '第二条'] }), '已保存');
  await assert.rejects(status({ constraints: [' '], goal: '不能保存' }), /constraints/);
  await status({ keep: '后续原话' });
  assert.equal(core.loadSessionState(id, env, 'codex').goal, undefined);
  for (const count of [1, 2, 3, 4]) {
    event('context_compacted', {});
    row('compacted', { message: 'same summary' });
    const restored = await status({ restore: true });
    assert.match(restored, /【用户硬约束与禁做项】\n  禁止迁移数据 🧪 \n第二条\n\n【补充】/);
    assert.doesNotMatch(restored, /换窗提醒|另开新会话/);
    assert.doesNotMatch(await status({ restore: true }), /换窗提醒|另开新会话/);
  }
  assert.equal(core.loadSessionState(id, env, 'codex').confirmedCompactionCount, 4);
  assert.equal(await status({ constraints: [] }), '已保存');
  assert.doesNotMatch(await status({ restore: true }), /用户硬约束/);
  const config = path.join(home, '.agents', 'compact-switch', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ contextWindowTokens: { codex: 200000 }, hardContextTokens: { codex: 220000 } }));
  assert.equal(core.contextWatermark(170000, 'codex', 300000, env).hard, false);
  assert.equal(core.contextWatermark(170001, 'codex', 300000, env).hard, true);
  tokens(300000);
  assert.match(await status(), /26\.0万\/20万，130%，余 0\.0万/);
});

test('Codex MCP and CLI restore share a single frozen recovery for the dispatched checkpoint', async t => {
  const home = testDirectory(t, 'cs-codex-frozen-');
  const id = 'codex-frozen-thread';
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CODEX_THREAD_ID: id };
  const file = path.join(env.CODEX_HOME, 'sessions', `rollout-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const append = (type, payload) => fs.appendFileSync(file, `${JSON.stringify({ type, payload })}\n`);
  const event = (type, payload) => append('event_msg', { type, ...payload });
  const runtime = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: home });
  const mcp = async () => (await runtime.handleToolCall('compact_switch_status', { restore: true })).content[0].text;
  const cli = async () => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'compact-cli.mjs'), 'restore', '--host', 'codex'],
    { env, cwd: home, encoding: 'utf8', timeout: 5000, windowsHide: true });
  const state = () => loadSessionState(id, env, 'codex');
  const view = () => inspectCodexTranscript({ env, cwd: home, threadId: id });
  append('session_meta', { id, cwd: home });
  for (const [index, [first, second]] of [[mcp, cli], [cli, mcp], [mcp, cli], [cli, mcp]].entries()) {
    const turn_id = `turn-${index}`;
    event('task_started', { turn_id });
    event('user_message', { turn_id, message: 'source turn' });
    const before = Object.assign(state(), { goal: 'frozen goal', keep: 'frozen keep', constraints: ['frozen rule'] });
    const pending = armPendingCompactTicket({ host: 'codex', state: before, transcript: view(), env });
    saveSessionState(id, before, env, 'codex');
    event('task_complete', { turn_id });
    const consume = args => consumePendingCompactTicket({ ...args, host: 'codex', conversationId: id,
      ticket: pending.ticket, cwd: home, env });
    assert.equal(consume().status, 'ready');
    if (index !== 3) assert.equal(consume({ action: 'report', reportStatus: 'cli_codex_queued' }).status, 'recorded');
    await runtime.handleToolCall('compact_switch_status', { goal: 'new goal', keep: 'new keep', constraints: ['new rule'] });
    if (index === 2) event('user_message', { turn_id: 'different-turn', message: 'manual next work' });
    append('compacted', { id: `checkpoint-${index}` });
    const firstText = await first();
    if (index < 2) {
      assert.match(firstText, /frozen goal[\s\S]*frozen rule[\s\S]*frozen keep/);
      assert.doesNotMatch(firstText, /new goal|new keep|new rule/);
    } else {
      assert.match(firstText, /new goal[\s\S]*new rule[\s\S]*new keep/);
      assert.doesNotMatch(firstText, /frozen goal|frozen keep|frozen rule/);
    }
    assert.match(await second(), /new goal[\s\S]*new rule[\s\S]*new keep/);
  }
});

test('native CLI PreInvocation launches one worker and waits for its own final response', async t => {
  const home = testDirectory(t, 'cs-native-cli-');
  const id = 'native-cli';
  const daemonBin = path.join(home, 'cli.mjs');
  const calls = path.join(home, 'calls.jsonl');
  fs.writeFileSync(daemonBin, `import fs from 'node:fs'; fs.appendFileSync(process.env.CS_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');`);
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home, COMPACT_SWITCH_AGY_EXE: daemonBin,
    CS_CALLS: calls, COMPACT_SWITCH_CLI_POLL_MS: '20', COMPACT_SWITCH_CLI_MAX_POLLS: '600' };
  const trace = path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(trace), { recursive: true });
  const append = row => fs.appendFileSync(trace, `${JSON.stringify({ conversation_id: id, ...row })}\n`);
  const earlierTime = Date.now() - 3000;
  append({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
    content: 'earlier work', turn_id: 'earlier', created_at: earlierTime });
  append({ step_index: 1, type: 'TOOL_RESULT', source: 'SYSTEM', status: 'FAILED',
    turn_id: 'earlier', created_at: earlierTime + 10 });
  append({ step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
    content: 'seed', turn_id: 'turn-a', created_at: earlierTime + 50 });
  append({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', turn_id: 'turn-a',
    input_tokens: 256000, tool_calls: [{}] });
  const payload = { conversation_id: id, transcript_path: trace, cwd: home };
  const hook = body => new Promise((resolve, reject) => {
    const proc = execFile(process.execPath, [path.join(ROOT, 'hooks', 'hook-runner.mjs'), '--event', 'PreInvocation'],
      { env, cwd: home, timeout: 5000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
    proc.stdin.end(JSON.stringify(body));
  });
  const mismatch = await hook({ ...payload, sessionId: 'another' });
  assert.deepEqual(mismatch, {});
  assert.equal(fs.existsSync(core.sessionFilePath(id, env)), false);
  assert.equal(loadSessionState(id, env).pendingCompact, undefined);
  const outcomes = await Promise.all([hook(payload), hook(payload)]);
  const accepted = outcomes.flatMap(result => result.injectSteps ?? []);
  assert.deepEqual(accepted, [{ systemMessage: {
    systemMessage: '上下文超线（25.6万/51.2万，50%，余 25.6万）：本轮结束自动压缩，要留的现在写 keep，禁让用户执行 /compact。',
  } }]);
  const initial = loadSessionState(id, env).pendingCompact;
  assert.equal(initial.snapshot.keep, '');
  const runtime = createMcpRuntime(core, { env: { ...env, ANTIGRAVITY_CONVERSATION_ID: id }, cwd: home });
  append({ step_index: 4, type: 'TOOL_RESULT', source: 'SYSTEM', status: 'FAILED', turn_id: 'turn-a' });
  const reused = await runtime.handleToolCall('compact_switch_compact', {
    goal: 'original goal', keep: 'updated by compact', constraints: ['hold this'],
  });
  assert.equal(reused.structuredContent.ticket, initial.ticket);
  assert.equal(loadSessionState(id, env).pendingCompact.snapshot.keep, 'updated by compact');
  await runtime.handleToolCall('compact_switch_status', { keep: 'updated before send' });
  assert.equal(loadSessionState(id, env).pendingCompact.ticket, initial.ticket);
  const updated = loadSessionState(id, env).pendingCompact.snapshot;
  assert.equal(updated.keep, 'updated before send');
  assert.equal(updated.goal, 'original goal');
  assert.deepEqual(updated.constraints, ['hold this']);
  assert.equal(fs.existsSync(calls), false);
  append({ step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', turn_id: 'earlier' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fs.existsSync(calls), false);
  assert.equal(loadSessionState(id, env).pendingCompact.consumedAt, null);
  append({ step_index: 6, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: earlierTime + 20 });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fs.existsSync(calls), false);
  assert.equal(loadSessionState(id, env).pendingCompact.consumedAt, null);
  append({ step_index: 7, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: Date.now() });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fs.existsSync(calls), false);
  append({ step_index: 8, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', turn_id: 'turn-a' });
  const deadline = Date.now() + 10000;
  while (loadSessionState(id, env).pendingCompact?.reportStatus !== 'cli_agy_sent' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const finished = loadSessionState(id, env).pendingCompact;
  if (finished.reportStatus !== 'cli_agy_sent') {
    consumePendingCompactTicket({ conversationId: id, env, ticket: initial.ticket, action: 'report',
      force: true, reportStatus: 'fixture_cancelled' });
  }
  assert.equal(finished.reportStatus, 'cli_agy_sent', `Worker state ${finished.workerState}, terminal ${finished.idleTrigger ?? 'pending'}`);
  const [call, ...duplicates] = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(call.slice(0, 3), ['--conversation', id, '-p']);
  assert.equal(duplicates.length, 0);
  await runtime.handleToolCall('compact_switch_status', { goal: 'next goal', keep: 'next keep', constraints: ['next rule'] });
  append({ step_index: 9, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE' });
  const restored = (await hook(payload)).injectSteps[0].systemMessage.systemMessage;
  for (const value of ['original goal', 'updated before send', 'hold this']) assert.ok(restored.includes(value));
  assert.doesNotMatch(restored, /next goal|next keep|next rule/);
  assert.deepEqual(await hook(payload), {});
  const resident = (await runtime.handleToolCall('compact_switch_status', { restore: true })).content[0].text;
  for (const value of ['next goal', 'next keep', 'next rule']) assert.ok(resident.includes(value));
});

test('CLI dispatched recovery uses frozen content for the first summary and only reminds at checkpoint', async t => {
  const home = testDirectory(t, 'cs-cli-provisional-');
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home };
  for (const via of ['payload', 'transcript', 'independent manual checkpoint', 'late checkpoint ordinal',
    'checkpoint followed by SYSTEM summary']) await t.test(via, async () => {
    const id = `summary-${via.toLowerCase().replaceAll(' ', '-')}`;
    const trace = path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(trace), { recursive: true });
    let index = 0;
    const append = row => fs.appendFileSync(trace, `${JSON.stringify({ step_index: index++, status: 'DONE', ...row })}\n`);
    const checkpoint = fields => append({ type: 'CHECKPOINT', source: 'SYSTEM', ...fields });
    const payload = { conversation_id: id, transcript_path: trace, cwd: home, hookEventName: 'PreInvocation' };
    const hook = extra => evaluateHookPayload({ ...payload, ...extra }, env).injectSteps?.[0]?.systemMessage.systemMessage;
    const runtime = createMcpRuntime(core, { env: { ...env, ANTIGRAVITY_CONVERSATION_ID: id }, cwd: home });
    const status = args => runtime.handleToolCall('compact_switch_status', args);
    checkpoint();
    checkpoint();
    append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'work', turn_id: 'work' });
    append({ type: 'PLANNER_RESPONSE', source: 'MODEL', turn_id: 'work', tool_calls: [{}] });
    await status({ goal: 'BEFORE goal', keep: 'BEFORE keep', constraints: ['BEFORE rule'] });
    const state = loadSessionState(id, env);
    const { transcript } = core.resolveNativeHookTranscript(payload, id, env);
    const pend = armPendingCompactTicket({ state, transcript, env, automatic: true, automaticTurn: 'work' });
    saveSessionState(id, state, env);
    append({ type: 'PLANNER_RESPONSE', source: 'MODEL', turn_id: 'work' });
    assert.equal(consumePendingCompactTicket({ conversationId: id, ticket: pend.ticket, transcriptPath: trace, env }).status, 'ready');
    consumePendingCompactTicket({ conversationId: id, ticket: pend.ticket, action: 'report', reportStatus: 'cli_agy_sent', env });
    await status({ goal: 'NEXT goal', keep: 'NEXT keep', constraints: ['NEXT rule'] });
    const summary = '<CONTEXT_SUMMARY>original summary</CONTEXT_SUMMARY>';
    assert.equal(hook({ lastUserInput: `<USER_REQUEST>${summary}</USER_REQUEST>` }), undefined);
    assert.equal(hook({ contextSummary: `Quote: ${summary}` }), undefined);
    const appendSummary = () => append({ type: 'USER_INPUT', source: 'SYSTEM', content: summary });
    if (via === 'independent manual checkpoint') {
      append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'independent work', turn_id: 'independent' });
      append({ type: 'PLANNER_RESPONSE', source: 'MODEL', turn_id: 'independent' });
      append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/compact', turn_id: 'manual' });
      checkpoint({ turn_id: 'manual' });
      const output = hook();
      assert.match(output, /NEXT goal[\s\S]*NEXT rule[\s\S]*NEXT keep/);
      assert.doesNotMatch(output, /BEFORE|换窗提醒|另开新会话/);
    } else {
      if (via === 'transcript') appendSummary();
      const output = hook(via === 'transcript' ? {} : { contextSummary: summary });
      assert.match(output, /BEFORE goal[\s\S]*BEFORE rule[\s\S]*BEFORE keep/);
      assert.doesNotMatch(output, /NEXT|换窗提醒|另开新会话/);
      assert.equal(hook({ contextSummary: '<CONTEXT_SUMMARY>duplicate signal</CONTEXT_SUMMARY>' }), undefined);
      if (via === 'late checkpoint ordinal') {
        const missedIndex = index++;
        append({ type: 'PLANNER_RESPONSE', source: 'MODEL', turn_id: 'work' });
        assert.equal(hook(), undefined);
        checkpoint({ step_index: missedIndex });
        const invoke = () => new Promise((resolve, reject) => {
          const child = execFile(process.execPath, [path.join(ROOT, 'hooks', 'hook-runner.mjs'), '--event', 'PreInvocation'],
            { env, cwd: home, timeout: 5000, windowsHide: true }, (error, stdout) => {
              if (error) reject(error);
              else resolve(JSON.parse(stdout).injectSteps?.[0]?.systemMessage.systemMessage);
            });
          child.stdin.end(JSON.stringify(payload));
        });
        const recovery = (await Promise.all([invoke(), invoke()])).filter(Boolean);
        assert.equal(recovery.length, 0);
      } else {
        checkpoint();
        if (via === 'checkpoint followed by SYSTEM summary') appendSummary();
        assert.equal(hook(), undefined);
      }
    }
    assert.equal(hook(), undefined);
    const later = (await status({ restore: true })).content[0].text;
    assert.match(later, /NEXT goal[\s\S]*NEXT rule[\s\S]*NEXT keep/);
    assert.equal(loadSessionState(id, env).confirmedCompactionCount, 3);
  });
});

test('native transcript_full hint requires a bound logs directory and an absent or regular leaf', t => {
  const home = testDirectory(t, 'cs-full-');
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home };
  const id = 'full-hint';
  const logs = path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
  const canonical = path.join(logs, 'transcript.jsonl');
  const full = path.join(logs, 'transcript_full.jsonl');
  const row = JSON.stringify({ conversation_id: id, step_index: 0, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE' }) + '\n';
  const resolve = () => core.resolveNativeHookTranscript({ conversation_id: id, transcript_path: full }, id, env);
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(canonical, row);

  assert.throws(() => fs.lstatSync(full), { code: 'ENOENT' });
  assert.equal(resolve()?.transcript.path, canonical);
  fs.writeFileSync(full, 'Only the canonical transcript is parsed.\n');
  assert.ok(fs.lstatSync(full).isFile());
  assert.equal(resolve()?.transcript.path, canonical);
  fs.unlinkSync(full);

  fs.mkdirSync(full);
  assert.equal(resolve(), undefined);
  fs.rmdirSync(full);
  const outside = path.join(home, 'outside-logs');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, full, linkType);
  assert.equal(fs.realpathSync(full), fs.realpathSync(outside));
  assert.equal(resolve(), undefined);
  fs.rmdirSync(outside);
  assert.ok(fs.lstatSync(full).isSymbolicLink());
  assert.throws(() => fs.realpathSync(full), { code: 'ENOENT' });
  assert.equal(resolve(), undefined);
  fs.rmSync(full);

  fs.writeFileSync(canonical, row + '{');
  assert.equal(resolve(), undefined);
  fs.writeFileSync(canonical, row);
  fs.renameSync(logs, outside);
  fs.symlinkSync(outside, logs, linkType);
  assert.throws(() => fs.lstatSync(full), { code: 'ENOENT' });
  assert.equal(resolve(), undefined);
});

test('low hard water never admits work during a running checkpoint or from another turn’s readings', t => {
  const home = testDirectory(t, 'cs-low-hard-');
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home };
  const config = path.join(home, '.agents', 'compact-switch', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ contextWindowTokens: { antigravity: 200000 } }));
  for (const endpoint of ['antigravity', 'antigravity-cli']) {
    for (const state of ['running-checkpoint', 'running-after-late-response', 'starting-checkpoint',
      'queued-checkpoint', 'previous-turn', 'unknown-turn']) {
      const id = `${endpoint}-${state}`;
      const trace = path.join(home, '.gemini', endpoint, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(trace), { recursive: true });
      const input = { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'current', turn_id: 'now' };
      const meter = { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', input_tokens: 175000,
        turn_id: state === 'previous-turn' || state === 'unknown-turn' ? 'old' : 'now' };
      const checkpoint = { type: 'CHECKPOINT', source: 'SYSTEM',
        status: state === 'starting-checkpoint' ? 'STARTED' : state === 'queued-checkpoint' ? 'QUEUED' : 'RUNNING' };
      const late = { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', turn_id: 'old' };
      const rows = {
        'running-checkpoint': [input, meter, checkpoint],
        'running-after-late-response': [input, meter, checkpoint, late],
        'starting-checkpoint': [input, meter, checkpoint],
        'queued-checkpoint': [input, meter, checkpoint],
        'previous-turn': [meter, input],
        'unknown-turn': [input, meter],
      }[state];
      fs.writeFileSync(trace, rows.map((row, step_index) => JSON.stringify({ ...row, step_index })).join('\n') + '\n');
      const result = execFileSync(process.execPath, [path.join(ROOT, 'hooks', 'hook-runner.mjs'), '--event', 'PreInvocation'],
        { input: JSON.stringify({ conversation_id: id, transcript_path: trace, cwd: home }), env, windowsHide: true,
          timeout: 6000, encoding: 'utf8' });
      assert.doesNotMatch(result, /本轮结束自动压缩/);
      const saved = loadSessionState(id, env);
      assert.equal(saved.pendingCompact, undefined);
      assert.equal(saved.lastAutomaticCompactTurn, undefined);
    }
  }
});

test('Codex CLI status and save expose high water in JSON and restore prints it first', t => {
  const home = testDirectory(t, 'cs-cli-high-water-');
  const id = 'cli-high-water';
  const codex = path.join(home, '.codex');
  const env = { ...fixtureEnv, USERPROFILE: home, HOME: home, CODEX_HOME: codex, CODEX_THREAD_ID: id };
  const file = path.join(codex, 'sessions', `rollout-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const append = (type, payload) => fs.appendFileSync(file, `${JSON.stringify({ type, payload })}\n`);
  const tokens = input_tokens => append('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens } } });
  const cli = (cmd, ...args) => execFileSync(process.execPath,
    [path.join(ROOT, 'bin', 'compact-cli.mjs'), cmd, '--host', 'codex', ...args],
    { env, cwd: home, encoding: 'utf8', timeout: 5000, windowsHide: true });
  append('session_meta', { id, cwd: home });
  tokens(180000);
  assert.equal(JSON.parse(cli('status')).highWatermarkWarning, undefined);
  tokens(180001);
  const empty = JSON.parse(cli('status'));
  assert.equal(empty.contextTokens, 180001);
  assert.equal(empty.highWatermarkWarning, codexSoftNotice);
  assert.equal(cli('restore'), `${codexSoftNotice}\n`);
  const saved = JSON.parse(cli('save', '--keep', 'NEW-KEEP'));
  assert.equal(saved.hasKeep, true);
  assert.equal(saved.highWatermarkWarning, codexSoftNotice);
  append('event_msg', { type: 'user_message', message: '/compact' });
  assert.equal(JSON.parse(cli('status')).highWatermarkWarning, codexSoftNotice);
  const recovery = `${core.KEEP_MARK}\nNEW-KEEP\n`;
  assert.equal(cli('restore'), `${codexSoftNotice}\n\n${recovery}`);
  append('compacted', { message: 'Completed summary' });
  const compacted = JSON.parse(cli('status'));
  assert.equal(compacted.contextTokens, 0);
  assert.equal(compacted.peakContextTokens, 180001);
  assert.equal(compacted.highWatermarkWarning, undefined);
  assert.equal(cli('restore'), recovery);
});

test('CLI status, save and argument errors omit generated paths and session IDs', t => {
  const home = testDirectory(t, 'cs-cli-visible-');
  const id = 'private-session-marker';
  const board = path.join(home, 'generated-board.md');
  fs.writeFileSync(board, '# Archived board');
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home, ANTIGRAVITY_CONVERSATION_ID: id };
  const cli = (...args) => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'compact-cli.mjs'), ...args],
    { env, cwd: home, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const original = path.join(home, 'verbatim-user-text.txt');
  const saved = JSON.parse(cli('save', '--role', '示例角色', '--doc', `参考单: ${original}`, '--board', board, '--goal', original, '--keep', original));
  assert.equal(saved.role, '示例角色');
  assert.deepEqual(saved.docs, [`参考单: ${original}`]);
  const replaced = JSON.parse(cli('save', '--clear-docs', '--doc', '当前任务: next.md'));
  assert.deepEqual(replaced.docs, ['当前任务: next.md']);
  assert.equal(replaced.goal, original);
  const session = core.sessionFilePath(id, env);
  const before = fs.readFileSync(session);
  for (const tail of [[], ['--goal', 'bad'], ['--doc', 'bad.md'], ['--clear-docs']]) {
    assert.throws(() => cli('save', '--keep', 'bad', '--clear-docs', '--doc', ...tail),
      error => error.status === 1 && error.stderr.includes('--doc') && !error.stderr.includes(home));
    assert.deepEqual(fs.readFileSync(session), before);
  }
  for (const args of [['save', '--keep', '--clear-docs', '--doc', 'bad.md'],
    ['save', '--clear-docs', '--docs', 'bad.md'], ['save', '--clear-docs', '--keep'],
    ['save', '--goal', '--doc', 'bad.md'], ['svae', '--keep', 'bad', '--clear-docs']]) {
    assert.throws(() => cli(...args), error => error.status === 1 && !error.stderr.includes(home));
    assert.deepEqual(fs.readFileSync(session), before);
  }
  assert.match(cli('save', '--keep=--原话', '--restore'), /--原话/);
  assert.equal(saved.goal, original);
  assert.equal(saved.hasBoard, true);
  assert.equal(saved.conversationId, undefined);
  assert.equal(saved.board, undefined);
  const status = cli('status');
  assert.ok(!status.includes(id) && !status.includes('generated-board.md'));
  const restored = cli('restore');
  assert.ok(restored.includes(original) && restored.includes('进度看板:') && !restored.includes('# Archived board'));
  for (const args of [['save', '--constraint'], ['save', '--role', 'a\\b'], ['status', '--id', home], [home]]) {
    assert.throws(() => cli(...args), error => error.status === 1 && error.stderr &&
      !error.stderr.includes(home) && !/Error:|\n\s+at /.test(error.stderr));
  }
});

function testCliEnv(home) {
  return {
    SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, CODEX_HOME: home,
    APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
    COMPACT_SWITCH_CODEX_DIR: path.join(home, 'codex-state'),
    COMPACT_SWITCH_AGY_DIR: path.join(home, 'agy-state'),
    COMPACT_SWITCH_DISABLE_CLI_DAEMON: '1', COMPACT_SWITCH_DISABLE_HANDOVER_DAEMON: '1',
  };
}

function runCompactCli(home, env, ...args) {
  return execFileSync(process.execPath, [path.join(ROOT, 'bin', 'compact-cli.mjs'), ...args], {
    env, cwd: home, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('CLI rejects blank explicit IDs and keeps omitted and managed session resolution', t => {
  const home = testDirectory(t, 'cs-cli-id-');
  const env = testCliEnv(home);
  const dir = path.join(home, 'sessions');
  const turn = path.join(home, 'turn');
  fs.mkdirSync(dir);
  fs.mkdirSync(turn);
  for (const [id, model, mtime] of [['own', 'own-model', 100], ['other', 'other-model', 200]]) {
    const file = path.join(dir, `rollout-2026-12-11T01-02-03-${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: home, model } }));
    fs.utimesSync(file, mtime, mtime);
    saveSessionState(id, { docs: [`${id}.md`], keep: id }, env, 'codex');
  }
  fs.writeFileSync(path.join(turn, 'state.json'), JSON.stringify({ threadId: 'own', workspace: home }));
  const byEnv = { ...env, CODEX_THREAD_ID: 'own' };
  const managed = { ...env, CODEX_THREAD_ID: 'other', FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_TURN_DIR: turn };
  const status = (targetEnv, ...args) => JSON.parse(runCompactCli(home, targetEnv, 'status', '--host', 'codex', ...args));
  assert.equal(status(env).model, 'other-model');
  assert.equal(status(byEnv).model, 'own-model');
  assert.equal(status(managed).model, 'own-model');

  const files = ['own', 'other'].map(id => core.sessionFilePath(id, env, 'codex'));
  const readStates = () => files.map(file => fs.readFileSync(file));
  const before = readStates();
  for (const targetEnv of [env, byEnv, managed]) {
    for (const id of ['', ' \t ']) {
      assert.throws(() => runCompactCli(home, targetEnv, 'save', '--host', 'codex', '--id', id, '--clear-docs', '--keep', 'wrong'),
        error => error.status === 1 && /^Invalid session ID\./.test(error.stderr) && !error.stdout);
      assert.deepEqual(readStates(), before);
    }
  }

  runCompactCli(home, managed, 'save', '--host', 'codex', '--id', 'other', '--keep', 'still own');
  assert.equal(loadSessionState('own', managed, 'codex').keep, 'still own');
  assert.equal(fs.existsSync(core.sessionFilePath('other', managed, 'codex')), false);
  assert.deepEqual(readStates(), before);
});

test('CLI handover validates cleanup before state updates or managed migration', t => {
  const home = testDirectory(t, 'cs-cli-cleanup-');
  const env = testCliEnv(home);
  const id = 'handover-source';
  saveSessionState(id, { docs: ['original.md'], keep: 'original' }, env);
  const file = core.sessionFilePath(id, env);
  const before = fs.readFileSync(file);
  for (const cmd of ['handover', 'finish-handover', 'reconcile-handover']) {
    for (const [flag, value, field] of [
      ['--cleanup-old', home, 'cleanupOld'], ['--max-archived', '-1', 'maxArchived'], ['--keep-archived', '1.5', 'maxArchived'],
    ]) {
      assert.throws(() => runCompactCli(home, env, cmd, '--host', 'antigravity', '--id', id,
        flag, value, '--clear-docs', '--keep', 'wrong'),
      error => error.status === 1 && !error.stdout && error.stderr.startsWith(`${field} 须为`) &&
        error.stderr.trim().split(/\r?\n/).length === 1 && !error.stderr.includes(home));
      assert.deepEqual(fs.readFileSync(file), before);
    }
  }

  const managed = { ...env, FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_TURN_DIR: home, FUTUREAIDE_RUN_ID: 'run' };
  const key = core.futureAideSessionKey(managed);
  saveSessionState(key, { keep: 'waiting to migrate' }, managed);
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ conversationId: 'native', workspace: home }));
  assert.equal(resolveFutureAideTurnSession(managed, 'antigravity').sessionId, 'native');
  assert.throws(() => runCompactCli(home, managed, 'handover', '--host', 'antigravity', '--max-archived', 'invalid'),
    error => error.status === 1 && error.stderr.startsWith('maxArchived 须为'));
  assert.equal(fs.existsSync(core.sessionFilePath('native', managed)), false);

  const kept = JSON.parse(runCompactCli(home, env, 'finish-handover', '--host', 'antigravity', '--id', id,
    '--keep-current', '--keep-archived', '0'));
  assert.equal(kept.ok, true);
  assert.equal(kept.cleanupOld, 'keep');
});

test('App receipt queues without UI metadata and coalesced compact can clear an explicit goal', async t => {
  const home = testDirectory(t, 'cs-app-native-reply-');
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home };
  const config = path.join(home, '.gemini', 'config');
  const plugin = path.join(config, 'plugins', 'compact-switch');
  const runtimeRoot = path.join(home, '.agents', 'compact-switch', 'plugin');
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const manifest = buildAppCompactManifest({ pluginRoot: runtimeRoot, revision: `${Date.now()}-fixture` });
  write(core.appCompactManifestPath(plugin), JSON.stringify(manifest));
  write(manifest.args[0], '');
  write(path.join(plugin, 'plugin.json'), JSON.stringify({ name: 'compact-switch', version: PLUGIN_VERSION }));
  write(path.join(runtimeRoot, 'repo-meta.json'), JSON.stringify({ version: PLUGIN_VERSION }));
  write(path.join(config, 'config.json'), JSON.stringify({
    sidecars: { 'compact-switch/app-auto-compact': { enabled: true } },
  }));
  for (const file of ['core.mjs', 'mcp-runtime.mjs', 'app-handover.mjs']) {
    write(path.join(runtimeRoot, 'src', file), fs.readFileSync(path.join(ROOT, 'src', file)));
  }
  const installed = await import(pathToFileURL(path.join(runtimeRoot, 'src', 'mcp-runtime.mjs')).href);
  const digest = installed.appRuntimeDigest(runtimeRoot);
  manifest.env.COMPACT_SWITCH_SIDECAR_REV = `${PLUGIN_VERSION}-${digest}`;
  write(core.appCompactManifestPath(plugin), JSON.stringify(manifest));
  const owner = core.createAppCompactOwner();
  write(path.join(core.appCompactDirectory(env), 'host.json'), JSON.stringify({
    version: 1, support: 'observed', basis: 'host_handshake', observedAt: new Date().toISOString(),
    ...owner, pluginVersion: PLUGIN_VERSION, runtimeDigest: digest,
  }));
  const runtime = installed.createMcpRuntime(core, { env, argv: [], appTiming: { warmMs: 500, coldMs: 1500, readMs: 5 } });
  const conversationId = 'native-no-card';
  const params = { _meta: { 'antigravity.google/conversation_id': conversationId } };
  const compact = args => runtime.handleToolCall('compact_switch_compact', args, { params }, { clientSupportsMcpUi: true });
  const keep = 'keep the original ticket';
  const first = compact({ keep, goal: 'clear this goal' });
  const job = core.readAppCompactJob({ conversationId, env });
  const key = { conversationId, env, ticket: job.ticket, owner };
  assert.equal(core.claimAppCompactJob(key).status, 'ok');
  assert.equal(core.updateAppCompactJob({ ...key, update: () => ({
    acceptedAtMs: Date.now(), acceptedInstanceId: owner.instanceId,
  }) }).status, 'ok');
  for (const response of [await first, await compact({ keep: 'coalesced request', goal: '' })]) {
    assert.deepEqual(response.content, [{ type: 'text', text: queuedReply }]);
    assert.equal(response.structuredContent.appStatus, 'queued');
    assert.equal(response._meta?.ui, undefined);
  }
  const state = loadSessionState(conversationId, env);
  assert.equal(state.goal, '');
  assert.equal(state.keep, 'coalesced request');
  const updated = core.readAppCompactJob({ conversationId, env });
  assert.equal(updated.ticket, job.ticket);
  assert.equal(updated.state.keep, 'coalesced request');
});

test('PreInvocation reads top-level USER_INPUT summaries and ignores quoted summaries and RUNNING checkpoints', t => {
  const dir = testDirectory(t, 'cs-summary-envelope-');
  const env = { USERPROFILE: dir, COMPACT_SWITCH_AGY_DIR: dir };
  const id = 'summary-envelope';
  const transcript_path = path.join(dir, 'transcript.jsonl');
  const append = row => fs.appendFileSync(transcript_path, JSON.stringify(row) + '\n');
  const hook = args => evaluateHookPayload({ conversation_id: id, transcript_path, lastUserInput: '', ...args }, env);
  const state = loadSessionState(id, env);
  state.peakContextTokens = 320000;
  state.keep = 'saved progress';
  state.pendingContinuePrompt = 'resume after completion';
  saveSessionState(id, state, env);
  append({ step_index: 10, type: 'PLANNER_RESPONSE', input_tokens: 320000 });
  const quoted = '<USER_REQUEST>请检查示例\n<CONTEXT_SUMMARY>quoted</CONTEXT_SUMMARY>\n# Resuming from a compaction\n</USER_REQUEST>';
  append({ step_index: 11, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: quoted });
  assert.equal(inspectTranscript(id, transcript_path, env).hasExplicitCompactStep, false);
  assert.equal(hook({ prompt: quoted }).injectSteps[0].systemMessage.systemMessage, watermark(320000));

  append({ step_index: 12, type: 'CHECKPOINT', status: 'RUNNING', input_tokens: 360000 });
  assert.deepEqual(hook({ summary: '<CONTEXT_SUMMARY>still generating</CONTEXT_SUMMARY>' }), {});
  assert.equal(inspectTranscript(id, transcript_path, env).latestContextTokens, 320000);
  assert.equal(loadSessionState(id, env).pendingContinuePrompt, 'resume after completion');
  assert.equal(loadSessionState(id, env).peakContextTokens, 320000);
  assert.equal(loadSessionState(id, env).lastInjectedCompactStep, undefined);
  append({ step_index: 12, type: 'CHECKPOINT', status: 'DONE', input_tokens: 360000 });
  assert.match(hook().injectSteps[0].systemMessage.systemMessage, /resume after completion/);

  append({ step_index: 13, type: 'PLANNER_RESPONSE', input_tokens: 50000 });
  append({ step_index: 14, type: 'USER_INPUT', source: 'USER_EXPLICIT',
    content: '<CONTEXT_SUMMARY>top-level desktop recovery</CONTEXT_SUMMARY>' });
  assert.ok(hook().injectSteps);
  assert.equal(loadSessionState(id, env).compactionCount, 2);
});

test('either summary order restores once and a new normal model step separates independent compactions', t => {
  const dir = testDirectory(t, 'cs-summary-order-');
  const env = { USERPROFILE: dir, COMPACT_SWITCH_AGY_DIR: dir };
  for (const [id, checkpointFirst] of [['checkpoint-first', true], ['summary-first', false]]) {
    const transcriptPath = path.join(dir, id + '.jsonl');
    const append = row => fs.appendFileSync(transcriptPath, JSON.stringify(row) + '\n');
    const hook = summary => evaluateHookPayload({ conversationId: id, transcriptPath, summary }, env);
    append({ step_index: 10, type: 'PLANNER_RESPONSE', input_tokens: 180000 });
    const state = loadSessionState(id, env);
    state.keep = 'restored exactly once';
    state.pendingContinuePrompt = 'first instruction';
    saveSessionState(id, state, env);
    const summary = '<CONTEXT_SUMMARY>first summary</CONTEXT_SUMMARY>';
    if (checkpointFirst) {
      append({ step_index: 11, type: 'CHECKPOINT' });
      assert.match(hook().injectSteps[0].systemMessage.systemMessage, /first instruction/);
      assert.deepEqual(hook(summary), {});
      append({ step_index: 12, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: summary });
      assert.deepEqual(hook(), {});
    } else {
      assert.match(hook(summary).injectSteps[0].systemMessage.systemMessage, /first instruction/);
      append({ step_index: 11, type: 'CHECKPOINT' });
      assert.deepEqual(hook(), {});
    }
    assert.equal(loadSessionState(id, env).compactionCount, 1);

    append({ step_index: 20, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 65000 });
    assert.deepEqual(hook(), {});
    assert.equal(loadSessionState(id, env).peakContextTokens, 65000);
    assert.ok(hook('<CONTEXT_SUMMARY>second summary, no checkpoint</CONTEXT_SUMMARY>').injectSteps);
    append({ step_index: 30, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 50000 });
    assert.deepEqual(hook(), {});
    assert.equal(loadSessionState(id, env).peakContextTokens, 50000);
    append({ step_index: 31, type: 'CHECKPOINT' });
    assert.ok(hook().injectSteps);
    assert.equal(loadSessionState(id, env).compactionCount, 3);
  }
});

test('board defaults to 1500 characters and PreInvocation warns on crossing 180k and each further 60k', async t => {
  const dir = testDirectory(t, 'cs-stale-');
  const id = 'stale-keep';
  const env = { HOME: dir, USERPROFILE: dir, COMPACT_SWITCH_AGY_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: id };
  const transcriptPath = core.resolveTranscriptCandidates(id, undefined, env)[0];
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const write = (step_index, input_tokens) => fs.appendFileSync(transcriptPath,
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index, input_tokens }) + '\n');
  const board = path.join(dir, 'BOARD.md');
  const content = '字'.repeat(1501);
  fs.writeFileSync(board, content);
  assert.equal(BOARD_LIMIT, 1500);
  assert.equal(boardTop(content).chars, 1500);
  assert.doesNotMatch(boardTop(content).text, new RegExp(content));
  const payload = buildResidentPayload({ board }, env);
  assert.equal(payload.parts[0].label, '文档与地图');
  assert.ok(payload.text.includes(`进度看板: ${board.replaceAll('\\', '/')}`));
  assert.ok(!payload.text.includes('字'.repeat(20)));

  const runtime = createMcpRuntime(core, { env, argv: [] });
  const status = async () => (await runtime.handleToolCall('compact_switch_status', { diagnose: true })).content[0].text;
  const now = Date.now();
  const hook = lastUserInput => evaluateHookPayload({
    conversationId: id, hookEventName: 'PreInvocation', lastUserInput,
  }, env, now);
  const warning = tokens => ({ injectSteps: [{ systemMessage: { systemMessage: watermark(tokens) } }] });
  write(1, 179999);
  assert.equal(hook().injectSteps[0].systemMessage.systemMessage, core.INIT_HINT);
  assert.ok(!(await status()).includes(highContextNotice));
  write(2, 180000);
  assert.deepEqual(hook(), {});
  assert.ok(!(await status()).includes(highContextNotice));

  await runtime.handleToolCall('compact_switch_compact', { keep: 'saved', mode: 'inject_now' });
  const state = loadSessionState(id, env);
  state.keepUpdatedAt = new Date(now - 3600000).toISOString();
  saveSessionState(id, state, env);
  const recovery = core.KEEP_MARK + '\nsaved';
  write(3, 180001);
  assert.deepEqual(hook().injectSteps, [{
    systemMessage: { systemMessage: [highContextNotice, recovery].join('\n\n') },
  }]);
  assert.equal(loadSessionState(id, env).highWaterWarnedTokens, 180001);
  assert.deepEqual(hook(), {});
  await runtime.handleToolCall('compact_switch_compact', { keep: 'saved', mode: 'inject_now' });
  assert.equal(hook().injectSteps[0].systemMessage.systemMessage, recovery);
  write(4, 240000);
  assert.deepEqual(hook(), {});
  assert.equal((await status()).split('\n')[0], watermark(240000));
  const query = args => runtime.handleToolCall('compact_switch_status', args);
  assertWireReply(await query(), [watermark(240000), recovery].join('\n\n'));
  assertWireReply(await query({ restore: true }), [watermark(240000), recovery].join('\n\n'));

  write(5, 240001);
  assert.deepEqual(hook(), warning(240001));
  assert.equal(loadSessionState(id, env).highWaterWarnedTokens, 240001);
  write(6, 240002);
  assert.deepEqual(hook(), {});
  write(7, 180000);
  assert.deepEqual(hook(), {});
  assert.equal(loadSessionState(id, env).highWaterWarnedTokens, 0);
  write(8, 180001);
  assert.deepEqual(hook(), warning(180001));
  assert.deepEqual(hook('/compact'), {});
  assert.equal(loadSessionState(id, env).highWaterWarnedTokens, 180001);
  assert.deepEqual(hook(), {});
  fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'CHECKPOINT', step_index: 9 }) + '\n');
  assert.equal(hook().injectSteps[0].systemMessage.systemMessage, recovery);
  assert.equal(loadSessionState(id, env).highWaterWarnedTokens, 0);
  assert.deepEqual(hook(), {});
  write(10, 180001);
  assert.deepEqual(hook(), warning(180001));

  // A fall from 300,001 to 200,000 is a compaction even though usage stays high.
  write(11, 300001);
  assert.deepEqual(hook(), warning(300001));
  write(12, 200000);
  assert.equal(hook().injectSteps[0].systemMessage.systemMessage, recovery);
  assert.equal(loadSessionState(id, env).highWaterWarnedTokens, 0);
  assert.deepEqual(hook(), {});
  write(13, 200001);
  assert.deepEqual(hook(), warning(200001));
});

test('maps managed role prefixes and aliases with role boundaries and configured overrides', t => {
  const home = testDirectory(t, 'cs-role-aliases-');
  const config = path.join(home, '.agents', 'compact-switch', 'config.json');
  const skillDir = path.join(home, 'roles-fixture');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.mkdirSync(path.join(skillDir, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'roles', 'Custom_Role-2.md'), 'custom');
  fs.writeFileSync(config, JSON.stringify({ skillDir, roleAliases: {
    'sample': 'scout', 'sample-role': 'reviewer', '新岗位': '../invalid', '示例角色': 'Custom_Role-2',
    'builder-extra': 'reviewer',
  } }));
  const env = { HOME: home, USERPROFILE: home };
  const names = {
    boss: ['boss', 'Boss', 'BOSS'],
    'planner-lead': ['planner-lead-2'],
    reviewer: ['reviewer', 'sample-role-Node', 'builder-extra1'],
    builder: ['builder-2'],
    scout: ['scout', 'sample-Node'],
    'Custom_Role-2': ['Custom_Role-2', '示例角色1'],
  };
  for (const [expected, callers] of Object.entries(names)) {
    for (const caller of callers) {
      assert.equal(resolveDefaultCallerRole({ ...env, FUTUREAIDE_CALLER_ROLE: caller }), expected, caller);
    }
  }
  assert.equal(resolveDefaultCallerRole({ ...env, COMPACT_SWITCH_ROLE: 'boss', FUTUREAIDE_CALLER_ROLE: 'sample-Node' }), 'boss');
  for (const caller of ['新岗位', 'missing-ascii-role', '未知别名', 'samplex']) {
    assert.equal(resolveDefaultCallerRole({ ...env, FUTUREAIDE_CALLER_ROLE: caller }), undefined, caller);
  }
  assert.equal(resolveDefaultCallerRole({ ...env, FUTUREAIDE_CALLER_ROLE: 'sample-Node',
    USERPROFILE: path.join(home, 'no-config'), HOME: path.join(home, 'no-config') }), undefined);
});

test('resident and managed recovery output minimal role path pointer without dumping entry or card bodies', async t => {
  const home = testDirectory(t, 'cs-role-entry-');
  const skillDir = path.join(home, 'workflow');
  const config = path.join(home, '.agents', 'compact-switch', 'config.json');
  const entry = path.join(skillDir, '全岗通用.md');
  const card = path.join(skillDir, 'team', 'builder', '角色.md');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.mkdirSync(path.dirname(card), { recursive: true });
  fs.writeFileSync(entry, '全岗通用原文');
  fs.writeFileSync(card, '角色卡原文');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '纯索引');
  const expected = `${core.ROLE_MARK}\nbuilder（角色卡: ${card.replaceAll('\\', '/')}）`;
  for (const [index, entryFile] of ['全岗通用.md', 'SKILL.md', 'team/builder/角色.md'].entries()) {
    const turn = path.join(home, `turn-${index}`);
    fs.mkdirSync(turn);
    fs.writeFileSync(config, JSON.stringify({ skillDir, entryFile, roleFilePattern: 'team/{role}/角色.md' }));
    const env = {
      HOME: home, USERPROFILE: home, FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_MANAGED_TARGET: 'codex-cli',
      FUTUREAIDE_TURN_DIR: turn, FUTUREAIDE_PARENT_AGENT_ID: 'agent-builder', FUTUREAIDE_CALLER_ROLE: 'builder-1',
    };
    const resident = buildResidentPayload({}, env);
    assert.equal(resident.text, expected, entryFile);
    assert.doesNotMatch(resident.text, /全岗通用原文|角色卡原文|纯索引/);

    const runtime = createMcpRuntime(core, { env, cwd: home, argv: [] });
    const reply = await runtime.handleToolCall('compact_switch_compact', { keep: '下一步' });
    assert.equal(reply.structuredContent.managedRequestWritten, true, entryFile);
    const request = JSON.parse(fs.readFileSync(path.join(turn, 'compact-switch-request.json'), 'utf8'));
    assert.equal(request.recovery.roleCard, expected, entryFile);
  }
});

test('managed recovery retains explicit constraints and outputs minimal role, stage and board path pointers', async t => {
  const home = testDirectory(t, 'cs-managed-board-');
  const skill = path.join(home, 'workflow');
  const roleDir = path.join(skill, 'team', 'builder');
  const roleFile = path.join(roleDir, 'ROLE.md');
  const stageFile = path.join(roleDir, 'doing.md');
  const board = path.join(home, 'member.md');
  const boss = path.join(home, 'boss.md');
  const boardText = '# Work-doing\r\n当前看板\r\n# Previous\r\n隐藏历史';
  const goal = '  fixed goal ';
  const constraints = ['  原话硬约束 🧪  '];
  fs.mkdirSync(roleDir, { recursive: true });
  fs.writeFileSync(roleFile, 'builder role 原话');
  fs.writeFileSync(stageFile, 'stage 原话');
  fs.writeFileSync(path.join(skill, 'SKILL.md'), 'Boss 总索引');
  fs.writeFileSync(boss, 'Boss 看板');
  fs.writeFileSync(board, boardText);
  const turn = path.join(home, 'turn');
  fs.mkdirSync(turn);
  const env = { HOME: home, USERPROFILE: home, COMPACT_SWITCH_SKILL_DIR: skill, FUTUREAIDE_MANAGED_CLI: '1',
    FUTUREAIDE_MANAGED_TARGET: 'codex-cli', FUTUREAIDE_CALLER_ROLE: 'builder-Node',
    FUTUREAIDE_TURN_DIR: turn, FUTUREAIDE_PARENT_AGENT_ID: 'builder' };
  const request = bound => createMcpRuntime(core, { env: { ...env, ...bound }, cwd: home, argv: [] });
  await request().handleToolCall('compact_switch_status', { goal, constraints });
  await request().handleToolCall('compact_switch_compact', { keep: 'first action' });
  const read = () => JSON.parse(fs.readFileSync(path.join(turn, 'compact-switch-request.json'), 'utf8')).recovery;
  assert.deepEqual(read(), {
    role: 'builder',
    goal,
    constraints,
    keep: 'first action',
    roleCard: [
      `${core.ROLE_MARK}\nbuilder（角色卡: ${roleFile.replaceAll('\\', '/')}）`,
      `${core.CONSTRAINTS_MARK}\n${constraints[0]}`,
    ].join('\n\n'),
  });

  const bound = { COMPACT_SWITCH_BOARD: '\0bad', FUTUREAIDE_CALLER_BOARD: board };
  await request(bound).handleToolCall('compact_switch_compact', { keep: 'second action' });
  const recovery = read();
  assert.equal(recovery.goal, goal);
  assert.deepEqual(recovery.constraints, constraints);
  assert.equal(recovery.board, board);
  assert.ok(recovery.roleCard.includes(`${core.ROLE_MARK}\nbuilder（角色卡: ${roleFile.replaceAll('\\', '/')}；当前关: ${stageFile.replaceAll('\\', '/')}）`));
  assert.ok(recovery.roleCard.includes(`${core.DOCS_MARK}\n进度看板: ${board.replaceAll('\\', '/')}`));
  assert.doesNotMatch(recovery.roleCard, /builder role 原话|stage 原话|当前看板|隐藏历史|Boss/);
  assert.equal(core.resolveSessionBoard({ board }, { COMPACT_SWITCH_BOARD: boss }), board);
});

test('role, docs, board and paused status writes return only the save acknowledgement', async t => {
  const home = testDirectory(t, 'cs-status-binding-');
  const board = path.join(home, 'board.md');
  const card = path.join(home, 'boss.md');
  fs.writeFileSync(board, '看板原文');
  fs.writeFileSync(card, '角色卡原文');
  const env = {
    HOME: home, USERPROFILE: home, COMPACT_SWITCH_SKILL_DIR: home, COMPACT_SWITCH_ROLE_PATTERN: '{role}.md',
  };
  const runtime = createMcpRuntime(core, { env, cwd: home, argv: ['--host', 'antigravity'] });
  const status = args => runtime.handleToolCall('compact_switch_status', args);
  const readFile = t.mock.method(fs, 'readFileSync');
  const opened = t.mock.method(fs, 'openSync');
  for (const args of [{ role: 'boss', board }, { role: 'boss' }, { docs: ['工单: docs/task.md'] }, { board }, { paused: true }]) {
    assert.deepEqual(await status(args), { content: [{ type: 'text', text: '已保存' }] });
  }
  for (const method of [readFile, opened]) {
    assert.ok(!method.mock.calls.some(call => [card, board].includes(call.arguments[0])));
  }
  const recovery = await status({ role: 'boss', restore: true });
  assert.ok(recovery.content[0].text.includes(`${core.ROLE_MARK}\nboss（角色卡: ${card.replaceAll('\\', '/')}）`));
  assert.ok(recovery.content[0].text.includes(`工单: docs/task.md`));
  assert.ok(recovery.content[0].text.includes(`进度看板: ${board.replaceAll('\\', '/')}`));
  assert.doesNotMatch(recovery.content[0].text, /角色卡原文|看板原文/);
  const retained = loadSessionState('default-session', env);
  retained.lastInjectedReason = 'private-recovery-marker';
  retained.compactionCount = 3;
  saveSessionState('default-session', retained, env);
  const diagnosis = await status({ goal: '排障目标', keep: '排障快照', paused: true, diagnose: true });
  assert.match(diagnosis.content[0].text, /守护状态：已暂停/);
  assert.match(diagnosis.content[0].text, /核心目标：排障目标/);
  assert.ok(!diagnosis.content[0].text.includes(board));
  assert.match(diagnosis.content[0].text, /已拦截恢复压缩次数：3/);
  assert.doesNotMatch(diagnosis.content[0].text, /会话：|上次原因|private-recovery-marker/);
});

test('Antigravity recovery and Codex restore attach current stage pointer cleanly when present', async t => {
  const home = testDirectory(t, 'cs-stage-mount-');
  const skillDir = path.join(home, 'work-workflow');
  const config = path.join(home, '.agents', 'compact-switch', 'config.json');
  const board = path.join(home, '索引.md');
  const env = { HOME: home, USERPROFILE: home };
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ skillDir, entryFile: '全岗通用.md', roleFilePattern: 'team/{role}/角色.md' }));
  for (const role of ['boss', 'planner-lead', 'reviewer', 'builder', 'scout']) {
    const dir = path.join(skillDir, 'team', role);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '角色.md'), `角色 ${role}`);
  }
  const fixtures = [
    ['boss', 'doing', '# 当前处于施工-doing阶段', 'antigravity'],
    ['planner-lead', 'end', '**当前处于交付-end阶段**', 'codex'],
    ['boss', 'grill', '# 项目-grill', 'codex'],
    ['planner-lead', 'plan', '# 项目-plan', 'antigravity'],
  ];
  for (const [role, stage, title, host] of fixtures) {
    const rolePath = path.join(skillDir, 'team', role, '角色.md');
    const stagePath = path.join(skillDir, 'team', role, `${stage}.md`);
    fs.writeFileSync(stagePath, `  ${stage} 阶段原话\r\n末行  \n`);
    fs.writeFileSync(board, `  \r\n\r\n${title}\r\n正文`);
    const expected = [
      `${core.ROLE_MARK}\n${role}（角色卡: ${rolePath.replaceAll('\\', '/')}；当前关: ${stagePath.replaceAll('\\', '/')}）`,
      `${core.DOCS_MARK}\n进度看板: ${board.replaceAll('\\', '/')}`,
    ].join('\n\n');
    const state = { role, board };
    if (host === 'antigravity') {
      saveSessionState(role, state, env, host);
      const recovery = evaluateHookPayload({
        conversationId: role, hookEventName: 'PreInvocation',
        contextSummary: '<CONTEXT_SUMMARY>Compacted snapshot</CONTEXT_SUMMARY>',
      }, env);
      assert.equal(recovery.injectSteps[0].systemMessage.systemMessage, expected);
    } else {
      const runtime = createMcpRuntime(core, { env: { ...env, CODEX_THREAD_ID: role }, cwd: home, argv: ['--host', host] });
      saveSessionState(role, state, env, host);
      assertWireReply(await runtime.handleToolCall('compact_switch_status', { restore: true }), expected);
    }
  }

  fs.mkdirSync(path.join(skillDir, 'team', 'builder', 'doing.md'));
  fs.writeFileSync(path.join(skillDir, 'team', 'scout', 'doing.md'), ' \n');
  for (const [role, boardText] of [
    ['reviewer', '# 项目-doing阶段'],
    ['builder', '# 项目-doing阶段'],
    ['scout', '# 项目-doing阶段'],
    ['boss', '# 普通看板\n# 历史项目-doing阶段'],
    ['boss', '# 项目-doing-extra'],
  ]) {
    fs.writeFileSync(board, boardText);
    const result = buildResidentPayload({ role, board }, env, { restore: true });
    assert.deepEqual(result.parts.map(part => part.label), ['角色', '文档与地图']);
    assert.doesNotMatch(result.text, /当前关:/);
  }
});

test('flat role cards point only to team stage and reject a junction beyond the canonical role root', async t => {
  const home = testDirectory(t, 'cs-stage-junction-');
  const root = path.join(home, 'workflow');
  const outside = path.join(home, 'workflow-outside');
  const teamRole = path.join(root, 'team', 'reviewer');
  const flatRole = path.join(root, 'roles', 'reviewer.md');
  const board = path.join(home, 'board.md');
  const env = { HOME: home, USERPROFILE: home, COMPACT_SWITCH_SKILL_DIR: root, CODEX_THREAD_ID: 'reviewer' };
  for (const folder of [teamRole, path.dirname(flatRole), outside]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(flatRole, 'flat role card');
  fs.writeFileSync(path.join(root, 'roles', 'doing.md'), 'wrong flat stage');
  fs.writeFileSync(path.join(teamRole, 'doing.md'), 'correct team stage');
  fs.writeFileSync(path.join(outside, 'doing.md'), 'outside stage must stay unread');
  fs.writeFileSync(board, '# 项目-doing阶段');
  const rt = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: home });
  await rt.handleToolCall('compact_switch_status', { role: 'reviewer', board });
  const restore = async () => (await rt.handleToolCall('compact_switch_status', { restore: true })).content[0].text;
  assert.match(await restore(), /角色卡: .*roles\/reviewer\.md；当前关: .*team\/reviewer\/doing\.md/);
  const inside = path.join(root, 'existing-stage');
  fs.renameSync(teamRole, inside);
  fs.symlinkSync(inside, teamRole, 'junction');
  assert.match(await restore(), /当前关: .*team\/reviewer\/doing\.md/);
  fs.renameSync(teamRole, path.join(root, 'old-team-link'));
  fs.symlinkSync(outside, teamRole, 'junction');
  assert.equal(fs.realpathSync(teamRole), fs.realpathSync(outside));
  const blocked = await restore();
  assert.match(blocked, /角色卡: .*roles\/reviewer\.md/);
  assert.doesNotMatch(blocked, /当前关:|wrong flat stage|outside stage/);
});

test('app installation records its source repository and remains accessible', t => {
  const home = testDirectory(t, 'cs-app-repo-meta-');
  const { targetRoot, manifestPath, nodeExec, registrationRoot } = installAntigravityAppPlugin({ homeDir: home });
  const meta = JSON.parse(fs.readFileSync(path.join(targetRoot, 'repo-meta.json'), 'utf8'));
  const digest = appRuntimeDigest(targetRoot);
  assert.deepEqual(meta, { name: 'compact-switch', version: PLUGIN_VERSION, runtimeDigest: digest, sourceRoot: path.resolve(ROOT, '..') });
  assert.equal(JSON.parse(fs.readFileSync(path.join(registrationRoot, 'plugin.json'))).version, PLUGIN_VERSION);
  assert.equal(JSON.parse(fs.readFileSync(manifestPath)).env.COMPACT_SWITCH_SIDECAR_REV, PLUGIN_VERSION + '-' + digest);
  const access = appCompactAccess(core, { HOME: home, USERPROFILE: home }, targetRoot, nodeExec);
  assert.equal(access.manifestPath, manifestPath);
});

test('FutureAide resolves only its own turn and writes a compact request without starting the CLI daemon', async t => {
  const dir = testDirectory(t, 'cs-futureaide-');
  const workspace = path.join(dir, 'same-project');
  const codexTurn = path.join(dir, 'codex-turn');
  const agyTurn = path.join(dir, 'agy-turn');
  const codexHome = path.join(dir, 'codex-home');
  const skillDir = path.join(dir, 'skill');
  const roleCard = '  角色卡原文 😀\r\n\t卡片尾部  \n';
  const goal = '  目标原文 😀\r\n\t目标尾部  ';
  const rolloutDir = path.join(codexHome, 'sessions');
  for (const folder of [workspace, codexTurn, agyTurn, rolloutDir, skillDir]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'builder.md'), roleCard);
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '入口不是角色卡');
  const write = (folder, name, data) => fs.writeFileSync(path.join(folder, name), JSON.stringify(data) + '\n');
  const rollout = (id, tokens) => fs.writeFileSync(path.join(rolloutDir, `rollout-2026-11-30T08-10-00-${id}.jsonl`), [
    { type: 'session_meta', payload: { id, cwd: workspace } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: tokens } } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  rollout('own-codex', 128000);
  rollout('foreign', 490000);
  const codexEnv = {
    ...fixtureEnv,
    USERPROFILE: dir, HOME: dir, CODEX_HOME: codexHome, CODEX_THREAD_ID: 'foreign',
    COMPACT_SWITCH_CODEX_DIR: path.join(dir, 'state-codex'),
    COMPACT_SWITCH_SKILL_DIR: skillDir, COMPACT_SWITCH_ROLE_PATTERN: '{role}.md',
    FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_MANAGED_TARGET: 'codex-cli',
    FUTUREAIDE_TURN_DIR: codexTurn, FUTUREAIDE_PARENT_AGENT_ID: 'agent-alpha',
    FUTUREAIDE_SESSION_ID: 'logical-codex-session',
    FUTUREAIDE_CALLER_ROLE: 'builder1', FUTUREAIDE_PARENT_TASK_ID: 'task-1', FUTUREAIDE_RUN_ID: 'run-1',
  };
  assert.equal(detectHost({ env: codexEnv }), 'codex');
  assert.equal(resolveDefaultCallerRole(codexEnv), 'builder');
  assert.equal(resolveDefaultCallerRole({ ...codexEnv, COMPACT_SWITCH_ROLE: 'custom' }), 'custom');
  assert.equal(resolveDefaultCallerRole({ FUTUREAIDE_CALLER_ROLE: 'planner-lead-1' }), 'planner-lead');
  assert.equal(resolveDefaultCallerRole({ FUTUREAIDE_CALLER_ROLE: 'reviewer' }), 'reviewer');
  assert.equal(resolveDefaultCallerRole({ FUTUREAIDE_CALLER_ROLE: 'Boss' }), 'boss');
  assert.equal(inspectCodexTranscript({ cwd: workspace, env: codexEnv }).exists, false);
  assert.equal(inspectCodexTranscript({ threadId: 'missing', cwd: workspace, env: codexEnv }).exists, false);
  const runtime = createMcpRuntime(core, { env: codexEnv, cwd: workspace, argv: [] });
  const beforeSave = await runtime.handleToolCall('compact_switch_status', { goal, keep: '首拍快照' });
  assert.deepEqual(beforeSave, { content: [{ type: 'text', text: '已保存' }] });
  const resultBeforeId = await runtime.handleToolCall('compact_switch_compact', { keep: '首拍原话' });
  assert.deepEqual(resultBeforeId.content, [{ type: 'text', text: queuedReply }]);
  assert.match(resultBeforeId.structuredContent.conversationId, /^fa-agent-alpha-[a-f0-9]+$/);
  assert.equal(resultBeforeId.structuredContent.cliDaemonSpawned, false);
  assert.equal(resultBeforeId.structuredContent.managedRequestWritten, true);
  const beforeInitRequest = JSON.parse(fs.readFileSync(path.join(codexTurn, 'compact-switch-request.json'), 'utf8'));
  assert.equal(beforeInitRequest.sessionId, codexEnv.FUTUREAIDE_SESSION_ID);
  assert.equal(beforeInitRequest.ticket, resultBeforeId.structuredContent.ticket);
  const roleWorkspace = `${core.ROLE_MARK}\nbuilder（角色卡: ${path.join(skillDir, 'builder.md').replaceAll('\\', '/')}）`;
  assert.deepEqual(beforeInitRequest.recovery, { role: 'builder', goal, keep: '首拍原话', roleCard: roleWorkspace });
  const localBeforeInit = loadSessionState(resultBeforeId.structuredContent.conversationId, codexEnv, 'codex');
  assert.equal(localBeforeInit.keep, '首拍原话');
  assert.equal(localBeforeInit.pendingCompact.ticket, beforeInitRequest.ticket);
  assert.equal(loadSessionState(codexEnv.FUTUREAIDE_SESSION_ID, codexEnv, 'codex').keep, undefined);

  write(codexTurn, 'state.json', { threadId: '../unsafe', workspace });
  write(codexTurn, 'terminal.json', { thread_id: 'own-codex' });
  write(codexTurn, 'turn.json', { threadId: 'foreign' });
  assert.deepEqual(resolveFutureAideTurnSession(codexEnv), { sessionId: 'own-codex', workspace });
  assert.equal(inspectCodexTranscript({ cwd: workspace, env: codexEnv }).latestContextTokens, 128000);
  const firstRestore = await runtime.handleToolCall('compact_switch_status', { restore: true });
  assert.match(firstRestore.content[0].text, /首拍原话/);
  assert.equal(loadSessionState('own-codex', codexEnv, 'codex').keep, '首拍原话');
  const own = await runtime.handleToolCall('compact_switch_compact',
    { keep: '专属原话', continuePrompt: '继续核对' }, undefined, { clientSupportsMcpUi: true });
  assert.deepEqual(own.content, [{ type: 'text', text: queuedReply }]);
  assert.equal(own.structuredContent.conversationId, 'own-codex');
  assert.equal(own.structuredContent.role, 'builder');
  assert.equal(own.structuredContent.cliDaemonSpawned, false);
  assert.equal(own.structuredContent.managedRequestWritten, true);
  const request = JSON.parse(fs.readFileSync(path.join(codexTurn, 'compact-switch-request.json'), 'utf8'));
  assert.deepEqual(request, {
    version: 1, host: 'codex', target: 'codex-cli', agentId: 'agent-alpha', taskId: 'task-1', runId: 'run-1',
    sessionId: codexEnv.FUTUREAIDE_SESSION_ID, ticket: own.structuredContent.ticket, slashCommand: own.structuredContent.slashCommand,
    continuePrompt: '继续核对', keepChars: 4, recovery: { role: 'builder', goal, keep: '专属原话', roleCard: roleWorkspace }, requestedAt: request.requestedAt,
  });
  assert.ok(Number.isFinite(Date.parse(request.requestedAt)));
  assert.equal(loadSessionState('foreign', codexEnv, 'codex').keep, undefined);

  const agyEnv = {
    ...codexEnv, FUTUREAIDE_MANAGED_TARGET: 'agy-cli', FUTUREAIDE_TURN_DIR: agyTurn,
    FUTUREAIDE_SESSION_ID: undefined,
    FUTUREAIDE_PARENT_AGENT_ID: 'agent-beta', FUTUREAIDE_CALLER_ROLE: 'scout',
    COMPACT_SWITCH_AGY_DIR: path.join(dir, 'state-agy'), ANTIGRAVITY_CONVERSATION_ID: 'foreign',
  };
  assert.equal(detectHost({ env: agyEnv }), 'antigravity');
  const stdout = path.join(agyTurn, 'stdout.stream.jsonl');
  const events = 'not JSON\n'.repeat(29);
  fs.writeFileSync(stdout, events + '\n' + JSON.stringify({ conversation_id: 'outside-line-limit' }));
  assert.equal(resolveFutureAideTurnSession(agyEnv).sessionId, undefined);
  fs.writeFileSync(stdout, events + JSON.stringify({ init: { conversation_id: 'own-agy', workspace } }) + '\n');
  assert.deepEqual(resolveFutureAideTurnSession(agyEnv), { sessionId: 'own-agy', workspace });
  const agyRuntime = createMcpRuntime(core, { env: agyEnv, cwd: workspace, argv: [] });
  const agy = await agyRuntime.handleToolCall('compact_switch_compact', { keep: '隔离的 agy 留言' });
  assert.equal(agy.structuredContent.conversationId, 'own-agy');
  assert.equal(agy.structuredContent.role, 'scout');
  assert.equal(agy.structuredContent.cliDaemonSpawned, false);
  const agyRequest = JSON.parse(fs.readFileSync(path.join(agyTurn, 'compact-switch-request.json'), 'utf8'));
  assert.equal(agyRequest.sessionId, 'own-agy');
  assert.deepEqual(agyRequest.recovery, { role: 'scout', goal: '', keep: '隔离的 agy 留言', roleCard: `${core.ROLE_MARK}\nscout` });
  for (const [id, model, input_tokens] of [['own-agy', 'own-model', 64000], ['foreign', 'foreign-model', 310000]]) {
    const trace = core.resolveTranscriptCandidates(id, undefined, agyEnv)[0];
    fs.mkdirSync(path.dirname(trace), { recursive: true });
    fs.writeFileSync(trace, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL',
      status: 'DONE', model, input_tokens }) + '\n');
  }
  const cliStdout = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'compact-cli.mjs'), 'status'],
    { cwd: workspace, env: agyEnv, encoding: 'utf8', timeout: 5000, windowsHide: true });
  const cli = JSON.parse(cliStdout);
  assert.equal(cli.model, 'own-model');
  assert.equal(cli.contextTokens, 64000);
  assert.equal(cli.hasKeep, true);
  assert.doesNotMatch(cliStdout, /conversationId|own-agy|foreign/);
  assert.equal(loadSessionState('own-agy', agyEnv).keep, '隔离的 agy 留言');
  assert.equal(loadSessionState('foreign', agyEnv).keep, undefined);

  const unavailableEnv = { ...agyEnv, FUTUREAIDE_TURN_DIR: path.join(dir, 'missing') };
  const unavailable = createMcpRuntime(core, { env: unavailableEnv, cwd: workspace, argv: [] });
  const saved = await unavailable.handleToolCall('compact_switch_compact', { keep: '目录不可用也锁盘' });
  assert.deepEqual(saved.content, [{ type: 'text', text: unavailableReply }]);
  assert.equal(saved.structuredContent.managedRequestWritten, false);
  assert.match(saved.structuredContent.conversationId, /^fa-agent-beta-[a-f0-9]+$/);
  assert.equal(loadSessionState(saved.structuredContent.conversationId, unavailableEnv).keep, '目录不可用也锁盘');
});

test('the same FutureAide agent gets fresh first-turn state for a different run and never opens foreign rollouts', async t => {
  const tmp = testDirectory(t, 'cs-futureaide-scope-');
  const env = {
    USERPROFILE: tmp, CODEX_HOME: tmp, FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_MANAGED_TARGET: 'codex-cli',
    COMPACT_SWITCH_CODEX_DIR: path.join(tmp, 'state'),
    FUTUREAIDE_PARENT_AGENT_ID: 'same-agent', FUTUREAIDE_TURN_DIR: tmp, FUTUREAIDE_RUN_ID: 'old-run',
  };
  const runtime = createMcpRuntime(core, { env, argv: [], cwd: tmp });
  const old = await runtime.handleToolCall('compact_switch_compact', { keep: 'OLD KEEP' });
  const next = { ...env, FUTUREAIDE_RUN_ID: 'new-run' };
  fs.writeFileSync(path.join(tmp, 'turn.json'), JSON.stringify({ resume: false, workspace: tmp }));
  const newRuntime = createMcpRuntime(core, { env: next, argv: [], cwd: tmp });
  const restore = async () => (await newRuntime.handleToolCall('compact_switch_status', { restore: true })).content[0].text;
  assert.notEqual(core.futureAideSessionKey(next), old.structuredContent.conversationId);
  assert.doesNotMatch(await restore(), /OLD KEEP/);

  fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify({ threadId: 'own-new-thread', workspace: tmp }));
  const rolloutDir = path.join(tmp, 'sessions');
  fs.mkdirSync(rolloutDir);
  const foreign = path.join(rolloutDir, 'rollout-2026-11-30T08-10-00-other-own-new-thread.jsonl');
  fs.writeFileSync(foreign, JSON.stringify({ type: 'session_meta', payload: { id: 'foreign-thread', cwd: tmp } }) + '\n');
  const open = t.mock.method(fs, 'openSync');
  assert.equal(inspectCodexTranscript({ cwd: tmp, env: next }).exists, false);
  assert.equal(inspectCodexTranscript({ explicitPath: foreign, cwd: tmp, env: next }).exists, false);
  assert.doesNotMatch(await restore(), /OLD KEEP/);
  assert.ok(!open.mock.calls.some(call => call.arguments[0] === foreign));
});

test('managed stdio isolates recovery by member and task on a reused native session', t => {
  const home = testDirectory(t, 'cs-task-recovery-');
  const entry = path.join(ROOT, 'src', 'mcp-server.mjs');
  const threadId = 'reused-thread';
  const base = {
    ...fixtureEnv, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'codex'),
    CODEX_THREAD_ID: threadId, COMPACT_SWITCH_ROLE: 'reviewer',
    COMPACT_SWITCH_SKILL_DIR: home, COMPACT_SWITCH_ROLE_PATTERN: '{role}.md',
  };
  const keepA = '  keep A\r\n\tverbatim  ';
  const goalA = '  goal A\r\n\tverbatim  ';
  const continueA = '  continue A\r\n\tverbatim  ';
  const board = path.join(home, 'board.md');
  fs.writeFileSync(board, '# Work\nboard A only');
  fs.writeFileSync(path.join(home, 'writer.md'), 'role A only');
  const defaultRoleCard = ' current member role \r\n\tverbatim\n';
  fs.writeFileSync(path.join(home, 'reviewer.md'), defaultRoleCard);
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value) + '\n');
  };
  const rollout = path.join(base.CODEX_HOME, 'sessions', `rollout-2026-11-30T08-10-00-${threadId}.jsonl`);
  write(rollout, { type: 'session_meta', payload: { id: threadId, cwd: home } });
  for (const row of [
    { type: 'event_msg', payload: { type: 'user_message', message: 'TRANSCRIPT_A_ONLY' } },
    { type: 'compacted', payload: { message: 'Old summary' } },
  ]) fs.appendFileSync(rollout, JSON.stringify(row) + '\n');
  const old = { goal: 'LEGACY_GOAL', keep: 'LEGACY_KEEP', role: 'writer', board, pendingContinuePrompt: 'LEGACY_CONTINUE' };
  write(core.sessionFilePath(threadId, base, 'codex'), old);
  const openTurn = (task, run, { init = true, agentId = 'same-member' } = {}) => {
    const turn = path.join(home, run);
    fs.mkdirSync(turn);
    if (init) write(path.join(turn, 'state.json'), { threadId, cwd: home });
    return {
      ...base, FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_MANAGED_TARGET: 'codex-cli',
      FUTUREAIDE_PARENT_TASK_ID: task, FUTUREAIDE_PARENT_AGENT_ID: agentId, FUTUREAIDE_SESSION_ID: 'member-session',
      FUTUREAIDE_TURN_DIR: turn, FUTUREAIDE_RUN_ID: run,
    };
  };
  const requestPath = env => path.join(env.FUTUREAIDE_TURN_DIR, 'compact-switch-request.json');
  const call = (env, ...calls) => {
    const input = [
      { method: 'initialize', params: { capabilities: {} } },
      ...calls.map(([name, args]) => ({ method: 'tools/call', params: { name: `compact_switch_${name}`, arguments: args } })),
    ].map((msg, id) => JSON.stringify({ jsonrpc: '2.0', id, ...msg })).join('\n') + '\n';
    const output = execFileSync(process.execPath, [entry, '--host', 'codex'], { cwd: home, env, input, encoding: 'utf8', timeout: 5000, windowsHide: true });
    return output.trim().split('\n').slice(1).map(line => {
      const { result } = JSON.parse(line);
      assert.ok(result && !result.isError, line);
      return result.content[0].text;
    });
  };
  const restore = ['status', { restore: true }];
  const emptyCompact = ['compact', {}];
  const taskA = openTurn('task-a', 'run-a1');
  assert.deepEqual(call(taskA, ['status', { goal: goalA, keep: keepA, role: 'writer', board }],
    ['compact', { continuePrompt: continueA }]), ['已保存', queuedReply]);
  const taskB = { ...openTurn('task-b', 'run-b1', { init: false }), FUTUREAIDE_TASK_ID: 'task-a' };
  const fallback = core.futureAideSessionKey(taskB);
  write(core.sessionFilePath(fallback, base, 'codex'), { ...old, futureAideSessionKey: fallback });
  write(core.sessionFilePath('fa-same-member', base, 'codex'), { ...old, futureAideTurnDir: taskB.FUTUREAIDE_TURN_DIR });
  const freeOfPriorState = (text) => assert.doesNotMatch(text, /LEGACY_|TRANSCRIPT_A_ONLY|goal A|keep A|continue A|writer\.md|board\.md/);
  const [beforeInit, beforeCompact] = call(taskB, restore, emptyCompact);
  freeOfPriorState(beforeInit);
  assert.equal(beforeCompact, queuedReply);
  assert.equal(fs.existsSync(requestPath(taskB)), true);
  write(path.join(taskB.FUTUREAIDE_TURN_DIR, 'state.json'), { threadId, cwd: home });
  const [afterInit, saved, queued, restoredB] = call(taskB, restore,
    ['status', { keep: '  keep B\r\n\tverbatim  ' }], emptyCompact, restore);
  freeOfPriorState(afterInit);
  freeOfPriorState(restoredB);
  assert.deepEqual([saved, queued], ['已保存', queuedReply]);
  const request = JSON.parse(fs.readFileSync(requestPath(taskB), 'utf8'));
  assert.equal(request.taskId, 'task-b');
  assert.equal(request.sessionId, 'member-session');
  assert.deepEqual(request.recovery, { role: 'reviewer', goal: '', keep: '  keep B\r\n\tverbatim  ',
    roleCard: `${core.ROLE_MARK}\nreviewer（角色卡: ${path.join(home, 'reviewer.md').replaceAll('\\', '/')}）` });
  assert.equal(request.continuePrompt, null);
  const sameTaskEnv = { ...openTurn('task-a', 'run-a2'), FUTUREAIDE_PARENT_TASK_ID: undefined, FUTUREAIDE_TASK_ID: 'task-a' };
  const [sameTask] = call(sameTaskEnv, restore);
  for (const part of [goalA, keepA, continueA, 'writer.md', 'board.md']) assert.ok(sameTask.includes(part));
  const nextA = openTurn('task-a', 'run-a3', { init: false });
  const newGoal = '  updated goal A\r\n\tverbatim  ';
  assert.deepEqual(call(nextA, ['status', { goal: newGoal }]), ['已保存']);
  write(path.join(nextA.FUTUREAIDE_TURN_DIR, 'state.json'), { threadId, cwd: home });
  const [migratedA] = call(nextA, restore);
  for (const part of [newGoal, keepA, continueA, 'writer.md', 'board.md']) {
    assert.ok(migratedA.includes(part), `Could not recover ${part}`);
  }
  const [otherMember] = call(openTurn('task-a', 'run-foreign', { agentId: 'other-member' }), restore);
  freeOfPriorState(otherMember);
  const [standalone] = call(base, restore);
  for (const part of [old.goal, old.keep, old.pendingContinuePrompt]) assert.ok(standalone.includes(part));
});

test('Claude runtime sends managed tickets through FutureAide and leaves App metadata to App hosts', async t => {
  const home = testDirectory(t, 'cs-claude-routing-');
  const nativeId = randomUUID();
  const managedId = randomUUID();
  const env = { ...fixtureEnv, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: nativeId, COMPACT_SWITCH_DISABLE_CLI_DAEMON: '1' };
  const msg = { params: { _meta: { 'antigravity.google/conversation_id': 'foreign-app-session' } } };
  const ui = { clientSupportsMcpUi: true };
  const standalone = createMcpRuntime(core, { env, argv: ['--host', 'claude'], cwd: home });
  assert.equal(standalone.listTools(ui).tools.length, 2);
  assert.ok(standalone.listTools(ui).tools.every(tool => !tool._meta));
  const independent = await standalone.handleToolCall('compact_switch_compact', { keep: '独立 Claude 留言' }, msg, ui);
  assert.deepEqual(independent.content, [{ type: 'text', text: unavailableReply }]);
  assert.equal(independent.structuredContent.host, 'claude');
  assert.equal(independent.structuredContent.conversationId, nativeId);
  assert.equal(independent.structuredContent.cardAction, undefined);
  assert.equal(independent._meta, undefined);
  assert.match(independent.structuredContent.slashCommand, /压缩后会自动恢复已保存的角色、文档路径、目标与补充/);
  assert.doesNotMatch(independent.structuredContent.slashCommand, /restore: true/);
  assert.equal(loadSessionState('foreign-app-session', env).keep, undefined);
  const handover = await standalone.handleToolCall('compact_switch_compact', { keep: '保留但不换新', handover: true }, msg, ui);
  assert.deepEqual(handover.content, [{ type: 'text', text: unavailableReply }]);
  assert.equal(handover.structuredContent.mode, 'handover');

  fs.writeFileSync(path.join(home, 'stdout.stream.jsonl'), JSON.stringify({ type: 'system', subtype: 'init', session_id: managedId, cwd: home }) + '\n');
  const managed = createMcpRuntime(core, { env: {
    ...env, FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_MANAGED_TARGET: 'claude-cli', FUTUREAIDE_TURN_DIR: home,
  }, argv: [], cwd: home });
  const accepted = await managed.handleToolCall('compact_switch_compact', { keep: '受管 Claude 留言' }, msg, ui);
  assert.deepEqual(accepted.content, [{ type: 'text', text: queuedReply }]);
  assert.equal(accepted.structuredContent.cliDaemonSpawned, false);
  const request = JSON.parse(fs.readFileSync(path.join(home, 'compact-switch-request.json'), 'utf8'));
  assert.equal(request.host, 'claude');
  assert.equal(request.sessionId, managedId);
  assert.equal(request.ticket, accepted.structuredContent.ticket);
  assert.deepEqual(request.recovery, { goal: '', keep: '受管 Claude 留言', roleCard: '' });
  assert.equal(loadSessionState(nativeId, env, 'claude').keep, '保留但不换新');
});

test('captures a bare fallback goal and restores verbatim keep, role card and board on compaction token drop', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-test-'));
  try {
    const convId = 'conv-test-001';
    const skillDir = path.join(tmp, '.agents', 'skills', 'team-kit');
    fs.mkdirSync(path.join(skillDir, 'team', 'lead'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# 入口正文\n全队共用。', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'team', 'lead', 'ROLE.md'), '# Lead 角色卡\n架构与统筹。', 'utf8');

    const boardPath = path.join(tmp, 'docs', 'STATUS.md');
    fs.mkdirSync(path.dirname(boardPath), { recursive: true });
    fs.writeFileSync(boardPath, '# 项目状态\n当前处于第 2 期实现阶段\n# 第二节（不应截入）\n忽略', 'utf8');

    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const writeStep = (lines) => fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const env = {
      USERPROFILE: tmp,
      HOME: tmp,
      COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
      COMPACT_SWITCH_SKILL_DIR: skillDir,
    };

    // Turn 1: User starts task (55k tokens) -> captures autoGoal, 0 injection
    writeStep([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n完成 V2 改造，绝不能删掉三处保护文件\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 20000,
        cache_read_tokens: 35000,
      },
    ]);

    const r1 = evaluateHookPayload({ conversationId: convId, transcriptPath, lastUserInput: '继续' }, env);
    assert.equal(r1.injectSteps[0].systemMessage.systemMessage, core.INIT_HINT, 'First turn emits one-shot init hint');

    const st1 = loadSessionState(convId, env);
    assert.equal(st1.autoGoal, undefined);
    assert.equal(st1.peakContextTokens, 55000);

    // Agent binds role=lead, board, and writes verbatim keep memo; context grows to 180k
    st1.role = 'lead';
    st1.board = boardPath;
    st1.keep = '当前担任 lead，正在收尾模块④，下一步运行回归校验，提交 e114c6a6。';
    saveSessionState(convId, st1, env);

    writeStep([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n完成 V2 改造，绝不能删掉三处保护文件\n</USER_REQUEST>',
      },
      {
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 30000,
        cache_read_tokens: 300000,
      },
    ]);
    const r2 = evaluateHookPayload({ conversationId: convId, transcriptPath, lastUserInput: '继续' }, env);
    assert.deepEqual(r2.injectSteps, [{ systemMessage: { systemMessage: watermark(330000) } }]);

    // Host auto-compacts! Context tokens drop from 330,000 -> 22,000!
    writeStep([
      {
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 22000,
        cache_read_tokens: 0,
      },
    ]);
    const r3 = evaluateHookPayload({ conversationId: convId, transcriptPath, lastUserInput: '继续推进' }, env);
    assert.ok(Array.isArray(r3.injectSteps) && r3.injectSteps.length === 1, 'Must inject recovery message on compaction drop');
    const injected = r3.injectSteps[0].systemMessage.systemMessage;
    assertRecoveryWithoutBilling(injected);
    assert.doesNotMatch(injected, /完成 V2 改造，绝不能删掉三处保护文件|# Lead 角色卡|入口正文|当前处于第 2 期实现阶段|第二节（不应截入）/);
    assert.match(injected, /当前担任 lead，正在收尾模块④/);
    assert.match(injected, /角色卡: .*team\/lead\/ROLE\.md/);
    assert.match(injected, /进度看板: .*docs\/STATUS\.md/);

    // Next normal turn after recovery (25k tokens) -> must NOT re-inject again!
    writeStep([
      {
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 5000,
        cache_read_tokens: 20000,
      },
    ]);
    const r4 = evaluateHookPayload({ conversationId: convId, transcriptPath, lastUserInput: '好' }, env);
    assert.deepEqual(r4, {}, 'Subsequent post-compaction turn must return to 0-token silence');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CHECKPOINT 514k compaction clears the high-water warning without double-triggering token-drop', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-chk-'));
  try {
    const convId = 'conv-checkpoint-514k';
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const env = {
      USERPROFILE: tmp,
      HOME: tmp,
      COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
    };

    const entries = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-30T07:00:00Z',
        content: '<USER_REQUEST>\n实现反重力自主压缩开关\n</USER_REQUEST>',
      },
      {
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-carbon-high',
        created_at: '2026-11-30T07:10:00Z',
        input_tokens: 9000,
        cache_read_tokens: 171000, // 180k, at the boundary
      },
    ];
    const flush = () =>
      fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    flush();
    assert.equal(evaluateHookPayload({ conversationId: convId, transcriptPath }, env).injectSteps[0].systemMessage.systemMessage, core.INIT_HINT);
    assert.deepEqual(evaluateHookPayload({ conversationId: convId, transcriptPath }, env), {});

    // Save verbatim keep memo
    const st0 = loadSessionState(convId, env);
    st0.keep = '压完第一件事：直接跑双端回归测试。';
    saveSessionState(convId, st0, env);

    // Context crosses 180k and emits one high-water warning.
    entries.push({
      step_index: 11,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-carbon-high',
      created_at: '2026-11-30T07:15:00Z',
      input_tokens: 10000,
      cache_read_tokens: 310000, // 320k
    });
    flush();
    const warn1 = evaluateHookPayload({ conversationId: convId, transcriptPath }, env);
    assert.equal(warn1.injectSteps?.length, 1);
    assert.equal(warn1.injectSteps[0].systemMessage.systemMessage, watermark(320000));

    // A further 40k is below the repeat interval.
    entries.push({
      step_index: 12,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-carbon-high',
      created_at: '2026-11-30T07:18:00Z',
      input_tokens: 10000,
      cache_read_tokens: 350000, // 360k
    });
    flush();
    assert.deepEqual(evaluateHookPayload({ conversationId: convId, transcriptPath }, env), {});

    // Real 514k CHECKPOINT step lands in transcript.jsonl (summarizer input = 7337 + 506714 = 514,051)
    entries.push({
      step_index: 1029,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-11-30T07:28:40Z',
      input_tokens: 7337,
      cache_read_tokens: 506714,
      output_tokens: 5377,
      content: '# Resuming from a compaction\n\nYou are continuing work...',
    });
    flush();

    const txAfterCheckpoint = inspectTranscript(convId, transcriptPath, env);
    assert.equal(txAfterCheckpoint.hasExplicitCompactStep, true);
    assert.equal(txAfterCheckpoint.lastCompactStepIndex, 1029);
    assert.equal(txAfterCheckpoint.latestContextTokens, 0, 'CHECKPOINT tokens must reset latestContextTokens to 0');
    assert.equal(txAfterCheckpoint.maxContextTokensSeen, 514051);
    assert.equal(txAfterCheckpoint.model, 'gemini-4-carbon-high');

    // Turn 1 right after CHECKPOINT (even if lastUserInput also starts with `/compact`) -> injects recovery ONCE!
    const recovery1 = evaluateHookPayload(
      { conversationId: convId, transcriptPath, lastUserInput: '/compact 保留进展' },
      env
    );
    assert.equal(recovery1.injectSteps?.length, 1);
    const recoveryText = recovery1.injectSteps[0].systemMessage.systemMessage;
    assertRecoveryWithoutBilling(recoveryText);
    assert.ok(!recoveryText.includes(highContextNotice));
    assert.doesNotMatch(recoveryText, /实现反重力自主压缩开关/);
    assert.match(recovery1.injectSteps[0].systemMessage.systemMessage, /压完第一件事：直接跑双端回归测试/);

    const stAfter = loadSessionState(convId, env);
    assert.equal(stAfter.peakContextTokens, 0, 'peakContextTokens must reset to 0 on CHECKPOINT');
    assert.equal(stAfter.lastInjectedCompactStep, 1029);

    // Turn 2: Post-compaction PLANNER_RESPONSE arrives with 22,866 tokens -> MUST NOT double-trigger token-drop!
    entries.push({
      step_index: 1030,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-carbon-high',
      created_at: '2026-11-30T07:30:00Z',
      input_tokens: 22866,
      cache_read_tokens: 0,
    });
    flush();

    const turn2 = evaluateHookPayload({ conversationId: convId, transcriptPath, lastUserInput: '继续' }, env);
    assert.deepEqual(turn2, {}, 'Post-CHECKPOINT turn 2 must NOT false-trigger token-drop');
    assert.equal(loadSessionState(convId, env).peakContextTokens, 22866);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('supports ~/.agents/compact-switch/config.json (with UTF-8 BOM), env overrides, and 4-step generic role probing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-cfg-'));
  try {
    const customSkillDir = path.join(tmp, '.agents', 'skills', 'custom-team');
    fs.mkdirSync(path.join(customSkillDir, 'team', 'lead'), { recursive: true });
    fs.writeFileSync(path.join(customSkillDir, 'SKILL.md'), '\uFEFF自定义入口文档', 'utf8');
    fs.writeFileSync(path.join(customSkillDir, 'team', 'lead', 'CARD.md'), '按 config.json 读到的示例角色卡', 'utf8');

    const cfgDir = path.join(tmp, '.agents', 'compact-switch');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      '\uFEFF' +
        JSON.stringify({
          skillDir: '~/.agents/skills/custom-team',
          entryFile: 'SKILL.md',
          roleFilePattern: 'team/{role}/CARD.md',
        }),
      'utf8'
    );

    const baseEnv = { USERPROFILE: tmp, HOME: tmp };
    const fromConfig = buildResidentPayload({ role: 'lead', goal: '目标A' }, baseEnv);
    assert.doesNotMatch(fromConfig.text, /自定义入口文档|按 config\.json 读到的示例角色卡/);
    assert.match(fromConfig.text, /角色卡: .*team\/lead\/CARD\.md/);

    const genericDir = path.join(tmp, 'generic-skills');
    fs.mkdirSync(path.join(genericDir, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(genericDir, 'team', 'reviewer'), { recursive: true });
    fs.mkdirSync(path.join(genericDir, 'team', 'builder'), { recursive: true });
    fs.mkdirSync(path.join(genericDir, 'team', 'scout'), { recursive: true });
    fs.writeFileSync(path.join(genericDir, 'SKILL.md'), '通用入口', 'utf8');
    fs.writeFileSync(path.join(genericDir, 'roles', 'lead.md'), '探测1: roles/lead.md', 'utf8');
    fs.writeFileSync(path.join(genericDir, 'team', 'reviewer', 'ROLE.md'), '探测2: team/reviewer/ROLE.md', 'utf8');
    fs.writeFileSync(path.join(genericDir, 'team', 'builder', 'SKILL.md'), '探测3: team/builder/SKILL.md', 'utf8');
    fs.writeFileSync(path.join(genericDir, 'team', 'scout', 'guide.md'), '探测4: 唯一 md 文件', 'utf8');

    const probeEnv = { USERPROFILE: tmp, HOME: tmp, COMPACT_SWITCH_SKILL_DIR: genericDir };
    assert.match(buildResidentPayload({ role: 'lead' }, probeEnv).text, /角色卡: .*roles\/lead\.md/);
    assert.match(buildResidentPayload({ role: 'reviewer' }, probeEnv).text, /角色卡: .*team\/reviewer\/ROLE\.md/);
    assert.match(buildResidentPayload({ role: 'builder' }, probeEnv).text, /角色卡: .*team\/builder\/SKILL\.md/);
    assert.match(buildResidentPayload({ role: 'scout' }, probeEnv).text, /角色卡: .*team\/scout\/guide\.md/);

    const patEnv = {
      USERPROFILE: tmp,
      HOME: tmp,
      COMPACT_SWITCH_SKILL_DIR: genericDir,
      COMPACT_SWITCH_ROLE_PATTERN: 'team/{role}/guide.md',
    };
    assert.match(buildResidentPayload({ role: 'scout' }, patEnv).text, /角色卡: .*team\/scout\/guide\.md/);
    const fallback = buildResidentPayload({ role: 'lead' }, patEnv);
    assert.equal(fallback.text, `${core.ROLE_MARK}\nlead`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isolates directory/broken file reads without losing goal/keep, blocks path traversal, and parses LS loopback addresses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-guard-'));
  try {
    const skillDir = path.join(tmp, 'broken-skill');
    fs.mkdirSync(path.join(skillDir, 'SKILL.md'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'roles', 'lead.md'), { recursive: true });
    const dirBoard = path.join(tmp, 'board-dir');
    fs.mkdirSync(dirBoard, { recursive: true });

    const env = { USERPROFILE: tmp, HOME: tmp, COMPACT_SWITCH_SKILL_DIR: skillDir };
    const payload = buildResidentPayload(
      {
        goal: '核心目标绝不因坏路径丢失',
        keep: '自留原话绝不因坏路径丢失',
        role: 'lead',
        board: dirBoard,
      },
      env
    );
    assert.match(payload.text, /核心目标绝不因坏路径丢失/);
    assert.match(payload.text, /自留原话绝不因坏路径丢失/);
    assert.doesNotMatch(payload.text, /角色卡:|进度看板:/);

    assert.equal(resolveSafeSubpath(skillDir, '../outside.md').ok, false);
    assert.equal(resolveSafeSubpath(skillDir, '/etc/passwd').ok, false);
    assert.equal(resolveSafeSubpath(skillDir, 'team/../../outside.md').ok, false);
    assert.equal(resolveSafeSubpath(skillDir, 'team/lead/ROLE.md').ok, true);

    const secretFile = path.join(tmp, 'secret.md');
    fs.writeFileSync(secretFile, 'TOP_SECRET_DO_NOT_READ', 'utf8');
    fs.mkdirSync(path.join(tmp, '.agents', 'compact-switch'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.agents', 'compact-switch', 'config.json'),
      JSON.stringify({
        skillDir,
        entryFile: '../secret.md',
        roleFilePattern: '../secret.md',
      }),
      'utf8'
    );
    const traversalPayload = buildResidentPayload({ goal: '安全目标', role: 'lead' }, { USERPROFILE: tmp, HOME: tmp });
    assert.equal(traversalPayload.text.includes('TOP_SECRET_DO_NOT_READ'), false);

    assert.deepEqual(resolveTranscriptCandidates('../escape/id', undefined, env), []);
    assert.equal(resolveTranscriptCandidates('valid-conv_01', undefined, env).length, 3);

    assert.deepEqual(parseLoopbackLsAddress('127.0.0.1:51234'), {
      protocol: 'http:',
      host: '127.0.0.1',
      port: 51234,
      basePath: '',
    });
    assert.deepEqual(parseLoopbackLsAddress('http://localhost:43100/'), {
      protocol: 'http:',
      host: 'localhost',
      port: 43100,
      basePath: '',
    });
    assert.deepEqual(parseLoopbackLsAddress('http://[::1]:43100'), {
      protocol: 'http:',
      host: '::1',
      port: 43100,
      basePath: '',
    });
    assert.throws(() => parseLoopbackLsAddress('http://192.168.1.20:43100'), /non-loopback/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ticket timeout never releases an active Antigravity step and a missing CLI trace still has a bounded fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-ticket-'));
  try {
    const convId = 'conv-ticket-unit';
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const env = {
      USERPROFILE: tmp,
      HOME: tmp,
      COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
    };

    const t0 = Date.parse('2026-11-30T08:00:00.000Z');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-30T08:00:00.000Z',
        tool_calls: [{ name: 'compact_switch_compact' }],
      }) + '\n',
      'utf8'
    );

    const st = loadSessionState(convId, env);
    st.keep = '验证空闲检测';
    const tx0 = inspectTranscript(convId, transcriptPath, env);
    const pending = armPendingCompactTicket({
      state: st,
      transcript: tx0,
      continuePrompt: '继续推进步骤 B',
      nowMs: t0,
    });
    saveSessionState(convId, st, env);

    // 1) Still on tool-call step at +1s -> waiting
    const w1 = consumePendingCompactTicket({
      conversationId: convId,
      ticket: pending.ticket,
      transcriptPath,
      nowMs: t0 + 1000,
      env,
    });
    assert.equal(w1.status, 'waiting');

    // 2) Even past the fallback delay, the existing tool call is still running.
    assert.equal(consumePendingCompactTicket({
      conversationId: convId, ticket: pending.ticket, transcriptPath, nowMs: t0 + 7000, env,
    }).status, 'waiting');
    // An independent CLI can fall back when there is no usable transcript at all.
    const rFallback = consumePendingCompactTicket({
      conversationId: convId,
      ticket: pending.ticket,
      transcriptPath: path.join(tmp, 'missing.jsonl'),
      nowMs: t0 + 7000,
      env,
    });
    assert.equal(rFallback.status, 'ready');
    assert.equal(rFallback.idleTrigger, 'timeout_fallback');
    assert.match(rFallback.slashCommand, /^\/compact /);
    assert.match(rFallback.slashCommand, /继续推进步骤 B/);
    assert.match(rFallback.slashCommand, /切勿立即重复调 compact_switch_compact/);

    // 3) Replaying the consumed ticket returns already_consumed
    const replay = consumePendingCompactTicket({
      conversationId: convId,
      ticket: pending.ticket,
      transcriptPath,
      nowMs: t0 + 8000,
      env,
    });
    assert.equal(replay.status, 'already_consumed');

    // 4) Expired unconsumed ticket (e.g. history reopened 10 minutes later) -> already_consumed (expired)
    const st2 = loadSessionState(convId, env);
    const pending2 = armPendingCompactTicket({ state: st2, transcript: tx0, nowMs: t0 });
    saveSessionState(convId, st2, env);
    const expiredRes = consumePendingCompactTicket({
      conversationId: convId,
      ticket: pending2.ticket,
      transcriptPath,
      nowMs: t0 + 600_000,
      env,
    });
    assert.equal(expiredRes.status, 'already_consumed');
    assert.equal(expiredRes.reason, 'expired');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Codex tickets require a new terminal event and the managed daemon leaves tickets untouched', async t => {
  const tmp = testDirectory(t, 'cs-terminal-');
  const id = 'codex-terminal';
  const env = { USERPROFILE: tmp, COMPACT_SWITCH_CODEX_DIR: tmp, COMPACT_SWITCH_TICKET_TTL_MS: '30000' };
  const trace = path.join(tmp, 'rollout-date-codex-terminal.jsonl');
  const append = (type, payload) => fs.appendFileSync(trace, JSON.stringify({ type, payload }) + '\n');
  const start = Date.now();
  append('event_msg', { type: 'task_started' });
  const arm = () => {
    const state = loadSessionState(id, env, 'codex');
    const pending = armPendingCompactTicket({
      state, host: 'codex', env, nowMs: start,
      transcript: inspectCodexTranscript({ threadId: id, explicitPath: trace, env }),
      cardAction: 'auto_slash_compact',
    });
    saveSessionState(id, state, env, 'codex');
    return pending.ticket;
  };
  let ticket = arm();
  const poll = nowMs => consumePendingCompactTicket({
    conversationId: id, host: 'codex', ticket, transcriptPath: trace, env, nowMs,
  });
  assert.equal(poll(start + 8000).status, 'waiting');
  append('response_item', { type: 'function_call', name: 'test' });
  assert.equal(poll(start + 20000).status, 'waiting');
  append('event_msg', { type: 'task_complete' });
  for (const managedEnv of [{ FUTUREAIDE_MANAGED_CLI: '1' }, { COMPACT_SWITCH_MANAGED_CLI: 'true' }]) {
    assert.deepEqual(await runCliAutoCompact({
      host: 'codex', id, ticket, transcriptPath: trace, env: { ...env, ...managedEnv },
    }), { ok: false, reason: 'managed_cli' });
    assert.equal(loadSessionState(id, env, 'codex').pendingCompact.consumedAt, null);
  }
  assert.equal(poll(start + 21000).status, 'ready');
  ticket = arm();
  append('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 42 } } });
  assert.equal(poll(start + 29000).status, 'waiting');
  assert.deepEqual(poll(start + 30000), { status: 'already_consumed', reason: 'expired' });
});

test('legacy manual card copy report accepts an empty ticket', t => {
  const tmp = testDirectory(t, 'cs-legacy-card-');
  const env = { ...fixtureEnv, HOME: tmp, USERPROFILE: tmp, COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state') };
  const id = 'legacy-copy';
  const state = loadSessionState(id, env);
  state.pendingCompact = { cardAction: 'manual_compact_copy' };
  saveSessionState(id, state, env);
  assert.equal(consumePendingCompactTicket({ conversationId: id, ticket: '', action: 'report', reportStatus: 'copied_slash_compact', env }).status, 'recorded');
  assert.equal(loadSessionState(id, env).pendingCompact.reportStatus, 'copied_slash_compact');
});

test('MCP server supports out-of-order LSP headers, io.modelcontextprotocol/ui, resources/list+read, and single-use ticket consumption flow', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-mcp-'));
  let child;
  try {
    const convId = 'mcp-conv-99';
    const transcriptDir = path.join(tmp, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');

    // Initial transcript: Agent is calling compact_switch_compact at step 10 (has tool_calls)
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: nowIso,
          content: '<USER_REQUEST>构建内嵌自主压缩卡片</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-carbon-high',
          created_at: nowIso,
          input_tokens: 12000,
          cache_read_tokens: 310000,
          tool_calls: [{ name: 'compact_switch_compact' }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const serverPath = path.join(ROOT, 'src', 'mcp-server.mjs');
    child = spawn(process.execPath, [serverPath], {
      cwd: tmp,
      env: {
        ...fixtureEnv,
        USERPROFILE: tmp,
        HOME: tmp,
        COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
        ANTIGRAVITY_CONVERSATION_ID: convId,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const responses = [];
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    const waitCount = async (n) => {
      const deadline = Date.now() + 5000;
      while (responses.length < n && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(responses.length >= n, true, `Expected at least ${n} responses, got ${responses.length}`);
    };

    // Send frame 1 using LSP headers with Content-Type BEFORE Content-Length!
    const sendLspCtFirst = (obj) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      const header = `Content-Type: application/vscode-jsonrpc; charset=utf8\r\nContent-Length: ${body.length}\r\n\r\n`;
      child.stdin.write(Buffer.concat([Buffer.from(header, 'latin1'), body]));
    };
    const sendLine = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);

    sendLspCtFirst({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {
          extensions: {
            'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
          },
        },
      },
    });
    sendLspCtFirst({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
    sendLine({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'ui://compact-switch/compact-card.html' },
    });
    sendLine({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    // Without a sidecar handshake, the agent must continue working and retry.
    sendLine({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'compact_switch_compact',
        _meta: { 'antigravity.google/conversation_id': convId },
        arguments: {
          role: 'lead',
          goal: '绝不丢目标',
          keep: '第一件事：核对测试结果',
          continuePrompt: '下一轮第一件事',
        },
      },
    });

    await waitCount(5);

    assert.equal(responses[0].result.serverInfo.version, PLUGIN_VERSION);
    assert.deepEqual(responses[0].result.capabilities, {
      tools: { listChanged: true }, resources: { subscribe: true, listChanged: true },
    });

    const listedRes = responses[1].result.resources;
    assert.equal(listedRes.length, 1);
    assert.equal(listedRes[0].uri, 'ui://compact-switch/compact-card.html');
    assert.equal(listedRes[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(listedRes[0]._meta.ui.prefersBorder, true);

    const readContents = responses[2].result.contents;
    assert.equal(readContents.length, 1);
    assert.equal(readContents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(readContents[0]._meta.ui.prefersBorder, true);
    assert.match(readContents[0].text, /<!DOCTYPE html>/i);
    // Validate bundled inline JS inside compact-card.html compiles cleanly and contains no external links
    const scriptMatch = readContents[0].text.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch, 'compact-card.html must embed an inline <script> bundle');
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

    const tools = responses[3].result.tools;
    assert.equal(tools.length, 3);
    const modelTools = tools.filter(tool => !tool._meta?.ui?.visibility || tool._meta.ui.visibility.includes('model'));
    assert.deepEqual(Object.fromEntries(modelTools.map(({ name, inputSchema }) => [
      name, Object.fromEntries(Object.entries(inputSchema.properties).map(([key, { type }]) => [key, type])),
    ])), {
      compact_switch_status: { role: 'string', docs: 'array', replaceDocs: 'array', goal: 'string', keep: 'string', restore: 'boolean' },
      compact_switch_compact: { role: 'string', docs: 'array', replaceDocs: 'array', goal: 'string', keep: 'string' },
    });
    for (const { description, inputSchema } of modelTools) {
      for (const value of [description, ...Object.values(inputSchema.properties).map(field => field.description)]) {
        assert.ok([...value.trim()].length > 0);
      }
    }
    const compactTool = tools.find((t) => t.name === 'compact_switch_compact');
    const ticketTool = tools.find((t) => t.name === 'compact_switch_consume_ticket');
    assert.equal(modelTools[0].inputSchema.required, undefined);
    assert.equal(compactTool.inputSchema.required, undefined);
    assert.deepEqual(Object.fromEntries(Object.entries(ticketTool.inputSchema.properties).map(([key, field]) => [key, field.type])),
      { action: 'string', ticket: 'string', conversationId: 'string', reportStatus: 'string', detail: 'string', force: 'boolean' });
    assert.deepEqual(ticketTool.inputSchema.required, ['action', 'ticket']);
    assert.deepEqual(ticketTool.inputSchema.properties.action.enum, ['poll_and_consume', 'report', 'poll_app_job']);
    assert.deepEqual(compactTool._meta.ui, {
      resourceUri: 'ui://compact-switch/compact-card.html',
      visibility: ['model', 'app'],
    });
    assert.deepEqual(ticketTool._meta.ui, { visibility: ['app'] });

    const compactCallRes = responses[4].result;
    assertWireReply(compactCallRes, `${unavailableReply}（宿主未授权执行器）`);
    assert.equal(compactCallRes._meta?.ui, undefined);
    assert.deepEqual(compactCallRes._meta[COMPACT_CARD_RESULT_META], { cardAction: 'app_auto_compact', appStatus: 'unavailable', reasonCode: 'opt_in_required', reasonText: '宿主未授权执行器' });
    const stateEnv = { COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state') };
    const armed = loadSessionState(convId, stateEnv);
    assert.equal(armed.pendingContinuePrompt, '下一轮第一件事');
    assert.equal(armed.role, 'lead');
    // A previously issued manual card can still report its empty-ticket copy.
    armed.pendingCompact = { cardAction: 'manual_compact_copy' };
    saveSessionState(convId, armed, stateEnv);
    sendLine({ jsonrpc: '2.0', id: 50, method: 'tools/call', params: {
      name: 'compact_switch_consume_ticket',
      arguments: { action: 'report', ticket: '', reportStatus: 'copied_slash_compact', conversationId: convId },
    } });
    sendLine({ jsonrpc: '2.0', id: 51, method: 'tools/call', params: {
      name: 'compact_switch_compact', _meta: { 'antigravity.google/conversation_id': convId },
      arguments: { handover: true, keep: '第一件事：核对测试结果', cleanupOld: 'keep', maxArchived: 7 },
    } });
    await waitCount(7);
    assert.equal(responses[5].result.structuredContent.status, 'recorded');
    assert.equal(responses[6].result._meta.ui.resourceUri, listedRes[0].uri);
    assertWireReply(responses[6].result, '停止后自动换新续跑');
    const sc = responses[6].result._meta[COMPACT_CARD_RESULT_META];
    assert.equal(sc.mode, 'handover');
    assert.equal(sc.cardAction, 'auto_handover_new');
    assert.deepEqual(loadSessionState(convId, stateEnv).pendingHandoverOptions, { cleanupOld: 'keep', maxArchived: 7 });
    assert.match(sc.handoverPrompt, /第一件事：核对测试结果/);
    assert.equal(typeof sc.ticket, 'string');
    assert.ok(sc.ticket.length >= 16);

    // Poll 1: Agent hasn't finished final text step yet -> must return `waiting`
    sendLine({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'compact_switch_consume_ticket',
        arguments: { action: 'poll_and_consume', ticket: sc.ticket, conversationId: convId },
      },
    });
    await waitCount(8);
    assert.equal(responses[7].result.structuredContent.status, 'waiting');
    assert.equal(consumePendingCompactTicket({
      conversationId: convId, ticket: sc.ticket, env: { ...stateEnv, USERPROFILE: tmp },
      nowMs: Date.now() + 7000, force: true,
    }).status, 'waiting');

    // Append final PLANNER_RESPONSE (status: DONE, no tool_calls) to transcript.jsonl!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-carbon-high',
        created_at: new Date().toISOString(),
        input_tokens: 13000,
        cache_read_tokens: 310000,
        content: '我已锁存压缩留言，本轮收尾，马上自动触发压缩。',
      }) + '\n',
      'utf8'
    );

    // Poll 2: Must transition to `ready` and return slashCommand!
    sendLine({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'compact_switch_consume_ticket',
        arguments: { action: 'poll_and_consume', ticket: sc.ticket, conversationId: convId },
      },
    });
    await waitCount(9);
    assert.equal(responses[8].result.structuredContent.status, 'ready');
    assert.equal(responses[8].result.structuredContent.idleTrigger, 'planner_done');
    assert.equal(responses[8].result.structuredContent.cardAction, 'auto_handover_new');
    assert.match(responses[8].result.structuredContent.handoverPrompt, /第一件事：核对测试结果/);

    // Poll 3 (simulating history reopen): Must return `already_consumed`!
    sendLine({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'compact_switch_consume_ticket',
        arguments: { action: 'poll_and_consume', ticket: sc.ticket, conversationId: convId },
      },
    });
    // Non-existent relative board path still returns clear guidance without corrupting state
    sendLine({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'compact_switch_status',
        arguments: { board: 'nonexistent/relative/STATUS.md' },
      },
    });
    await waitCount(11);
    assert.equal(responses[9].result.structuredContent.status, 'already_consumed');
    assert.equal(responses[10].result.isError, true);
    assert.match(responses[10].result.content[0].text, /绝对路径/);
    assert.ok(!responses[10].result.content[0].text.includes(tmp));
    assert.doesNotMatch(responses[10].result.content[0].text, /nonexistent|\n\s+at /);

    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.stdin.end();
    child.kill();
    await exited;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('performProactiveHandover inherits transcript.model, derives <baseName> <seq> title from GetConversation, and falls back to pro on HTTP 400', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-handover-'));
  const requests = [];
  let rejectInternalModel = true;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push({ url: req.url, headers: req.headers, body });

      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: body.conversationId,
            annotations: { title: '反重力自主压缩改造' },
          })
        );
        return;
      }

      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        if (rejectInternalModel && body.model === 'gemini-4-carbon-high') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'invalid_argument', message: 'unknown model alias' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ conversation: { id: `relay-${requests.length}` } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const env = {
      USERPROFILE: tmp,
      HOME: tmp,
      COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
      COMPACT_SWITCH_DISABLE_HANDOVER_DAEMON: '1',
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-123',
      ANTIGRAVITY_PROJECT_ID: 'proj-abc',
    };

    const state = {
      goal: '保持同模型无损接力',
      keep: '下一步：运行全量验证',
      role: 'lead',
    };
    const transcript = {
      model: 'gemini-4-carbon-high',
    };

    // Case 1: Internal model rejected with HTTP 400 -> automatically retries with `model: "pro"` (NEVER drops to flash!)
    const res1 = await performProactiveHandover({
      conversationId: 'orig-conv-1',
      state,
      transcript,
      env,
    });
    assert.equal(res1.model, 'pro');
    assert.equal(res1.title, '反重力自主压缩改造 2');
    assert.match(res1.newConversationId, /^relay-/);

    const createCalls1 = requests.filter((r) => r.url.endsWith('/CreateConversation'));
    assert.equal(createCalls1.length, 2);
    assert.equal(createCalls1[0].body.model, 'gemini-4-carbon-high');
    assert.equal(createCalls1[1].body.model, 'pro');
    assert.equal(createCalls1[1].body.title, '反重力自主压缩改造 2');
    assert.equal(createCalls1[1].body.projectId, 'proj-abc');

    const inheritedState = loadSessionState(res1.newConversationId, env);
    assert.equal(inheritedState.goal, '保持同模型无损接力');
    assert.equal(inheritedState.keep, '下一步：运行全量验证');

    // Case 2: Internal model accepted directly -> uses `gemini-4-carbon-high` on first shot
    rejectInternalModel = false;
    requests.length = 0;
    const autoGoal = '源会话首条请求';
    const res2 = await performProactiveHandover({
      conversationId: 'orig-conv-2',
      state: { ...state, goal: undefined, autoGoal },
      transcript,
      env,
    });
    assert.equal(res2.model, 'gemini-4-carbon-high');
    const createCalls2 = requests.filter((r) => r.url.endsWith('/CreateConversation'));
    assert.equal(createCalls2.length, 1);
    assert.equal(createCalls2[0].body.model, 'gemini-4-carbon-high');
    const autoInheritedState = loadSessionState(res2.newConversationId, env);
    assert.equal(autoInheritedState.goal, undefined);
    assert.equal(autoInheritedState.autoGoal, undefined);
    assert.doesNotMatch(JSON.stringify(createCalls2[0].body), /源会话首条请求/);

    const wire = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [path.join(ROOT, 'src', 'mcp-server.mjs'), '--host', 'antigravity'], {
        cwd: tmp, env, windowsHide: true, timeout: 5000,
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      });
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'compact_switch_compact', _meta: { 'antigravity.google/conversation_id': 'orig-conv-3' },
        arguments: { handover: true, keep: state.keep },
      } }) + '\n');
    });
    assertWireReply(JSON.parse(wire).result, '已换新续跑');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install.mjs generates strictly pure-ASCII .cmd/.ps1 shims safe for CJK usernames, reads ANTIGRAVITY_CONVERSATION_ID without --id, and triggers RefreshMcpServers hot-reload', async () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-inst-'));
  const cjkHome = path.join(baseTmp, '中文测试用户目录');
  let refreshReq = null;
  let refreshStatus = 200;

  const lsServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      refreshReq = {
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      };
      res.writeHead(refreshStatus, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => lsServer.listen(0, '127.0.0.1', resolve));
  const { port } = lsServer.address();

  try {
    const inst = installAntigravityCompactSwitch({ homeDir: cjkHome });
    assert.equal(inst.ok, true);
    assert.equal(inst.version, '1.6.1');
    assert.equal(fs.existsSync(path.join(inst.registrationRoot, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(inst.registrationRoot, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(inst.registrationRoot, 'mcp_config.json')), true);
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'bin', 'handover-reconciler.mjs')), true);
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'ui', 'compact-card.html')), true);
    assert.equal(fs.existsSync(inst.cmdShimPath), true);
    assert.equal(fs.existsSync(inst.ps1ShimPath), true);

    // Every single byte of compact-switch.cmd and compact-switch.ps1 MUST be pure 7-bit ASCII (< 0x80)
    const cmdBytes = fs.readFileSync(inst.cmdShimPath);
    const ps1Bytes = fs.readFileSync(inst.ps1ShimPath);
    assert.equal(
      cmdBytes.every((b) => b < 0x80),
      true,
      'compact-switch.cmd must contain strictly pure ASCII bytes so cmd.exe code pages never garble CJK paths'
    );
    assert.equal(
      ps1Bytes.every((b) => b < 0x80),
      true,
      'compact-switch.ps1 must contain strictly pure ASCII bytes'
    );

    const cmdText = cmdBytes.toString('utf8');
    assert.match(cmdText, /%USERPROFILE%\\\.agents\\compact-switch\\plugin\\bin\\compact-cli\.mjs/);
    assert.equal(cmdText.includes('中文测试'), false);

    // Seed a real Antigravity transcript for `env-conv-no-flag` and invoke WITHOUT `--id`!
    const envConvId = 'env-conv-no-flag';
    const envLogDir = path.join(
      cjkHome,
      '.gemini',
      'antigravity',
      'brain',
      envConvId,
      '.system_generated',
      'logs'
    );
    fs.mkdirSync(envLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(envLogDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-carbon-high',
        input_tokens: 18500,
        cache_read_tokens: 142000,
      }) + '\n',
      'utf8'
    );

    const cliEnv = {
      ...fixtureEnv,
      PATH: `${inst.binDir}${path.delimiter}${process.env.PATH || ''}`,
      USERPROFILE: cjkHome,
      HOME: cjkHome,
      COMPACT_SWITCH_AGY_DIR: path.join(cjkHome, 'state'),
      ANTIGRAVITY_CONVERSATION_ID: envConvId,
    };
    const storedKeep = 'keep from the environment-selected session';
    core.saveSessionState(envConvId, { keep: storedKeep }, cliEnv);
    const assertStatus = stdout => {
      const status = JSON.parse(stdout);
      assert.equal(status.ok, true);
      assert.equal(status.version, '1.6.1');
      assert.equal(status.model, 'gemini-4-carbon-high');
      assert.equal(status.contextTokens, 160500);
      assert.equal(status.hasKeep, true);
      assert.doesNotMatch(stdout, /conversationId|env-conv-no-flag/);
    };

    // Exercise each entry point without --id, using the same transcript and persisted state.
    const cliStdout = execFileSync(
      process.execPath,
      [path.join(ROOT, 'bin', 'compact-cli.mjs'), 'status'],
      { cwd: baseTmp, env: cliEnv, encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    assertStatus(cliStdout);

    if (process.platform === 'win32') {
      assertStatus(execFileSync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/c', 'compact-switch.cmd', 'status'],
        { cwd: baseTmp, env: cliEnv, encoding: 'utf8', windowsHide: true, timeout: 5000 }
      ));
      assertStatus(execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', inst.ps1ShimPath, 'status'],
        { cwd: baseTmp, env: cliEnv, encoding: 'utf8', windowsHide: true, timeout: 5000 }
      ));
    }
    assert.equal(loadSessionState(envConvId, cliEnv).keep, storedKeep);

    // Verify RefreshMcpServers hot-reload call
    const refreshOk = await refreshAntigravityMcpServer({
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-hot-reload-token',
    });
    assert.equal(refreshOk.attempted, true);
    assert.equal(refreshOk.refreshed, true);
    assert.equal(refreshReq.url, '/exa.language_server_pb.LanguageServerService/RefreshMcpServers');
    assert.deepEqual(refreshReq.body, { serverName: 'compact-switch_compact-switch' });
    assert.equal(refreshReq.headers['x-codeium-csrf-token'], 'csrf-hot-reload-token');
    assert.equal(refreshReq.headers['x-antigravity-csrf-token'], 'csrf-hot-reload-token');

    // Exercise the server failure with the fixture rather than an unrelated port.
    refreshStatus = 503;
    const refreshFail = await refreshAntigravityMcpServer({
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-hot-reload-token',
    });
    assert.equal(refreshFail.attempted, true);
    assert.equal(refreshFail.refreshed, false);
  } finally {
    await new Promise((resolve) => lsServer.close(resolve));
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('MCP card copies manual /compact, starts explicit handover or Codex compact once, and blocks history replay', async t => {
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'compact-card.html'), 'utf8');
  const scriptCode = html.match(/<script>([\s\S]*?)<\/script>/i)[1];

  function mountSimulatedCard({ onServerTool, onSendMessage, clipboard, execCommand, advanceClock = false }) {
    const winListeners = new Set();
    const sentMessages = [];

    function makeNode(tag) {
      const attrs = new Map();
      const listeners = new Map();
      const node = {
        tagName: tag.toUpperCase(),
        id: '',
        className: '',
        type: '',
        disabled: false,
        children: [],
        _text: '',
        style: {
          height: '',
          colorScheme: '',
          setProperty(k, v) {
            this[k] = v;
          },
        },
        classList: { contains: () => false },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) ?? null,
        getBoundingClientRect: () => ({ width: 560, height: 64 }),
        appendChild(child) {
          this.children.push(child);
          child.parentNode = this;
          return child;
        },
        select() {},
        remove() {
          this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        },
        replaceChildren(...kids) {
          this.children = [...kids];
          this._text = '';
        },
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        click() {
          for (const fn of listeners.get('click') || []) fn();
        },
        get textContent() {
          return this._text + this.children.map((c) => c.textContent).join(' ');
        },
        set textContent(v) {
          this._text = String(v ?? '');
          this.children = [];
        },
        findButtons() {
          const out = [];
          if (this.tagName === 'BUTTON') out.push(this);
          for (const c of this.children) out.push(...c.findButtons());
          return out;
        },
      };
      return node;
    }

    const cardRoot = makeNode('div');
    cardRoot.id = 'card-root';
    const docEl = makeNode('html');
    const bodyEl = makeNode('body');
    const headEl = makeNode('head');

    const hostWindow = {
      postMessage(msg) {
        queueMicrotask(async () => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.method === 'ui/initialize') {
            deliverToIframe({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: msg.params.protocolVersion,
                hostInfo: { name: 'AntigravityTestHost', version: '2.34.0' },
                hostCapabilities: {
                  serverTools: {},
                  message: { text: {} },
                },
                hostContext: {
                  theme: 'dark',
                  displayMode: 'inline',
                },
              },
            });
            return;
          }
          if (msg.method === 'tools/call') {
            const res = await onServerTool(msg.params);
            deliverToIframe({ jsonrpc: '2.0', id: msg.id, result: res });
            return;
          }
          if (msg.method === 'ui/message') {
            sentMessages.push(JSON.parse(JSON.stringify(msg.params)));
            const res = onSendMessage ? await onSendMessage(msg.params) : {};
            deliverToIframe({ jsonrpc: '2.0', id: msg.id, result: res });
          }
        });
      },
    };

    let simulatedTime = Date.now();
    const unrefTimeout = (fn, ms, ...rest) => {
      const simulated = advanceClock && ms > 0 && ms <= 650;
      if (simulated) simulatedTime += ms;
      const h = setTimeout(fn, simulated ? 0 : ms, ...rest);
      h.unref?.();
      return h;
    };

    const iframeWindow = {
      parent: hostWindow,
      innerWidth: 560,
      addEventListener(ev, fn) {
        if (ev === 'message') winListeners.add(fn);
      },
      removeEventListener(ev, fn) {
        if (ev === 'message') winListeners.delete(fn);
      },
      requestAnimationFrame: (cb) => unrefTimeout(cb, 0),
      setTimeout: unrefTimeout,
      clearTimeout,
    };

    const documentMock = {
      documentElement: docEl,
      body: bodyEl,
      head: headEl,
      getElementById: (id) => (id === 'card-root' ? cardRoot : null),
      createElement: (tag) => makeNode(tag),
      execCommand,
    };

    const silentConsole = {
      log() {},
      debug() {},
      info() {},
      warn() {},
      error() {},
    };

    const ctx = vm.createContext({
      window: iframeWindow,
      self: iframeWindow,
      globalThis: null,
      document: documentMock,
      navigator: { clipboard },
      Date: advanceClock ? class extends Date { static now() { return simulatedTime; } } : Date,
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      AbortController: globalThis.AbortController,
      AbortSignal: globalThis.AbortSignal,
      DOMException: globalThis.DOMException,
      MessageEvent: globalThis.MessageEvent,
      Event: globalThis.Event,
      EventTarget: globalThis.EventTarget,
      URL: globalThis.URL,
      URLSearchParams: globalThis.URLSearchParams,
      TextEncoder: globalThis.TextEncoder,
      TextDecoder: globalThis.TextDecoder,
      crypto: globalThis.crypto,
      structuredClone: globalThis.structuredClone,
      queueMicrotask: globalThis.queueMicrotask,
      requestAnimationFrame: (cb) => unrefTimeout(cb, 0),
      setTimeout: unrefTimeout,
      clearTimeout,
      Promise,
      console: silentConsole,
    });
    ctx.globalThis = ctx;
    iframeWindow.document = documentMock;

    const parseInRealm = vm.runInContext('(json) => JSON.parse(json)', ctx);
    function deliverToIframe(data) {
      const clonedData = parseInRealm(JSON.stringify(data));
      const ev = { data: clonedData, source: hostWindow, origin: 'https://host.local' };
      for (const fn of [...winListeners]) fn(ev);
    }

    new vm.Script(scriptCode).runInContext(ctx);
    return { cardRoot, sentMessages, deliverToIframe };
  }

  for (const outcome of [
    { status: 'confirmed', terminal: true, outcome: 'checkpoint', title: '已确认压缩落盘（CHECKPOINT）' },
    { status: 'confirmed', terminal: true, outcome: 'handover', title: '已确认换新会话接力' },
    { status: 'not_applied', terminal: true, reason: '本轮结束前收到新消息打断', title: '压缩未生效（未落盘 CHECKPOINT）' },
    { status: 'not_applied', terminal: true, landed: true, reason: '用户在续跑完成前接手', title: '压缩已落盘，续跑未能核实' },
  ]) {
    const { title, ...result } = outcome;
    let complete;
    let calls = 0;
    const pending = new Promise(resolve => { complete = resolve; });
    const app = mountSimulatedCard({
      onServerTool: async ({ name, arguments: args }) => {
        assert.equal(name, 'compact_switch_consume_ticket');
        assert.deepEqual(JSON.parse(JSON.stringify(args)),
          { ticket: 'fixture-ticket', conversationId: 'fixture-session', action: 'poll_app_job' });
        calls += 1;
        if (calls === 1) return { structuredContent: { status: 'waiting' } };
        await pending;
        return { structuredContent: result };
      },
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    app.deliverToIframe({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {
      content: [{ type: 'text', text: queuedReply }],
      _meta: { [COMPACT_CARD_RESULT_META]: { cardAction: 'app_auto_compact', appStatus: 'queued',
        ticket: 'fixture-ticket', conversationId: 'fixture-session' } },
    } });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.match(app.cardRoot.className, /tone-waiting/);
    assert.match(app.cardRoot.textContent, /等待本轮结束并核实 CHECKPOINT 落盘/);
    const pollDeadline = Date.now() + 2500;
    while (calls < 2 && Date.now() < pollDeadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 2);
    assert.match(app.cardRoot.className, /tone-waiting/);
    complete();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(app.cardRoot.textContent.includes(title));
    assert.match(app.cardRoot.className, result.status === 'confirmed' ? /tone-success/ : /tone-warning/);
    if (result.reason) assert.ok(app.cardRoot.textContent.includes(result.reason));
    assert.doesNotMatch(app.cardRoot.textContent, /fixture-ticket|fixture-session/);
  }

  const appHome = testDirectory(t, 'cs-card-app-');
  const appEnv = { HOME: appHome, USERPROFILE: appHome };
  const appId = 'fixture-session';
  const trace = path.join(appHome, '.gemini', 'antigravity', 'brain', appId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(trace), { recursive: true });
  const append = row => fs.appendFileSync(trace, JSON.stringify({ conversation_id: appId, status: 'DONE', ...row }) + '\n');
  append({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'task' });
  const job = core.issueAppCompactJob({ conversationId: appId, state: { keep: 'resume instructions' },
    transcript: core.readAppCompactTranscript({ conversationId: appId, env: appEnv }), env: appEnv });
  const key = { conversationId: appId, ticket: job.ticket, env: appEnv };
  const appRuntime = createMcpRuntime(core, { env: appEnv });
  const checkpoint = { step_index: 3, type: 'CHECKPOINT', source: 'SYSTEM', turn_id: 'compact-turn' };
  let traceBeforeIntermediate;
  let appPolls = 0;
  let cancelAppJob;
  const cancellation = new Promise(resolve => { cancelAppJob = resolve; });
  const app = mountSimulatedCard({
    onServerTool: async ({ name, arguments: args }) => {
      appPolls += 1;
      if (appPolls === 2) {
        assert.equal(core.updateAppCompactJob({ ...key, update: () => ({
          phase: 'compact', compactAttempt: { count: 1, watermark: 0, outcome: 'submitted' },
        }) }).status, 'ok');
        append({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/compact', turn_id: 'compact-turn' });
        traceBeforeIntermediate = fs.readFileSync(trace, 'utf8');
        append({ step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', turn_id: 'compact-turn' });
        append(checkpoint);
      }
      if (appPolls === 3) {
        assert.equal(core.updateAppCompactJob({ ...key, update: () => ({
          checkpointStepIndex: checkpoint.step_index,
        }) }).status, 'ok');
        fs.writeFileSync(trace, traceBeforeIntermediate);
        append(checkpoint);
      }
      if (appPolls === 4) await cancellation;
      return appRuntime.handleToolCall(name, args, { params: { _meta: { 'antigravity.google/conversation_id': appId } } }, { clientSupportsMcpUi: true });
    },
  });
  const waitForCard = async condition => {
    const deadline = Date.now() + 2500;
    while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(condition());
  };
  await new Promise(resolve => setTimeout(resolve, 40));
  app.deliverToIframe({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {
    content: [{ type: 'text', text: queuedReply }],
    _meta: { [COMPACT_CARD_RESULT_META]: { cardAction: 'app_auto_compact', appStatus: 'queued',
      ticket: job.ticket, conversationId: appId } },
  } });
  await waitForCard(() => app.cardRoot.textContent.includes('已确认压缩落盘'));
  assert.match(app.cardRoot.className, /tone-waiting/);
  await waitForCard(() => appPolls === 4);
  assert.match(app.cardRoot.className, /tone-waiting/);
  assert.match(app.cardRoot.textContent, /压缩.*落盘.*核实续跑/);
  assert.equal(core.updateAppCompactJob({ ...key, update: () => ({
    phase: 'cancelled', reason: 'user_intervened', finishedAtMs: Date.now(),
  }) }).status, 'ok');
  cancelAppJob();
  await waitForCard(() => app.cardRoot.className.includes('tone-neutral'));
  assert.match(app.cardRoot.textContent, /压缩已落盘，已由你接手/);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(appPolls, 4);

  // An explicit handover polls for the final response and sends target:new once.
  let pollCount = 0;
  const reports = [];
  const cardA = mountSimulatedCard({
    onServerTool: async (params) => {
      if (params.arguments.action === 'report') {
        reports.push(params.arguments);
        return { content: [{ type: 'text', text: '{"status":"recorded"}' }], structuredContent: { status: 'recorded' } };
      }
      pollCount += 1;
      if (pollCount === 1) {
        return { content: [{ type: 'text', text: '{"status":"waiting"}' }], structuredContent: { status: 'waiting' } };
      }
      return {
        content: [{ type: 'text', text: '{"status":"ready"}' }],
        structuredContent: { status: 'ready', slashCommand: '/compact 自动续跑指令', idleTrigger: 'planner_done' },
      };
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  cardA.deliverToIframe({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      content: [{ type: 'text', text: 'ok' }],
      _meta: { [COMPACT_CARD_RESULT_META]: {
        mode: 'handover',
        host: 'antigravity',
        cardAction: 'auto_handover_new',
        conversationId: 'conv-ui-a',
        ticket: 'ticket-ui-1',
        slashCommand: '/compact 自动续跑指令',
        handoverPrompt: '接力新窗正文',
        keepChars: 28,
      } },
    },
  });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cardA.sentMessages.length, 1);
  assert.deepEqual(cardA.sentMessages[0], {
    role: 'user',
    content: [{ type: 'text', text: '接力新窗正文' }],
    _meta: {
      'com.google.antigravity/message': { target: 'new' },
    },
  });
  assert.match(cardA.cardRoot.textContent, /已自动开启干净接力会话/);
  assert.equal(reports[0]?.reportStatus, 'handover_auto_sent');

  let slowPolls = 0;
  const slowCard = mountSimulatedCard({
    advanceClock: true,
    onServerTool: async ({ arguments: args }) => {
      if (args.action === 'report') return { structuredContent: { status: 'recorded' } };
      slowPolls += 1;
      return { structuredContent: { status: slowPolls < 32 ? 'waiting' : 'ready' } };
    },
  });
  await new Promise(r => setTimeout(r, 40));
  slowCard.deliverToIframe({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result',
    params: { structuredContent: {
      mode: 'handover', host: 'antigravity', cardAction: 'auto_handover_new', ticket: 'slow-handover',
      ticketTtlMs: 120000, ticketExpiresAtMs: Date.now() + 119900, handoverPrompt: 'slow handover', keepChars: 4,
    } },
  });
  const slowDeadline = Date.now() + 2500;
  while (!slowCard.sentMessages.length && Date.now() < slowDeadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(slowPolls, 32);
  assert.equal(slowCard.sentMessages.length, 1);
  assert.equal(slowCard.sentMessages[0]._meta['com.google.antigravity/message'].target, 'new');

  let expiryPolls = 0;
  const expiredCard = mountSimulatedCard({
    advanceClock: true,
    onServerTool: async () => {
      expiryPolls += 1;
      return { structuredContent: { status: 'waiting' } };
    },
  });
  await new Promise(r => setTimeout(r, 40));
  expiredCard.deliverToIframe({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result',
    params: { structuredContent: {
      mode: 'handover', host: 'antigravity', cardAction: 'auto_handover_new', ticket: 'short-lived-handover',
      ticketTtlMs: 1300, ticketExpiresAtMs: Date.now() + 1200, handoverPrompt: 'expired handover', keepChars: 4,
    } },
  });
  const expireDeadline = Date.now() + 1500;
  while (!expiredCard.cardRoot.textContent.includes('未能确认') && Date.now() < expireDeadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.match(expiredCard.cardRoot.textContent, /未能确认/);
  assert.ok(expiryPolls >= 1 && expiryPolls <= 3);
  assert.deepEqual(expiredCard.sentMessages, []);

  // Scenario A2: Codex App (`host: 'codex'`) sends `/compact` directly via `ui/message`
  const cardA2 = mountSimulatedCard({
    onServerTool: async (params) => {
      if (params.arguments?.action === 'poll_and_consume') {
        return {
          content: [{ type: 'text', text: '{"status":"ready","host":"codex","slashCommand":"/compact 自动续跑指令"}' }],
          structuredContent: { status: 'ready', host: 'codex', slashCommand: '/compact 自动续跑指令' },
        };
      }
      return { content: [{ type: 'text', text: '{"status":"recorded"}' }], structuredContent: { status: 'recorded' } };
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  cardA2.deliverToIframe({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      content: [{ type: 'text', text: 'ok' }],
      _meta: { [COMPACT_CARD_RESULT_META]: {
        mode: 'compact',
        host: 'codex',
        cardAction: 'auto_slash_compact',
        conversationId: 'conv-ui-codex',
        ticket: 'ticket-ui-codex',
        slashCommand: '/compact 自动续跑指令',
        keepChars: 28,
      } },
    },
  });
  await new Promise((r) => setTimeout(r, 950));
  assert.equal(cardA2.sentMessages.length, 1);
  assert.deepEqual(cardA2.sentMessages[0], {
    role: 'user',
    content: [{ type: 'text', text: '/compact 自动续跑指令' }],
  });
  assert.match(cardA2.cardRoot.textContent, /已自动下发 \/compact 压缩续跑指令/);

  // Scenario B: Reopened historical conversation (`already_consumed`) -> NEVER sends `/compact`!
  const cardB = mountSimulatedCard({
    onServerTool: async () => ({
      content: [{ type: 'text', text: '{"status":"already_consumed"}' }],
      structuredContent: { status: 'already_consumed' },
    }),
  });
  await new Promise((r) => setTimeout(r, 40));
  cardB.deliverToIframe({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        mode: 'handover',
        host: 'antigravity',
        cardAction: 'auto_handover_new',
        conversationId: 'conv-ui-b',
        ticket: 'ticket-history-reopen',
        slashCommand: '/compact 绝不能重发',
        keepChars: 16,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 480));
  assert.equal(cardB.sentMessages.length, 0, 'Historical reopen must NEVER replay /compact');
  assert.match(cardB.cardRoot.textContent, /不重复触发/);

  // Manual desktop compact never polls or sends a slash message. An explicit click can start handover.
  const copies = [];
  const manualCalls = [];
  let finishCopy;
  const clipboardWrite = new Promise(resolve => { finishCopy = resolve; });
  const cardC = mountSimulatedCard({
    clipboard: { writeText: value => { copies.push(value); return clipboardWrite; } },
    onServerTool: async ({ arguments: args }) => {
      manualCalls.push(args);
      return { structuredContent: { status: 'recorded' } };
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  cardC.deliverToIframe({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        mode: 'compact',
        host: 'antigravity',
        cardAction: 'manual_compact_copy',
        conversationId: 'conv-ui-c',
        slashCommand: '/compact',
        handoverPrompt: '【压缩开关 · 主动换新接力会话】测试正文',
        keepChars: 20,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 500));
  const buttons = cardC.cardRoot.findButtons();
  assert.deepEqual(buttons.map(button => button.textContent), ['复制 /compact', '改建同模新窗接力']);
  assert.deepEqual(manualCalls, []);
  assert.deepEqual(cardC.sentMessages, []);
  buttons[0].click();
  assert.equal(buttons[0].disabled, true);
  buttons[0].click();
  assert.deepEqual(copies, ['/compact']);
  assert.deepEqual(manualCalls, []);
  finishCopy();
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(copies, ['/compact']);
  assert.match(cardC.cardRoot.textContent, /已复制 \/compact/);
  assert.equal(cardC.cardRoot.findButtons()[0].disabled, false);
  assert.deepEqual(manualCalls.map(call => [call.action, call.reportStatus]), [['report', 'copied_slash_compact']]);
  assert.deepEqual(cardC.sentMessages, []);

  cardC.cardRoot.findButtons()[1].click();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(cardC.sentMessages.length, 1);
  assert.deepEqual(cardC.sentMessages[0], {
    role: 'user',
    content: [{ type: 'text', text: '【压缩开关 · 主动换新接力会话】测试正文' }],
    _meta: { 'com.google.antigravity/message': { target: 'new' } },
  });
  assert.match(cardC.cardRoot.textContent, /已启动新会话接力/);

  for (const copied of [true, false]) {
    const fallback = [];
    const card = mountSimulatedCard({
      clipboard: { writeText: async () => { throw new Error('clipboard blocked'); } },
      execCommand: command => { fallback.push(command); return copied; },
      onServerTool: async () => ({ structuredContent: { status: 'recorded' } }),
    });
    await new Promise(r => setTimeout(r, 40));
    card.deliverToIframe({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {
      structuredContent: { mode: 'compact', host: 'antigravity', keepChars: 2 },
    } });
    await new Promise(r => setTimeout(r, 20));
    card.cardRoot.findButtons()[0].click();
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(fallback, ['copy']);
    assert.match(card.cardRoot.textContent, copied ? /已复制 \/compact/ : /手敲 \/compact/);
    assert.deepEqual(card.sentMessages, []);
  }
});

test('root README stays concise as the single README and documents unified install, tools, and tests', () => {
  const readme = fs.readFileSync(path.join(ROOT, '..', 'README.md'), 'utf8');
  assert.equal(fs.existsSync(path.join(ROOT, 'README.md')), false);
  assert.match(readme, /Antigravity \/ Codex \/ Claude Code 通用/);
  assert.match(readme, /高水位[^。\n]*未自动受理[^。\n]*自调 MCP `compact_switch_compact` 或独立 Claude SDK `mcp__compact-switch__compact`/);
  assert.match(readme, /极简三要素/);
  assert.match(readme, /分批补充与跳过/);
  assert.match(readme, /空白项不在恢复卡中显示/);
  assert.match(readme, /Antigravity App 卡片排队后先显示等待[^。\n]*核实原生 `CHECKPOINT` 落盘或新会话接力后显示绿色成功/);
  assert.match(readme, /node compact-switch\/antigravity\/install\.mjs/);
  assert.match(readme, /node --test "antigravity\/tests\/\*\.test\.mjs"/);
});

test('Codex CLI & Antigravity CLI headless auto-compact daemons, rollout token reading (no cached double-count), restore:true, and COMPACT_SWITCH_MANAGED_CLI guard', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-cli-dual-'));
  const servers = [];
  try {
    const projectCwd = path.join(tmp, 'work', 'repo-alpha');
    fs.mkdirSync(projectCwd, { recursive: true });

    // Set up role card + board for verbatim `restore: true` verification
    const skillDir = path.join(tmp, '.agents', 'skills', 'team-kit');
    fs.mkdirSync(path.join(skillDir, 'roles'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '团队总入口规范', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'roles', 'reviewer.md'), '示例角色卡：严查边界漏测', 'utf8');
    const boardPath = path.join(projectCwd, 'STATUS.md');
    fs.writeFileSync(boardPath, '# 进度看板\n后端模块已提测\n# 历史归档\n略', 'utf8');

    // 1) Prepare realistic Codex rollout `.jsonl` under ~/.codex/sessions/2026/11/30/
    const threadId = '10000000-0000-7000-8000-000000000001';
    const codexSessDir = path.join(tmp, '.codex', 'sessions', '2026', '11', '30');
    fs.mkdirSync(codexSessDir, { recursive: true });
    const rolloutPath = path.join(codexSessDir, `rollout-2026-11-30T00-47-56-${threadId}.jsonl`);

    const writeRollout = (rows) =>
      fs.writeFileSync(rolloutPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const nowIso = new Date().toISOString();
    const rolloutRows = [
      {
        timestamp: nowIso,
        ordinal: 0,
        type: 'session_meta',
        payload: { session_id: threadId, id: threadId, cwd: projectCwd },
      },
      {
        timestamp: nowIso,
        ordinal: 1,
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.2-sol' } },
      },
      {
        timestamp: nowIso,
        ordinal: 2,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'UserMessage',
            content: [{ type: 'text', text: '请对 compact-switch 做全量边界审查' }],
          },
        },
      },
      {
        timestamp: nowIso,
        ordinal: 3,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            // OpenAI Responses `input_tokens` (245000) ALREADY includes `cached_input_tokens` (190000)!
            last_token_usage: { input_tokens: 245000, cached_input_tokens: 190000, output_tokens: 1200 },
          },
        },
      },
      {
        timestamp: nowIso,
        ordinal: 4,
        type: 'response_item',
        payload: { type: 'function_call', name: 'compact_switch_compact' },
      },
    ];
    writeRollout(rolloutRows);

    // Match rollout by `cwd` alone (without CODEX_THREAD_ID)!
    const codexTx = inspectCodexTranscript({ cwd: projectCwd, env: { USERPROFILE: tmp, HOME: tmp } });
    assert.equal(codexTx.exists, true);
    assert.equal(codexTx.threadId, threadId);
    assert.equal(codexTx.model, 'gpt-6.2-sol');
    assert.equal(codexTx.latestContextTokens, 245000, 'Must NOT double-add cached_input_tokens');
    assert.equal(codexTx.firstUserRequest, '请对 compact-switch 做全量审查'.replace('全量审查', '全量边界审查'));
    assert.equal(codexTx.lastStepHasToolCalls, true);

    // Prepare mock codex executables in %LOCALAPPDATA%\OpenAI\Codex\bin\<ver>\codex.exe (verify newest mtime wins)
    const localAppData = path.join(tmp, 'AppData', 'Local');
    const oldCodexDir = path.join(localAppData, 'OpenAI', 'Codex', 'bin', 'old_hash');
    const newCodexDir = path.join(localAppData, 'OpenAI', 'Codex', 'bin', 'new_hash');
    fs.mkdirSync(oldCodexDir, { recursive: true });
    fs.mkdirSync(newCodexDir, { recursive: true });
    const oldExe = path.join(oldCodexDir, 'codex.exe');
    const newExe = path.join(newCodexDir, 'codex.exe');
    fs.writeFileSync(oldExe, 'old', 'utf8');
    fs.writeFileSync(newExe, 'new', 'utf8');
    const pastTime = new Date(Date.now() - 60_000);
    fs.utimesSync(oldExe, pastTime, pastTime);
    if (process.platform === 'win32') {
      assert.equal(resolveCodexExecutable({ USERPROFILE: tmp, LOCALAPPDATA: localAppData }), newExe);
    }

    // Create portable mock CLI scripts (.mjs) to capture arguments invoked by cli-auto-compact.mjs
    const codexCaptureFile = path.join(tmp, 'codex-invoked.json');
    const agyCaptureFile = path.join(tmp, 'agy-invoked.json');
    const makeMockBin = (name, outFile) => {
      const p = path.join(tmp, `${name}.mjs`);
      fs.writeFileSync(
        p,
        `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');\n`,
        'utf8'
      );
      return p;
    };
    const mockCodexBin = makeMockBin('mock-codex', codexCaptureFile);
    const mockAgyBin = makeMockBin('mock-agy', agyCaptureFile);

    // Spawn MCP server with `--host codex` (no UI capability!) + COMPACT_SWITCH_ROLE=reviewer
    const serverPath = path.join(ROOT, 'src', 'mcp-server.mjs');
    const codexMcp = spawn(process.execPath, [serverPath, '--host', 'codex'], {
      cwd: projectCwd,
      env: {
        ...fixtureEnv,
        USERPROFILE: tmp,
        HOME: tmp,
        LOCALAPPDATA: localAppData,
        COMPACT_SWITCH_SKILL_DIR: skillDir,
        COMPACT_SWITCH_ROLE: 'reviewer',
        COMPACT_SWITCH_CODEX_EXE: mockCodexBin,
        COMPACT_SWITCH_CLI_POLL_MS: '60',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    servers.push(codexMcp);

    const codexRes = [];
    let codexBuf = '';
    codexMcp.stdout.setEncoding('utf8');
    codexMcp.stdout.on('data', (c) => {
      codexBuf += c;
      let idx;
      while ((idx = codexBuf.indexOf('\n')) !== -1) {
        const line = codexBuf.slice(0, idx).trim();
        codexBuf = codexBuf.slice(idx + 1);
        if (line) codexRes.push(JSON.parse(line));
      }
    });
    const waitCodex = async (n) => {
      const dl = Date.now() + 5000;
      while (codexRes.length < n && Date.now() < dl) await new Promise((r) => setTimeout(r, 20));
      assert.equal(codexRes.length >= n, true);
    };

    // Pure CLI initialize (no io.modelcontextprotocol/ui extension!)
    codexMcp.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} } }) + '\n'
    );
    codexMcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'compact_switch_compact',
          arguments: {
            board: boardPath,
            goal: '请对 compact-switch 做全量边界审查',
            keep: '审查已完成第 1 轮，下一步复核 TOML 幂等更新。',
          },
        },
      }) + '\n'
    );
    await waitCodex(2);

    const codexCompactOut = codexRes[1].result;
    assertWireReply(codexCompactOut, queuedReply);
    assert.equal(codexCompactOut._meta, undefined);
    assert.equal(loadSessionState(threadId, { USERPROFILE: tmp }, 'codex').role, 'reviewer', 'Must auto-fill role from COMPACT_SWITCH_ROLE');

    // Finish Codex turn by appending `task_complete` to rollout `.jsonl` -> background daemon queues `/compact`!
    rolloutRows.push({
      timestamp: new Date().toISOString(),
      ordinal: 5,
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: '本轮收尾，等待自动压缩。' },
    });
    writeRollout(rolloutRows);

    const queueDeadline = Date.now() + 4000;
    while (!fs.existsSync(codexCaptureFile) && Date.now() < queueDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(fs.existsSync(codexCaptureFile), true, 'Detached Codex CLI daemon must invoke codex queue');
    const codexArgs = JSON.parse(fs.readFileSync(codexCaptureFile, 'utf8'));
    assert.equal(codexArgs[0], 'queue');
    assert.equal(codexArgs[1], '--thread');
    assert.equal(codexArgs[2], threadId);
    assert.equal(codexArgs[3], '--message');
    assert.match(codexArgs[4], /^\/compact /);
    assert.match(codexArgs[4], /compact_switch_status\(\{ restore: true \}\)/);
    assert.equal(codexArgs[5], '--resume');

    // Verify `compact_switch_status({ restore: true })` returns 100% verbatim goal + keep + role card + board top!
    codexMcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'compact_switch_status',
          arguments: { restore: true },
        },
      }) + '\n'
    );
    await waitCodex(3);
    const restoredText = codexRes[2].result.content[0].text;
    assert.match(restoredText, /请对 compact-switch 做全量边界审查/);
    assert.match(restoredText, /审查已完成第 1 轮，下一步复核 TOML 幂等更新。/);
    assert.match(restoredText, /角色卡: .*roles\/reviewer\.md/);
    assert.match(restoredText, /进度看板: .*STATUS\.md/);
    assert.doesNotMatch(restoredText, /示例角色卡：严查边界漏测|后端模块已提测|历史归档/);

    const codexExited = new Promise((r) => codexMcp.once('exit', r));
    codexMcp.stdin.end();
    codexMcp.kill();
    await codexExited;

    // 2) Verify Antigravity CLI (`agy`) schedules its daemon through the actual
    // MCP transport, with a native conversation ID and no UI capability.
    const agyConvId = 'agy-cli-conv-77';
    const agyLogDir = path.join(
      tmp,
      '.gemini',
      'antigravity-cli',
      'brain',
      agyConvId,
      '.system_generated',
      'logs'
    );
    fs.mkdirSync(agyLogDir, { recursive: true });
    const agyTranscriptPath = path.join(agyLogDir, 'transcript.jsonl');
    const agyEnv = {
      USERPROFILE: tmp,
      HOME: tmp,
      LOCALAPPDATA: localAppData,
      COMPACT_SWITCH_AGY_EXE: mockAgyBin,
      COMPACT_SWITCH_CLI_POLL_MS: '50',
      COMPACT_SWITCH_CLI_MAX_POLLS: '80',
    };
    fs.writeFileSync(
      agyTranscriptPath,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        tool_calls: [{ name: 'compact_switch_compact' }],
      }) + '\n',
      'utf8'
    );
    const agyMcp = spawn(process.execPath, [serverPath], {
      cwd: projectCwd, env: { ...fixtureEnv, ...agyEnv, ANTIGRAVITY_CONVERSATION_ID: agyConvId },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    servers.push(agyMcp);
    const agyReplies = readline.createInterface({ input: agyMcp.stdout });
    const agyRequest = async (id, method, params) => {
      const reply = once(agyReplies, 'line', { signal: AbortSignal.timeout(4000) });
      agyMcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return JSON.parse((await reply)[0]).result;
    };
    await agyRequest(1, 'initialize', { capabilities: {} });
    const agyCompact = await agyRequest(2, 'tools/call', {
      name: 'compact_switch_compact',
      _meta: { 'antigravity.google/conversation_id': agyConvId },
      arguments: { keep: 'agy CLI 终端角色自压测试' },
    });
    fs.appendFileSync(agyTranscriptPath, JSON.stringify({
      step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: new Date().toISOString(), content: '收尾完成。',
    }) + '\n', 'utf8');
    assertWireReply(agyCompact, queuedReply);
    assert.equal(agyCompact._meta, undefined);
    const agyTicket = loadSessionState(agyConvId, agyEnv).pendingCompact.ticket;
    assert.equal(core.readAppCompactJob({ conversationId: agyConvId, env: agyEnv }), undefined);
    const agyDeadline = Date.now() + 5000;
    while (!fs.existsSync(agyCaptureFile) && Date.now() < agyDeadline) await new Promise(resolve => setTimeout(resolve, 20));
    const agyArgs = JSON.parse(fs.readFileSync(agyCaptureFile, 'utf8'));
    assert.equal(agyArgs[0], '--conversation');
    assert.equal(agyArgs[1], agyConvId);
    assert.equal(agyArgs[2], '-p');
    assert.match(agyArgs[3], /^\/compact /);
    assert.equal(agyArgs.length, 4);

    // Second run with same ticket must immediately return already_consumed
    const agyReplayRes = await runCliAutoCompact({
      host: 'antigravity',
      id: agyConvId,
      ticket: agyTicket,
      cwd: projectCwd,
      env: agyEnv,
    });
    assert.equal(agyReplayRes.ok, false);
    assert.equal(agyReplayRes.reason, 'already_consumed');

    // 3) Verify `COMPACT_SWITCH_MANAGED_CLI=1` saves state cleanly without spawning detached CLI daemon
    const managedMcp = spawn(process.execPath, [serverPath, '--host', 'codex'], {
      cwd: projectCwd,
      env: {
        ...fixtureEnv,
        USERPROFILE: tmp,
        HOME: tmp,
        COMPACT_SWITCH_MANAGED_CLI: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    servers.push(managedMcp);
    let managedOut = '';
    managedMcp.stdout.setEncoding('utf8');
    managedMcp.stdout.on('data', (c) => {
      managedOut += c;
    });
    managedMcp.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} } }) + '\n'
    );
    managedMcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'compact_switch_compact',
          arguments: { keep: '单回合托管态仅锁盘不抢占进程' },
        },
      }) + '\n'
    );
    const managedDeadline = Date.now() + 3000;
    while (managedOut.trim().split('\n').length < 2 && Date.now() < managedDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const managedLines = managedOut.trim().split('\n').map((l) => JSON.parse(l));
    assertWireReply(managedLines[1].result, unavailableReply);
    assert.equal(managedLines[1].result._meta, undefined);
    const managedExit = new Promise((r) => managedMcp.once('exit', r));
    managedMcp.stdin.end();
    managedMcp.kill();
    await managedExit;
  } finally {
    for (const server of servers) {
      if (server.exitCode === null && server.signalCode === null) {
        const exited = once(server, 'exit');
        server.kill();
        await exited;
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install.mjs repairs broken agy.cmd (C:\\Users\\??\\...), idempotently mounts ~/.codex/config.toml & skills, and never touches ~/.agents/mcp.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-codex-inst-'));
  try {
    const homeDir = path.join(tmp, '中文用户');
    const localAppData = path.join(homeDir, 'AppData', 'Local');
    const binDir = path.join(homeDir, '.local', 'bin');
    const codexDir = path.join(homeDir, '.codex');

    // 1) Simulate real `%LOCALAPPDATA%\agy\bin\agy.exe` and broken `~/.local/bin/agy.cmd` with `??`
    fs.mkdirSync(path.join(localAppData, 'agy', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(localAppData, 'agy', 'bin', 'agy.exe'), 'MZ-mock', 'utf8');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'agy.cmd'),
      '@echo off\r\n"C:\\Users\\??\\AppData\\Local\\agy\\bin\\agy.exe" %*\r\n',
      'utf8'
    );

    // 2) Simulate pre-existing `~/.codex/config.toml` with complex sections and an outdated `[mcp_servers."compact-switch"]`
    fs.mkdirSync(codexDir, { recursive: true });
    const initialToml = [
      'model = "gpt-6.2-sol"',
      'notify = [ "codex-computer-use.exe", "turn-ended" ]',
      '',
      '[projects.\'X:\\ExampleWorkspace\\example-project\']',
      'trust_level = "trusted"',
      '',
      '[mcp_servers."compact-switch"]',
      'command = "old-node"',
      'args = ["old-path.mjs"]',
      '',
      '[mcp_servers.other-tool]',
      'command = "X:\\\\ExampleNode\\\\node.exe"',
      'args = ["X:\\\\ExampleWorkspace\\\\other-tool.mjs"]',
      '',
    ].join('\r\n');
    fs.writeFileSync(path.join(codexDir, 'config.toml'), initialToml, 'utf8');
    const sharedSkillDir = path.join(homeDir, '.agents', 'skills', 'compact-switch');
    fs.mkdirSync(sharedSkillDir, { recursive: true });
    const sharedSkill = path.join(sharedSkillDir, 'SKILL.md');
    const sharedSentinel = Buffer.from('shared skill stays unchanged\r\n');
    fs.writeFileSync(sharedSkill, sharedSentinel);

    const inst1 = installAntigravityCompactSwitch({
      homeDir,
      localAppData,
      nodeExec: 'X:\\ExampleNode\\node.exe',
    });
    assert.equal(inst1.agyCmdRepaired, true);
    assert.equal(inst1.codexMounted, true);
    assert.equal(fs.existsSync(path.join(inst1.targetRoot, 'src', 'mcp-runtime.mjs')), true);
    assert.deepEqual(fs.readFileSync(sharedSkill), sharedSentinel);

    // Verify agy.cmd is repaired to pure ASCII `%LOCALAPPDATA%\agy\bin\agy.exe`
    const fixedAgyBytes = fs.readFileSync(path.join(binDir, 'agy.cmd'));
    assert.equal(fixedAgyBytes.every((b) => b < 0x80), true);
    assert.equal(
      fixedAgyBytes.toString('utf8'),
      '@echo off\r\n"%LOCALAPPDATA%\\agy\\bin\\agy.exe" %*\r\n'
    );

    // Run installer a second time to verify strict idempotency
    const inst2 = installAntigravityCompactSwitch({
      homeDir,
      localAppData,
      nodeExec: 'X:\\ExampleNode\\node.exe',
    });
    assert.equal(inst2.agyCmdRepaired, false, 'Already-repaired agy.cmd should need no second rewrite');
    assert.equal(inst2.codexMounted, true);

    const finalToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    // Preserves unrelated config intact
    assert.match(finalToml, /model = "gpt-6\.2-sol"/);
    assert.match(finalToml, /\[projects\.'X:\\ExampleWorkspace\\example-project'\]/);
    assert.match(finalToml, /\[mcp_servers\.other-tool\]/);
    // Contains exactly ONE compact-switch section with `--host`, `codex`
    const headerMatches = finalToml.match(/\[mcp_servers\.(?:compact-switch|"compact-switch")\]/g) || [];
    assert.equal(headerMatches.length, 1);
    assert.match(finalToml, /"--host", "codex"/);

    // Also test appending when section was previously absent
    const appendedToml = upsertCodexConfigToml('model = "gpt-6.2-sol"\n', {
      nodeExec: 'node',
      mcpServerPath: '/opt/cs/mcp-server.mjs',
    });
    assert.match(appendedToml, /\[mcp_servers\.compact-switch\]\ncommand = "node"\nargs = \["\/opt\/cs\/mcp-server\.mjs", "--host", "codex"\]/);

    // Verify ~/.codex/skills/compact-switch/SKILL.md synced & ~/.agents/mcp.json NEVER created
    assert.deepEqual(
      fs.readFileSync(path.join(codexDir, 'skills', 'compact-switch', 'SKILL.md')),
      fs.readFileSync(path.join(ROOT, 'skills', 'compact-switch', 'SKILL.md'))
    );
    assert.deepEqual(fs.readFileSync(sharedSkill), sharedSentinel);
    assert.equal(fs.existsSync(path.join(homeDir, '.agents', 'mcp.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('overlapping cross-process writers serialize via .lock, recover stale locks, preserve NEW-KEEP, and pure status/restore never locks or writes', async (t) => {
  const tmp = testDirectory(t, 'cs-overlapping-writers-');
  const id = 'race';
  const env = {
    ...fixtureEnv,
    USERPROFILE: tmp,
    HOME: tmp,
    COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state-agy'),
    ANTIGRAVITY_CONVERSATION_ID: id,
  };
  const runtime = createMcpRuntime(core, { env, argv: ['--host', 'antigravity'], cwd: tmp });
  await runtime.handleToolCall('compact_switch_compact', { keep: 'OLD-KEEP', mode: 'arm' });

  const dst = core.sessionFilePath(id, env);
  const lockPath = `${dst}.lock`;
  const childEnv = {
    ...env,
    CS_CORE: new URL('../src/core.mjs', import.meta.url).href,
    CS_RUNTIME: new URL('../src/mcp-runtime.mjs', import.meta.url).href,
    CS_DEST: dst, CS_RELEASE: path.join(tmp, 'release'), CS_GOAL: 'PARENT-GOAL',
  };

  // 1) Interleaved writer updates `keep` while parent writer updates `goal`
  const holder = startWriter(t, childEnv, tmp, heldStatusWriter);
  assert.equal(await holder.firstLine, 'held');
  const contender = startWriter(t, childEnv, tmp, `
    const core = await import(process.env.CS_CORE);
    const { createMcpRuntime } = await import(process.env.CS_RUNTIME);
    const rt = createMcpRuntime(core, { argv: ['--host', 'antigravity'] });
    console.log('waiting');
    const res = await rt.handleToolCall('compact_switch_compact', { keep: 'NEW-KEEP', mode: 'arm' });
    if (res.structuredContent?.keepChars !== 8) process.exitCode = 1;
  `);
  assert.equal(await contender.firstLine, 'waiting');
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(contender.child.exitCode, null);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, holder.child.pid);
  fs.writeFileSync(childEnv.CS_RELEASE, 'release');
  assert.equal(await holder.exited, 0);
  assert.equal(await contender.exited, 0);

  const merged = loadSessionState(id, env);
  assert.equal(merged.goal, 'PARENT-GOAL');
  assert.equal(merged.keep, 'NEW-KEEP');
  assert.equal(fs.existsSync(lockPath), false, 'Lock file must be released in finally');
  assert.equal(fs.existsSync(`${lockPath}.handoff`), false, 'Temporary handoff must be cleaned immediately');

  // 2) Short active lock waits and merges; stale abandoned lock is reclaimed cleanly
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAtMs: Date.now(), token: 'short-holder' }) + '\n', 'utf8');
  setTimeout(() => fs.rmSync(lockPath, { force: true }), 60).unref();
  const waiter = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        const core = await import(process.env.CS_CORE);
        const st = core.loadSessionState('race');
        st.role = 'reviewer';
        core.saveSessionState('race', st);
      `,
    ],
    { env: childEnv, cwd: tmp, stdio: 'ignore', windowsHide: true }
  );
  const [waiterCode] = await once(waiter, 'exit');
  assert.equal(waiterCode, 0);
  assert.equal(loadSessionState(id, env).role, 'reviewer');
  assert.equal(loadSessionState(id, env).keep, 'NEW-KEEP');

  fs.writeFileSync(lockPath, 'abandoned-stale-lock', 'utf8');
  const stalePast = new Date(Date.now() - 10_000);
  fs.utimesSync(lockPath, stalePast, stalePast);
  await runtime.handleToolCall('compact_switch_status', { paused: true });
  assert.equal(loadSessionState(id, env).paused, true);
  assert.equal(loadSessionState(id, env).keep, 'NEW-KEEP');
  assert.equal(fs.existsSync(lockPath), false);

  // 3) Read-only `status` and `restore` neither acquire `.lock` nor touch disk mtime
  const fixedTime = new Date(Date.now() - 5000);
  fs.utimesSync(dst, fixedTime, fixedTime);
  const beforeMtime = fs.statSync(dst).mtimeMs;
  let lockTouches = 0;
  const origOpenSync = fs.openSync;
  t.mock.method(fs, 'openSync', (target, ...rest) => {
    if (String(target).endsWith('.lock')) lockTouches += 1;
    return origOpenSync(target, ...rest);
  });
  await runtime.handleToolCall('compact_switch_status', {});
  const resText = (await runtime.handleToolCall('compact_switch_status', { restore: true })).content[0].text;
  t.mock.restoreAll();
  assert.match(resText, /NEW-KEEP/);
  assert.equal(lockTouches, 0, 'Pure read status/restore must not acquire state write lock');
  assert.equal(fs.statSync(dst).mtimeMs, beforeMtime, 'Pure read status/restore must not rewrite session file');
});

test('tickets invalidate immediately on abort, failure, user message, or foreign turn, and reject pre-arm terminal steps when armed before trace exists', async (t) => {
  const tmp = testDirectory(t, 'cs-ticket-turn-guard-');
  const emit = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  };

  function makeCodexFixture(name) {
    const sub = path.join(tmp, name);
    const id = `thread-${name}`;
    const env = {
      ...fixtureEnv,
      USERPROFILE: sub,
      HOME: sub,
      CODEX_HOME: path.join(sub, 'codex'),
      COMPACT_SWITCH_CODEX_DIR: path.join(sub, 'state-codex'),
      CODEX_THREAD_ID: id,
    };
    const rt = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: sub });
    const log = path.join(env.CODEX_HOME, 'sessions', `rollout-2026-11-30T08-00-00-${id}.jsonl`);
    const stamp = Date.now();
    const event = (type, turn, offset, extra = {}) =>
      emit(log, { timestamp: new Date(stamp + offset).toISOString(), type: 'event_msg', payload: { type, turn_id: turn, ...extra } });
    const arm = async () =>
      (await rt.handleToolCall('compact_switch_compact', { keep: 'review keep' }, undefined, { clientSupportsMcpUi: true }))
        .structuredContent.ticket;
    const poll = async (ticket) =>
      (await rt.handleToolCall('compact_switch_consume_ticket', { conversationId: id, ticket, action: 'poll_and_consume' }))
        .structuredContent.status;
    return { env, id, log, stamp, event, arm, poll };
  }

  // 1) Codex `foreignTurn`: abort on turn A invalidates ticket permanently; turn B completion cannot release it
  {
    const f = makeCodexFixture('other-turn');
    f.event('task_started', 'A', -10);
    const ticket = await f.arm();
    f.event('turn_aborted', 'A', 1);
    assert.equal(await f.poll(ticket), 'already_consumed');
    f.event('task_started', 'B', 2);
    assert.equal(await f.poll(ticket), 'already_consumed');
    f.event('task_complete', 'B', 3);
    assert.equal(await f.poll(ticket), 'already_consumed');
  }

  // 2) Codex user_message / UserMessage after arm invalidates ticket immediately
  for (const [tag, rowFn] of [
    ['codex-user-msg', (ts) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: 'next prompt' } })],
    [
      'codex-item-user',
      (ts) => ({
        timestamp: ts,
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'next prompt' }] } },
      }),
    ],
  ]) {
    const f = makeCodexFixture(tag);
    f.event('task_started', 'A', -10);
    const ticket = await f.arm();
    emit(f.log, rowFn(new Date(f.stamp + 5).toISOString()));
    assert.equal(await f.poll(ticket), 'already_consumed');
  }

  // 3) Codex `lateOldTerminal`: trace missing at arm (`armedAtStepIndex < 0`), 60s-old terminal arrives later -> stays `waiting`
  {
    const f = makeCodexFixture('late-trace');
    const ticket = await f.arm();
    f.event('task_started', 'OLD', -120_000);
    f.event('task_complete', 'OLD', -60_000);
    assert.equal(await f.poll(ticket), 'waiting');
    // Once a real post-arm terminal arrives, it transitions to `ready`
    f.event('task_started', 'CURRENT', 10);
    f.event('task_complete', 'CURRENT', 20);
    assert.equal(await f.poll(ticket), 'ready');
  }

  // 4) Antigravity USER_INPUT, CANCELLED/CANCELED/FAILED/ABORTED steps, and pre-arm terminal timestamp guard
  for (const terminalFailure of ['USER_INPUT', 'CANCELLED', 'CANCELED', 'FAILED', 'ABORTED']) {
    const sub = path.join(tmp, `agy-${terminalFailure}`);
    const id = `conv-${terminalFailure}`;
    const env = { ...fixtureEnv, USERPROFILE: sub, HOME: sub, COMPACT_SWITCH_AGY_DIR: sub, ANTIGRAVITY_CONVERSATION_ID: id };
    const log = core.resolveTranscriptCandidates(id, undefined, env)[0];
    const t0 = Date.now();
    emit(log, {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0 - 10).toISOString(),
      tool_calls: [{ name: 'compact_switch_compact' }],
    });
    const rt = createMcpRuntime(core, { env, argv: ['--host', 'antigravity'], cwd: sub });
    const armed = await rt.handleToolCall(
      'compact_switch_compact',
      { keep: 'handover keep', mode: 'handover' },
      undefined,
      { clientSupportsMcpUi: true }
    );
    if (terminalFailure === 'USER_INPUT') {
      emit(log, {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: new Date(t0 + 5).toISOString(),
        content: '<USER_REQUEST>stop and do something else</USER_REQUEST>',
      });
    } else {
      emit(log, {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: terminalFailure,
        created_at: new Date(t0 + 5).toISOString(),
      });
    }
    const polled = consumePendingCompactTicket({ conversationId: id, ticket: armed.structuredContent.ticket, env });
    assert.equal(polled.status, 'already_consumed');
  }

  {
    const sub = path.join(tmp, 'agy-late-old');
    const id = 'conv-late-old';
    const env = { ...fixtureEnv, USERPROFILE: sub, HOME: sub, COMPACT_SWITCH_AGY_DIR: sub, ANTIGRAVITY_CONVERSATION_ID: id };
    const log = core.resolveTranscriptCandidates(id, undefined, env)[0];
    const rt = createMcpRuntime(core, { env, argv: ['--host', 'antigravity'], cwd: sub });
    const armed = await rt.handleToolCall(
      'compact_switch_compact',
      { keep: 'handover keep', mode: 'handover' },
      undefined,
      { clientSupportsMcpUi: true }
    );
    const armedAt = loadSessionState(id, env).pendingCompact.createdAtMs;
    emit(log, {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(armedAt - 60_000).toISOString(),
      content: 'stale previous turn',
    });
    assert.equal(consumePendingCompactTicket({ conversationId: id, ticket: armed.structuredContent.ticket, env }).status, 'waiting');
    emit(log, {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(armedAt + 1).toISOString(),
      content: 'current turn finished',
    });
    assert.equal(consumePendingCompactTicket({ conversationId: id, ticket: armed.structuredContent.ticket, env }).status, 'ready');
  }
});

test('PreInvocation ignores non-succeeded checkpoints and ordinary user fenced or prose summary quotes', async (t) => {
  const tmp = testDirectory(t, 'cs-checkpoint-envelope-');
  const hookRunner = path.join(ROOT, 'hooks', 'hook-runner.mjs');
  const emit = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  };

  function makeHookCase(id) {
    const sub = path.join(tmp, id);
    const env = {
      ...fixtureEnv,
      USERPROFILE: sub,
      HOME: sub,
      COMPACT_SWITCH_AGY_DIR: path.join(sub, 'state'),
      ANTIGRAVITY_CONVERSATION_ID: id,
    };
    const log = core.resolveTranscriptCandidates(id, undefined, env)[0];
    const rt = createMcpRuntime(core, { env, argv: ['--host', 'antigravity'], cwd: sub });
    const runHook = (extras = {}) => {
      const raw = execFileSync(process.execPath, [hookRunner], {
        encoding: 'utf8',
        timeout: 5000,
        input: JSON.stringify({ conversation_id: id, transcript_path: log, last_user_input: '', ...extras }),
        env,
        windowsHide: true,
      });
      return JSON.parse(raw).injectSteps?.some(step => step.systemMessage.systemMessage.includes(core.KEEP_MARK)) ?? false;
    };
    return {
      env,
      log,
      planner: (ix, tokens) => emit(log, { step_index: ix, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: tokens }),
      row: (ix, type, extras = {}) => emit(log, { step_index: ix, type, ...extras }),
      arm: () => rt.handleToolCall('compact_switch_compact', { keep: 'KEEP', continuePrompt: 'NEXT-STEP' },
        { params: { _meta: { 'antigravity.google/conversation_id': id } } }, { clientSupportsMcpUi: true }),
      hook: runHook,
      state: () => loadSessionState(id, env),
    };
  }

  for (const status of ['RUNNING', 'PENDING', 'IN_PROGRESS', 'CANCELLED', 'CANCELED', 'FAILED', 'ERROR', 'ABORTED']) {
    const f = makeHookCase(`chk-${status}`);
    f.planner(10, 180_000);
    await f.arm();
    f.row(11, 'CHECKPOINT', { status, input_tokens: 210_000 });
    assert.equal(f.hook(), false, `Checkpoint with status=${status} must not restore resident content`);
    assert.equal(f.state().compactionCount, 0);
    assert.equal(f.state().pendingContinuePrompt, 'NEXT-STEP');
  }

  for (const okStatus of [undefined, 'DONE', 'COMPLETED', 'SUCCESS', 'OK']) {
    const label = okStatus ?? 'UNSET';
    const f = makeHookCase(`chk-ok-${label}`);
    f.planner(10, 180_000);
    await f.arm();
    f.row(11, 'CHECKPOINT', okStatus ? { status: okStatus } : {});
    assert.equal(f.hook(), true, `Checkpoint with status=${label} must restore resident content`);
    assert.equal(f.state().compactionCount, 1);
    assert.equal(f.state().pendingContinuePrompt, undefined);
  }

  // Ordinary user messages containing fenced code blocks or prose references (even without <USER_REQUEST>)
  const fence = '```';
  const ordinarySamples = [
    ['Please explain this sample:', `${fence}xml`, '<CONTEXT_SUMMARY>documentation example</CONTEXT_SUMMARY>', fence].join('\n'),
    ['Why did the log print:', `${fence}md`, '# Resuming from a compaction', fence].join('\n'),
    '> <CONTEXT_SUMMARY>quoted block</CONTEXT_SUMMARY>',
    '<USER_REQUEST><CONTEXT_SUMMARY>wrapped user text</CONTEXT_SUMMARY></USER_REQUEST>',
  ];
  for (const [idx, content] of ordinarySamples.entries()) {
    const f = makeHookCase(`ordinary-quote-${idx}`);
    f.planner(10, 180_000);
    await f.arm();
    f.row(11, 'USER_INPUT', { source: 'USER_EXPLICIT', content });
    assert.equal(f.hook({ last_user_input: content }), false);
    assert.equal(f.state().compactionCount, 0);
    assert.equal(f.state().pendingContinuePrompt, 'NEXT-STEP');
  }
});

test('delayed smaller-index CHECKPOINT never double-injects, and any completed normal PLANNER_RESPONSE unlocks the next compaction even with identical summary', async (t) => {
  const tmp = testDirectory(t, 'cs-cycle-dedup-');
  const hookRunner = path.join(ROOT, 'hooks', 'hook-runner.mjs');
  const envelope = (body) => `<CONTEXT_SUMMARY>${body}</CONTEXT_SUMMARY>`;
  const emit = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  };

  function makeCycleFixture(id) {
    const sub = path.join(tmp, id);
    const env = {
      ...fixtureEnv,
      USERPROFILE: sub,
      HOME: sub,
      COMPACT_SWITCH_AGY_DIR: path.join(sub, 'state'),
      ANTIGRAVITY_CONVERSATION_ID: id,
    };
    const log = core.resolveTranscriptCandidates(id, undefined, env)[0];
    const rt = createMcpRuntime(core, { env, argv: ['--host', 'antigravity'], cwd: sub });
    const hook = (extras = {}) => {
      const raw = execFileSync(process.execPath, [hookRunner], {
        encoding: 'utf8',
        timeout: 5000,
        input: JSON.stringify({ conversation_id: id, transcript_path: log, last_user_input: '', ...extras }),
        env,
        windowsHide: true,
      });
      return JSON.parse(raw).injectSteps?.some(step => step.systemMessage.systemMessage.includes(core.KEEP_MARK)) ?? false;
    };
    return {
      env,
      log,
      planner: (ix, tokens) => emit(log, { step_index: ix, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Work complete', ...(tokens !== undefined ? { input_tokens: tokens } : {}) }),
      row: (ix, type, extras = {}) => emit(log, { step_index: ix, type, ...extras }),
      arm: () => rt.handleToolCall('compact_switch_compact', { keep: 'KEEP', continuePrompt: 'NEXT-STEP' },
        { params: { _meta: { 'antigravity.google/conversation_id': id } } }, { clientSupportsMcpUi: true }),
      hook,
      state: () => loadSessionState(id, env),
    };
  }

  // 1) `oneCycleDelayedCheckpoint`: summary restores first, step 12 completes, late step 11 CHECKPOINT must NOT re-inject
  {
    const f = makeCycleFixture('delayed-checkpoint');
    f.planner(10, 180_000);
    await f.arm();
    assert.equal(f.hook({ summary: envelope('same cycle') }), true);
    f.planner(12, 65_000);
    assert.equal(f.hook(), false);
    f.row(11, 'CHECKPOINT', { status: 'DONE' });
    assert.equal(f.hook(), false);
    assert.equal(f.state().compactionCount, 1);
    assert.equal(inspectTranscript('delayed-checkpoint', f.log, f.env).latestContextTokens, 65_000);
  }

  // 2) `twoCycles_unmetered`: completed PLANNER_RESPONSE without input_tokens still unlocks second independent compaction
  {
    const f = makeCycleFixture('two-cycles-unmetered');
    f.planner(10, 180_000);
    await f.arm();
    assert.equal(f.hook({ summary: envelope('first') }), true);
    f.planner(12, undefined);
    assert.equal(f.hook(), false);
    assert.equal(f.hook({ summary: envelope('different') }), true);
    assert.equal(f.state().compactionCount, 2);
  }

  // 3) `twoCycles_same-summary`: identical summary text in next cycle (with or without intermediate empty hook) injects again
  for (const runIntermediateHook of [true, false]) {
    const f = makeCycleFixture(`two-cycles-same-${runIntermediateHook}`);
    f.planner(10, 180_000);
    await f.arm();
    assert.equal(f.hook({ summary: envelope('first') }), true);
    f.planner(12, 65_000);
    if (runIntermediateHook) assert.equal(f.hook(), false);
    assert.equal(f.hook({ summary: envelope('first') }), true);
    assert.equal(f.state().compactionCount, 2);
  }
});

test('FutureAide migrates the current turn within a task, ignores unowned legacy state and supports read-only sandboxes', async (t) => {
  const tmp = testDirectory(t, 'cs-fa-durable-upgrade-');
  const emit = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  };
  const makeEnv = (root, run, agentId = 'reviewer', turnSubdir = run) => {
    const turnDir = path.join(root, turnSubdir);
    fs.mkdirSync(turnDir, { recursive: true });
    return {
      ...fixtureEnv,
      USERPROFILE: root,
      HOME: root,
      CODEX_HOME: path.join(root, 'codex'),
      COMPACT_SWITCH_CODEX_DIR: path.join(root, 'state-codex'),
      FUTUREAIDE_MANAGED_CLI: '1',
      FUTUREAIDE_MANAGED_TARGET: 'codex-cli',
      FUTUREAIDE_TURN_DIR: turnDir,
      FUTUREAIDE_PARENT_AGENT_ID: agentId,
      FUTUREAIDE_PARENT_TASK_ID: 'same-task',
      FUTUREAIDE_RUN_ID: run,
    };
  };
  const restoreHas = async (env, needle) => {
    const rt = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: env.USERPROFILE });
    const res = await rt.handleToolCall('compact_switch_status', { restore: true });
    return res.content[0].text.includes(needle);
  };

  // 1) `migration`: first turn writes to temporary key -> native ID arrives -> persisted to `${id}.json` -> survives next run resume
  {
    const sub = path.join(tmp, 'migration');
    const env1 = makeEnv(sub, 'first');
    const threadId = 'resumed-thread';
    const rt1 = createMcpRuntime(core, { env: env1, argv: ['--host', 'codex'], cwd: sub });
    await rt1.handleToolCall('compact_switch_compact', { keep: 'SURVIVE-RESUME', mode: 'arm' });
    emit(path.join(env1.FUTUREAIDE_TURN_DIR, 'state.json'), { threadId });

    assert.equal(await restoreHas(env1, 'SURVIVE-RESUME'), true);
    assert.equal(fs.existsSync(core.sessionFilePath(threadId, env1, 'codex')), true);

    const env2 = makeEnv(sub, 'next');
    emit(path.join(env2.FUTUREAIDE_TURN_DIR, 'turn.json'), { threadId, resume: true });
    assert.equal(await restoreHas(env2, 'SURVIVE-RESUME'), true);
  }

  // 2) A legacy turn hint does not establish task ownership before or after init.
  {
    const sub = path.join(tmp, 'upgrade');
    const env = makeEnv(sub, 'identical', 'upgrade', 'turn');
    const legacyFile = core.sessionFilePath('fa-upgrade', { ...env, FUTUREAIDE_MANAGED_CLI: undefined }, 'codex');
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        conversationId: 'fa-upgrade',
        host: 'codex',
        keep: 'KEEP-AT-UPGRADE',
        keepUpdatedAt: new Date().toISOString(),
        futureAideTurnDir: env.FUTUREAIDE_TURN_DIR,
      }) + '\n',
      'utf8'
    );

    // Before native threadId appears (using new scoped temporary key)
    assert.equal(await restoreHas(env, 'KEEP-AT-UPGRADE'), false);
    // After native threadId appears in state.json
    emit(path.join(env.FUTUREAIDE_TURN_DIR, 'state.json'), { threadId: 'upgrade-thread' });
    assert.equal(await restoreHas(env, 'KEEP-AT-UPGRADE'), false);
    assert.equal(fs.existsSync(core.sessionFilePath('upgrade-thread', env, 'codex')), false);

    // Unrelated turnDir must NOT inherit legacy `fa-other.json`
    const foreignLegacyEnv = makeEnv(sub, 'other-run', 'isolated', 'turn-b');
    const wrongTurnLegacy = core.sessionFilePath('fa-isolated', { ...foreignLegacyEnv, FUTUREAIDE_MANAGED_CLI: undefined }, 'codex');
    fs.writeFileSync(
      wrongTurnLegacy,
      JSON.stringify({
        conversationId: 'fa-isolated',
        host: 'codex',
        keep: 'WRONG-TURN-KEEP',
        futureAideTurnDir: path.join(sub, 'turn-a'),
      }) + '\n',
      'utf8'
    );
    assert.equal(await restoreHas(foreignLegacyEnv, 'WRONG-TURN-KEEP'), false);
  }

  // 3) Read-only sandbox upgrade still returns merged state in-memory without throwing
  {
    const sub = path.join(tmp, 'ro-upgrade');
    const env = makeEnv(sub, 'ro-run', 'ro-agent', 'ro-turn');
    const rt = createMcpRuntime(core, { env, argv: ['--host', 'codex'], cwd: sub });
    await rt.handleToolCall('compact_switch_compact', { keep: 'RO-UPGRADE-KEEP', mode: 'arm' });
    emit(path.join(env.FUTUREAIDE_TURN_DIR, 'state.json'), { threadId: 'ro-native-id' });

    const roOut = execFileSync(
      process.execPath,
      [
        '--permission',
        '--allow-fs-read=*',
        '--input-type=module',
        '-e',
        `
          const core = await import(${JSON.stringify(new URL('../src/core.mjs', import.meta.url).href)});
          const { createMcpRuntime } = await import(${JSON.stringify(new URL('../src/mcp-runtime.mjs', import.meta.url).href)});
          const rt = createMcpRuntime(core, { argv: ['--host', 'codex'] });
          const res = await rt.handleToolCall('compact_switch_status', { restore: true });
          console.log(res.content[0].text);
        `,
      ],
      { env, cwd: sub, encoding: 'utf8', timeout: 5000, windowsHide: true }
    );
    assert.match(roOut, /RO-UPGRADE-KEEP/);
    assert.equal(fs.existsSync(core.sessionFilePath('ro-native-id', env, 'codex')), false);
  }
});

test('writable entrypoints prune expired .consumed ticket receipts across sessions without waiting for another consumption on the same session', async (t) => {
  const tmp = testDirectory(t, 'cs-receipt-prune-');
  const env = {
    ...fixtureEnv,
    USERPROFILE: tmp,
    HOME: tmp,
    COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
    COMPACT_SWITCH_TICKET_TTL_MS: '60',
  };
  const t0 = Date.now();
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0 + 5).toISOString(),
    }) + '\n',
    'utf8'
  );

  // Session A arms & consumes a 60ms TTL ticket
  const stA = loadSessionState('conv-a', env);
  stA.keep = 'keep A';
  const ticketA = armPendingCompactTicket({ state: stA, nowMs: t0, env });
  saveSessionState('conv-a', stA, env, 'antigravity', t0);
  assert.equal(
    consumePendingCompactTicket({ conversationId: 'conv-a', ticket: ticketA.ticket, transcriptPath, nowMs: t0 + 10, env }).status,
    'ready'
  );
  const receiptsDirA = `${core.sessionFilePath('conv-a', env)}.tickets`;
  assert.equal(fs.existsSync(receiptsDirA), true);
  assert.equal(fs.readdirSync(receiptsDirA).filter((n) => n.endsWith('.consumed')).length, 1);

  // Session C arms & consumes a long-lived ticket (must NOT be pruned early)
  const longEnv = { ...env, COMPACT_SWITCH_TICKET_TTL_MS: '120000' };
  const stC = loadSessionState('conv-c', longEnv);
  stC.keep = 'keep C';
  const ticketC = armPendingCompactTicket({ state: stC, nowMs: t0, env: longEnv });
  saveSessionState('conv-c', stC, longEnv, 'antigravity', t0);
  assert.equal(
    consumePendingCompactTicket({ conversationId: 'conv-c', ticket: ticketC.ticket, transcriptPath, nowMs: t0 + 10, env: longEnv })
      .status,
    'ready'
  );
  const receiptsDirC = `${core.sessionFilePath('conv-c', longEnv)}.tickets`;
  assert.equal(fs.readdirSync(receiptsDirC).filter((n) => n.endsWith('.consumed')).length, 1);

  // Past expiry of Session A (+70ms): an unrelated writable action on Session B prunes Session A's expired receipt!
  const stB = loadSessionState('conv-b', env);
  stB.keep = 'keep B';
  saveSessionState('conv-b', stB, env, 'antigravity', t0 + 70);

  assert.equal(fs.existsSync(receiptsDirA), false, 'Expired .consumed receipt and empty .tickets dir must be pruned cross-session');
  assert.equal(
    consumePendingCompactTicket({ conversationId: 'conv-a', ticket: ticketA.ticket, transcriptPath, nowMs: t0 + 70, env }).status,
    'already_consumed'
  );
  assert.equal(fs.readdirSync(receiptsDirC).filter((n) => n.endsWith('.consumed')).length, 1, 'Unexpired receipt must remain intact');

  // Also verify direct post-expiry poll on a session prunes its own expired receipt immediately
  const stD = loadSessionState('conv-d', env);
  stD.keep = 'keep D';
  const ticketD = armPendingCompactTicket({ state: stD, nowMs: t0, env });
  saveSessionState('conv-d', stD, env, 'antigravity', t0);
  assert.equal(
    consumePendingCompactTicket({ conversationId: 'conv-d', ticket: ticketD.ticket, transcriptPath, nowMs: t0 + 10, env }).status,
    'ready'
  );
  const receiptsDirD = `${core.sessionFilePath('conv-d', env)}.tickets`;
  assert.equal(fs.existsSync(receiptsDirD), true);
  assert.equal(
    consumePendingCompactTicket({ conversationId: 'conv-d', ticket: ticketD.ticket, transcriptPath, nowMs: t0 + 70, env }).status,
    'already_consumed'
  );
  assert.equal(fs.existsSync(receiptsDirD), false);
});

test('SessionStart never steals one-shot post-CHECKPOINT recovery or pendingContinuePrompt before PreInvocation runs', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-sessionstart-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const convId = 'conv-sessionstart-guard';
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  const env = {
    ...fixtureEnv,
    USERPROFILE: tmp,
    HOME: tmp,
    COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
  };

  const st = loadSessionState(convId, env);
  st.goal = '不可丢失总目标';
  st.keep = 'KEEP-VERBATIM-9527';
  st.pendingContinuePrompt = '压后第一拍报出暗号';
  saveSessionState(convId, st, env);

  const rows = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n初始任务\n</USER_REQUEST>' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 15000, cache_read_tokens: 0, content: 'ACK' },
    { step_index: 7, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', input_tokens: 3000, cache_read_tokens: 15000, content: '# Resuming from a compaction\nSummary...' },
    { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 12000, cache_read_tokens: 0, content: 'Summary done' },
  ];
  fs.writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  // 1) SessionStart runs first when resuming conversation -> MUST return {} and preserve pending recovery!
  const onStart = evaluateHookPayload(
    { hookEventName: 'SessionStart', conversationId: convId, transcriptPath },
    env
  );
  assert.deepEqual(onStart, {});
  const afterStart = loadSessionState(convId, env);
  assert.equal(afterStart.compactionCount, 0);
  assert.equal(afterStart.pendingContinuePrompt, '压后第一拍报出暗号');

  // 2) PreInvocation runs 100ms later -> MUST inject verbatim goal + keep + pendingContinuePrompt!
  const onPre = evaluateHookPayload(
    { hookEventName: 'PreInvocation', conversationId: convId, transcriptPath, lastUserInput: '继续' },
    env
  );
  assert.equal(onPre.injectSteps?.length, 1);
  assert.equal('metadata' in onPre.injectSteps[0].systemMessage, false, 'Must omit systemMessage.metadata to avoid Antigravity protojson rejection');
  const injected = onPre.injectSteps[0].systemMessage.systemMessage;
  assert.match(injected, /KEEP-VERBATIM-9527/);
  assert.match(injected, /压后第一拍报出暗号/);
  assert.equal(loadSessionState(convId, env).compactionCount, 1);
});

test('handover owner IDs use the local conversation namespace, titles increment and prompts delegate cleanup', () => {
  const sampleId = 'AAAAAAAA-0000-4000-A000-000000000002';
  const expectedOwner =
    'owner-' +
    createHash('sha256').update(`antigravity:local:${sampleId.toLowerCase()}`).digest('hex').slice(0, 32);
  assert.equal(core.antigravityOwnerIdFor(sampleId), expectedOwner);

  const prompt = core.buildHandoverPrompt({
    conversationId: sampleId,
    state: { goal: '总目标不丢', keep: '下一步：核验团队过户' },
    env: fixtureEnv,
  });
  assert.match(prompt, new RegExp(`futureaide_team\\(\\{\\s*action:\\s*"adopt",\\s*target:\\s*"${expectedOwner}"\\s*\\}\\)`));
  assert.equal(/finish-handover|reconcile-handover|run_command/.test(prompt), false, 'buildHandoverPrompt must NEVER ask model to run CLI cleanup');

  assert.deepEqual(core.parseConversationBaseNameAndSeq('Foo Bar'), { baseName: 'Foo Bar', seq: 1 });
  assert.deepEqual(core.parseConversationBaseNameAndSeq('Foo Bar 2'), { baseName: 'Foo Bar', seq: 2 });
  assert.deepEqual(core.parseConversationBaseNameAndSeq('Foo Bar 99'), { baseName: 'Foo Bar', seq: 99 });
  assert.deepEqual(core.parseConversationBaseNameAndSeq('Foo Bar 100'), { baseName: 'Foo Bar 100', seq: 1 });
  assert.deepEqual(core.parseConversationBaseNameAndSeq('[续] [续] [续] Foo Bar'), { baseName: 'Foo Bar', seq: 1 });
  assert.deepEqual(core.parseConversationBaseNameAndSeq('📬 [续] Foo Bar 4'), { baseName: 'Foo Bar', seq: 4 });
  assert.deepEqual(core.parseConversationBaseNameAndSeq('2026'), { baseName: '2026', seq: 1 });
  assert.deepEqual(core.parseConversationBaseNameAndSeq('2026 3'), { baseName: '2026', seq: 3 });

  // Only trailing 2..99 (no leading zero) counts as handover sequence:
  // Fix Bug 2026 -> Fix Bug 2026 2 -> Fix Bug 2026 3; Sprint 1 -> Sprint 1 2 -> Sprint 1 3; Issue 02 -> Issue 02 2
  assert.deepEqual(core.parseConversationBaseNameAndSeq('Fix Bug 2026'), { baseName: 'Fix Bug 2026', seq: 1 });
  assert.equal(core.nextConversationTitle('Fix Bug 2026'), 'Fix Bug 2026 2');
  assert.equal(core.nextConversationTitle('Fix Bug 2026 2'), 'Fix Bug 2026 3');
  assert.deepEqual(core.parseConversationBaseNameAndSeq('Sprint 1'), { baseName: 'Sprint 1', seq: 1 });
  assert.equal(core.nextConversationTitle('Sprint 1'), 'Sprint 1 2');
  assert.equal(core.nextConversationTitle('Sprint 1 2'), 'Sprint 1 3');
  assert.deepEqual(core.parseConversationBaseNameAndSeq('Issue 02'), { baseName: 'Issue 02', seq: 1 });
  assert.equal(core.nextConversationTitle('Issue 02'), 'Issue 02 2');

  // Sub-millisecond nanosecond deterministic string comparison (.slice(0, 9).padEnd(9, '0'))
  assert.equal(
    core.compareConversationCreateTimeDesc(
      { metadata: { createTime: '2026-12-01T06:30:00.500123456Z' } },
      { metadata: { createTime: '2026-12-01T06:30:00.5009Z' } }
    ) > 0,
    true
  );
  assert.equal(
    core.compareConversationCreateTimeDesc(
      { metadata: { createTime: '2026-12-01T06:30:00.500900000999Z' } },
      { metadata: { createTime: '2026-12-01T06:30:00.5009Z' } }
    ),
    0
  );

  let title = 'Foo Bar';
  const chainTitles = [title];
  for (let i = 0; i < 4; i += 1) {
    title = core.nextConversationTitle(title);
    chainTitles.push(title);
  }
  assert.deepEqual(chainTitles, ['Foo Bar', 'Foo Bar 2', 'Foo Bar 3', 'Foo Bar 4', 'Foo Bar 5']);
  assert.equal(core.nextConversationTitle('[续] [续] 历史遗留标题'), '历史遗留标题 2');
});

test('5-generation handover chain C1->C2->C3->C4->C5 silently archives predecessors, retains newest 3 archived by createTime, deletes C1 + local state, and never touches unrelated or cross-project chats', async (t) => {
  const tmp = testDirectory(t, 'cs-5gen-handover-');
  const convStore = new Map();
  const deletedLog = [];
  let seqClock = 0;

  const mkTime = () => {
    seqClock += 1;
    // Deliberately share the same millisecond across consecutive items to exercise nanosecond sorting!
    return `2026-12-01T06:30:00.500${String(seqClock).padStart(6, '0')}Z`;
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const reply = (code, payload) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        const id = body._testId || `conv-${convStore.size + 1}`;
        const rec = {
          id,
          metadata: {
            createTime: mkTime(),
            projectId: body.projectId || 'outside-of-project',
            rootConversationId: id,
          },
          annotations: {
            ...(body.title ? { title: body.title } : {}),
          },
          state: { runState: 'RUN_STATE_IDLE' },
        };
        convStore.set(id, rec);
        reply(200, { conversation: structuredClone(rec) });
        return;
      }

      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const rec = convStore.get(body.conversationId);
        if (!rec) {
          reply(404, { code: 'not_found', message: `conversation ${body.conversationId} not found` });
          return;
        }
        reply(200, structuredClone(rec));
        return;
      }

      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        const rec = convStore.get(body.conversationId);
        if (!rec) {
          reply(404, { code: 'not_found', message: `conversation ${body.conversationId} not found` });
          return;
        }
        rec.annotations = { ...(rec.annotations || {}), ...(body.annotations || {}) };
        reply(200, structuredClone(rec));
        return;
      }

      if (req.url === '/product.v1.ConversationService/ListConversations') {
        // Intentionally return ALL projects to prove client-side projectId isolation even on naive servers!
        const all = [...convStore.values()].filter((c) => body.includeArchived || !c.annotations?.archived);
        reply(200, { conversations: structuredClone(all) });
        return;
      }

      if (req.url === '/product.v1.ConversationService/DeleteConversation') {
        const rec = convStore.get(body.conversationId);
        if (!rec) {
          reply(404, { code: 'not_found', message: `conversation ${body.conversationId} not found` });
          return;
        }
        convStore.delete(body.conversationId);
        deletedLog.push(body.conversationId);
        reply(200, {});
        return;
      }

      reply(404, {});
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const env = {
    ...fixtureEnv,
    USERPROFILE: tmp,
    HOME: tmp,
    COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
    COMPACT_SWITCH_DISABLE_HANDOVER_DAEMON: '1',
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-5gen',
    ANTIGRAVITY_PROJECT_ID: 'proj-main',
  };

  // Seed unrelated archived conversation in SAME project (`U_OTHER`),
  // same-named archived conversations in OTHER project (`P_OTHER_1..4`),
  // and a RUNNING conversation in SAME project (`R_RUNNING`)
  convStore.set('U_OTHER', {
    id: 'U_OTHER',
    metadata: { createTime: '2026-11-01T00:00:00.000000001Z', projectId: 'proj-main' },
    annotations: { title: '其他无关归档会话', archived: true },
    state: { runState: 'RUN_STATE_IDLE' },
  });
  for (let i = 1; i <= 4; i += 1) {
    convStore.set(`P_OTHER_${i}`, {
      id: `P_OTHER_${i}`,
      metadata: { createTime: `2026-11-01T00:00:0${i}.000000000Z`, projectId: 'proj-other' },
      annotations: { title: i === 1 ? '接力主线任务' : `接力主线任务 ${i}`, archived: true },
      state: { runState: 'RUN_STATE_IDLE' },
    });
  }
  convStore.set('R_RUNNING', {
    id: 'R_RUNNING',
    metadata: { createTime: '2026-11-02T00:00:00.000000000Z', projectId: 'proj-main' },
    annotations: { title: '接力主线任务 99' },
    state: { runState: 'RUN_STATE_RUNNING' },
  });

  // Create C1 + local session state & ticket directory
  convStore.set('C1', {
    id: 'C1',
    metadata: { createTime: mkTime(), projectId: 'proj-main' },
    annotations: { title: '[续] [续] 接力主线任务' },
    state: { runState: 'RUN_STATE_IDLE' },
  });
  const stC1 = loadSessionState('C1', env);
  stC1.goal = '五代接力总目标零丢失';
  stC1.role = 'lead';
  stC1.keep = '第 1 棒交接内容';
  saveSessionState('C1', stC1, env);
  const c1TicketDir = `${core.sessionFilePath('C1', env)}.tickets`;
  fs.mkdirSync(c1TicketDir, { recursive: true });
  fs.writeFileSync(path.join(c1TicketDir, '0123456789abcdef01234567.consumed'), '9999999999999', 'utf8');

  const ids = ['C1'];
  for (let gen = 2; gen <= 5; gen += 1) {
    const prevId = ids[ids.length - 1];
    const prevState = loadSessionState(prevId, env);
    prevState.keep = `第 ${gen - 1} 棒交接给第 ${gen} 棒`;
    saveSessionState(prevId, prevState, env);

    const ho = await performProactiveHandover({
      conversationId: prevId,
      state: prevState,
      transcript: { model: 'gemini-4-carbon-high' },
      maxArchived: 3,
      env,
    });
    ids.push(ho.newConversationId);
    assert.equal(ho.title, `接力主线任务 ${gen}`);

    const rec = await core.reconcileHandoverConversations({
      fromConversationId: prevId,
      toConversationId: ho.newConversationId,
      cleanupOld: 'archive',
      maxArchived: 3,
      env,
    });
    assert.equal(rec.ok, true);
  }

  const [c1, c2, c3, c4, c5] = ids;
  assert.equal(convStore.has(c1), false, 'C1 (4th oldest archived) must be deleted via DeleteConversation');
  assert.equal(fs.existsSync(core.sessionFilePath(c1, env)), false, 'C1 local session JSON must be deleted');
  assert.equal(fs.existsSync(c1TicketDir), false, 'C1 local .tickets directory must be deleted');

  for (const keptId of [c2, c3, c4]) {
    assert.equal(convStore.get(keptId)?.annotations?.archived, true, `${keptId} must remain archived`);
  }
  assert.equal(Boolean(convStore.get(c5)?.annotations?.archived), false, 'C5 must remain active (unarchived)');
  assert.equal(loadSessionState(c5, env).goal, '五代接力总目标零丢失');
  assert.equal(loadSessionState(c5, env).keep, '第 4 棒交接给第 5 棒');

  // Unrelated archived chat, cross-project same-title chats, and RUNNING chat MUST be 100% untouched!
  assert.equal(convStore.get('U_OTHER')?.annotations?.archived, true);
  for (let i = 1; i <= 4; i += 1) {
    assert.equal(convStore.has(`P_OTHER_${i}`), true, `Cross-project P_OTHER_${i} must never be deleted`);
  }
  assert.equal(Boolean(convStore.get('R_RUNNING')?.annotations?.archived), false, 'RUN_STATE_RUNNING chat must never be archived or deleted');

  // Idempotency: repeating reconciliation on C4 -> C5 is a no-op with 0 errors
  const repeat = await core.finishHandoverCleanup({
    fromConversationId: c4,
    toConversationId: c5,
    cleanupOld: 'archive',
    maxArchived: 3,
    env,
  });
  assert.equal(repeat.ok, true);
  assert.deepEqual(repeat.deletedIds, []);

  // Guard: if successor does not exist yet (404), predecessor is NOT archived/deleted prematurely
  const premature = await core.reconcileHandoverConversations({
    fromConversationId: c5,
    toConversationId: 'nonexistent-successor-id',
    cleanupOld: 'delete',
    env,
  });
  assert.equal(premature.ok, false);
  assert.equal(convStore.has(c5), true, 'C5 must not be deleted when successor is not alive');

  // cleanupOld: "delete" + target: "new" untitled successor auto-inheritance & background daemon E2E
  convStore.set('NEW_UNTITLED', {
    id: 'NEW_UNTITLED',
    metadata: { createTime: mkTime(), projectId: 'proj-main' },
    annotations: {},
    state: { runState: 'RUN_STATE_IDLE' },
  });
  const handoverInput = core.buildHandoverPrompt({ conversationId: c5, state: loadSessionState(c5, env), env });
  const daemonEnv = {
    ...env,
    COMPACT_SWITCH_DISABLE_HANDOVER_DAEMON: '0',
    COMPACT_SWITCH_HANDOVER_SETTLE_MS: '20',
    COMPACT_SWITCH_HANDOVER_WAIT_MS: '2000',
  };
  const c5State = loadSessionState(c5, daemonEnv);
  c5State.pendingHandoverOptions = { cleanupOld: 'delete', maxArchived: 3 };
  saveSessionState(c5, c5State, daemonEnv);

  evaluateHookPayload(
    { hookEventName: 'PreInvocation', conversationId: 'NEW_UNTITLED', lastUserInput: handoverInput },
    daemonEnv
  );
  const inheritedUntitled = loadSessionState('NEW_UNTITLED', daemonEnv);
  assert.equal(inheritedUntitled.goal, '五代接力总目标零丢失');
  assert.equal(inheritedUntitled.keep, '第 4 棒交接给第 5 棒');

  // Wait briefly for detached background handover-reconciler.mjs to rename NEW_UNTITLED, delete C5, and clear pendingHandoverCleanup
  const waitDeadline = Date.now() + 4000;
  while (
    (convStore.has(c5) ||
      convStore.get('NEW_UNTITLED')?.annotations?.title !== '接力主线任务 6' ||
      Boolean(loadSessionState('NEW_UNTITLED', daemonEnv).pendingHandoverCleanup)) &&
    Date.now() < waitDeadline
  ) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(convStore.has(c5), false, 'Detached reconciler with cleanupOld=delete must delete C5');
  assert.equal(fs.existsSync(core.sessionFilePath(c5, daemonEnv)), false, 'C5 local state must be deleted');
  assert.equal(convStore.get('NEW_UNTITLED')?.annotations?.title, '接力主线任务 6', 'Untitled target:new session must be renamed to <baseName> <nextSeq>');
  assert.equal(loadSessionState('NEW_UNTITLED', daemonEnv).pendingHandoverCleanup, undefined);

  // Repeated delete reconciliation on already-deleted C5 is idempotent
  const repeatDel = await core.finishHandoverCleanup({
    fromConversationId: c5,
    toConversationId: 'NEW_UNTITLED',
    cleanupOld: 'delete',
    env: daemonEnv,
  });
  assert.equal(repeatDel.ok, true);
});

test('reconcileHandoverConversations refuses to archive/delete RUNNING source, never archives other unarchived idle same-baseName chats, protects Fix Bug 2025 / Sprint 2, and skips pendingHandoverCleanup on keep', async (t) => {
  const tmp = testDirectory(t, 'cs-safety-guards-');
  const convStore = new Map();
  const mutateRequests = [];
  let seqClock = 0;
  const mkTime = () => `2026-12-01T08:00:00.100${String(++seqClock).padStart(6, '0')}Z`;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const reply = (code, payload) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url.endsWith('/UpdateConversation') || req.url.endsWith('/DeleteConversation')) {
        mutateRequests.push({ url: req.url, body });
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const rec = convStore.get(body.conversationId);
        if (!rec) return reply(404, { code: 'not_found' });
        return reply(200, structuredClone(rec));
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        const rec = convStore.get(body.conversationId);
        if (!rec) return reply(404, { code: 'not_found' });
        rec.annotations = { ...(rec.annotations || {}), ...(body.annotations || {}) };
        return reply(200, structuredClone(rec));
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        const all = [...convStore.values()].filter((c) => body.includeArchived || !c.annotations?.archived);
        return reply(200, { conversations: structuredClone(all) });
      }
      if (req.url === '/product.v1.ConversationService/DeleteConversation') {
        const rec = convStore.get(body.conversationId);
        if (!rec) return reply(404, { code: 'not_found' });
        convStore.delete(body.conversationId);
        return reply(200, {});
      }
      return reply(404, {});
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const env = {
    ...fixtureEnv,
    USERPROFILE: tmp,
    HOME: tmp,
    COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
    COMPACT_SWITCH_DISABLE_HANDOVER_DAEMON: '1',
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-guard',
    ANTIGRAVITY_PROJECT_ID: 'outside-of-project',
  };

  // 1) [Blocker 1]: Source still RUN_STATE_RUNNING -> MUST NOT archive/delete and MUST preserve pendingHandoverCleanup!
  convStore.set('SRC_RUN', {
    id: 'SRC_RUN',
    metadata: { createTime: mkTime(), projectId: 'outside-of-project' },
    annotations: { title: 'Running Source' },
    state: { runState: 'RUN_STATE_RUNNING' },
  });
  convStore.set('DST_LIVE', {
    id: 'DST_LIVE',
    metadata: { createTime: mkTime(), projectId: 'outside-of-project' },
    annotations: { title: 'Running Source 2' },
    state: { runState: 'RUN_STATE_IDLE' },
  });
  const dstState = loadSessionState('DST_LIVE', env);
  dstState.pendingHandoverCleanup = { fromConversationId: 'SRC_RUN', cleanupOld: 'archive', maxArchived: 3 };
  saveSessionState('DST_LIVE', dstState, env);

  for (const mode of ['archive', 'delete']) {
    const blocked = await core.reconcileHandoverConversations({
      fromConversationId: 'SRC_RUN',
      toConversationId: 'DST_LIVE',
      cleanupOld: mode,
      waitForTargetAliveMs: 60,
      pollIntervalMs: 20,
      env,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'source_still_running');
    assert.equal(mutateRequests.length, 0, 'Must emit zero Update/Delete requests while source is RUNNING');
    assert.ok(loadSessionState('DST_LIVE', env).pendingHandoverCleanup, 'Must preserve pendingHandoverCleanup for retry');
  }

  // Once SRC_RUN finishes its turn within the full waitForTargetAliveMs budget, reconciliation succeeds
  setTimeout(() => {
    const rec = convStore.get('SRC_RUN');
    if (rec) rec.state.runState = 'RUN_STATE_IDLE';
  }, 50).unref();
  const afterIdle = await core.reconcileHandoverConversations({
    fromConversationId: 'SRC_RUN',
    toConversationId: 'DST_LIVE',
    cleanupOld: 'archive',
    waitForTargetAliveMs: 400,
    pollIntervalMs: 25,
    env,
  });
  assert.equal(afterIdle.ok, true);
  assert.equal(convStore.get('SRC_RUN')?.annotations?.archived, true);
  assert.equal(loadSessionState('DST_LIVE', env).pendingHandoverCleanup, undefined);

  // 2) [Blocker 2 & Blocker 3]:
  //    - Unarchived idle session in SAME project (`UNARCHIVED_SIBLING`, same baseName!) MUST NEVER be archived or deleted!
  //    - Archived `Fix Bug 2025` & `Sprint 2` MUST NEVER be touched by `Fix Bug 2026` / `Sprint 1` 5-gen handover chains!
  convStore.set('UNARCHIVED_SIBLING', {
    id: 'UNARCHIVED_SIBLING',
    metadata: { createTime: '2026-10-01T00:00:00.000000001Z', projectId: 'outside-of-project' },
    annotations: { title: 'Fix Bug 2026' },
    state: { runState: 'RUN_STATE_IDLE' },
  });
  convStore.set('FIX_2025_ARCHIVED', {
    id: 'FIX_2025_ARCHIVED',
    metadata: { createTime: '2026-09-01T00:00:00.000000001Z', projectId: 'outside-of-project' },
    annotations: { title: 'Fix Bug 2025', archived: true },
    state: { runState: 'RUN_STATE_IDLE' },
  });
  convStore.set('SPRINT_2_ARCHIVED', {
    id: 'SPRINT_2_ARCHIVED',
    metadata: { createTime: '2026-09-01T00:00:00.000000002Z', projectId: 'outside-of-project' },
    annotations: { title: 'Sprint 2', archived: true },
    state: { runState: 'RUN_STATE_IDLE' },
  });

  for (const [prefix, rootTitle] of [
    ['FB', 'Fix Bug 2026'],
    ['SP', 'Sprint 1'],
  ]) {
    let prevTitle = rootTitle;
    for (let i = 1; i <= 5; i += 1) {
      const id = `${prefix}_${i}`;
      const curTitle = i === 1 ? rootTitle : core.nextConversationTitle(prevTitle);
      prevTitle = curTitle;
      convStore.set(id, {
        id,
        metadata: { createTime: mkTime(), projectId: 'outside-of-project' },
        annotations: { title: curTitle },
        state: { runState: 'RUN_STATE_IDLE' },
      });
    }
    for (let i = 1; i <= 4; i += 1) {
      const res = await core.reconcileHandoverConversations({
        fromConversationId: `${prefix}_${i}`,
        toConversationId: `${prefix}_${i + 1}`,
        cleanupOld: 'archive',
        maxArchived: 3,
        env,
      });
      assert.equal(res.ok, true);
    }
    assert.equal(convStore.has(`${prefix}_1`), false, `${prefix}_1 must be pruned as 4th archived`);
    assert.equal(convStore.get(`${prefix}_2`)?.annotations?.archived, true);
    assert.equal(convStore.get(`${prefix}_3`)?.annotations?.archived, true);
    assert.equal(convStore.get(`${prefix}_4`)?.annotations?.archived, true);
    assert.equal(Boolean(convStore.get(`${prefix}_5`)?.annotations?.archived), false);
    assert.equal(convStore.get(`${prefix}_5`)?.annotations?.title, `${rootTitle} 5`);
  }

  assert.equal(convStore.has('UNARCHIVED_SIBLING'), true, 'Unarchived idle sibling must never be deleted');
  assert.equal(
    Boolean(convStore.get('UNARCHIVED_SIBLING')?.annotations?.archived),
    false,
    'Unarchived idle sibling with same baseName must NEVER be auto-archived'
  );
  assert.equal(convStore.has('FIX_2025_ARCHIVED'), true, 'Fix Bug 2025 must never match Fix Bug 2026');
  assert.equal(convStore.has('SPRINT_2_ARCHIVED'), true, 'Sprint 2 must never match Sprint 1');

  // 3) [Cleanup polish]: cleanupOld="keep" skips writing pendingHandoverCleanup in hook inheritance & clears stale keep flag
  const keepSrc = loadSessionState('KEEP_SRC', env);
  keepSrc.goal = '保留旧窗不归档';
  keepSrc.keep = '继续执行';
  keepSrc.pendingHandoverOptions = { cleanupOld: 'keep', maxArchived: 3 };
  saveSessionState('KEEP_SRC', keepSrc, env);
  const keepPrompt = core.buildHandoverPrompt({ conversationId: 'KEEP_SRC', state: keepSrc, env });
  evaluateHookPayload(
    { hookEventName: 'PreInvocation', conversationId: 'KEEP_DST', lastUserInput: keepPrompt },
    env
  );
  assert.equal(loadSessionState('KEEP_DST', env).pendingHandoverCleanup, undefined);

  const staleKeepDst = loadSessionState('KEEP_DST_STALE', env);
  staleKeepDst.pendingHandoverCleanup = { fromConversationId: 'KEEP_SRC', cleanupOld: 'keep', maxArchived: 3 };
  saveSessionState('KEEP_DST_STALE', staleKeepDst, env);
  evaluateHookPayload(
    { hookEventName: 'PreInvocation', conversationId: 'KEEP_DST_STALE', lastUserInput: '继续' },
    env
  );
  assert.equal(loadSessionState('KEEP_DST_STALE', env).pendingHandoverCleanup, undefined);
});
