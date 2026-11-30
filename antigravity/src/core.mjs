// Antigravity compact-switch core engine (Node >= 22, zero external dependencies).
// Protects Antigravity conversations against goal-dropping / amnesia during compaction,
// and empowers the agent to inspect real token usage, leave verbatim self-memos (`keep`),
// pin `goal` + `board` + optional team `role`, and either arm in-place compaction recovery or
// proactively hand over to a fresh clean Antigravity conversation via ConversationService.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export const PLUGIN_VERSION = '1.1.0';
export const KEEP_MARK = '【压缩前要求原样保留的话】';
export const GOAL_MARK = '【本会话不可丢失的总目标】';
export const BOARD_LIMIT = 6000;
export const CUT_NOTE = '（以下截断，原文见文件）';

export function resolveHomeDir(env = process.env) {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
}

export function resolveStateRoot(env = process.env) {
  const explicit = env.COMPACT_SWITCH_AGY_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveHomeDir(env), '.agents', 'compact-switch', 'antigravity');
}

function expandHomePath(raw, home) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (home) {
    if (trimmed === '~') return path.resolve(home);
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      return path.resolve(home, ...trimmed.slice(2).split(/[\\/]+/).filter(Boolean));
    }
  }
  return path.resolve(trimmed);
}

/**
 * Fault-tolerant single-file text reader:
 * - Verifies target is a regular file via `fs.statSync(p).isFile()`
 * - Strips optional UTF-8 BOM (`\uFEFF`)
 * - Never throws (returns `{ ok: false, error }` on missing, directory, or permission errors)
 */
export function safeReadTextFile(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '路径为空' };
  }
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      return { ok: false, error: st.isDirectory() ? '路径是目录而非文件' : '路径不是普通文件' };
    }
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return { ok: true, text: raw, size: st.size };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, error: '文件不存在' };
    if (err && err.code === 'EISDIR') return { ok: false, error: '路径是目录而非文件' };
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) return { ok: false, error: '无读取权限' };
    return { ok: false, error: err?.message || '读取失败' };
  }
}

/**
 * Safely resolve a relative subpath (`entryFile` or expanded `roleFilePattern`) inside `skillRoot`.
 * Rejects absolute paths, drive prefixes, `~`, `.`, `..`, and verifies target stays strictly inside `skillRoot`.
 */
export function resolveSafeSubpath(skillRoot, rel) {
  const trimmed = String(rel || '').trim();
  if (!trimmed) return { ok: false, error: '配置子路径为空' };
  if (path.isAbsolute(trimmed) || /^([A-Za-z]:|[\\/]|~([\\/]|$))/.test(trimmed)) {
    return { ok: false, error: '配置路径须为相对子路径，不能使用绝对路径' };
  }
  const segs = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..' || s.includes(':'))) {
    return { ok: false, error: '配置路径不能包含 .. 或非法路径段' };
  }
  const rootResolved = path.resolve(skillRoot);
  const targetResolved = path.resolve(rootResolved, ...segs);
  const relCheck = path.relative(rootResolved, targetResolved);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return { ok: false, error: '配置路径越出角色根目录' };
  }
  return { ok: true, path: targetResolved };
}

