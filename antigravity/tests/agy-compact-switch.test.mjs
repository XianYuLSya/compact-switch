import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_VERSION,
  buildResidentPayload,
  evaluateHookPayload,
  loadSessionState,
  parseLoopbackLsAddress,
  resolveSafeSubpath,
  resolveTranscriptCandidates,
  saveSessionState,
} from '../src/core.mjs';
import { installAntigravityCompactSwitch } from '../install.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('auto-locks initial user goal on turn 1, pays 0 token on normal turns, and resurrects goal + verbatim keep + role card + board on compaction token drop', () => {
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
    assert.deepEqual(r1, {}, 'Normal turn must inject nothing (0 extra tokens)');

    const st1 = loadSessionState(convId, env);
    assert.equal(st1.autoGoal, '完成 V2 改造，绝不能删掉三处保护文件');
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
        cache_read_tokens: 150000,
      },
    ]);
    const r2 = evaluateHookPayload({ conversationId: convId, transcriptPath, lastUserInput: '继续' }, env);
    assert.deepEqual(r2, {}, 'Growing turn before compaction must still inject nothing');

    // Host auto-compacts! Context tokens drop from 180,000 -> 22,000!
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
    assert.match(injected, /完成 V2 改造，绝不能删掉三处保护文件/);
    assert.match(injected, /当前担任 lead，正在收尾模块④/);
    assert.match(injected, /# Lead 角色卡/);
    assert.match(injected, /当前处于第 2 期实现阶段/);
    assert.equal(injected.includes('第二节（不应截入）'), false);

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

test('supports ~/.agents/compact-switch/config.json (with UTF-8 BOM), env overrides, and 4-step generic role probing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-cfg-'));
  try {
    // 1) User-level ~/.agents/compact-switch/config.json with UTF-8 BOM + custom entryFile + roleFilePattern
    const customSkillDir = path.join(tmp, '.agents', 'skills', 'custom-team');
    fs.mkdirSync(path.join(customSkillDir, 'team', 'lead'), { recursive: true });
    fs.writeFileSync(path.join(customSkillDir, 'SKILL.md'), '\uFEFF自定义入口文档', 'utf8');
    fs.writeFileSync(path.join(customSkillDir, 'team', 'lead', 'CARD.md'), '按 config.json 读到的领队卡', 'utf8');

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
    assert.match(fromConfig.text, /自定义入口文档/);
    assert.match(fromConfig.text, /按 config\.json 读到的领队卡/);

    // 2) Generic 4-step probing when skillDir has no roleFilePattern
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
    assert.match(buildResidentPayload({ role: 'lead' }, probeEnv).text, /探测1: roles\/lead\.md/);
    assert.match(buildResidentPayload({ role: 'reviewer' }, probeEnv).text, /探测2: team\/reviewer\/ROLE\.md/);
    assert.match(buildResidentPayload({ role: 'builder' }, probeEnv).text, /探测3: team\/builder\/SKILL\.md/);
    assert.match(buildResidentPayload({ role: 'scout' }, probeEnv).text, /探测4: 唯一 md 文件/);

    // 3) Explicit COMPACT_SWITCH_ROLE_PATTERN env override
    const patEnv = {
      USERPROFILE: tmp,
      HOME: tmp,
      COMPACT_SWITCH_SKILL_DIR: genericDir,
      COMPACT_SWITCH_ROLE_PATTERN: 'team/{role}/guide.md',
    };
    assert.match(buildResidentPayload({ role: 'scout' }, patEnv).text, /探测4: 唯一 md 文件/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isolates directory/broken file reads without losing goal/keep, blocks path traversal, and parses LS loopback addresses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-guard-'));
  try {
    // 1) Directory masquerading as board + entryFile + rolePath must NEVER crash or drop goal/keep!
    const skillDir = path.join(tmp, 'broken-skill');
    fs.mkdirSync(path.join(skillDir, 'SKILL.md'), { recursive: true }); // directory instead of file!
    fs.mkdirSync(path.join(skillDir, 'roles', 'lead.md'), { recursive: true }); // directory instead of file!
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
    const boardPart = payload.parts.find((p) => p.label === '看板顶');
    assert.equal(boardPart?.ok, false);
    assert.match(boardPart?.note || '', /目录/);

    // 2) Path traversal rejection in entryFile / roleFilePattern / conversationId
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

    // 3) Loopback LS address parser (with/without http://, IPv4, IPv6, localhost; rejects remote)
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

test('MCP stdio server handles initialize, tools/list, relative board guidance, and compact memo saving', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-mcp-'));
  try {
    const serverPath = path.join(ROOT, 'src', 'mcp-server.mjs');
    const child = spawn(process.execPath, [serverPath], {
      cwd: tmp,
      env: {
        ...process.env,
        USERPROFILE: tmp,
        HOME: tmp,
        COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
        ANTIGRAVITY_CONVERSATION_ID: 'mcp-conv-99',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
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

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'compact_switch_compact',
        arguments: {
          role: 'lead',
          goal: '绝不丢目标',
          keep: '第一件事：核对测试结果',
        },
      },
    });
    // Non-existent relative board path must return clear guidance to pass absolute path without corrupting saved state
    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'compact_switch_status',
        arguments: {
          board: 'nonexistent/relative/STATUS.md',
        },
      },
    });

    const deadline = Date.now() + 4000;
    while (responses.length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    child.kill();

    assert.equal(responses.length, 4);
    assert.equal(responses[0].result.serverInfo.name, 'compact-switch');
    assert.equal(responses[0].result.serverInfo.version, PLUGIN_VERSION);
    assert.equal(responses[1].result.tools.length, 2);
    assert.match(responses[2].result.content[0].text, /已锁死压缩防失忆留言/);
    assert.equal(responses[3].result.isError, true);
    assert.match(responses[3].result.content[0].text, /绝对路径/);

    // Also test installer into temp home
    const inst = installAntigravityCompactSwitch({ homeDir: tmp });
    assert.equal(inst.ok, true);
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'mcp_config.json')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
