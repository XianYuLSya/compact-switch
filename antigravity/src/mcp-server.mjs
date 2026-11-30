#!/usr/bin/env node
// Zero-dependency MCP stdio server for Antigravity compact-switch.
// Exposes:
//   - compact_switch_status : read real transcript token usage + pinned goal/role/board/keep memo
//   - compact_switch_compact: self-decided compaction/handover (arms `/compact` shield OR proactively spawns a clean relay conversation)
import fs from 'node:fs';
import path from 'node:path';
import {
  PLUGIN_VERSION,
  buildResidentPayload,
  inspectTranscript,
  loadSessionState,
  performProactiveHandover,
  saveSessionState,
} from './core.mjs';

const TOOLS = [
  {
    name: 'compact_switch_status',
    description:
      '查看当前反重力会话的真实上下文 Token 用量（来自本地 transcript.jsonl）、已锁定的总目标、可选团队角色与进度看板路径、给自己留的必留原话（keep）及历史压缩恢复次数。也可顺手更新 goal / board / role。',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: '可选：显式锁定/更新本会话不可丢失的总目标',
        },
        board: {
          type: 'string',
          description: '可选：绑定项目看板或进度 Markdown 文件的完整绝对路径（如 /path/to/repo/docs/STATUS.md）',
        },
        role: {
          type: 'string',
          description: '可选：绑定团队角色标识（如 lead、reviewer）',
        },
        paused: {
          type: 'boolean',
          description: '可选：true 暂停本会话自动注入，false 恢复',
        },
      },
    },
  },
  {
    name: 'compact_switch_compact',
    description:
      '自己决定压缩/换新并给自己留言（防反重力压缩丢目标失忆）：写入压缩后必须一字不改原样保留的 `keep` 留言（当前职责、进行中的任务、下一步第一件事、在途任务、关键路径与提交号）。mode="arm"（默认）原地锁死护盾——一旦发生自动压缩或用户敲 /compact，下一轮自动把总目标+原话+角色卡/看板顶原样塞回；mode="handover" 立即自建干净接力新会话把原话与目标投递过去无缝续跑。',
    inputSchema: {
      type: 'object',
      properties: {
        keep: {
          type: 'string',
          description:
            '压缩或换新后必须一字不改原样留给自己的话（建议写清：当前身份与任务、下一步第一件事、在途事项、关键路径与提交号）',
        },
        goal: {
          type: 'string',
          description: '可选：本会话不可丢失的总目标（不填则沿用已锁定目标或首轮用户原话）',
        },
        board: {
          type: 'string',
          description: '可选：项目看板或进度 Markdown 文件的完整绝对路径（如 /path/to/repo/docs/STATUS.md）',
        },
        role: {
          type: 'string',
          description: '可选：团队角色标识（如 lead、reviewer）',
        },
        mode: {
          type: 'string',
          enum: ['arm', 'handover', 'inject_now'],
          description:
            'arm（默认）：原地装填防失忆护盾，自动压缩或 /compact 后首轮自动原样恢复；handover：立即新建干净接力会话续跑；inject_now：下一轮立即强制注入一次常驻段与原话',
        },
        title: {
          type: 'string',
          description: 'mode="handover" 时新接力会话的标题（可选）',
        },
        model: {
          type: 'string',
          description: 'mode="handover" 时新会话模型档位（如 pro / flash，可选）',
        },
      },
      required: ['keep'],
    },
  },
];

function resolveConvId(msg) {
  const meta = msg?.params?._meta;
  const fromMeta =
    typeof meta?.['antigravity.google/conversation_id'] === 'string'
      ? meta['antigravity.google/conversation_id'].trim()
      : '';
  if (fromMeta) return fromMeta;
  const fromEnv = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  if (fromEnv) return fromEnv;
  return 'default-session';
}

