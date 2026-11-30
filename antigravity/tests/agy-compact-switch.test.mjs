import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_VERSION,
  armPendingCompactTicket,
  buildResidentPayload,
  consumePendingCompactTicket,
  evaluateHookPayload,
  inspectCodexTranscript,
  inspectTranscript,
  loadSessionState,
  parseLoopbackLsAddress,
  performProactiveHandover,
  resolveCodexExecutable,
  resolveSafeSubpath,
  resolveTranscriptCandidates,
  saveSessionState,
} from '../src/core.mjs';
import {
  installAntigravityCompactSwitch,
  refreshAntigravityMcpServer,
  upsertCodexConfigToml,
} from '../install.mjs';
import { runCliAutoCompact } from '../bin/cli-auto-compact.mjs';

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

test('CHECKPOINT 514k compaction fires cleanly on turn 1 and NEVER double-triggers token-drop on turn 2, plus high-water warning obeys +80k step cooldown', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-chk-'));
  try {
    const convId = 'conv-checkpoint-514k';
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const env = {
      USERPROFILE: tmp,
      HOME: tmp,
      COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
      COMPACT_SWITCH_WARN_TOKENS: '300000',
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
        cache_read_tokens: 280000, // 289k < 300k -> silent
      },
    ];
    const flush = () =>
      fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    flush();
    assert.deepEqual(evaluateHookPayload({ conversationId: convId, transcriptPath }, env), {});

    // Save verbatim keep memo
    const st0 = loadSessionState(convId, env);
    st0.keep = '压完第一件事：直接跑双端回归测试。';
    saveSessionState(convId, st0, env);

    // Context crosses 300k (310k) -> emits single high-water warning!
    entries.push({
      step_index: 11,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-carbon-high',
      created_at: '2026-11-30T07:15:00Z',
      input_tokens: 10000,
      cache_read_tokens: 300000, // 310k
    });
    flush();
    const warn1 = evaluateHookPayload({ conversationId: convId, transcriptPath }, env);
    assert.equal(warn1.injectSteps?.length, 1);
    assert.match(warn1.injectSteps[0].systemMessage.systemMessage, /高水位提醒/);
    assert.match(warn1.injectSteps[0].systemMessage.systemMessage, /310,000 tokens/);

    // Context grows to 360k (+50k < 80k cooldown) -> silent (no spam)!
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

    // Context grows to 395k (+85k >= 80k from 310k) -> warns once more!
    entries.push({
      step_index: 13,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-carbon-high',
      created_at: '2026-11-30T07:22:00Z',
      input_tokens: 15000,
      cache_read_tokens: 380000, // 395k
    });
    flush();
    const warn2 = evaluateHookPayload({ conversationId: convId, transcriptPath }, env);
    assert.equal(warn2.injectSteps?.length, 1);
    assert.match(warn2.injectSteps[0].systemMessage.systemMessage, /395,000 tokens/);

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
    assert.match(recovery1.injectSteps[0].systemMessage.systemMessage, /实现反重力自主压缩开关/);
    assert.match(recovery1.injectSteps[0].systemMessage.systemMessage, /压完第一件事：直接跑双端回归测试/);

    const stAfter = loadSessionState(convId, env);
    assert.equal(stAfter.peakContextTokens, 0, 'peakContextTokens must reset to 0 on CHECKPOINT');
    assert.equal(stAfter.lastHighWaterWarnTokens, 0, 'lastHighWaterWarnTokens must reset to 0 on compaction');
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
    const boardPart = payload.parts.find((p) => p.label === '看板顶');
    assert.equal(boardPart?.ok, false);
    assert.match(boardPart?.note || '', /目录/);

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

test('single-use ticket idle detection covers planner_done, 6500ms+1800ms fallback, and TTL expiry anti-replay', () => {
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

    // 2) Fallback: +7000ms since createdAt and +7000ms (>=1800ms) since last log -> ready via timeout_fallback!
    const rFallback = consumePendingCompactTicket({
      conversationId: convId,
      ticket: pending.ticket,
      transcriptPath,
      nowMs: t0 + 7000,
      env,
    });
    assert.equal(rFallback.status, 'ready');
    assert.equal(rFallback.idleTrigger, 'timeout_fallback');
    assert.match(rFallback.slashCommand, /^\/compact /);
    assert.match(rFallback.slashCommand, /继续推进步骤 B/);
    assert.match(rFallback.slashCommand, /切勿立即再次重复调用 compact_switch_compact/);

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

test('MCP server supports out-of-order LSP headers, io.modelcontextprotocol/ui, resources/list+read, and single-use ticket consumption flow', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-mcp-'));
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
    const child = spawn(process.execPath, [serverPath], {
      cwd: tmp,
      env: {
        ...process.env,
        USERPROFILE: tmp,
        HOME: tmp,
        COMPACT_SWITCH_AGY_DIR: path.join(tmp, 'state'),
        ANTIGRAVITY_CONVERSATION_ID: convId,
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
    // Call compact_switch_compact omitting `mode` -> must default to `"compact"` and mint a single-use ticket!
    sendLine({
      jsonrpc: '2.0',
      id: 5,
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

    await waitCount(5);

    assert.equal(responses[0].result.serverInfo.version, PLUGIN_VERSION);
    assert.deepEqual(responses[0].result.capabilities, { tools: {}, resources: {} });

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
    const compactTool = tools.find((t) => t.name === 'compact_switch_compact');
    const ticketTool = tools.find((t) => t.name === 'compact_switch_consume_ticket');
    assert.deepEqual(compactTool._meta.ui, {
      resourceUri: 'ui://compact-switch/compact-card.html',
      visibility: ['model', 'app'],
    });
    assert.deepEqual(ticketTool._meta.ui, { visibility: ['app'] });

    const compactCallRes = responses[4].result;
    assert.match(compactCallRes.content[0].text, /模式：compact/);
    assert.match(compactCallRes.content[0].text, /直接结束本轮回复/);
    const sc = compactCallRes.structuredContent;
    assert.equal(sc.mode, 'compact');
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
    await waitCount(6);
    assert.equal(responses[5].result.structuredContent.status, 'waiting');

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
    await waitCount(7);
    assert.equal(responses[6].result.structuredContent.status, 'ready');
    assert.equal(responses[6].result.structuredContent.idleTrigger, 'planner_done');
    assert.match(responses[6].result.structuredContent.slashCommand, /^\/compact /);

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
    await waitCount(9);
    assert.equal(responses[7].result.structuredContent.status, 'already_consumed');
    assert.equal(responses[8].result.isError, true);
    assert.match(responses[8].result.content[0].text, /绝对路径/);

    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.stdin.end();
    child.kill();
    await exited;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('performProactiveHandover inherits transcript.model, derives [续] title from GetConversation, and falls back to pro on HTTP 400', async () => {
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
    assert.equal(res1.title, '[续] 反重力自主压缩改造');
    assert.match(res1.newConversationId, /^relay-/);

    const createCalls1 = requests.filter((r) => r.url.endsWith('/CreateConversation'));
    assert.equal(createCalls1.length, 2);
    assert.equal(createCalls1[0].body.model, 'gemini-4-carbon-high');
    assert.equal(createCalls1[1].body.model, 'pro');
    assert.equal(createCalls1[1].body.title, '[续] 反重力自主压缩改造');
    assert.equal(createCalls1[1].body.projectId, 'proj-abc');

    const inheritedState = loadSessionState(res1.newConversationId, env);
    assert.equal(inheritedState.goal, '保持同模型无损接力');
    assert.equal(inheritedState.keep, '下一步：运行全量验证');

    // Case 2: Internal model accepted directly -> uses `gemini-4-carbon-high` on first shot
    rejectInternalModel = false;
    requests.length = 0;
    const res2 = await performProactiveHandover({
      conversationId: 'orig-conv-2',
      state,
      transcript,
      env,
    });
    assert.equal(res2.model, 'gemini-4-carbon-high');
    const createCalls2 = requests.filter((r) => r.url.endsWith('/CreateConversation'));
    assert.equal(createCalls2.length, 1);
    assert.equal(createCalls2[0].body.model, 'gemini-4-carbon-high');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install.mjs generates strictly pure-ASCII .cmd/.ps1 shims safe for CJK usernames, reads ANTIGRAVITY_CONVERSATION_ID without --id, and triggers RefreshMcpServers hot-reload', async () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-inst-'));
  const cjkHome = path.join(baseTmp, '中文测试用户目录');
  let refreshReq = null;

  const lsServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      refreshReq = {
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => lsServer.listen(0, '127.0.0.1', resolve));
  const { port } = lsServer.address();

  try {
    const inst = installAntigravityCompactSwitch({ homeDir: cjkHome });
    assert.equal(inst.ok, true);
    assert.equal(inst.version, '1.2.0');
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(inst.targetRoot, 'mcp_config.json')), true);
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
    assert.match(cmdText, /%USERPROFILE%\\\.gemini\\config\\plugins\\compact-switch\\bin\\compact-cli\.mjs/);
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

    // 1) Direct `node compact-cli.mjs status` omitting `--id` (only `ANTIGRAVITY_CONVERSATION_ID` in env)
    const cliStdout = execFileSync(
      process.execPath,
      [path.join(ROOT, 'bin', 'compact-cli.mjs'), 'status'],
      {
        cwd: baseTmp,
        env: {
          ...process.env,
          USERPROFILE: cjkHome,
          HOME: cjkHome,
          COMPACT_SWITCH_AGY_DIR: path.join(cjkHome, 'state'),
          ANTIGRAVITY_CONVERSATION_ID: envConvId,
        },
        encoding: 'utf8',
      }
    );
    const cliParsed = JSON.parse(cliStdout);
    assert.equal(cliParsed.conversationId, envConvId);
    assert.equal(cliParsed.model, 'gemini-4-carbon-high', 'compact-cli without --id must read model from env transcript');
    assert.equal(cliParsed.contextTokens, 160500, 'compact-cli without --id must read contextTokens > 0');

    // 2) Execute compact-switch.cmd through real cmd.exe via PATH omitting `--id` with CJK USERPROFILE!
    if (process.platform === 'win32') {
      const stdout = execFileSync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/c', 'compact-switch.cmd', 'status'],
        {
          cwd: baseTmp,
          env: {
            ...process.env,
            PATH: `${inst.binDir}${path.delimiter}${process.env.PATH || ''}`,
            USERPROFILE: cjkHome,
            HOME: cjkHome,
            COMPACT_SWITCH_AGY_DIR: path.join(cjkHome, 'state'),
            ANTIGRAVITY_CONVERSATION_ID: envConvId,
          },
          encoding: 'utf8',
        }
      );
      const parsedOut = JSON.parse(stdout);
      assert.equal(parsedOut.ok, true);
      assert.equal(parsedOut.version, '1.2.0');
      assert.equal(parsedOut.conversationId, envConvId);
      assert.equal(parsedOut.model, 'gemini-4-carbon-high');
      assert.equal(parsedOut.contextTokens, 160500);
    }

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

    // Verify failure does not throw when LS is unreachable
    const refreshFail = await refreshAntigravityMcpServer({
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-hot-reload-token',
    });
    assert.equal(refreshFail.attempted, true);
    assert.equal(refreshFail.refreshed, false);
  } finally {
    await new Promise((resolve) => lsServer.close(resolve));
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('bundled compact-card.html executes end-to-end MCP App handshake, auto-compacts on ready, blocks history replay, and supports fallback buttons', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'compact-card.html'), 'utf8');
  const scriptCode = html.match(/<script>([\s\S]*?)<\/script>/i)[1];

  function mountSimulatedCard({ onServerTool, onSendMessage }) {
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
          return child;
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

    const unrefTimeout = (fn, ms, ...rest) => {
      const h = setTimeout(fn, ms, ...rest);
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

  // Scenario A: Active compact flow -> polls waiting -> ready -> auto-sends `/compact ...` once!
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
      structuredContent: {
        mode: 'compact',
        conversationId: 'conv-ui-a',
        ticket: 'ticket-ui-1',
        slashCommand: '/compact 自动续跑指令',
        handoverPrompt: '接力新窗正文',
        keepChars: 28,
      },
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
      structuredContent: {
        mode: 'compact',
        host: 'codex',
        conversationId: 'conv-ui-codex',
        ticket: 'ticket-ui-codex',
        slashCommand: '/compact 自动续跑指令',
        keepChars: 28,
      },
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
        mode: 'compact',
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

  // Scenario C: Host blocks gestureless sendMessage -> shows fallback buttons and `[新建同模接力窗]` sends target:"new"!
  let firstAutoAttempt = true;
  const cardC = mountSimulatedCard({
    onServerTool: async () => ({
      content: [{ type: 'text', text: '{"status":"ready"}' }],
      structuredContent: { status: 'ready', slashCommand: '/compact 手动兜底' },
    }),
    onSendMessage: async () => {
      if (firstAutoAttempt) {
        firstAutoAttempt = false;
        return { isError: true };
      }
      return {
        _meta: { 'com.google.antigravity/message': { conversationId: 'new-conv-uuid-8888' } },
      };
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
        conversationId: 'conv-ui-c',
        ticket: 'ticket-fallback',
        slashCommand: '/compact 手动兜底',
        handoverPrompt: '【压缩开关 · 主动换新接力会话】测试正文',
        keepChars: 20,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 500));
  const buttons = cardC.cardRoot.findButtons();
  assert.equal(buttons.length, 2, 'Must render 2 fallback buttons when auto-send is blocked');
  assert.equal(buttons[0].textContent, '立即执行 /compact');
  assert.equal(buttons[1].textContent, '新建同模接力窗');

  // Click `[新建同模接力窗]`
  buttons[1].click();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(cardC.sentMessages.length, 2);
  assert.deepEqual(cardC.sentMessages[1], {
    role: 'user',
    content: [{ type: 'text', text: '【压缩开关 · 主动换新接力会话】测试正文' }],
    _meta: { 'com.google.antigravity/message': { target: 'new' } },
  });
  assert.match(cardC.cardRoot.textContent, /已启动新会话接力/);
});

test('Codex CLI & Antigravity CLI headless auto-compact daemons, rollout token reading (no cached double-count), restore:true, and COMPACT_SWITCH_MANAGED_CLI guard', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-cli-dual-'));
  try {
    const projectCwd = path.join(tmp, 'work', 'repo-alpha');
    fs.mkdirSync(projectCwd, { recursive: true });

    // Set up role card + board for verbatim `restore: true` verification
    const skillDir = path.join(tmp, '.agents', 'skills', 'team-kit');
    fs.mkdirSync(path.join(skillDir, 'roles'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '团队总入口规范', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'roles', 'reviewer.md'), '审查员角色卡：严查边界漏测', 'utf8');
    const boardPath = path.join(projectCwd, 'STATUS.md');
    fs.writeFileSync(boardPath, '# 进度看板\n后端模块已提测\n# 历史归档\n略', 'utf8');

    // 1) Prepare realistic Codex rollout `.jsonl` under ~/.codex/sessions/2026/11/30/
    const threadId = '01a22afe-e289-76d3-8e53-8bc867eb4725';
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
        ...process.env,
        USERPROFILE: tmp,
        HOME: tmp,
        LOCALAPPDATA: localAppData,
        COMPACT_SWITCH_SKILL_DIR: skillDir,
        COMPACT_SWITCH_ROLE: 'reviewer',
        COMPACT_SWITCH_CODEX_EXE: mockCodexBin,
        COMPACT_SWITCH_CLI_POLL_MS: '60',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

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
            keep: '审查已完成第 1 轮，下一步复核 TOML 幂等更新。',
          },
        },
      }) + '\n'
    );
    await waitCodex(2);

    const codexCompactOut = codexRes[1].result;
    assert.equal(codexCompactOut.structuredContent.host, 'codex');
    assert.equal(codexCompactOut.structuredContent.conversationId, threadId);
    assert.equal(codexCompactOut.structuredContent.role, 'reviewer', 'Must auto-fill role from COMPACT_SWITCH_ROLE');
    assert.equal(codexCompactOut.structuredContent.cliDaemonSpawned, true);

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
    assert.match(restoredText, /审查员角色卡：严查边界漏测/);
    assert.match(restoredText, /后端模块已提测/);
    assert.equal(restoredText.includes('历史归档'), false);

    const codexExited = new Promise((r) => codexMcp.once('exit', r));
    codexMcp.stdin.end();
    codexMcp.kill();
    await codexExited;

    // 2) Verify Antigravity CLI (`agy`) auto-compact via `runCliAutoCompact` against `~/.gemini/antigravity-cli/brain/...`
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
    const agyState = loadSessionState(agyConvId, agyEnv, 'antigravity');
    agyState.keep = 'agy CLI 终端角色自压测试';
    const agyTicket = armPendingCompactTicket({
      host: 'antigravity',
      state: agyState,
      transcript: inspectTranscript(agyConvId, undefined, agyEnv),
    });
    saveSessionState(agyConvId, agyState, agyEnv, 'antigravity');

    const daemonPromise = runCliAutoCompact({
      host: 'antigravity',
      id: agyConvId,
      ticket: agyTicket.ticket,
      cwd: projectCwd,
      env: agyEnv,
    });
    setTimeout(() => {
      fs.appendFileSync(
        agyTranscriptPath,
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '收尾完成。',
        }) + '\n',
        'utf8'
      );
    }, 90);

    const agyDaemonRes = await daemonPromise;
    assert.equal(agyDaemonRes.ok, true);
    const agyArgs = JSON.parse(fs.readFileSync(agyCaptureFile, 'utf8'));
    assert.equal(agyArgs[0], '--conversation');
    assert.equal(agyArgs[1], agyConvId);
    assert.equal(agyArgs[2], '-p');
    assert.match(agyArgs[3], /^\/compact /);
    assert.equal(agyArgs[4], '--dangerously-skip-permissions');

    // Second run with same ticket must immediately return already_consumed
    const agyReplayRes = await runCliAutoCompact({
      host: 'antigravity',
      id: agyConvId,
      ticket: agyTicket.ticket,
      cwd: projectCwd,
      env: agyEnv,
    });
    assert.equal(agyReplayRes.ok, false);
    assert.equal(agyReplayRes.reason, 'already_consumed');

    // 3) Verify `COMPACT_SWITCH_MANAGED_CLI=1` saves state cleanly without spawning detached CLI daemon
    const managedMcp = spawn(process.execPath, [serverPath, '--host', 'codex'], {
      cwd: projectCwd,
      env: {
        ...process.env,
        USERPROFILE: tmp,
        HOME: tmp,
        COMPACT_SWITCH_MANAGED_CLI: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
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
    assert.equal(managedLines[1].result.structuredContent.cliDaemonSpawned, false);
    assert.match(managedLines[1].result.content[0].text, /单回合受管 CLI 态/);
    const managedExit = new Promise((r) => managedMcp.once('exit', r));
    managedMcp.stdin.end();
    managedMcp.kill();
    await managedExit;
  } finally {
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
      '[projects.\'D:\\Work\\example-project\']',
      'trust_level = "trusted"',
      '',
      '[mcp_servers."compact-switch"]',
      'command = "old-node"',
      'args = ["old-path.mjs"]',
      '',
      '[mcp_servers.other-tool]',
      'command = "D:\\\\BC\\\\node.exe"',
      'args = ["D:\\\\Work\\\\other-tool.mjs"]',
      '',
    ].join('\r\n');
    fs.writeFileSync(path.join(codexDir, 'config.toml'), initialToml, 'utf8');

    const inst1 = installAntigravityCompactSwitch({
      homeDir,
      localAppData,
      nodeExec: 'D:\\BC\\node.exe',
    });
    assert.equal(inst1.agyCmdRepaired, true);
    assert.equal(inst1.codexMounted, true);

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
      nodeExec: 'D:\\BC\\node.exe',
    });
    assert.equal(inst2.agyCmdRepaired, false, 'Already-repaired agy.cmd should need no second rewrite');
    assert.equal(inst2.codexMounted, true);

    const finalToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    // Preserves unrelated config intact
    assert.match(finalToml, /model = "gpt-6\.2-sol"/);
    assert.match(finalToml, /\[projects\.'D:\\Work\\example-project'\]/);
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
    assert.equal(fs.existsSync(path.join(codexDir, 'skills', 'compact-switch', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(homeDir, '.agents', 'mcp.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