export function loadUserRoleConfig(env = process.env) {
  const home = resolveHomeDir(env);
  const cfgPath = path.join(home, '.agents', 'compact-switch', 'config.json');
  const readRes = safeReadTextFile(cfgPath);
  if (!readRes.ok) return {};
  try {
    const parsed = JSON.parse(readRes.text);
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      ...(typeof parsed.skillDir === 'string' ? { skillDir: parsed.skillDir } : {}),
      ...(typeof parsed.entryFile === 'string' ? { entryFile: parsed.entryFile } : {}),
      ...(typeof parsed.roleFilePattern === 'string' ? { roleFilePattern: parsed.roleFilePattern } : {}),
    };
  } catch {
    return {};
  }
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function probeGenericRolePath(skillRoot, role) {
  const candidates = [
    path.join(skillRoot, 'roles', `${role}.md`),
    path.join(skillRoot, 'team', role, 'ROLE.md'),
    path.join(skillRoot, 'team', role, 'SKILL.md'),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }
  const teamRoleDir = path.join(skillRoot, 'team', role);
  try {
    if (fs.existsSync(teamRoleDir) && fs.statSync(teamRoleDir).isDirectory()) {
      const mdFiles = fs
        .readdirSync(teamRoleDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name));
      if (mdFiles.length === 1) {
        const safeSingle = resolveSafeSubpath(skillRoot, `team/${role}/${mdFiles[0].name}`);
        if (safeSingle.ok) return safeSingle.path;
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return null;
}

/**
 * Resolve `skillDir`, `entryPath`, and `rolePath` in priority order:
 * 1) `COMPACT_SWITCH_SKILL_DIR` (and optional `COMPACT_SWITCH_ROLE_PATTERN`)
 * 2) `~/.agents/compact-switch/config.json` (`{ skillDir, entryFile, roleFilePattern }`)
 * 3) Generic fallback probing when `skillDir` + `role` are given without `roleFilePattern`:
 *    `roles/{role}.md` -> `team/{role}/ROLE.md` -> `team/{role}/SKILL.md` -> single `.md` inside `team/{role}/`
 */
export function resolveRoleFiles(role, env = process.env) {
  const cleanRole = String(role || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(cleanRole)) {
    return { configured: false, skillRoot: null, entryPath: null, rolePath: null, note: '角色名不合法' };
  }
  const home = resolveHomeDir(env);
  const fileCfg = loadUserRoleConfig(env);
  const envSkill = env.COMPACT_SWITCH_SKILL_DIR?.trim() || '';
  const envPattern = env.COMPACT_SWITCH_ROLE_PATTERN?.trim() || '';
  const cfgSkill = fileCfg.skillDir?.trim() || '';
  const cfgPattern = fileCfg.roleFilePattern?.trim() || '';

  const skillRoot = envSkill
    ? expandHomePath(envSkill, home)
    : cfgSkill
      ? expandHomePath(cfgSkill, home)
      : '';

  if (!skillRoot) {
    return {
      configured: false,
      skillRoot: null,
      entryPath: null,
      rolePath: null,
      note: '未配置角色目录（请设 COMPACT_SWITCH_SKILL_DIR 或 ~/.agents/compact-switch/config.json）',
    };
  }

  const entryRel = fileCfg.entryFile !== undefined ? fileCfg.entryFile.trim() : 'SKILL.md';
  let entryPath = null;
  let entryError = null;
  if (entryRel) {
    const safeEntry = resolveSafeSubpath(skillRoot, entryRel);
    if (safeEntry.ok) entryPath = safeEntry.path;
    else entryError = safeEntry.error;
  }

  let rolePath = null;
  let roleError = null;
  if (envPattern) {
    const safeRole = resolveSafeSubpath(skillRoot, envPattern.replaceAll('{role}', cleanRole));
    if (safeRole.ok) rolePath = safeRole.path;
    else roleError = safeRole.error;
  } else if (cfgPattern) {
    const safePat = resolveSafeSubpath(skillRoot, cfgPattern.replaceAll('{role}', cleanRole));
    if (!safePat.ok) {
      roleError = safePat.error;
    } else if (!envSkill || isRegularFile(safePat.path)) {
      rolePath = safePat.path;
    } else {
      rolePath = probeGenericRolePath(skillRoot, cleanRole) || safePat.path;
    }
  } else {
    rolePath = probeGenericRolePath(skillRoot, cleanRole) || path.join(skillRoot, 'roles', `${cleanRole}.md`);
  }

  return { configured: true, skillRoot, entryPath, entryError, rolePath, roleError };
}

export function resolveSkillDir(env = process.env) {
  const home = resolveHomeDir(env);
  const explicit = env.COMPACT_SWITCH_SKILL_DIR?.trim();
  if (explicit) return expandHomePath(explicit, home);
  const fileCfg = loadUserRoleConfig(env);
  if (fileCfg.skillDir?.trim()) return expandHomePath(fileCfg.skillDir.trim(), home);
  return '';
}

export function isSafeConversationId(conversationId) {
  return (
    typeof conversationId === 'string' &&
    conversationId.length > 0 &&
    conversationId !== '.' &&
    conversationId !== '..' &&
    /^[A-Za-z0-9._-]+$/.test(conversationId)
  );
}

export function resolveTranscriptCandidates(conversationId, explicitPath, env = process.env) {
  const out = [];
  if (explicitPath && typeof explicitPath === 'string') out.push(path.resolve(explicitPath));
  if (isSafeConversationId(conversationId)) {
    const home = resolveHomeDir(env);
    for (const product of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
      out.push(
        path.join(home, '.gemini', product, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')
      );
    }
  }
  return [...new Set(out)];
}

export function sessionFilePath(conversationId, env = process.env) {
  const safeId = String(conversationId || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safeId || safeId === '.' || safeId === '..') throw new Error('Missing valid conversationId');
  return path.join(resolveStateRoot(env), 'sessions', `${safeId}.json`);
}

export function loadSessionState(conversationId, env = process.env) {
  const file = sessionFilePath(conversationId, env);
  const readRes = safeReadTextFile(file);
  if (!readRes.ok) {
    return {
      conversationId,
      paused: false,
      autoGoal: undefined,
      goal: undefined,
      role: undefined,
      board: undefined,
      keep: undefined,
      keepUpdatedAt: undefined,
      armImmediateInject: false,
      peakContextTokens: 0,
      lastContextTokens: 0,
      lastStepIndex: -1,
      lastTranscriptLines: 0,
      lastInjectedAt: undefined,
      lastInjectedReason: undefined,
      compactionCount: 0,
    };
  }
  try {
    return { paused: false, peakContextTokens: 0, compactionCount: 0, ...JSON.parse(readRes.text) };
  } catch {
    return { conversationId, paused: false, peakContextTokens: 0, compactionCount: 0 };
  }
}

export function saveSessionState(conversationId, state, env = process.env) {
  const file = sessionFilePath(conversationId, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...state, conversationId }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

export function extractCleanUserRequest(rawText) {
  if (typeof rawText !== 'string') return '';
  const m = rawText.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = (m ? m[1] : rawText).trim();
  if (!body || body.startsWith('/compact')) return '';
  return [...body].slice(0, 1500).join('');
}

export function inspectTranscript(conversationId, explicitPath, env = process.env) {
  const candidates = resolveTranscriptCandidates(conversationId, explicitPath, env);
  let found = '';
  let readRes = null;
  for (const candidate of candidates) {
    const res = safeReadTextFile(candidate);
    if (res.ok) {
      found = candidate;
      readRes = res;
      break;
    }
  }
  if (!found || !readRes) {
    return {
      exists: false,
      path: candidates[0] || '',
      bytes: 0,
      lineCount: 0,
      lastStepIndex: -1,
      latestContextTokens: 0,
      maxContextTokensSeen: 0,
      firstUserRequest: '',
      hasExplicitCompactStep: false,
      lastCompactStepIndex: -1,
      model: undefined,
    };
  }

  const lines = readRes.text.split(/\r?\n/).filter(Boolean);
  let lastStepIndex = -1;
  let latestContextTokens = 0;
  let maxContextTokensSeen = 0;
  let firstUserRequest = '';
  let lastCompactStepIndex = -1;
  let model;

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry.step_index === 'number' && entry.step_index > lastStepIndex) {
      lastStepIndex = entry.step_index;
    }
    if (!firstUserRequest && entry.source === 'USER_EXPLICIT' && entry.type === 'USER_INPUT') {
      firstUserRequest = extractCleanUserRequest(entry.content);
    }
    const typeStr = String(entry.type || '').toUpperCase();
    if (
      typeStr.includes('COMPACT') ||
      typeStr.includes('SUMMARY') ||
      (entry.source === 'USER_EXPLICIT' && typeof entry.content === 'string' && /^\s*\/compact\b/i.test(extractCleanUserRequest(entry.content) || entry.content))
    ) {
      if (typeof entry.step_index === 'number') lastCompactStepIndex = entry.step_index;
    }
    const inTok = typeof entry.input_tokens === 'number' ? entry.input_tokens : 0;
    const cacheTok = typeof entry.cache_read_tokens === 'number' ? entry.cache_read_tokens : 0;
    const ctx = inTok + cacheTok;
    if (ctx > 0) {
      latestContextTokens = ctx;
      if (ctx > maxContextTokensSeen) maxContextTokensSeen = ctx;
    }
    if (typeof entry.model === 'string' && entry.model) model = entry.model;
  }

  return {
    exists: true,
    path: found,
    bytes: readRes.size ?? Buffer.byteLength(readRes.text, 'utf8'),
    lineCount: lines.length,
    lastStepIndex,
    latestContextTokens,
    maxContextTokensSeen,
    firstUserRequest,
    hasExplicitCompactStep: lastCompactStepIndex >= 0,
    lastCompactStepIndex,
    model,
  };
}

export function boardTop(text) {
  const lines = String(text || '').split(/\r?\n/);
  let headings = 0;
  let fence;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (run) {
      const marks = run[1] ?? '';
      const rest = run[2] ?? '';
      const mark = marks.charAt(0);
      if (fence === undefined) {
        if (!(mark === '`' && rest.includes('`'))) fence = { mark, size: marks.length };
      } else if (mark === fence.mark && marks.length >= fence.size && rest.trim() === '') {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined || !line.startsWith('# ')) continue;
    headings += 1;
    if (headings === 2) {
      end = i;
      break;
    }
  }
  const top = lines.slice(0, end).join('\n').trimEnd();
  const chars = [...top];
  if (chars.length <= BOARD_LIMIT) return { text: top, isCut: false, chars: chars.length };
  return {
    text: `${chars.slice(0, BOARD_LIMIT).join('')}\n${CUT_NOTE}`,
    isCut: true,
    chars: BOARD_LIMIT,
  };
}

export function buildResidentPayload(state, env = process.env) {
  const blocks = [];
  const parts = [];

  const effectiveGoal = state.goal || state.autoGoal;
  if (effectiveGoal) {
    blocks.push(`${GOAL_MARK}\n${effectiveGoal}`);
    parts.push({ label: '总目标', chars: [...effectiveGoal].length, ok: true });
  }

  if (state.keep) {
    blocks.push(`${KEEP_MARK}\n${state.keep}`);
    parts.push({ label: '自留原话(keep)', chars: [...state.keep].length, ok: true });
  }

  if (state.role) {
    const resolved = resolveRoleFiles(state.role, env);
    if (!resolved.configured) {
      parts.push({ label: `角色卡 ${state.role}`, chars: 0, ok: false, note: resolved.note || '未配置角色目录' });
    } else {
      if (resolved.entryError) {
        parts.push({ label: '入口', chars: 0, ok: false, note: resolved.entryError });
      } else if (resolved.entryPath) {
        const entryRes = safeReadTextFile(resolved.entryPath);
        if (entryRes.ok) {
          const t = entryRes.text.trimEnd();
          blocks.push(`――― 入口（${resolved.entryPath}）―――\n${t}`);
          parts.push({ label: '入口', path: resolved.entryPath, chars: [...t].length, ok: true });
        } else {
          parts.push({ label: '入口', path: resolved.entryPath, chars: 0, ok: false, note: entryRes.error });
        }
      }

      if (resolved.roleError) {
        parts.push({ label: `角色卡 ${state.role}`, chars: 0, ok: false, note: resolved.roleError });
      } else if (resolved.rolePath) {
        const roleRes = safeReadTextFile(resolved.rolePath);
        if (roleRes.ok) {
          const t = roleRes.text.trimEnd();
          blocks.push(`――― 角色卡 ${state.role}（${resolved.rolePath}）―――\n${t}`);
          parts.push({ label: `角色卡 ${state.role}`, path: resolved.rolePath, chars: [...t].length, ok: true });
        } else {
          parts.push({ label: `角色卡 ${state.role}`, path: resolved.rolePath, chars: 0, ok: false, note: roleRes.error });
        }
      }
    }
  }

  if (state.board) {
    const boardRes = safeReadTextFile(state.board);
    if (boardRes.ok) {
      const top = boardTop(boardRes.text);
      blocks.push(`――― 看板顶（${state.board}）―――\n${top.text}`);
      parts.push({
        label: '看板顶',
        path: state.board,
        chars: top.chars,
        ok: true,
        ...(top.isCut ? { note: `超过 ${BOARD_LIMIT} 字已截断` } : {}),
      });
    } else {
      parts.push({ label: '看板顶', path: state.board, chars: 0, ok: false, note: boardRes.error });
    }
  }

  const header = `【反重力压缩开关 · 防失忆原样恢复】检测到上下文压缩或换新恢复（时间：${new Date().toISOString()}）。以下总目标、你压缩前给自己的留言与常驻规范均为磁盘原样读取，严禁遗忘或偏离：`;
  const fullText = blocks.length > 0 ? [header, ...blocks].join('\n\n') : '';
  return { text: fullText, parts, totalChars: [...fullText].length };
}

/**
 * Evaluate PreInvocation / SessionStart hook logic:
 * - Captures initial user goal automatically on turn 1 so auto-compact can NEVER lose it.
 * - Detects compaction via:
 *   1) `/compact` in lastUserInput
 *   2) New explicit compact/summary step in transcript.jsonl
 *   3) Context token drop >= 30% AND >= 15,000 tokens from peakContextTokens
 *   4) Transcript line-count shrinkage
 *   5) Explicit `armImmediateInject` flag
 * - Injects at 0 token cost on ordinary turns, and 100% resurrects immediately after compaction!
 */
export function evaluateHookPayload(payload = {}, env = process.env) {
  const conversationId = payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID;
  if (!conversationId) return {};

  const state = loadSessionState(conversationId, env);
  if (state.paused) return {};

  const transcript = inspectTranscript(conversationId, payload.transcriptPath, env);
  let dirty = false;

  // Auto-lock the initial user goal so even unexpected auto-compaction never drops the goal!
  const candidateGoal = transcript.firstUserRequest || extractCleanUserRequest(payload.lastUserInput);
  if (!state.autoGoal && candidateGoal) {
    state.autoGoal = candidateGoal;
    dirty = true;
  }

  let compactionReason = null;
  const lastInputRaw = String(payload.lastUserInput || '').trim();

  if (/^\/compact\b/i.test(lastInputRaw)) {
    compactionReason = 'user-slash-compact';
  } else if (
    transcript.hasExplicitCompactStep &&
    transcript.lastCompactStepIndex > (state.lastInjectedCompactStep ?? -1)
  ) {
    compactionReason = `transcript-compact-step-${transcript.lastCompactStepIndex}`;
    state.lastInjectedCompactStep = transcript.lastCompactStepIndex;
  } else if (
    state.peakContextTokens >= 30000 &&
    transcript.latestContextTokens > 0 &&
    transcript.latestContextTokens <= state.peakContextTokens * 0.7 &&
    state.peakContextTokens - transcript.latestContextTokens >= 15000
  ) {
    compactionReason = `token-drop-${state.peakContextTokens}-to-${transcript.latestContextTokens}`;
  } else if (
    state.lastTranscriptLines > 10 &&
    transcript.exists &&
    transcript.lineCount > 0 &&
    transcript.lineCount < state.lastTranscriptLines
  ) {
    compactionReason = `transcript-rewritten-${state.lastTranscriptLines}-to-${transcript.lineCount}`;
  } else if (state.armImmediateInject === true) {
    compactionReason = 'explicit-inject-armed';
  }

  // Update telemetry watermarks
  if (compactionReason) {
    state.peakContextTokens = transcript.latestContextTokens || 0;
    state.armImmediateInject = false;
    state.compactionCount = (state.compactionCount || 0) + 1;
    state.lastInjectedAt = new Date().toISOString();
    state.lastInjectedReason = compactionReason;
    dirty = true;
  } else if (transcript.latestContextTokens > (state.peakContextTokens || 0)) {
    state.peakContextTokens = transcript.latestContextTokens;
    dirty = true;
  }

  if (transcript.latestContextTokens !== state.lastContextTokens) {
    state.lastContextTokens = transcript.latestContextTokens;
    dirty = true;
  }
  if (transcript.lineCount !== state.lastTranscriptLines) {
    state.lastTranscriptLines = transcript.lineCount;
    dirty = true;
  }
  if (transcript.lastStepIndex !== state.lastStepIndex) {
    state.lastStepIndex = transcript.lastStepIndex;
    dirty = true;
  }

  if (dirty) saveSessionState(conversationId, state, env);

  if (!compactionReason) return {};

  const resident = buildResidentPayload(state, env);
  if (!resident.text) return {};

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: resident.text,
          metadata: {
            user_markdown: `> **压缩开关护盾已生效**（触发原因：\`${compactionReason}\`）—— 已原样找回总目标${state.keep ? '、自留原话' : ''}${state.role ? `与 \`${state.role}\` 角色卡` : ''}${state.board ? '及看板顶' : ''}（共 ${resident.totalChars.toLocaleString('en-US')} 字）。`,
          },
        },
      },
    ],
  };
}

/**
 * Parse `ANTIGRAVITY_LS_ADDRESS` supporting with/without `http://` (or `https://`) and IPv4/IPv6/localhost loopback checks.
 */
export function parseLoopbackLsAddress(rawAddr) {
  const trimmed = String(rawAddr || '').trim();
  if (!trimmed) throw new Error('Empty ANTIGRAVITY_LS_ADDRESS');
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid ANTIGRAVITY_LS_ADDRESS: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol in ANTIGRAVITY_LS_ADDRESS: ${parsed.protocol}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const lower = host.toLowerCase();
  const isLoopback =
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '0:0:0:0:0:0:0:1' ||
    /^127(?:\.\d{1,3}){3}$/.test(lower);
  if (!isLoopback) {
    throw new Error(`Refusing non-loopback ANTIGRAVITY_LS_ADDRESS host: ${host}`);
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port in ANTIGRAVITY_LS_ADDRESS: ${trimmed}`);
  }
  const basePath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
  return { protocol: parsed.protocol, host, port, basePath };
}

/**
 * Call Antigravity local ConversationService over HTTP+JSON (strictly loopback, bypassing proxies)
 * to proactively hand over a bloated session into a brand-new clean conversation with verbatim self-memo!
 */
export function postConversationService(method, body, env = process.env) {
  return new Promise((resolve, reject) => {
    const addr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!addr || !csrf) {
      reject(
        new Error(
          'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not present in this process environment; run `node "$HOME/.gemini/config/plugins/compact-switch/bin/compact-cli.mjs" handover` via run_command, or ask user to type `/compact` (your keep memo is already safely armed!).'
        )
      );
      return;
    }
    let endpoint;
    try {
      endpoint = parseLoopbackLsAddress(addr);
    } catch (err) {
      reject(err);
      return;
    }
    const payload = JSON.stringify(body);
    const transport = endpoint.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        host: endpoint.host,
        port: endpoint.port,
        path: `${endpoint.basePath}/product.v1.ConversationService/${method}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'connect-protocol-version': '1',
          'x-antigravity-csrf-token': csrf,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            reject(new Error(`ConversationService/${method} HTTP ${res.statusCode}: ${text}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve({ raw: text });
          }
        });
      }
    );
    req.setTimeout(8000, () => {
      req.destroy(new Error(`ConversationService/${method} timeout`));
    });
    req.once('error', reject);
    req.end(payload);
  });
}

export async function performProactiveHandover({
  conversationId,
  state,
  title,
  model,
  archiveCurrent = false,
  env = process.env,
}) {
  const resident = buildResidentPayload(state, env);
  const promptText = [
    `【压缩开关 · 主动换新接力会话】（接棒自原会话 \`${conversationId}\`）`,
    resident.text || `${GOAL_MARK}\n${state.goal || state.autoGoal || '（未记录）'}\n\n${KEEP_MARK}\n${state.keep || ''}`,
    '请直接从上方【压缩前要求原样保留的话】中的“下一步第一件事”无缝继续推进，无需重复寒暄。',
  ].join('\n\n');

  const reqBody = {
    ...(env.ANTIGRAVITY_PROJECT_ID ? { projectId: env.ANTIGRAVITY_PROJECT_ID } : {}),
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
    tags: ['compact-switch-handover'],
    prompt: [{ text: promptText }],
  };

  const created = await postConversationService('CreateConversation', reqBody, env);
  const newId = created?.conversation?.id;
  if (newId) {
    saveSessionState(
      newId,
      {
        conversationId: newId,
        paused: false,
        autoGoal: state.goal || state.autoGoal,
        goal: state.goal || state.autoGoal,
        role: state.role,
        board: state.board,
        keep: state.keep,
        keepUpdatedAt: new Date().toISOString(),
        peakContextTokens: 0,
        compactionCount: 0,
      },
      env
    );
  }
  if (archiveCurrent && conversationId) {
    await postConversationService(
      'UpdateConversation',
      { conversationId, annotations: { archived: true } },
      env
    ).catch(() => {});
  }
  return { newConversationId: newId, created };
}