function validateAndResolveBoardPath(rawBoard) {
  const b = rawBoard.trim();
  if (!path.isAbsolute(b)) {
    const candidate = path.resolve(process.cwd(), b);
    let existsAsFile = false;
    try {
      existsAsFile = fs.statSync(candidate).isFile();
    } catch {
      existsAsFile = false;
    }
    if (!existsAsFile) {
      throw new Error(
        `MCP 子进程工作目录未必是项目根目录，相对路径 "${b}" 在当前目录（${process.cwd()}）下不存在；请传入 board 的完整绝对路径。`
      );
    }
    return candidate;
  }
  const normalized = path.normalize(b);
  try {
    if (fs.statSync(normalized).isDirectory()) {
      throw new Error(`board 须指向 Markdown 文件而非目录，收到：${normalized}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('board 须指向')) throw err;
  }
  return normalized;
}

/**
 * Validate all incoming updates first so invalid fields never partially mutate or corrupt persisted state.
 */
function applyUpdates(state, args) {
  let nextRole;
  let nextBoard;
  let nextGoal;
  let nextPaused;

  if (typeof args.role === 'string' && args.role.trim()) {
    const r = args.role.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(r)) {
      throw new Error(`role 只能包含字母、数字、下划线或连字符（如 lead、reviewer），收到：${r}`);
    }
    nextRole = r;
  }
  if (typeof args.board === 'string' && args.board.trim()) {
    nextBoard = validateAndResolveBoardPath(args.board);
  }
  if (typeof args.goal === 'string' && args.goal.trim()) {
    nextGoal = args.goal.trim();
  }
  if (typeof args.paused === 'boolean') {
    nextPaused = args.paused;
  }

  let changed = false;
  if (nextRole !== undefined) {
    state.role = nextRole;
    changed = true;
  }
  if (nextBoard !== undefined) {
    state.board = nextBoard;
    changed = true;
  }
  if (nextGoal !== undefined) {
    state.goal = nextGoal;
    changed = true;
  }
  if (nextPaused !== undefined) {
    state.paused = nextPaused;
    changed = true;
  }
  return changed;
}

function formatStatusReport(convId, state, transcript, resident) {
  const ctxStr =
    transcript.latestContextTokens > 0
      ? `${transcript.latestContextTokens.toLocaleString('en-US')} tokens（历史峰值 ${(
          Math.max(state.peakContextTokens || 0, transcript.maxContextTokensSeen || 0)
        ).toLocaleString('en-US')} tokens，日志 ${(transcript.bytes / 1024).toFixed(1)} KB / ${transcript.lineCount} 行）`
      : '尚无 token 读数（首轮或新会话）';

  const lines = [
    `压缩开关（Antigravity v${PLUGIN_VERSION}）｜会话：${convId}`,
    `- 当前上下文用量：${ctxStr}`,
    `- 守护状态：${state.paused ? '已暂停' : '开启（自动捕获首轮目标 + 自动检测压缩掉率/指令并原样恢复）'}`,
    `- 锁定总目标：${(state.goal || state.autoGoal) ? `${[...(state.goal || state.autoGoal)].slice(0, 100).join('')}${[...(state.goal || state.autoGoal)].length > 100 ? '…' : ''}` : '待首轮自动捕获'}`,
    `- 角色 / 看板：role=${state.role ?? '未报'} ｜ board=${state.board ?? '未设'}`,
    `- 自留原话（keep）：${state.keep ? `已存（${[...state.keep].length} 字，更新于 ${state.keepUpdatedAt ?? '未知'}）` : '未存'}`,
    `- 已拦截恢复压缩次数：${state.compactionCount || 0}${state.lastInjectedReason ? `（上次原因：${state.lastInjectedReason}）` : ''}`,
    `- 恢复包总字数：${resident.totalChars.toLocaleString('en-US')} 字（${resident.parts.map((p) => `${p.label}:${p.chars}字${p.note ? `[${p.note}]` : ''}`).join('，') || '无'}）`,
  ];
  return lines.join('\n');
}

async function handleToolCall(name, args = {}, msg) {
  const convId = resolveConvId(msg);
  const state = loadSessionState(convId, process.env);
  const transcript = inspectTranscript(convId, undefined, process.env);
  if (!state.autoGoal && transcript.firstUserRequest) {
    state.autoGoal = transcript.firstUserRequest;
  }
  if (transcript.latestContextTokens > (state.peakContextTokens || 0)) {
    state.peakContextTokens = transcript.latestContextTokens;
  }

  if (name === 'compact_switch_status') {
    applyUpdates(state, args);
    saveSessionState(convId, state, process.env);
    const resident = buildResidentPayload(state, process.env);
    return {
      content: [{ type: 'text', text: formatStatusReport(convId, state, transcript, resident) }],
    };
  }

  if (name === 'compact_switch_compact') {
    const keep = typeof args.keep === 'string' ? args.keep.trim() : '';
    if (!keep) throw new Error('keep 不能为空：请写明压缩后必须一字不改留给自己的话。');
    applyUpdates(state, args);
    state.keep = keep;
    state.keepUpdatedAt = new Date().toISOString();
    const mode = args.mode || 'arm';
    if (mode === 'inject_now') {
      state.armImmediateInject = true;
    }
    saveSessionState(convId, state, process.env);
    const resident = buildResidentPayload(state, process.env);

    if (mode === 'handover') {
      try {
        const res = await performProactiveHandover({
          conversationId: convId,
          state,
          title: args.title,
          model: args.model,
          env: process.env,
        });
        return {
          content: [
            {
              type: 'text',
              text: [
                `已完成主动换新接力！新会话 ID：${res.newConversationId ?? '已创建'}`,
                `- 原样移交总字数：${resident.totalChars.toLocaleString('en-US')} 字（含总目标 + keep 自留原话 + 常驻角色/看板）`,
                `- 当前旧会话的防失忆护盾也已同步落盘。`,
              ].join('\n'),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: 'text',
              text: [
                `自留原话与总目标已安全锁盘（共 ${resident.totalChars.toLocaleString('en-US')} 字），但 MCP 子进程未拿到桌面 LS 令牌直接建新窗：${err.message}`,
                `可任选其一立即完成压缩/换新：`,
                `1. 在 run_command 执行：node "${path.resolve(import.meta.dirname, '..', 'bin', 'compact-cli.mjs')}" handover`,
                `2. 或直接请用户在输入框敲 /compact（PreInvocation 钩子会在压完第一轮自动把你的原话与总目标一字不漏塞回！）。`,
              ].join('\n'),
            },
          ],
        };
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: [
            `已锁死压缩防失忆留言（模式：${mode}，恢复包共 ${resident.totalChars.toLocaleString('en-US')} 字）！`,
            `- 当前上下文：${transcript.latestContextTokens.toLocaleString('en-US')} tokens`,
            `- 效果：① 无论何时反重力触发自动压缩或用户执行 \`/compact\`，下一轮 PreInvocation 钩子都会自动把【总目标 + 这段 keep 原话 + 已配置的角色卡/看板顶】一字不改注入回来；② 若你想现在立刻自建新会话接力，也可在 run_command 调 \`compact-cli.mjs handover\`。`,
          ].join('\n'),
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function dispatchMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.method === 'initialize') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'compact-switch', version: PLUGIN_VERSION },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized' || msg.id === undefined) {
    return;
  }
  if (msg.method === 'ping') {
    sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'tools/list') {
    sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    return;
  }
  if (msg.method === 'tools/call') {
    try {
      const result = await handleToolCall(msg.params?.name, msg.params?.arguments ?? {}, msg);
      sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `compact-switch error: ${err.message}` }],
        },
      });
    }
    return;
  }
  sendJsonRpc({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    if (buffer.startsWith('Content-Length:')) {
      const sep = buffer.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const m = buffer.slice(0, sep).match(/Content-Length:\s*(\d+)/i);
      const len = m ? Number.parseInt(m[1], 10) : 0;
      const bodyStart = sep + 4;
      if (Buffer.byteLength(buffer.slice(bodyStart), 'utf8') < len) break;
      const buf = Buffer.from(buffer.slice(bodyStart), 'utf8');
      const jsonStr = buf.subarray(0, len).toString('utf8');
      buffer = buf.subarray(len).toString('utf8');
      try {
        void dispatchMessage(JSON.parse(jsonStr));
      } catch {
        // ignore malformed frame
      }
      continue;
    }
    const nl = buffer.indexOf('\n');
    if (nl === -1) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      void dispatchMessage(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }
});
