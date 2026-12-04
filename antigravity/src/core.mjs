// Dual-host (Antigravity + Codex) compact-switch core engine (Node >= 22, zero external dependencies).
// Protects Antigravity App/CLI and Codex CLI/App conversations against goal-dropping / amnesia during compaction,
// reads real context tokens from Antigravity `transcript.jsonl` or Codex `rollout-*.jsonl`,
// manages single-use anti-replay auto-compact tickets, and supports same-model proactive handover.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const PLUGIN_VERSION = '1.4.0';
export const KEEP_MARK = '【压缩前要求原样保留的话】';
export const GOAL_MARK = '【本会话不可丢失的总目标】';
export const CONSTRAINTS_MARK = '【用户硬约束与禁做项】';
export const BOARD_LIMIT = 1500;
export const CUT_NOTE = '（以下截断，原文见文件）';
const HIGH_CONTEXT_TOKENS = { antigravity: 180_000, codex: 180_000, claude: 140_000 };
const HIGH_CONTEXT_WARNING_INTERVAL = 60_000;
const HARD_CONTEXT_TOKENS = { antigravity: 250_000, codex: 250_000, claude: 200_000 };
const CONTEXT_WINDOWS = { antigravity: 512_000, claude: 1_000_000 };
export const DEFAULT_TICKET_TTL_MS = 120000;
export const DEFAULT_MAX_ARCHIVED_HANDOVERS = 3;
export const APP_COMPACT_SIDECAR_ID = 'app-auto-compact';

const HANDOVER_PROMPT_HEADER_RE = /^【压缩开关\s*·\s*主动换新接力会话】/;
const APP_HANDOVER_HEADER = '【压缩开关 · 自动换新接续会话】';
const APP_JOB_ID_RE = /^[0-9a-f]{32}$/;
const LEGACY_TITLE_PREFIX_RE = /^(?:(?:📬\s*)|(?:\[续\]\s*))+/u;

/**
  * Stable Antigravity FutureAide owner ID derived from the local conversation ID.
  */
export function antigravityOwnerIdFor(conversationId) {
  const clean = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!isSafeConversationId(clean) || clean === 'default-session' || clean === 'codex-default') {
    return undefined;
  }
  return (
    'owner-' +
    crypto.createHash('sha256').update(`antigravity:local:${clean.toLowerCase()}`).digest('hex').slice(0, 32)
  );
}

/**
  * Parse `<baseName>` and 1-based handover sequence number from a raw conversation title:
  * - Strips legacy `📬` and repeated `[续]` prefixes
  * - Recognizes trailing `<space><2..99>` (no leading zeros) as a handover sequence number:
  *   `Foo Bar` -> `{ baseName: 'Foo Bar', seq: 1 }`, `Foo Bar 2` -> `{ baseName: 'Foo Bar', seq: 2 }`,
  *   while `Fix Bug 2026` -> `{ baseName: 'Fix Bug 2026', seq: 1 }` and `Sprint 1` -> `{ baseName: 'Sprint 1', seq: 1 }`.
  */
export function parseConversationBaseNameAndSeq(rawTitle) {
  if (typeof rawTitle !== 'string') return { baseName: '', seq: 1 };
  const trimmed = rawTitle.trim();
  if (!trimmed || HANDOVER_PROMPT_HEADER_RE.test(trimmed)) {
    return { baseName: '', seq: 1 };
  }
  const stripped = trimmed.replace(LEGACY_TITLE_PREFIX_RE, '').trim();
  if (!stripped || HANDOVER_PROMPT_HEADER_RE.test(stripped)) {
    return { baseName: '', seq: 1 };
  }
  const m = /^(.*\S)\s+([2-9]|[1-9]\d)$/.exec(stripped);
  if (m) {
    const seqNum = Number.parseInt(m[2], 10);
    if (seqNum >= 2 && seqNum <= 99) {
      return { baseName: m[1].trim(), seq: seqNum };
    }
  }
  return { baseName: stripped, seq: 1 };
}

export function nextConversationTitle(rawTitle, minSeq = 2) {
  const { baseName, seq } = parseConversationBaseNameAndSeq(rawTitle);
  if (!baseName) return '';
  const floor = Number.isSafeInteger(minSeq) && minSeq >= 2 ? minSeq : 2;
  return `${baseName} ${Math.max(floor, seq + 1)}`;
}

export function extractHandoverSourceId(rawText) {
  if (typeof rawText !== 'string') return undefined;
  if (appPromptText(rawText).startsWith(APP_HANDOVER_HEADER)) return undefined;
  const m = rawText.match(/【压缩开关\s*·\s*主动换新接力会话】（接棒自原会话\s*`([A-Za-z0-9._-]+)`）/);
  return m && isSafeConversationId(m[1]) ? m[1] : undefined;
}

export function resolveHomeDir(env = process.env) {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
}

export function resolveLocalAppData(env = process.env) {
  const explicit = env.LOCALAPPDATA?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveHomeDir(env), 'AppData', 'Local');
}

export function detectHost({ argv = [], env = process.env } = {}) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
    if (a === '--host' && argv[i + 1]) {
      const v = String(argv[i + 1]).trim().toLowerCase();
      if (v === 'codex' || v === 'antigravity' || v === 'claude') return v;
    }
    if (a.startsWith('--host=')) {
      const v = a.slice('--host='.length).trim().toLowerCase();
      if (v === 'codex' || v === 'antigravity' || v === 'claude') return v;
    }
  }
  if (env.FUTUREAIDE_MANAGED_TARGET === 'codex-cli') return 'codex';
  if (env.FUTUREAIDE_MANAGED_TARGET === 'agy-cli') return 'antigravity';
  if (env.FUTUREAIDE_MANAGED_TARGET === 'claude-cli') return 'claude';
  const explicitEnv = env.COMPACT_SWITCH_HOST?.trim().toLowerCase();
  if (explicitEnv === 'codex' || explicitEnv === 'antigravity' || explicitEnv === 'claude') return explicitEnv;
  if (
    (env.CODEX_THREAD_ID?.trim() || env.CODEX_CI?.trim()) &&
    !env.ANTIGRAVITY_CONVERSATION_ID?.trim()
  ) {
    return 'codex';
  }
  return 'antigravity';
}

export function isFutureAideManagedCli(env = process.env) {
  return String(env.FUTUREAIDE_MANAGED_CLI || '').trim() === '1';
}

export function futureAideTaskId(env = process.env) {
  return env.FUTUREAIDE_PARENT_TASK_ID?.trim() || env.FUTUREAIDE_TASK_ID?.trim();
}

export function isManagedSingleTurnCli(env = process.env) {
  const raw = String(env.COMPACT_SWITCH_MANAGED_CLI || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || isFutureAideManagedCli(env);
}

const rolePrefixes = {
  boss: ['boss'],
  'planner-lead': ['planner-lead', '主控', '重型主控', '领队', '分域领队', '总装领队', '主策'],
  reviewer: ['reviewer', '跨端审查', '代码审查', '高危审查', '审查', '审查员', '审查官', '督察'],
  builder: ['builder', '前端', '后端', '前端执行', '后端执行', '执行师', '主创', '设计师',
    '前端执行师', '后端执行师', '前端主创', '后端主创', '前端设计师', '后端设计师'],
  scout: ['scout', '调查', '调查员'],
};

function isRoleName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
}

function matchesRolePrefix(caller, prefix) {
  return caller.startsWith(prefix) && /^(?:$|[\s_\-/:：·－—\d])/.test(caller.slice(prefix.length));
}

export function resolveDefaultCallerRole(env = process.env) {
  const explicit = env.COMPACT_SWITCH_ROLE?.trim();
  if (isRoleName(explicit)) return explicit;
  const role = env.FUTUREAIDE_CALLER_ROLE?.trim();
  if (!role) return;
  const caller = role.toLowerCase();
  const alias = Object.entries(loadUserRoleConfig(env).roleAliases ?? {})
    .sort(([a], [b]) => b.length - a.length)
    .find(([prefix]) => matchesRolePrefix(caller, prefix.toLowerCase()));
  if (alias) return alias[1];
  for (const [name, prefixes] of Object.entries(rolePrefixes)) {
    if (prefixes.some(prefix => matchesRolePrefix(caller, prefix))) return name;
  }
  if (isRoleName(role)) {
    const { rolePath, skillRoot } = resolveRoleFiles(role, env);
    if (rolePath && safeReadTextFile(rolePath, skillRoot).ok) return role;
  }
}

export function resolveFutureAideTurnSession(env = process.env, host = detectHost({ env })) {
  const directory = env.FUTUREAIDE_TURN_DIR?.trim();
  const fields = host === 'claude' ? ['sessionId'] : host === 'codex' ? ['threadId', 'thread_id'] : ['conversationId', 'conversation_id'];
  let workspace;
  const inspect = (line) => {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    for (const item of [record, record?.init, record?.step_update, record?.result]) {
      if (!item || typeof item !== 'object') continue;
      const cwd = item.workspace || item.cwd || item.sessionCwd;
      if (!workspace && typeof cwd === 'string' && cwd.trim()) workspace = cwd.trim();
      for (const field of [...fields, 'session_id']) {
        const id = item[field];
        if (typeof id === 'string' && isSafeConversationId(id.trim())) return id.trim();
      }
    }
  };

  if (directory) {
    for (const file of ['state.json', 'terminal.json', 'turn.json']) {
      const read = safeReadTextFile(path.join(directory, file));
      if (!read.ok) continue;
      const sessionId = inspect(read.text) ||
        read.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse().map(inspect).find(Boolean);
      if (sessionId) return { sessionId, workspace };
    }
    let fd;
    try {
      const streamPath = path.join(directory, 'stdout.stream.jsonl');
      if (!fs.statSync(streamPath).isFile()) return { sessionId: undefined, workspace };
      fd = fs.openSync(streamPath, 'r');
      const chunk = Buffer.alloc(8192);
      const decoder = new TextDecoder('utf-8');
      let remainder = '';
      let linesRead = 0;
      while (linesRead < 30) {
        const bytes = fs.readSync(fd, chunk);
        const lines = (remainder + decoder.decode(chunk.subarray(0, bytes), { stream: bytes > 0 })).split('\n');
        remainder = bytes ? lines.pop() : '';
        for (const line of lines.slice(0, 30 - linesRead)) {
          linesRead += 1;
          const sessionId = inspect(line);
          if (sessionId) return { sessionId, workspace };
        }
        if (!bytes) break;
      }
    } catch {
      // The worker can create or replace its files while we read them.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return { sessionId: undefined, workspace };
}

export function futureAideSessionKey(env = process.env) {
  const agentId = env.FUTUREAIDE_PARENT_AGENT_ID?.trim();
  const turnDir = env.FUTUREAIDE_TURN_DIR?.trim();
  const runId = (env.FUTUREAIDE_RUN_ID || env.FUTUREAIDE_PARENT_REQUEST_ID)?.trim();
  if (!agentId && !turnDir && !runId) return undefined;
  const scope = JSON.stringify([agentId, turnDir && normalizePathKey(turnDir), runId, !turnDir && !runId ? process.pid : null]);
  const prefix = isSafeConversationId(agentId) ? `fa-${agentId.slice(0, 80)}` : 'fa';
  return `${prefix}-${textSignature(scope)}`;
}

export function resolveStateRoot(env = process.env, host = 'antigravity') {
  if (host === 'claude') {
    return path.resolve(env.COMPACT_SWITCH_CLAUDE_DIR ||
      path.join(resolveHomeDir(env), '.agents', 'compact-switch', 'claude'));
  }
  if (host === 'codex') {
    const explicitCodex = env.COMPACT_SWITCH_CODEX_DIR?.trim();
    if (explicitCodex) return path.resolve(explicitCodex);
    const explicitAgy = env.COMPACT_SWITCH_AGY_DIR?.trim();
    if (explicitAgy) return path.join(path.resolve(explicitAgy), 'codex');
    return path.join(resolveHomeDir(env), '.agents', 'compact-switch', 'codex');
  }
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
  * - With a root, only reads canonical paths strictly inside that directory
  * - Strips optional UTF-8 BOM (`\uFEFF`)
  * - Never throws (returns `{ ok: false, error }` on missing, directory, or permission errors)
  */
export function safeReadTextFile(filePath, rootPath, { versioned = false } = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '路径为空' };
  }
  try {
    if (rootPath) {
      const root = fs.realpathSync(rootPath);
      filePath = fs.realpathSync(filePath);
      const relative = path.relative(root, filePath);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return { ok: false, error: '配置路径越出角色根目录' };
      }
    }
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      return { ok: false, error: st.isDirectory() ? '路径是目录而非文件' : '路径不是普通文件' };
    }
    const raw = fs.readFileSync(filePath);
    return { ok: true, text: raw.toString('utf8').replace(/^\uFEFF/, ''), size: st.size,
      ...(versioned && { version: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8) }) };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // realpath of a missing leaf cannot distinguish a missing file from an escaped parent.
      if (rootPath) {
        let current = rootPath;
        try {
          if (!fs.lstatSync(rootPath, { throwIfNoEntry: false })) return { ok: false, error: '文件不存在' };
          const root = fs.realpathSync(rootPath);
          for (const segment of path.relative(rootPath, filePath).split(path.sep)) {
            current = path.join(current, segment);
            const entry = fs.lstatSync(current, { throwIfNoEntry: false });
            if (!entry) break;
            if (!entry.isSymbolicLink()) continue;
            const relative = path.relative(root, fs.realpathSync(current));
            if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
              return { ok: false, error: '配置路径越出角色根目录' };
            }
          }
        } catch { return { ok: false, error: '无法校验角色目录路径' }; }
      }
      return { ok: false, error: '文件不存在' };
    }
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
  const invalidWindowsName = s => process.platform === 'win32' && (/[<>|"?*\x00-\x1f]|[. ]$/.test(s) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s));
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..' || /[:\0]/.test(s) || invalidWindowsName(s))) {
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
    const roleAliases = parsed.roleAliases && typeof parsed.roleAliases === 'object' && !Array.isArray(parsed.roleAliases)
      ? Object.fromEntries(Object.entries(parsed.roleAliases)
        .filter(([prefix, role]) => prefix.trim() && isRoleName(role))
        .map(([prefix, role]) => [prefix.trim(), role]))
      : undefined;
    return {
      ...(typeof parsed.skillDir === 'string' ? { skillDir: parsed.skillDir } : {}),
      ...(typeof parsed.entryFile === 'string' ? { entryFile: parsed.entryFile } : {}),
      ...(typeof parsed.roleFilePattern === 'string' ? { roleFilePattern: parsed.roleFilePattern } : {}),
      ...(roleAliases && { roleAliases }),
      contextWindowTokens: parsed.contextWindowTokens,
      hardContextTokens: parsed.hardContextTokens,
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
    path.join(skillRoot, 'team', role, '角色.md'),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }
  const teamRoleDir = path.join(skillRoot, 'team', role);
  try {
    if (fs.existsSync(teamRoleDir) && fs.statSync(teamRoleDir).isDirectory()) {
      const mdFiles = fs
        .readdirSync(teamRoleDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name) && !/^(grill|plan|doing|end)\.md$/i.test(entry.name));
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
  *    `roles/{role}.md` -> `team/{role}/ROLE.md` -> `team/{role}/SKILL.md` -> `team/{role}/角色.md` -> single non-stage `.md` inside `team/{role}/`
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
    const products = isFutureAideManagedCli(env) && env.FUTUREAIDE_MANAGED_TARGET === 'agy-cli'
      ? ['antigravity-cli']
      : ['antigravity', 'antigravity-cli', 'antigravity-ide'];
    for (const product of products) {
      out.push(
        path.join(home, '.gemini', product, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')
      );
    }
  }
  return [...new Set(out)];
}

function sessionStorageDirectory(env, host) {
  const root = path.join(resolveStateRoot(env, host), 'sessions');
  if (!isFutureAideManagedCli(env)) return root;

  const agentId = env.FUTUREAIDE_PARENT_AGENT_ID?.trim();
  const taskId = futureAideTaskId(env);
  // Native sessions can be reused across tasks. Old unscoped files cannot prove ownership.
  const owner = agentId && taskId ? ['task', agentId, taskId] : ['turn', futureAideSessionKey(env) || process.pid];
  return path.join(root, 'managed', textSignature(JSON.stringify(owner)));
}

export function sessionFilePath(conversationId, env = process.env, host = 'antigravity') {
  const safeId = String(conversationId || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safeId || safeId === '.' || safeId === '..') throw new Error('Missing valid conversationId');
  return path.join(sessionStorageDirectory(env, host), `${safeId}.json`);
}

const loadedSessions = new WeakMap();

const DEFAULT_STATE_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STATE_LOCK_STALE_MS = 400;
const IN_PROGRESS_STEP_STATUSES = new Set(['RUNNING', 'PENDING', 'IN_PROGRESS']);
const FAILED_STEP_STATUSES = new Set(['CANCELLED', 'CANCELED', 'FAILED', 'ERROR', 'ABORTED']);
const SUCCEEDED_STEP_STATUSES = new Set(['DONE', 'COMPLETED', 'SUCCESS', 'OK']);

function isSucceededStepStatus(status) {
  return !status || SUCCEEDED_STEP_STATUSES.has(status);
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const atomics = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(atomics, 0, 0, ms);
}

export function appCompactDirectory(env = process.env) {
  return path.join(resolveStateRoot(env, 'antigravity'), 'app-compact');
}

// Use the install destination at install time and the running MCP plugin's
// own install root during recovery. The working directory is the user's project.
export function appCompactManifestPath(pluginRoot) {
  return path.join(pluginRoot, 'sidecars', APP_COMPACT_SIDECAR_ID, 'sidecar.json');
}

export function isAppConversationId(id) {
  return isSafeConversationId(id) && !id.endsWith('.') && id !== 'default-session' && id !== 'codex-default' &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id);
}

function appJobPaths(conversationId, env) {
  if (!isAppConversationId(conversationId)) throw new TypeError('Invalid App conversation ID');
  const dir = appCompactDirectory(env);
  const locks = path.join(dir, '.locks');
  return {
    current: path.join(dir, `${conversationId}.current.json`),
    incoming: path.join(dir, `${conversationId}.incoming.json`),
    job: ticket => path.join(dir, `${conversationId}.${ticket}.json`),
    locks,
    lock: path.join(locks, conversationId),
  };
}

function validAppPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

export function appCompactPidIsAlive(pid) {
  if (!validAppPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Failure to establish identity or liveness is not evidence of exit.
    return err.code !== 'ESRCH';
  }
}

const pidQueryOptions = { encoding: 'utf8', windowsHide: true, timeout: 4000 };
// An installed MCP may reload this module while the process stays the same.
const processIdentityKey = Symbol.for('compact-switch.app-compact-process-identity');

function readAppProcessIdentity(pid) {
  if (!validAppPid(pid)) return undefined;
  try {
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `try { [System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc() } catch {}`], {
        ...pidQueryOptions, env: { SystemRoot: systemRoot, WINDIR: systemRoot },
      });
      const ticks = result.stdout?.trim();
      if (result.status === 0 && /^\d+$/.test(ticks || '')) {
        return { generation: `win:${ticks}`, startedAtMs: Number((BigInt(ticks) - 116444736000000000n) / 10000n) };
      }
      return undefined;
    }
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (!/^\d+$/.test(started || '') || !boot) return undefined;
      const bootTime = Number(/^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1]);
      // Linux /proc starttime is in USER_HZ units (100 ticks per second on supported architectures).
      return { generation: `linux:${boot}:${started}`, startedAtMs: bootTime * 1000 + Number(started) * 10 };
    }
    const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'ucomm='], {
      ...pidQueryOptions, env: { LC_ALL: 'C', TZ: 'UTC0' },
    });
    const row = result.stdout?.trim();
    const startedAtMs = Date.parse(`${row?.slice(0, 24)} GMT`);
    if (result.status === 0 && Number.isFinite(startedAtMs)) return { generation: `ps:${row}`, startedAtMs };
  } catch {
    // A missing process and a denied process query are distinguished by kill(0).
  }
  return undefined;
}

function appProcessIdentity(pid) {
  if (pid === process.pid) return process[processIdentityKey] ??= readAppProcessIdentity(pid);
  return readAppProcessIdentity(pid);
}

export function createAppCompactOwner() {
  const generation = appProcessIdentity(process.pid)?.generation;
  if (!generation) throw new Error('Unable to establish App executor process identity');
  return { pid: process.pid, instanceId: crypto.randomUUID(), generation };
}

// undefined means the running process is not identifiable. Do not steal from
// it or acknowledge a request on its behalf until its identity can be checked.
export function appCompactOwnerIsCurrent(owner, recordedAtMs) {
  if (!appCompactPidIsAlive(owner?.pid)) return false;
  const identity = appProcessIdentity(owner.pid);
  if (!identity) return undefined;
  if (owner.generation) return owner.generation === identity.generation;
  // Old tickets lack a generation. A process born after the recorded claim
  // cannot own it. Linux and portable ps wall clocks are truncated to seconds.
  if (Number.isFinite(recordedAtMs) && identity.startedAtMs > recordedAtMs) return false;
  return undefined;
}

export function appCompactLockMember() {
  const generation = process[processIdentityKey]?.generation;
  return `${process.pid}-${crypto.randomUUID()}${generation ? `-${appProcessGenerationHash(generation)}` : ''}`;
}

function appProcessGenerationHash(generation) {
  return crypto.createHash('sha256').update(generation).digest('hex').slice(0, 16);
}

export function staleAppCompactLockMember(file, checkGeneration) {
  const member = /^(\d+)-[0-9a-f-]{36}(?:-([0-9a-f]{16}))?$/.exec(path.basename(file));
  const pid = Number(member?.[1]);
  if (!validAppPid(pid)) return false;
  if (!appCompactPidIsAlive(pid)) return true;
  if (!checkGeneration) return false;
  const identity = appProcessIdentity(pid);
  if (!identity) return false;
  if (member[2]) return member[2] !== appProcessGenerationHash(identity.generation);
  // A live PID normally means a short wait. Use PID generation evidence only
  // for the lock we actually collided with, including directories from v1.
  const metadata = fs.statSync(file, { throwIfNoEntry: false });
  return metadata && identity.startedAtMs > metadata.mtimeMs;
}

function removeAppLock(dir, member) {
  if (member) fs.rmSync(path.join(dir, member), { force: true });
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    // A Windows contender can still have the now-empty lock directory open.
    // Ownership ended with the member removal. Acquisition retries empty directories.
    if (process.platform === 'win32' && err.code === 'EPERM') return;
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
}

function withAppJobLock(paths, env, run) {
  fs.mkdirSync(paths.locks, { recursive: true });
  const candidate = fs.mkdtempSync(path.join(paths.locks, '.candidate-'));
  const member = appCompactLockMember();
  const { timeout, stale } = lockConfig(env);
  const deadline = Date.now() + timeout;
  let acquired = false;
  let checkedMember;
  try {
    fs.writeFileSync(path.join(candidate, member), '');
    for (;;) {
      try {
        // Publish a nonempty directory in one operation. An existing nonempty
        // directory cannot be replaced, including when its owner is suspended.
        fs.renameSync(candidate, paths.lock);
        acquired = true;
        break;
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
        let members;
        try {
          members = fs.readdirSync(paths.lock);
        } catch (readErr) {
          if (readErr.code !== 'ENOENT') throw readErr;
        }
        if (members?.length === 0) removeAppLock(paths.lock);
        if (members?.length === 1) {
          const file = path.join(paths.lock, members[0]);
          const stat = fs.statSync(file, { throwIfNoEntry: false });
          const checkGeneration = checkedMember !== members[0] && stat && Date.now() - stat.mtimeMs >= stale &&
            Date.now() + stale < deadline;
          if (checkGeneration) checkedMember = members[0];
          if (staleAppCompactLockMember(file, checkGeneration)) {
            // Remove only this generation's unique member. rmdir cannot remove
            // a replacement generation published by another contender.
            removeAppLock(paths.lock, members[0]);
          }
        }
        if (Date.now() >= deadline) throw new Error('Timed out acquiring App compact job lock', { cause: err });
        sleepSync(5);
      }
    }
    return run();
  } finally {
    removeAppLock(acquired ? paths.lock : candidate, member);
  }
}

function readAppJobJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  }
}

function readAppJobTicket(paths, conversationId, ticket) {
  if (typeof ticket !== 'string' || !APP_JOB_ID_RE.test(ticket)) return;
  const job = readAppJobJson(paths.job(ticket));
  return job?.version === 1 && job.conversationId === conversationId && job.ticket === ticket ? job : undefined;
}

export function readAppCompactJob({ conversationId, ticket, env = process.env }) {
  const paths = appJobPaths(conversationId, env);
  const current = readAppJobJson(paths.current);
  if (!current || (ticket !== undefined && current.ticket !== ticket)) return undefined;
  if (current.conversationId !== conversationId || !APP_JOB_ID_RE.test(current.ticket)) {
    throw new Error('Invalid current App compact job');
  }
  const job = readAppJobTicket(paths, conversationId, current.ticket);
  if (!job) throw new Error('Missing or invalid current App compact job');
  // A pointer replaced while we were reading refers to a different job.
  return readAppJobJson(paths.current)?.ticket === job.ticket ? job : undefined;
}

const APP_RECOVERY_FIELDS = ['goal', 'autoGoal', 'constraints', 'keep', 'keepUpdatedAt', 'role', 'board'];
const heldRoutes = new Set();

export function withSessionRoute(conversationId, env, host, run) {
  if (host !== 'antigravity') return run();
  sessionFilePath(conversationId, env, host); // Validate the ID before using it in the lock path.
  const locks = path.join(appCompactDirectory(env), '.coordination');
  const lock = path.join(locks, `issue-${conversationId}`);
  const key = normalizePathKey(lock);
  if (heldRoutes.has(key)) return run();
  return withAppJobLock({ locks, lock }, env, () => {
    heldRoutes.add(key);
    try { return run(); } finally { heldRoutes.delete(key); }
  });
}

function recoverySnapshot(state) {
  return Object.fromEntries(APP_RECOVERY_FIELDS.filter(key => state[key] !== undefined).map(key => [key, state[key]]));
}

function appHandoverWorkspace(state, env, workspaceRoot) {
  const workspace = buildWorkspaceRecovery(state, env, { workspaceRoot });
  if (workspace.hasStage || workspace.parts.some(part => part.label === '项目活图' && part.ok)) {
    return workspace.blocks.join('\n\n');
  }
}

function withRefreshedAppSnapshot(job, state, env) {
  const snapshot = { ...recoverySnapshot(state), continuePrompt: job.state.continuePrompt };
  return { ...job, state: snapshot, handoverGoal: state.goal || '',
    handoverWorkspace: appHandoverWorkspace(snapshot, env, job.workspaceRoot) };
}

export function appSnapshotFrozen(job) {
  return job.frozenAtMs !== undefined || appCompactMayHaveDispatched(job.compactAttempt) ||
    Boolean(job.createIntent || job.resumeAttempt || job.sourceWakeAttempt);
}

export function appCompactMayHaveDispatched(attempt) {
  return Boolean(attempt && appDeliveryAttempts(attempt).some(row => !['not_sent', 'rejected'].includes(row.outcome)));
}
const APP_COMPACT_MINUTE = 60_000;

export function appCompactLifecycleReason(job, nowMs, {
  ticketDeadlineMs = 45 * APP_COMPACT_MINUTE,
  receiptDeadlineMs = 2 * APP_COMPACT_MINUTE,
  pickupDeadlineMs = 6 * APP_COMPACT_MINUTE,
} = {}) {
  if (nowMs >= job.createdAtMs + ticketDeadlineMs) return 'ticket_deadline';
  if (!job.receiptRequired) return undefined;
  if (job.receiptConfirmedAtMs == null && nowMs >= job.createdAtMs + receiptDeadlineMs) return 'receipt_expired';
  if (job.receiptConfirmedAtMs != null && job.workStartedAtMs == null &&
    nowMs >= job.receiptConfirmedAtMs + pickupDeadlineMs) return 'pickup_expired';
}

function expireAppAdmission(job, nowMs, timing) {
  let reason = appCompactLifecycleReason(job, nowMs, timing);
  if (!reason && (!job.receiptRequired || job.workStartedAtMs != null)) {
    const { phaseDeadlineMs = 12 * APP_COMPACT_MINUTE, anomalyBudgetMs = 6 * APP_COMPACT_MINUTE } = timing;
    const handover = job.phase === 'handover' ? job.handoverProgress : undefined;
    const source = job.sourceProgress?.stage === (handover?.stage ?? job.phase) ? job.sourceProgress : undefined;
    const startedAtMs = source?.startedAtMs ?? handover?.startedAtMs ?? job.workStartedAtMs ?? job.createdAtMs;
    const elapsed = since => since == null ? 0 : Math.max(0, nowMs - since);
    if ((source?.abnormalMs ?? 0) + elapsed(source?.abnormalSinceMs) >= anomalyBudgetMs) {
      reason = source.abnormalReason || 'no_progress';
    } else if ((handover?.anomalyMs ?? 0) + (handover?.abnormal ? elapsed(handover.checkedAtMs) : 0) >= anomalyBudgetMs) {
      reason = handover.reason || 'no_progress';
    } else if (nowMs >= startedAtMs + phaseDeadlineMs) {
      reason = (source?.abnormalSinceMs != null && source.abnormalReason) ||
        (handover?.abnormal && handover.reason) || 'phase_deadline';
    }
  }
  if (!reason) return job;
  const verifiedTarget = job.newConversationId && (job.createIntent?.mode === 'empty' ||
    job.handoverProgress?.verifiedTargetAtMs !== undefined);
  return {
    ...job,
    phase: verifiedTarget ? 'completed' : reason === 'receipt_expired' ? 'cancelled' : 'failed',
    reason: verifiedTarget ? 'source_title_unconfirmed' : reason,
    finishedAtMs: nowMs, lastCheckedAtMs: nowMs, updatedAtMs: nowMs, nextCheckAtMs: null, quiet: null,
  };
}

export function legacyAppTargetMayHaveTask(job) {
  if (job.routingPolicy === 3 || job.createIntent?.mode === 'empty') return false;
  const intent = job.createIntent;
  return Boolean(job.newConversationId || intent?.responseId || intent?.stage === 'submitted' ||
    (intent && intent.deliveryPolicy !== 2 && (['rejected', 'model_rejected'].includes(intent.stage) ||
      (intent.stage === 'ready' && (intent.rateLimitDelayMs !== undefined || intent.aliasTried)))));
}

function appSourceMayHaveTask(job) {
  return Boolean(job.resumeAttempt?.count || job.sourceWakeAttempt?.count ||
    job.deliveryIssued?.resume || job.deliveryIssued?.source_model_unavailable ||
    Number.isSafeInteger(job.createIntent?.wake?.sentAfter));
}

function appTicketRef(job) {
  return { conversationId: job.conversationId, ticket: job.ticket, opRef: job.opRef };
}

function historicalAppJobs(conversationId, env) {
  const paths = appJobPaths(conversationId, env);
  const prefix = `${conversationId}.`;
  return fs.readdirSync(path.dirname(paths.current)).flatMap(name => {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) return [];
    const ticket = name.slice(prefix.length, -5);
    if (!APP_JOB_ID_RE.test(ticket)) return [];
    const job = readAppJobTicket(paths, conversationId, ticket);
    return job ? [job] : [];
  });
}

function retainedAppJob(ref, env) {
  if (!isAppConversationId(ref.conversationId) || !APP_JOB_ID_RE.test(ref.opRef)) return undefined;
  if (!ref.ticket) {
    const current = readAppCompactJob({ conversationId: ref.conversationId, env });
    return current?.opRef === ref.opRef ? current : historicalAppJobs(ref.conversationId, env).find(job => job.opRef === ref.opRef);
  }
  const job = readAppJobTicket(appJobPaths(ref.conversationId, env), ref.conversationId, ref.ticket);
  return job?.opRef === ref.opRef ? job : undefined;
}

function appIncomingRef(conversationId, env) {
  const stored = readAppJobJson(appJobPaths(conversationId, env).incoming);
  if (stored) return stored;
  const restored = readRawSessionState(conversationId, env, 'antigravity', false).appHandover;
  if (!isAppConversationId(restored?.sourceConversationId) || restored.sourceConversationId === conversationId ||
      !APP_JOB_ID_RE.test(restored.opRef)) return undefined;
  return { conversationId: restored.sourceConversationId, ticket: restored.sourceTicket, opRef: restored.opRef };
}

function appDeliveryHasEnded(job, transcript, input, kind) {
  const failed = status => FAILED_STEP_STATUSES.has(status) || status === 'REJECTED';
  if (failed(input.status)) return true;
  const turn = readAppCompactTurn(transcript, input);
  const planner = turn.steps.findLast(step => step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL');
  const stop = appCompactStopOutcome(job, transcript, input, kind === 'target' ? 'target' : kind !== 'resume');
  return Boolean(stop || (planner && (failed(planner.status) ||
    (SUCCEEDED_STEP_STATUSES.has(planner.status) && !planner.hasToolCalls))));
}

function appTargetDeliveryUnsettled(job, transcript) {
  const count = job.targetAttempt?.count ?? 0;
  if (!Number.isSafeInteger(count) || count < 0 || count > 3 || (job.deliveryIssued?.target ?? 0) > count) return true;
  const { receipts } = readAppHandoverInputs(job, transcript);
  return appHandoverAttempts(job).some(attempt => {
    if (['not_sent', 'rejected'].includes(attempt.outcome)) return false;
    const input = receipts.find(receipt => receipt.attempt.count === attempt.count)?.input;
    return !input || !appDeliveryHasEnded(job, transcript, input, 'target');
  });
}

function appPendingRouteDependencies({ conversationId, previous, env }) {
  const incoming = appIncomingRef(conversationId, env);
  const refs = previous?.routingDependencies ? [...previous.routingDependencies] : [];
  if (previous?.inheritedSourceExecution && !previous.routingDependencies) {
    refs.push(...historicalAppJobs(conversationId, env).filter(job => job.createdAtMs <= previous.createdAtMs).map(appTicketRef));
  }
  if (previous && appSourceMayHaveTask(previous)) refs.push(appTicketRef(previous));
  if (incoming) refs.push(incoming);
  if (!refs.length) return [];

  const transcript = readAppCompactTranscript({ conversationId, env });
  const pending = new Map();
  for (const ref of refs) {
    const job = retainedAppJob(ref, env);
    let unresolved = !job;
    if (job?.conversationId === conversationId) {
      if (job.sourceExecutionSettledAtMs !== undefined) continue;
      const { turns, missing } = appSourceDeliveryEvidence(job, transcript);
      unresolved = missing || turns.some(({ input, purpose }) =>
        !transcript.complete || !appDeliveryHasEnded(job, transcript, input, purpose));
    } else if (job) {
      if (job.targetExecutionSettledAtMs !== undefined && job.settledTargetId === conversationId) continue;
      unresolved = legacyAppTargetMayHaveTask(job) || (job.executionConversationId === conversationId &&
        ((job.finishedAtMs === undefined && !job.newConversationId) ||
          appTargetDeliveryUnsettled(job, transcript)));
    }
    if (unresolved) pending.set(ref.opRef, job ? appTicketRef(job) : ref);
  }
  return [...pending.values()];
}

function priorAppTargetUnresolved(job) {
  if (job.targetExecutionSettledAtMs !== undefined) return false;
  if (legacyAppTargetMayHaveTask(job) || (job.newConversationId && job.newConversationId !== job.conversationId)) return true;
  const last = Math.max(job.targetAttempt?.count ?? 0, job.deliveryIssued?.target ?? 0);
  if (!Number.isSafeInteger(last) || last > 3) return true;
  for (let count = 1; count <= last; count++) {
    const attempt = appDeliveryAttempt(job.targetAttempt, count);
    if (!['not_sent', 'rejected'].includes(attempt?.outcome)) return true;
  }
  return false;
}

export function issueAppCompactJob({ conversationId, state, transcript, continuePrompt, workspaceRoot, receiptRequired = false,
  beforeIssue, allowEmptyKeep = false, automaticTurn, env = process.env, nowMs = Date.now(), timing = {} }) {
  if (typeof state?.keep !== 'string' || (!allowEmptyKeep && !state.keep.trim())) throw new TypeError('App compact job requires keep');
  const paths = appJobPaths(conversationId, env);
  const job = {
    version: 1,
    routingPolicy: 3,
    ...(workspaceRoot && { workspaceRoot }),
    ...(receiptRequired ? { receiptRequired: true } : {}),
    conversationId,
    ticket: crypto.randomBytes(16).toString('hex'),
    opRef: crypto.randomBytes(16).toString('hex'),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    armedAtStepIndex: transcript?.lastStepIndex ?? -1,
    sourceInputStepIndex: transcript?.lastExplicitInput?.stepIndex,
    handoverGoal: state.goal || '',
    ...(automaticTurn && { automaticTurn }),
    state: {
      ...recoverySnapshot(state),
      continuePrompt: continuePrompt ?? state.pendingContinuePrompt,
    },
    phase: 'pending',
    owner: null,
  };
  return withSessionRoute(conversationId, env, 'antigravity', () => withAppJobLock(paths, env, () => {
    let previous = readAppCompactJob({ conversationId, env });
    if (previous && previous.finishedAtMs === undefined) {
      const maintained = expireAppAdmission(previous, nowMs, timing);
      if (maintained !== previous) writeJsonAtomically(paths.job(previous.ticket), maintained);
      previous = maintained;
    }
    if (previous && previous.finishedAtMs === undefined) return previous;
    const previousInput = previous && (previous.sourceInputStepIndex ??
      transcript?.explicitInputs?.findLast(input => input.stepIndex <= previous.armedAtStepIndex)?.stepIndex);
    if (previous && previousInput !== undefined && job.sourceInputStepIndex >= previousInput &&
        previous.checkpointStepIndex === undefined && appCompactMayHaveDispatched(previous.compactAttempt) &&
        !transcript.explicitInputs?.some(input => input.stepIndex > previousInput && input.text !== '/compact')) {
      const possibleSend = appDeliveryAttempts(previous.compactAttempt).find(row => !['not_sent', 'rejected'].includes(row.outcome));
      const compactInput = transcript.explicitInputs?.find(input => input.stepIndex > possibleSend.watermark && input.text === '/compact');
      if (!compactInput || !transcript.confirmedCheckpoints?.some(row => row.stepIndex > compactInput.stepIndex)) {
        return { ...previous, issueBlockedReason: 'waiting_for_checkpoint' };
      }
    }
    if (previous && priorAppTargetUnresolved(previous)) {
      return { ...previous, issueBlockedReason: 'prior_target_unresolved' };
    }
    const dependencies = appPendingRouteDependencies({ conversationId, previous, env });
    if (dependencies.length) {
      job.executionConversationId = conversationId;
      job.routingDependencies = dependencies;
    }
    job.handoverWorkspace = appHandoverWorkspace(job.state, env, workspaceRoot);
    beforeIssue?.(job);
    writeJsonAtomically(paths.job(job.ticket), job);
    // The pointer is the commit record. Watch its publication as well as job files.
    writeJsonAtomically(paths.current, { conversationId, ticket: job.ticket });
    return job;
  }));
}

function sameAppJobOwner(a, b) {
  return Boolean(a && b && a.pid === b.pid && a.instanceId === b.instanceId && a.generation === b.generation);
}

function isLocalAppJobOwner(owner) {
  return owner?.pid === process.pid && typeof owner.instanceId === 'string' && Boolean(owner.instanceId) &&
    (!owner.generation || owner.generation === appProcessIdentity(process.pid)?.generation);
}

function withCurrentAppJob({ conversationId, ticket, env }, run) {
  if (!APP_JOB_ID_RE.test(ticket)) throw new TypeError('Invalid App compact ticket');
  const paths = appJobPaths(conversationId, env);
  return withSessionRoute(conversationId, env, 'antigravity', () => withAppJobLock(paths, env, () => {
    const job = readAppCompactJob({ conversationId, ticket, env });
    if (!job) return { status: 'superseded' };
    return run(job, next => writeJsonAtomically(paths.job(job.ticket), next));
  }));
}

export function cancelUnsentAppCompact({ conversationId, ticket, transcript, env, nowMs }) {
  const input = transcript?.complete && transcript.lastExplicitInput;
  if (!input) return false;
  const result = withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const writeStarted = job.compactAttempt || job.resumeAttempt || job.sourceWakeAttempt ||
      job.createIntent || job.targetAttempt || job.newConversationId || job.verifiedLegacyTargetId ||
      job.sourceTitleAttempt || (job.executionConversationId && job.executionConversationId !== conversationId) ||
      Object.values(job.deliveryIssued ?? {}).some(count => count > 0);
    if (job.finishedAtMs !== undefined || !['pending', 'waiting', 'compact'].includes(job.phase) ||
        writeStarted || job.checkpointStepIndex !== undefined ||
        input.stepIndex <= Math.max(job.sourceInputStepIndex ?? -1, job.armedAtStepIndex ?? -1)) return;
    save({ ...job, phase: 'cancelled', reason: 'user_intervened',
      finishedAtMs: nowMs, lastCheckedAtMs: nowMs, updatedAtMs: nowMs, nextCheckAtMs: null, quiet: null });
    return true;
  });
  return result === true;
}

const appCompactFailurePhases = new Set(['cancelled', 'failed', 'expired']);
const rejectedAppInput = step => /^(?:REJECTED|CANCELLED|CANCELED)$/.test(step.status);

function appCheckpointAfter(job, transcript) {
  if (!transcript.complete) return false;
  const afterArm = step => step.stepIndex > job.armedAtStepIndex &&
    (job.armedAtStepIndex >= 0 || step.timestampMs >= job.createdAtMs);
  const checkpoint = step => afterArm(step) && step.type === 'CHECKPOINT' && step.source === 'SYSTEM' && step.status === 'DONE' &&
    (job.checkpointStepIndex === undefined || step.stepIndex === job.checkpointStepIndex);
  const inputs = transcript.steps.filter(step => afterArm(step) && step.isTurnInput && !step.backgroundRestart && !rejectedAppInput(step));
  // An older journal can retain the checkpoint index alone. Recheck the span from arming.
  const attempts = !job.compactAttempt && job.checkpointStepIndex !== undefined ? [{}] : appDeliveryAttempts(job.compactAttempt);
  const recognized = new Map();
  for (const attempt of attempts) {
    if (['not_sent', 'rejected'].includes(attempt.outcome)) continue;
    const watermark = attempt.watermark ?? job.armedAtStepIndex;
    let contiguousThrough = watermark;
    for (const step of transcript.steps) {
      if (step.stepIndex <= watermark) continue;
      if (step.stepIndex !== contiguousThrough + 1) break;
      contiguousThrough = step.stepIndex;
    }
    const input = inputs.find(step => !recognized.has(step) && step.text === '/compact' &&
      step.stepIndex > watermark && step.stepIndex <= contiguousThrough &&
      (attempt.through === undefined || step.stepIndex <= attempt.through));
    if (input) recognized.set(input, contiguousThrough);
  }
  const nextInput = inputs.find(step => !recognized.has(step));
  return [...recognized].some(([input, contiguousThrough]) => readAppCompactTurn(transcript, input).steps.some(step =>
    step.stepIndex <= contiguousThrough && checkpoint(step) && (!nextInput || step.stepIndex < nextInput.stepIndex)));
}

export function pollAppCompactJob({ conversationId, ticket, env = process.env, nowMs = Date.now() }) {
  if (!isAppConversationId(conversationId) || typeof ticket !== 'string' || !APP_JOB_ID_RE.test(ticket)) {
    return { status: 'not_applied', terminal: true, reason: 'ticket_unknown' };
  }
  return withSessionRoute(conversationId, env, 'antigravity', () => {
    const job = readAppJobTicket(appJobPaths(conversationId, env), conversationId, ticket);
    if (!job) return { status: 'not_applied', terminal: true, reason: 'ticket_unknown' };
    const current = readAppCompactJob({ conversationId, ticket, env });
    const latest = job.finishedAtMs === undefined ? expireAppAdmission(job, nowMs, {}) : job;
    const failed = appCompactFailurePhases.has(latest.phase);
    const terminal = latest.finishedAtMs !== undefined || latest.phase === 'completed' || failed || !current;
    if (latest.phase === 'completed' && isAppConversationId(latest.newConversationId) &&
        latest.newConversationId !== conversationId) return { status: 'confirmed', terminal, outcome: 'handover' };
    // A replaced ticket needs its own recorded checkpoint. A new
    // ticket may already have added later rows to the same native transcript.
    const landed = (job.checkpointStepIndex !== undefined || current) &&
      appCheckpointAfter(job, readAppCompactTranscript({ conversationId, env }));
    if (landed && !failed) return { status: 'confirmed', terminal, outcome: 'checkpoint' };
    if (terminal) return { status: 'not_applied', terminal,
      reason: failed && latest.reason || (!current ? 'superseded' : 'checkpoint_missing'), ...(landed && { landed }) };
    return { status: 'waiting', terminal };
  });
}

export function appCompactUnappliedReason(reason, landed = false) {
  if (landed && reason === 'user_intervened') return '用户在续跑完成前接手';
  return {
    user_intervened: '本轮结束前收到新消息打断',
    ticket_unknown: '未找到对应工作单',
    superseded: '当前会话已有更新请求',
    receipt_expired: '接单回执已超时',
    pickup_expired: '执行器未在期限内拾取工作单',
    ticket_deadline: '工作单已到时限',
    phase_deadline: '当前阶段已到时限',
    turn_aborted: '原回合已取消',
    source_archived: '原会话已归档',
    recovery_state_changed: '本会话的恢复内容已更新',
    paused: '本会话的恢复已暂停',
    checkpoint_missing: '磁盘未确认检查点',
  }[reason] || (landed ? '宿主未确认续跑完成' : '宿主未确认压缩完成');
}

export function claimAppCompactMiss({ conversationId, env = process.env, nowMs = Date.now() }) {
  if (!isAppConversationId(conversationId)) return '';
  try {
    const active = readAppCompactJob({ conversationId, env });
    if (!active || !appCompactFailurePhases.has(active.phase) || active.unappliedReminderAtMs !== undefined ||
        (active.receiptRequired ? active.receiptConfirmedAtMs == null : active.acceptedAtMs == null)) return '';
    const reminder = withCurrentAppJob({ conversationId, ticket: active.ticket, env }, (job, save) => {
      if (job.unappliedReminderAtMs !== undefined) return '';
      const transcript = readAppCompactTranscript({ conversationId, env });
      if (!transcript.complete || transcript.confirmedCheckpoints?.some(row => row.stepIndex > job.armedAtStepIndex)) return '';
      save({ ...job, unappliedReminderAtMs: nowMs });
      return `上次压缩未生效（未落盘 CHECKPOINT，原因：${appCompactUnappliedReason(job.reason)}）；如需压缩请重新自调 compact_switch_compact。`;
    });
    return typeof reminder === 'string' ? reminder : '';
  } catch (error) {
    if (!isReadOnlyStateError(error)) throw error;
    return '';
  }
}

export function freezeAppCompactSnapshot({ conversationId, ticket, owner, authorizeWrite, env = process.env }) {
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const status = appJobEffectStatus(job, owner);
    if (status !== 'ok') return { status, job };
    if (authorizeWrite() !== true) return { status: 'write_unauthorized', job };
    if (appSnapshotFrozen(job)) return { status, job };
    const state = readRawSessionState(conversationId, env, 'antigravity');
    const next = { ...withRefreshedAppSnapshot(job, state, env), frozenAtMs: Date.now() };
    save(next);
    return { status, job: next };
  });
}

export function settleAppCompactReceipt({ conversationId, ticket, reason, deny = false, verifyOwner = false,
  acceptUntilMs = Infinity, ownerInstanceId,
  env = process.env, nowMs, now = Date.now }) {
  const paths = appJobPaths(conversationId, env);
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    if (job.finishedAtMs !== undefined) return { status: 'finished', job };
    if (job.receiptConfirmedAtMs !== undefined) return { status: 'ok', job };
    if (!job.receiptRequired) return { status: 'not_required', job };
    const settledAtMs = nowMs ?? now();
    let next = expireAppAdmission(job, settledAtMs, {});
    if (next === job) {
      const accepted = !deny && job.acceptedAtMs <= acceptUntilMs &&
        (!ownerInstanceId || job.acceptedInstanceId === ownerInstanceId) && (!verifyOwner ||
        job.acceptedInstanceId === job.owner?.instanceId && appCompactOwnerIsCurrent(job.owner, job.claimedAtMs) === true);
      if (!accepted && !reason) return { status: 'pending', job };
      next = accepted ? { ...job, receiptConfirmedAtMs: settledAtMs, updatedAtMs: settledAtMs } :
        { ...job, phase: 'cancelled', reason, finishedAtMs: settledAtMs, updatedAtMs: settledAtMs };
    }
    save(next);
    writeJsonAtomically(paths.current, { conversationId, ticket });
    return { status: next.finishedAtMs === undefined ? 'ok' : 'finished', job: next };
  });
}

export function maintainAppCompactJob({ conversationId, ticket, update, notify = false,
  env = process.env, nowMs = Date.now() }) {
  const paths = appJobPaths(conversationId, env);
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const patch = update(structuredClone(job));
    if (!patch) return { status: 'ok', job };
    const keys = job.finishedAtMs === undefined ?
      ['phase', 'reason', 'finishedAtMs', 'lastCheckedAtMs', 'targetCheckRequestedAtMs', 'sourceProgress', 'quiet'] :
      ['reason', 'lastCheckedAtMs', 'targetCheckRequestedAtMs'];
    const next = { ...job, updatedAtMs: nowMs };
    for (const key of keys) if (Object.hasOwn(patch, key)) next[key] = patch[key];
    save(next);
    if (notify) writeJsonAtomically(paths.current, { conversationId, ticket });
    return { status: 'ok', job: next };
  });
}

export function scannedLegacyAppHandoverTargetId(job) {
  const intent = job.createIntent;
  const scan = intent?.scan;
  const targetId = scan?.candidateIds?.[0];
  if (intent && legacyAppTargetMayHaveTask(job) && intent.opRef === job.opRef && intent.tag === `compact-switch-${job.opRef}` &&
    typeof intent.projectId === 'string' && intent.projectId.trim() && scan?.complete === true && !scan.nextPageToken &&
    Array.isArray(scan.pageTokens) && scan.pageTokens.length === 0 && Array.isArray(scan.candidateIds) && scan.candidateIds.length === 1 &&
    isAppConversationId(targetId) && targetId !== job.conversationId) return targetId;
}

export function recordLegacyAppHandoverTarget({ conversationId, ticket, owner, targetId, env = process.env, nowMs = Date.now() }) {
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const status = appJobEffectStatus(job, owner);
    if (status !== 'ok' || !owner) return { status: status === 'ok' ? 'not_owner' : status, job };
    const known = job.verifiedLegacyTargetId ?? job.newConversationId ?? job.createIntent?.responseId;
    if (!isAppConversationId(targetId) || targetId !== scannedLegacyAppHandoverTargetId(job) || (known && known !== targetId)) {
      return { status: 'target_conflict', job };
    }
    if (job.verifiedLegacyTargetId === targetId) return { status: 'ok', job };
    const next = { ...job, verifiedLegacyTargetId: targetId, updatedAtMs: nowMs };
    save(next);
    return { status: 'ok', job: next };
  });
}

export function markAppCompactTargetSettled({ conversationId, ticket, targetId, env = process.env, nowMs = Date.now() }) {
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const known = job.executionConversationId ?? job.newConversationId ?? job.createIntent?.responseId ??
      job.verifiedLegacyTargetId ?? scannedLegacyAppHandoverTargetId(job);
    if (!isAppConversationId(targetId) || targetId === conversationId || known !== targetId) return { status: 'target_conflict', job };
    if (job.targetExecutionSettledAtMs !== undefined) return { status: 'ok', job };
    const next = { ...job, targetExecutionSettledAtMs: nowMs, settledTargetId: targetId, updatedAtMs: nowMs };
    save(next);
    return { status: 'ok', job: next };
  });
}

export function claimAppCompactJob({ conversationId, ticket, owner, env = process.env, nowMs = Date.now() }) {
  if (!isLocalAppJobOwner(owner)) throw new TypeError('Invalid local App compact owner');
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    if (job.finishedAtMs !== undefined) return { status: 'finished', job };
    if (sameAppJobOwner(job.owner, owner)) return { status: 'ok', job };
    if (job.owner && appCompactOwnerIsCurrent(job.owner, job.claimedAtMs) !== false) return { status: 'busy', job };
    const next = {
      ...job,
      owner: { pid: owner.pid, instanceId: owner.instanceId, ...(owner.generation ? { generation: owner.generation } : {}) },
      claimedAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    save(next);
    return { status: 'ok', job: next };
  });
}

function appJobWriteStatus(job, owner) {
  if (job.finishedAtMs !== undefined) return 'finished';
  if (!owner && !job.owner) return 'ok';
  return isLocalAppJobOwner(owner) && sameAppJobOwner(job.owner, owner) ? 'ok' : 'not_owner';
}

export function updateAppCompactJob({ conversationId, ticket, owner, update, env = process.env, nowMs = Date.now() }) {
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const status = appJobWriteStatus(job, owner);
    if (status !== 'ok') return { status, job };
    const patch = update(structuredClone(job));
    if (patch === undefined) return { status, job };
    if (!patch || Object.getPrototypeOf(patch) !== Object.prototype) throw new TypeError('Expected a synchronous App job patch');
    const next = { ...job, ...patch, updatedAtMs: nowMs };
    for (const key of ['version', 'conversationId', 'ticket', 'opRef', 'createdAtMs', 'armedAtStepIndex', 'state',
      'owner', 'claimedAtMs', 'newConversationId', 'executionConversationId', 'routingPolicy', 'handoverGoal', 'handoverWorkspace',
      'workspaceRoot', 'receiptRequired', 'receiptConfirmedAtMs', 'deliveryIssued', 'inheritedSourceExecution',
      'routingDependencies', 'verifiedLegacyTargetId']) {
      next[key] = job[key];
    }
    save(next);
    return { status, job: next };
  });
}

function appJobEffectStatus(job, owner) {
  const status = appJobWriteStatus(job, owner);
  if (status !== 'ok') return status;
  if (job.receiptRequired && job.receiptConfirmedAtMs === undefined) return 'receipt_unconfirmed';
  return 'ok';
}

export function selectAppCompactExecution({ conversationId, ticket, owner, executionConversationId,
  authorizeWrite, env = process.env, nowMs = Date.now() }) {
  if (!isLocalAppJobOwner(owner)) throw new TypeError('Invalid local App compact owner');
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const status = appJobEffectStatus(job, owner);
    if (status !== 'ok') return { status, job };
    const emptyCreate = job.createIntent?.mode === 'empty';
    const atSource = executionConversationId === conversationId;
    if (!isAppConversationId(executionConversationId) || legacyAppTargetMayHaveTask(job) ||
      (job.executionConversationId && job.executionConversationId !== executionConversationId) ||
      (atSource ? (job.phase === 'handover' || (emptyCreate && job.phase !== 'source_wake')) :
        (job.phase === 'source_wake' || appSourceMayHaveTask(job) || !emptyCreate || job.createIntent.opRef !== job.opRef ||
          appPendingRouteDependencies({ conversationId, previous: job, env }).length > 0))) {
      return { status: 'execution_conflict', job };
    }
    if (authorizeWrite && authorizeWrite(job) !== true) return { status: 'write_unauthorized', job };
    if (job.executionConversationId) return { status: 'ok', job };
    const next = { ...job, executionConversationId, updatedAtMs: nowMs };
    save(next);
    return { status: 'ok', job: next };
  });
}

// Start a single RPC synchronously from run(). Await the returned value outside
// the lock, then use updateAppCompactJob to fence any response against a new ticket.
export function runAppCompactJobEffect({ conversationId, ticket, owner, run, env = process.env }) {
  if (!isLocalAppJobOwner(owner)) throw new TypeError('Invalid local App compact owner');
  return withCurrentAppJob({ conversationId, ticket, env }, job => {
    const status = appJobEffectStatus(job, owner);
    return status === 'ok' ? { status, value: run(job) } : { status };
  });
}

function appResumeStopInputs(job, transcript, text, wake) {
  const watermark = wake ? (job.sourceWakeAttempt?.firstWatermark ?? job.createIntent?.wake?.sentAfter) :
    job.resumeAttempt?.firstWatermark;
  if (!Number.isSafeInteger(watermark)) return [];
  return transcript.explicitInputs.filter(input => input.text === text &&
    input.stepIndex > Math.max(watermark, job.armedAtStepIndex) &&
    (job.armedAtStepIndex >= 0 || input.timestampMs >= job.createdAtMs));
}

function canAttributeAppResumeStopByText(job, transcript, input, wake) {
  const latestInput = transcript.steps.findLast(step => step.isTurnInput);
  if (latestInput?.stepIndex !== input.stepIndex) return false;
  const attempt = wake ? job.sourceWakeAttempt : job.resumeAttempt;
  // Older retry policies could send again before the prior attempt had
  // settled. A unique row in the current snapshot does not rule that out.
  if (attempt?.count > 1 && attempt.deliveryPolicy !== 2) return false;
  return input.stepIndex > (attempt?.watermark ?? -1) || attempt?.outcome === 'not_sent' ||
    (attempt?.deliveryPolicy === 2 && attempt.outcome === 'rejected');
}

function appStopField(kind) {
  return kind === 'target' ? 'targetStops' : kind ? 'sourceWakeStops' : 'resumeStops';
}

export function appCompactStopOutcome(job, transcript, input, wake = false) {
  const { attemptNo, plainTarget } = readAppStopPrompt(input.text);
  const plain = input.text === appCompactResumeText() || plainTarget;
  const records = job[appStopField(wake)];
  const recorded = records?.find(stop => stop.stepIndex === input.stepIndex &&
    (plain || stop.attemptNo === attemptNo) &&
    (!stop.turnId || stop.turnId === input.turnId));
  if (recorded) return recorded.outcome;
  if (plain || wake === 'target' || attemptNo !== undefined) return undefined;
  // Older hooks chose the last same-text input. Reuse their evidence only
  // while there is still exactly one possible input for that callback.
  const legacy = wake ? job.sourceWakeStop : job.resumeStop;
  if (legacy?.stepIndex === input.stepIndex && appResumeStopInputs(job, transcript, input.text, wake).length === 1 &&
    canAttributeAppResumeStopByText(job, transcript, input, wake)) {
    return legacy.outcome;
  }
}

function normalizeAppTurnId(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readAppStopPrompt(text) {
  if (hasPlainAppHandoverHeader(text)) return { target: true, plainTarget: true };
  const target = parseAppHandoverHeader(text);
  if (target?.attemptNo !== undefined) return { ...target, target: true };
  const match = /^【压缩开关 · 自动续跑】 ref=([0-9a-f]{32})。(?:(?:attempt=([1-9]\d*))。)?/.exec(text);
  return match ? { opRef: match[1], ...(match[2] === undefined ? {} : { attemptNo: Number(match[2]) }) } : {};
}

function recordAppCompactStop(payload, env, nowMs) {
  const { conversationId, transcriptPath, fullyIdle, terminationReason } = payload;
  if (!isAppConversationId(conversationId) || fullyIdle !== true ||
    !['ERROR', 'USER_CANCELED'].includes(terminationReason) || isManagedSingleTurnCli(env)) return;
  const text = appPromptText(payload.lastUserInput);
  const plain = text === appCompactResumeText();
  const header = readAppStopPrompt(text);
  const incoming = header.plainTarget && appIncomingRef(conversationId, env);
  if ((!plain && !header.opRef && !incoming) || (header.attemptNo !== undefined && !validAppAttemptNo(header.attemptNo))) return;
  const sourceId = incoming?.conversationId ?? header.sourceConversationId ?? conversationId;
  if (header.target && sourceId === conversationId) return;
  const job = readAppCompactJob({ conversationId: sourceId, env });
  if (!job || job.finishedAtMs !== undefined ||
    (!plain && job.opRef !== (incoming?.opRef ?? header.opRef)) ||
    (incoming?.ticket && incoming.ticket !== job.ticket)) return;
  const legacyKind = header.target ? 'target' : !plain && ['resume', 'source_model_unavailable'].find(purpose =>
    legacyAppResumeText({ opRef: job.opRef, purpose, attemptNo: header.attemptNo }) === text);
  if ((!plain && !legacyKind) || typeof transcriptPath !== 'string') return;
  const requestedPath = transcriptPath.startsWith('~/') ? path.join(resolveHomeDir(env), transcriptPath.slice(2)) : transcriptPath;
  const paths = appJobPaths(sourceId, env);
  withCurrentAppJob({ conversationId: sourceId, ticket: job.ticket, env }, (current, save) => {
    if (current.finishedAtMs !== undefined) return;
    const native = readAppCompactTranscript({ conversationId, env });
    if (!native.complete || path.relative(native.path, requestedPath) !== '') return;
    const inputStepIndex = payload.inputStepIndex ?? payload.input_step_index;
    const rawTurnId = payload.turnId ?? payload.turn_id;
    const turnId = normalizeAppTurnId(rawTurnId);
    if ((inputStepIndex !== undefined && !Number.isSafeInteger(inputStepIndex)) ||
      (rawTurnId !== undefined && !turnId)) return;
    const identified = inputStepIndex !== undefined || Boolean(turnId);
    let turns;
    if (plain) {
      if (current.executionConversationId !== conversationId) return;
      const inherited = readAppInheritedDeliveries({ job: current, transcript: native, env });
      if (inherited.missingPlain) return;
      const delivery = appSourceDeliveryEvidence(current, native);
      if (!identified && delivery.missingPlain) return;
      turns = delivery.turns.filter(({ input }) =>
        input.text === text && !inherited.steps.has(input.stepIndex));
    } else if (header.target) {
      if (current.executionConversationId !== conversationId || current.createIntent?.mode !== 'empty' ||
        current.createIntent.opRef !== current.opRef) return;
      const delivery = readAppHandoverInputs(current, native);
      if (!identified && header.plainTarget && delivery.missingPlain) return;
      turns = delivery.receipts.filter(({ input, attempt }) => input.text === text &&
        (header.plainTarget || attempt.count === header.attemptNo) &&
        appTargetInputPosition(native, delivery, attempt.count)).map(({ input, attempt }) => ({
        input, purpose: 'target', attemptNo: header.plainTarget ? undefined : attempt.count,
      }));
    } else {
      const wake = legacyKind === 'source_model_unavailable';
      const marked = header.attemptNo !== undefined;
      const attempt = marked && appDeliveryAttempt(wake ? current.sourceWakeAttempt : current.resumeAttempt, header.attemptNo);
      if (marked && (!attempt || current.executionConversationId !== conversationId)) return;
      const inputs = marked ? native.explicitInputs.filter(input => input.text === text &&
        input.stepIndex > (attempt.watermark ?? attempt.firstWatermark ?? -1)) : appResumeStopInputs(current, native, text, wake);
      turns = inputs.map(input => ({ input, purpose: legacyKind, attemptNo: header.attemptNo }));
    }
    const candidates = turns.filter(({ input, purpose }) => identified ?
      (inputStepIndex === undefined || input.stepIndex === inputStepIndex) && (!turnId || input.turnId === turnId) :
      (!(plain || header.plainTarget) || !appDeliveryHasEnded(current, native, input, purpose)));
    if (candidates.length !== 1) return;
    const [{ input, purpose, attemptNo }] = candidates;
    const stopKind = header.target ? 'target' : purpose === 'source_model_unavailable';
    if (!identified) {
      if (plain || header.plainTarget) {
        // A bare callback cannot distinguish overlapping source receipts or
        // another same-text turn whose outcome is still unknown.
        if ((plain && attemptNo === undefined) || native.explicitInputs.some(row =>
          row.stepIndex !== input.stepIndex && row.text === text &&
          !appDeliveryHasEnded(current, native, row, turns.find(turn => turn.input === row)?.purpose ?? purpose))) return;
      }
      if (plain || header.target || attemptNo !== undefined) {
        const turn = readAppCompactTurn(native, input);
        if (!turn.latest || !turn.continuous) return;
      } else if (!canAttributeAppResumeStopByText(current, native, input, stopKind)) return;
    }
    const field = appStopField(stopKind);
    const previous = appCompactStopOutcome(current, native, input, stopKind);
    const outcome = terminationReason === 'USER_CANCELED' || previous === 'cancelled' ? 'cancelled' : 'failed';
    const journal = current[field] ?? [];
    if (journal.some(stop => stop.stepIndex === input.stepIndex && stop.turnId === input.turnId &&
      stop.outcome === outcome)) return;
    const records = journal.filter(stop => stop.stepIndex !== input.stepIndex);
    records.push({ stepIndex: input.stepIndex, ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(attemptNo === undefined ? {} : { attemptNo }), outcome });
    records.sort((a, b) => a.stepIndex - b.stepIndex);
    save({ ...current, [field]: records, updatedAtMs: nowMs });
    // Wake only this ticket. Ordinary journal writes do not wake the worker.
    writeJsonAtomically(paths.current, { conversationId: sourceId, ticket: current.ticket });
  });
}

function lockConfig(env) {
  const timeout = positiveInteger(env.COMPACT_SWITCH_STATE_LOCK_TIMEOUT_MS, DEFAULT_STATE_LOCK_TIMEOUT_MS);
  const stale = positiveInteger(env.COMPACT_SWITCH_STATE_LOCK_STALE_MS, DEFAULT_STATE_LOCK_STALE_MS);
  return { timeout, stale };
}

function readLockMetadata(lockPath) {
  const res = safeReadTextFile(lockPath);
  if (!res.ok) return null;
  try {
    const parsed = JSON.parse(res.text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function acquireStateFileLock(lockPath, tmpPath, env) {
  const { timeout, stale } = lockConfig(env);
  const startedAt = Date.now();
  const token = `${process.pid}:${startedAt}:${crypto.randomBytes(4).toString('hex')}`;
  let checked;
  let differentOwner;

  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, generation: process[processIdentityKey]?.generation,
        createdAtMs: Date.now(), token, tmpPath }) + '\n', 'utf8');
      fs.closeSync(fd);
      fd = undefined;
      return token;
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (err?.code !== 'EEXIST' || Date.now() - startedAt >= timeout) throw err;
      sleepSync(5);
      const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
      if (!stat || Date.now() - stat.mtimeMs < stale) continue;
      const oldMeta = readLockMetadata(lockPath);
      if (validAppPid(oldMeta?.pid) && appCompactPidIsAlive(oldMeta.pid)) {
        if (!oldMeta.generation) continue;
        if (checked !== oldMeta.token) {
          checked = oldMeta.token;
          differentOwner = appCompactOwnerIsCurrent(oldMeta, oldMeta.createdAtMs) === false;
        }
        if (!differentOwner) continue;
      }
      const locks = `${lockPath}.recovery`;
      withAppJobLock({ locks: path.dirname(lockPath), lock: locks }, env, () => {
        const latest = fs.statSync(lockPath, { throwIfNoEntry: false });
        if (latest?.mtimeMs === stat.mtimeMs && isDeepStrictEqual(readLockMetadata(lockPath), oldMeta)) {
          fs.rmSync(lockPath, { force: true });
          if (oldMeta?.tmpPath?.startsWith(`${lockPath.slice(0, -5)}.${oldMeta.pid}.`) && oldMeta.tmpPath.endsWith('.tmp')) {
            fs.rmSync(oldMeta.tmpPath, { force: true });
          }
        }
      });
    }
  }
}

export function cleanupExpiredTicketReceipts(env = process.env, host = 'antigravity', nowMs = Date.now()) {
  if (host === 'antigravity' && heldRoutes.size) return;
  const root = sessionStorageDirectory(env, host);
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.lock.handoff')) {
      const handoffPath = path.join(root, entry.name);
      const id = entry.name.slice(0, -'.json.lock.handoff'.length);
      if (!entry.name.endsWith('.json.lock.handoff') || !isSafeConversationId(id)) continue;
      const expiredHandoff = () => {
        const raw = safeReadTextFile(handoffPath);
        if (!raw.ok) return false;
        try {
          const parsed = JSON.parse(raw.text);
          return typeof parsed?.expiresAtMs === 'number' && parsed.expiresAtMs <= nowMs;
        } catch { return true; }
      };
      if (expiredHandoff()) {
        try {
          withSessionRoute(id, env, host, () => {
            if (expiredHandoff()) fs.rmSync(handoffPath, { force: true });
          });
        } catch { /* retry cleanup on a later write */ }
      }
      continue;
    }
    if (!entry.isDirectory() || !entry.name.endsWith('.json.tickets')) continue;
    const receiptDir = path.join(root, entry.name);
    let receipts;
    try { receipts = fs.readdirSync(receiptDir); } catch { continue; }
    const expired = file => {
      const expiry = safeReadTextFile(file);
      return expiry.ok && /^\d+$/.test(expiry.text.trim()) && Number(expiry.text.trim()) <= nowMs;
    };
    for (const receipt of receipts) {
      if (!/^[0-9a-f]{24}\.consumed$/.test(receipt)) continue;
      const receiptPath = path.join(receiptDir, receipt);
      if (!expired(receiptPath)) continue;
      const id = entry.name.slice(0, -'.json.tickets'.length);
      if (!isSafeConversationId(id)) continue;
      try {
        withSessionRoute(id, env, host, () => {
          if (expired(receiptPath)) fs.rmSync(receiptPath, { force: true });
          try { fs.rmdirSync(receiptDir); } catch { /* another live receipt */ }
        });
      } catch { /* retry cleanup on a later write */ }
    }
  }
}

function hasSessionPayload(state) {
  return Boolean(
    state &&
    (state.keep !== undefined ||
      state.goal !== undefined ||
      state.constraints !== undefined ||
      state.role !== undefined ||
      state.board !== undefined ||
      state.pendingContinuePrompt !== undefined ||
      state.pendingCompact !== undefined ||
      state.paused)
  );
}

const MIGRATABLE_SESSION_KEYS = [
  'paused',
  'goal',
  'constraints',
  'role',
  'board',
  'keep',
  'keepUpdatedAt',
  'armImmediateInject',
  'peakContextTokens',
  'lastContextTokens',
  'lastRecoveryTokenUsage',
  'pendingContinuePrompt',
  'pendingCompact',
];

function sessionFileMtime(file) {
  try {
    const info = fs.statSync(file, { throwIfNoEntry: false });
    return info?.isFile() ? info.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

function resolveManagedStateWithMigration(conversationId, env, host) {
  const target = readRawSessionState(conversationId, env, host);
  if (!isFutureAideManagedCli(env) || !isSafeConversationId(conversationId)) return target;

  const currentKey = futureAideSessionKey(env);
  if (!currentKey || currentKey === conversationId || target.lastMigratedFutureAideKey === currentKey ||
    resolveFutureAideTurnSession(env, host).sessionId !== conversationId) return target;

  const sourceMtime = sessionFileMtime(sessionFilePath(currentKey, env, host));
  if (sourceMtime === undefined) return target;
  const targetMtime = sessionFileMtime(sessionFilePath(conversationId, env, host));
  if (targetMtime !== undefined && targetMtime >= sourceMtime) return target;
  const source = readRawSessionState(currentKey, env, host, false);
  if (!hasSessionPayload(source)) return target;

  const merged = { ...target, conversationId, host };
  for (const key of MIGRATABLE_SESSION_KEYS) {
    if (source[key] !== undefined) merged[key] = source[key];
  }
  merged.lastMigratedFutureAideKey = currentKey;

  try {
    loadedSessions.set(merged, target);
    saveSessionState(conversationId, merged, env, host);
  } catch {
    // Read-only sandboxes still receive the migrated state in-memory without throwing.
  }
  return merged;
}

export function loadSessionState(conversationId, env = process.env, host = 'antigravity') {
  const state = resolveManagedStateWithMigration(conversationId, env, host);
  const pending = state.pendingCompact;
  if (pending?.ticket && !pending.consumedAt) {
    const receipt = fs.statSync(ticketReceiptPath(conversationId, pending, env, host), { throwIfNoEntry: false });
    if (receipt) pending.consumedAt = receipt.mtime.toISOString();
  }
  loadedSessions.set(state, structuredClone(state));
  return state;
}

function readRawSessionState(conversationId, env, host, includeDefaultRole = true) {
  const file = sessionFilePath(conversationId, env, host);
  const defaultRole = includeDefaultRole && !isFutureAideManagedCli(env) ? resolveDefaultCallerRole(env) : undefined;
  const readRes = safeReadTextFile(file);
  if (!readRes.ok) {
    return {
      conversationId,
      host,
      paused: false,
      autoGoal: undefined,
      goal: undefined,
      role: defaultRole,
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
      confirmedCompactionCount: 0,
      pendingCompact: undefined,
    };
  }
  try {
    const parsed = JSON.parse(readRes.text);
    const loaded = {
      paused: false,
      peakContextTokens: 0,
      compactionCount: 0,
      confirmedCompactionCount: 0,
      ...parsed,
    };
    if (!loaded.role && defaultRole) {
      loaded.role = defaultRole;
    }
    return loaded;
  } catch {
    return {
      conversationId,
      host,
      paused: false,
      role: defaultRole,
      peakContextTokens: 0,
      compactionCount: 0,
    };
  }
}

function mergeSessionChanges(baseState, state, baseline, conversationId, env, host) {
  const latest = { ...baseState };
  const previousTicket = latest.pendingCompact;
  const originalPending = baseline.pendingCompact;
  const currentPending = state.pendingCompact;

  for (const key of new Set([...Object.keys(baseline), ...Object.keys(state)])) {
    if (key === 'pendingCompact') continue;
    if (!isDeepStrictEqual(state[key], baseline[key])) {
      if (key === 'peakContextTokens' && (state.peakContextTokens || 0) > (baseline.peakContextTokens || 0)) {
        latest.peakContextTokens = Math.max(latest.peakContextTokens || 0, state.peakContextTokens || 0);
      } else {
        latest[key] = state[key];
      }
    }
  }

  if (!isDeepStrictEqual(currentPending, originalPending)) {
    const ticketKey = (item) => item?.ticket ?? item?.createdAtMs;
    if (
      currentPending &&
      previousTicket &&
      ticketKey(currentPending) !== undefined &&
      ticketKey(currentPending) === ticketKey(previousTicket)
    ) {
      const merged = { ...previousTicket };
      for (const key of Object.keys(currentPending)) {
        if (!isDeepStrictEqual(currentPending[key], originalPending?.[key])) {
          merged[key] = currentPending[key];
        }
      }
      if (previousTicket.consumedAt) {
        merged.consumedAt = previousTicket.consumedAt;
        merged.idleTrigger = previousTicket.idleTrigger;
      }
      latest.pendingCompact = merged;
    } else if (
      currentPending &&
      originalPending &&
      ticketKey(currentPending) !== undefined &&
      ticketKey(currentPending) === ticketKey(originalPending)
    ) {
      latest.pendingCompact = previousTicket;
    } else {
      latest.pendingCompact = currentPending;
    }
  }

  return { ...latest, conversationId, host };
}

export function saveSessionState(conversationId, state, env = process.env, host = 'antigravity', nowMs = Date.now()) {
  cleanupExpiredTicketReceipts(env, host, nowMs);
  return withSessionRoute(conversationId, env, host, () => {
    const baseline = loadedSessions.get(state) || {};
    const refresh = ['goal', 'constraints', 'keep', 'keepUpdatedAt'].some(key => !isDeepStrictEqual(state[key], baseline[key]));
    const file = commitSessionState(conversationId, state, env, host, nowMs, (base, changes, original) => {
      const next = mergeSessionChanges(base, changes, original, conversationId, env, host);
      if (refresh && next.pendingCompact?.ticket && !next.pendingCompact.consumedAt) {
        next.pendingCompact.snapshot = recoverySnapshot(next);
      }
      return next;
    });
    if (refresh && host === 'antigravity' && isAppConversationId(conversationId)) {
      const active = readAppCompactJob({ conversationId, env });
      const latest = readRawSessionState(conversationId, env, host);
      if (active && active.finishedAtMs === undefined && !appSnapshotFrozen(active) &&
        latest.pendingCompact?.cardAction === 'app_auto_compact' && latest.pendingCompact.createdAtMs === active.createdAtMs &&
        latest.pendingCompact.armedAtStepIndex === active.armedAtStepIndex) {
        withCurrentAppJob({ conversationId, ticket: active.ticket, env }, (job, save) => {
          save(withRefreshedAppSnapshot(job, latest, env));
        });
      }
    }
    return file;
  });
}

function isReadOnlyStateError(error) {
  return ['EACCES', 'EPERM', 'EROFS', 'ERR_ACCESS_DENIED'].includes(error?.code);
}

export function updateClaudeSessionState(id, env, update, { allowReadOnly = false } = {}) {
  if (!isClaudeSessionId(id)) return;
  let output;
  const apply = (state, writable = true) => {
    output = update(state, { writable });
    return output === undefined ? null : state;
  };
  try {
    commitSessionState(id, {}, env, 'claude', Date.now(), state => apply(state));
  } catch (error) {
    if (!allowReadOnly || !isReadOnlyStateError(error)) throw error;
    apply(readRawSessionState(id, env, 'claude', false), false);
  }
  return output;
}

function commitSessionState(conversationId, state, env, host, nowMs, mergeChanges) {
  return withSessionRoute(conversationId, env, host,
    () => commitSessionStateLocked(conversationId, state, env, host, nowMs, mergeChanges));
}

export function updateSessionTransaction(conversationId, env, host, update, nowMs = Date.now()) {
  let output;
  commitSessionState(conversationId, {}, env, host, nowMs, state => {
    output = update(state);
    return output === undefined ? null : state;
  });
  return output;
}

function publishJsonFile(tmp, file) {
  // Windows can temporarily deny replacement while another process reads the destination.
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); return; }
    catch (err) {
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      sleepSync(5 * (attempt + 1));
    }
  }
}

function commitSessionStateLocked(conversationId, state, env, host, nowMs, mergeChanges) {
  const file = sessionFilePath(conversationId, env, host);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const baseline = loadedSessions.get(state) || {};
  const lockPath = `${file}.lock`;
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const token = acquireStateFileLock(lockPath, tmp, env);
  try {
    const diskBase = readRawSessionState(conversationId, env, host);
    const mergedPayload = mergeChanges(diskBase, state, baseline, conversationId, env, host);
    if (!mergedPayload) return null;
    fs.writeFileSync(tmp, JSON.stringify(mergedPayload, null, 2) + '\n', 'utf8');
    publishJsonFile(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
    if (readLockMetadata(lockPath)?.token === token) fs.rmSync(lockPath, { force: true });
  }

  loadedSessions.set(state, structuredClone(state));
  return file;
}

export function writeJsonAtomically(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    publishJsonFile(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function appPromptText(rawText) {
  if (typeof rawText !== 'string') return '';
  const body = rawText.trim();
  // Match the host suffix at the end so quoted tags stay in the request.
  const native = /^<USER_REQUEST>\r?\n([\s\S]*)\r?\n<\/USER_REQUEST>\r?\n<ADDITIONAL_METADATA>\r?\n(?:[\s\S]*\r?\n)?<\/ADDITIONAL_METADATA>$/i.exec(body);
  if (native) return native[1].trim();
  if (/^<USER_REQUEST>/i.test(body) && /<\/USER_REQUEST>$/i.test(body)) {
    return body.slice('<USER_REQUEST>'.length, -'</USER_REQUEST>'.length).trim();
  }
  return body;
}

function validAppAttemptNo(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function appDeliveryAttempt(attempt, attemptNo) {
  if (!validAppAttemptNo(attemptNo)) return undefined;
  return attempt?.attempts?.find(row => row.count === attemptNo) ?? (attempt?.count === attemptNo ? attempt : undefined);
}

export function appDeliveryAttempts(journal) {
  if (!journal) return [];
  if (journal.attempts) return journal.attempts;
  // Older journals kept the first watermark and only the latest outcome.
  const count = journal.count ?? 1;
  const watermark = journal.watermark ?? journal.firstWatermark;
  return Array.from({ length: count }, (_, index) => index === count - 1 ? { ...journal, count, watermark } : {
    watermark: journal.firstWatermark, through: watermark, sentAtMs: journal.sentAtMs, outcome: 'unknown',
  });
}

export function appHistoricalSourceWake(job) {
  const wake = job.createIntent?.wake;
  return wake && { count: 1, watermark: wake.sentAfter, firstWatermark: wake.sentAfter, sentAtMs: wake.sentAtMs };
}

export function appSourceDeliveryEvidence(job, transcript) {
  const inputs = transcript.explicitInputs.filter(input => input.stepIndex > job.armedAtStepIndex &&
    (job.armedAtStepIndex >= 0 || input.timestampMs >= job.createdAtMs));
  const turns = [];
  const used = new Set();
  const plain = [];
  let missing = false;
  let missingPlain = false;
  for (const [purpose, journal] of [
    ['resume', job.resumeAttempt],
    ['source_model_unavailable', job.sourceWakeAttempt ?? appHistoricalSourceWake(job)],
  ]) {
    const count = Math.max(journal?.count ?? 0, job.deliveryIssued?.[purpose] ?? 0);
    if (!Number.isSafeInteger(count) || count > 3) {
      missing = missingPlain = true;
      continue;
    }
    const attempts = appDeliveryAttempts(journal);
    for (let index = 0; index < count; index++) {
      const record = attempts[index];
      if (['not_sent', 'rejected'].includes(record?.outcome)) continue;
      if (!Number.isSafeInteger(record?.watermark)) {
        missing = true;
        if (!record || record.plain) missingPlain = true;
        continue;
      }
      if (record.plain) {
        plain.push({ ...record, purpose });
        continue;
      }
      const text = legacyAppResumeText({ opRef: job.opRef, purpose, attemptNo: record.attemptNo });
      const matches = inputs.filter(input => !used.has(input.stepIndex) && input.text === text &&
        input.stepIndex > record.watermark && (record.through === undefined || input.stepIndex <= record.through));
      const [input] = matches;
      if (!input || (record.attemptNo !== undefined && matches.length !== 1)) {
        missing = true;
        continue;
      }
      used.add(input.stepIndex);
      turns.push({ input, purpose, attemptNo: record.attemptNo });
    }
  }

  plain.sort((a, b) => a.watermark - b.watermark || a.sentAtMs - b.sentAtMs || a.count - b.count);
  let through = plain[0]?.watermark;
  if (transcript.complete && through !== undefined) {
    for (const step of transcript.steps) {
      if (step.stepIndex <= through) continue;
      if (step.stepIndex !== through + 1) break;
      through = step.stepIndex;
    }
  }
  const unverified = new Set();
  const eligible = [];
  let next = 0;
  for (const input of inputs) {
    if (input.text !== appCompactResumeText()) continue;
    // At the next watermark the row was already visible to the sender. A
    // missing older receipt can still land later, so overlapping attempts
    // consume one native row each without claiming an exact attempt number.
    while (next < plain.length && plain[next].watermark < input.stepIndex) eligible.push(plain[next++]);
    if (!eligible.length) continue;
    if (input.stepIndex > through) {
      unverified.add(input.stepIndex);
      continue;
    }
    if (eligible.length > 1) {
      for (const attempt of eligible) attempt.ambiguous = true;
    }
    const attempt = eligible.shift();
    turns.push({ input, purpose: attempt.purpose, attemptNo: attempt.ambiguous ? undefined : attempt.count });
  }
  const pendingPlain = missingPlain || next < plain.length || eligible.length > 0;
  return { turns, unverified, missing: missing || pendingPlain, missingPlain: pendingPlain };
}

export function readAppInheritedDeliveries({ job, transcript, env }) {
  const steps = new Set();
  const unverified = new Set();
  let missingPlain = false;
  for (const ref of job.routingDependencies ?? []) {
    const prior = retainedAppJob(ref, env);
    if (ref.conversationId !== job.conversationId) {
      const targetId = prior?.executionConversationId ?? prior?.newConversationId ?? prior?.createIntent?.responseId ??
        prior?.verifiedLegacyTargetId ?? (prior && scannedLegacyAppHandoverTargetId(prior));
      if (targetId === job.conversationId) {
        for (const { input } of readAppHandoverInputs(prior, transcript).receipts) steps.add(input.stepIndex);
      }
      continue;
    }
    if (!prior) {
      missingPlain = true;
      continue;
    }
    const evidence = appSourceDeliveryEvidence(prior, transcript);
    missingPlain ||= evidence.missingPlain;
    for (const { input } of evidence.turns) steps.add(input.stepIndex);
    for (const stepIndex of evidence.unverified) unverified.add(stepIndex);
  }
  return { steps, unverified, missingPlain };
}

export function parseAppHandoverHeader(rawText) {
  const firstLine = appPromptText(rawText).split(/\r?\n/, 1)[0];
  if (!firstLine.startsWith(APP_HANDOVER_HEADER)) return undefined;
  const match = /^ source=([A-Za-z0-9._-]+) ref=([0-9a-f]{32})(?: attempt=([1-9]\d*))?$/.exec(firstLine.slice(APP_HANDOVER_HEADER.length));
  if (!match || !isAppConversationId(match[1])) return undefined;
  const attemptNo = match[3] === undefined ? undefined : Number(match[3]);
  if (attemptNo !== undefined && !validAppAttemptNo(attemptNo)) return undefined;
  return { sourceConversationId: match[1], opRef: match[2], ...(attemptNo === undefined ? {} : { attemptNo }) };
}

function hasPlainAppHandoverHeader(text) {
  return text?.split(/\r?\n/, 1)[0] === APP_HANDOVER_HEADER;
}

export function extractCleanUserRequest(rawText) {
  if (typeof rawText !== 'string') return '';
  const appBody = appPromptText(rawText);
  if (appBody.startsWith(APP_HANDOVER_HEADER)) {
    if (!hasPlainAppHandoverHeader(appBody) && !parseAppHandoverHeader(appBody)) return '';
    const body = appBody.replace(/\r\n/g, '\n');
    const goalStart = body.indexOf(`\n${GOAL_MARK}\n`);
    const afterGoal = body.slice(goalStart + GOAL_MARK.length + 2);
    const end = afterGoal.search(new RegExp(`\\n\\n(?:${CONSTRAINTS_MARK}|${KEEP_MARK})(?:\\n|$)`));
    const keepStart = end < 0 ? -1 : goalStart + GOAL_MARK.length + 2 + end;
    const goal = goalStart < 0 || keepStart < 0 ? '' : body.slice(goalStart + GOAL_MARK.length + 2, keepStart).trim();
    return goal === '（未记录）' ? '' : [...goal].slice(0, 1500).join('');
  }
  const m = rawText.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = (m ? m[1] : rawText).trim();
  if (!body || /^\/compact\b/i.test(body) || (!m && recoverySummary(body))) return '';
  if (body.startsWith('<environment_context>') || body.startsWith('<permissions instructions>')) return '';
  if (HANDOVER_PROMPT_HEADER_RE.test(body)) {
    const goalMatch = body.match(/【本会话不可丢失的总目标】\s*\r?\n([\s\S]*?)(?:\r?\n\r?\n(?:【|―――)|$)/);
    const extracted = goalMatch ? goalMatch[1].trim() : '';
    if (!extracted || extracted === '（未记录）') return '';
    return [...extracted].slice(0, 1500).join('');
  }
  return [...body].slice(0, 1500).join('');
}

function extractInitialUserGoal(rawText) {
  const body = appPromptText(rawText);
  if (body === appCompactResumeText() || HANDOVER_PROMPT_HEADER_RE.test(body) || body.startsWith(APP_HANDOVER_HEADER) ||
    body.startsWith('【压缩开关 · 自动续跑】 ref=')) return '';
  return extractCleanUserRequest(rawText);
}

function recoverySummary(text) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (!trimmed || /<USER_REQUEST\b/i.test(trimmed)) return '';
  const tagged = trimmed.match(/^<CONTEXT_SUMMARY>\s*([\s\S]*?)(?:\s*<\/CONTEXT_SUMMARY>|$)/i);
  if (tagged) return tagged[1].trim() || '<CONTEXT_SUMMARY>';
  const heading = trimmed.match(/^# Resuming from a compaction\b[\s\S]*/i);
  return heading?.[0].trim() || '';
}

function textSignature(text) {
  return text ? crypto.createHash('sha256').update(text).digest('hex').slice(0, 24) : undefined;
}

export function inspectTranscript(conversationId, explicitPath, env = process.env) {
  return inspectAntigravityTranscript(resolveTranscriptCandidates(conversationId, explicitPath, env));
}

const rejectedNativeHook = Symbol('rejected native hook');

function inspectNativeHookTranscript(payload, conversationId, env) {
  if (!isAppConversationId(conversationId)) return;
  const present = value => value !== undefined && value !== null && value !== '';
  const paths = [payload.transcript_path, payload.transcriptPath].filter(present);
  const artifacts = [payload.artifact_directory_path, payload.artifactDirectoryPath].filter(present);
  if ([...paths, ...artifacts].some(file => typeof file !== 'string' || file.includes('\0'))) {
    return rejectedNativeHook;
  }
  const same = (a, b) => normalizePathKey(a) === normalizePathKey(b);
  if (paths.some(file => !same(file, paths[0])) || artifacts.some(file => !same(file, artifacts[0]))) return rejectedNativeHook;
  const ids = [payload.conversationId, payload.conversation_id, payload.sessionId, payload.session_id]
    .filter(present);
  if (ids.some(id => !isAppConversationId(id) || normalizePathKey(id) !== normalizePathKey(conversationId))) return rejectedNativeHook;
  const explicit = paths.length > 0 || artifacts.length > 0;
  const nativeHint = artifacts.length > 0 ||
    paths.some(file => /[\\/]\.gemini[\\/]antigravity(?:-cli)?[\\/]brain[\\/]/i.test(normalizePathKey(file)));
  if (nativeHint && [...paths, ...artifacts].some(file => !path.isAbsolute(file))) return rejectedNativeHook;
  const home = path.resolve(resolveHomeDir(env));
  let realHome;
  try { realHome = fs.realpathSync(home); } catch { return nativeHint ? rejectedNativeHook : undefined; }
  const bound = file => same(fs.realpathSync(file), path.join(realHome, path.relative(home, file)));
  const matches = [];
  for (const endpoint of ['antigravity', 'antigravity-cli']) {
    const artifact = path.join(home, '.gemini', endpoint, 'brain', conversationId);
    const logs = path.join(artifact, '.system_generated', 'logs');
    const file = path.join(logs, 'transcript.jsonl');
    const full = path.join(logs, 'transcript_full.jsonl');
    if (paths.some(hint => !same(hint, file) && !same(hint, full)) ||
        artifacts.some(hint => !same(hint, artifact))) continue;
    const fullHint = paths.some(hint => same(hint, full));
    try {
      if (artifacts.some(hint => !bound(hint))) return rejectedNativeHook;
      if (fullHint) {
        if (!bound(logs)) return rejectedNativeHook;
        // lstat distinguishes an absent leaf from a dangling link. Only the
        // canonical transcript is read, even when the hint is a regular file.
        const entry = fs.lstatSync(full, { throwIfNoEntry: false });
        if (entry && (!entry.isFile() || !bound(full))) return rejectedNativeHook;
      }
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
        // A redirected ancestor is still detectable when the canonical leaf is absent.
        for (let parent = logs; parent !== home; parent = path.dirname(parent)) {
          if (!fs.lstatSync(parent, { throwIfNoEntry: false })) continue;
          if (!bound(parent)) return rejectedNativeHook;
          break;
        }
        if (explicit) return fullHint ? rejectedNativeHook : { fallbackPath: file };
        continue;
      }
      if (!bound(file) || !isRegularFile(file)) {
        return rejectedNativeHook;
      }
      matches.push({ endpoint, file, fullHint });
    } catch {
      return rejectedNativeHook;
    }
  }
  if (matches.length > 1) return rejectedNativeHook;
  if (matches.length === 1) {
    const { endpoint, file, fullHint } = matches[0];
    const transcript = inspectAntigravityTranscript([file], { conversationId, afterStepIndex: -1 });
    if (transcript.foreignConversation) return rejectedNativeHook;
    if (transcript.complete) return { native: { endpoint, transcript } };
    return fullHint ? rejectedNativeHook : { fallbackPath: file };
  }
  if (nativeHint) return rejectedNativeHook;
}

export function resolveNativeHookTranscript(payload, conversationId, env) {
  return inspectNativeHookTranscript(payload, conversationId, env)?.native;
}

function appTranscriptPath(conversationId, env) {
  if (!isAppConversationId(conversationId)) throw new TypeError('Invalid App conversation ID');
  const brain = path.join(resolveHomeDir(env), '.gemini', 'antigravity', 'brain');
  const relative = path.join(conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  return { brain, relative, file: path.join(brain, relative) };
}

const appBackgroundRestart = /All your background tasks have been stopped due to server restart/i;

// No explicit path override or fallback into CLI/IDE transcripts. A malformed
// tail leaves complete=false, so an empty diff is not evidence of no activity.
// Use indexed steps and explicitInputs for automation; the loose compaction
// and lifecycle summaries are still available for legacy status reporting.
export function readAppCompactTranscript({ conversationId, afterStepIndex = -1, env = process.env }) {
  const { brain, file } = appTranscriptPath(conversationId, env);
  let root;
  try {
    root = fs.realpathSync(brain);
    const home = path.resolve(resolveHomeDir(env));
    if (normalizePathKey(root) !== normalizePathKey(path.join(fs.realpathSync(home), path.relative(home, brain)))) {
      return inspectAntigravityTranscript([], { conversationId, afterStepIndex });
    }
  } catch {
    return inspectAntigravityTranscript([], { conversationId, afterStepIndex });
  }
  for (let candidate = file; ; candidate = path.dirname(candidate)) {
    try {
      const actual = fs.realpathSync(candidate);
      const bound = normalizePathKey(path.join(root, path.relative(brain, candidate))) === normalizePathKey(actual);
      const native = inspectAntigravityTranscript(bound && candidate === file ? [file] : [],
        { conversationId, afterStepIndex });
      return bound && candidate !== file ? { ...native, missing: true } : native;
    } catch (err) {
      if (err.code !== 'ENOENT' || candidate === brain) break;
      // A dangling link is not proof of an empty native trace.
      try {
        if (fs.lstatSync(candidate, { throwIfNoEntry: false })) break;
      } catch {
        break;
      }
    }
  }
  return inspectAntigravityTranscript([], { conversationId, afterStepIndex });
}

export function readAppCompactTurn(transcript, input) {
  // Summary rows are part of the turn. Other native inputs are boundaries
  // even when they have no user-visible request text.
  const next = transcript.steps.find(step => step.isTurnInput && step.stepIndex > input.stepIndex && !rejectedAppInput(step));
  const otherTurnIds = !input.turnId && new Set(transcript.steps.filter(step =>
    step.turnId && (step.stepIndex < input.stepIndex || (step.isTurnInput && step.stepIndex !== input.stepIndex)))
    .map(step => step.turnId));
  const steps = [];
  let expected = input.stepIndex + 1;
  let continuous = Boolean(transcript.complete);
  for (const step of transcript.steps) {
    if (step.stepIndex <= input.stepIndex) continue;
    continuous &&= step.stepIndex === expected;
    if (step === next) break;
    expected = step.stepIndex + 1;
    const known = input.turnId && input.turnId === step.turnId;
    const foreign = step.turnId && (input.turnId ? !known : otherTurnIds.has(step.turnId));
    if (!foreign && (known || continuous)) steps.push(step);
  }
  if (!next) continuous &&= expected === transcript.lastStepIndex + 1;
  return { steps, latest: !next, continuous };
}

export function automaticAgyTurnStep(transcript, input, stepIndex) {
  if (!transcript?.complete || !input || input.stepIndex !== transcript.lastExplicitInput?.stepIndex) return;
  const checkpoint = transcript.steps.findLast(row => row.type === 'CHECKPOINT');
  if (isNativeActiveStatus(checkpoint?.status)) return;
  const turn = readAppCompactTurn(transcript, input);
  const step = turn.steps.find(row => row.stepIndex === stepIndex && row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE');
  if (!turn.latest || !step || (step.timestampMs && input.timestampMs && step.timestampMs < input.timestampMs)) return;
  if (input.turnId && step.turnId === input.turnId) return step;
  if (step.turnId || !turn.continuous) return;

  // An untagged planner row can be attributed by position once the
  // preceding explicit turn is closed and the current input is contiguous.
  const previous = transcript.explicitInputs.findLast(row => row.stepIndex < input.stepIndex && !rejectedAppInput(row));
  if (previous && !readAppCompactTurn(transcript, previous).steps.some(row =>
    (row.status === 'DONE' && (row.type === 'CHECKPOINT' ||
      (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && !row.hasToolCalls))) ||
    /^(?:TURN_(?:ABORTED|CANCELLED|CANCELED|FAILED|REJECTED)|TASK_ABORTED|USER_CANCEL(?:LED|ED))$/.test(row.type))) return;
  return step;
}

export function automaticAgyWatermark(transcript, env) {
  const input = transcript?.lastExplicitInput;
  return !transcript?.compactionRunning && input && automaticAgyTurnStep(transcript, input, transcript.lastTokenStepIndex) &&
    transcript.lastCompactStepIndex < input.stepIndex &&
    contextWatermark(transcript.latestContextTokens, 'antigravity', undefined, env).hard;
}

export function hasAppNativePrefixThrough(transcript, stepIndex) {
  return transcript.complete && transcript.steps[stepIndex]?.stepIndex === stepIndex &&
    transcript.steps.slice(0, stepIndex).every((step, index) => step.stepIndex === index);
}

function isNativeActiveStatus(status) {
  return IN_PROGRESS_STEP_STATUSES.has(status) || status === 'STARTED' || status === 'QUEUED';
}

export function appCompactNativeActive(transcript) {
  const tail = transcript.steps.at(-1);
  if (transcript.compactionRunning || (!tail?.backgroundRestart && isNativeActiveStatus(tail?.status))) return true;
  const turnEnded = /^(?:TURN_(?:ABORTED|CANCELLED|CANCELED|FAILED|REJECTED)|TASK_ABORTED|USER_CANCEL(?:LED|ED))$/;
  const endStep = /^(?:CANCEL(?:LED|ED)|ABORTED)$/;
  // A queued input can advance the log while an earlier turn is still executing.
  const running = new Map();
  let turn = -1;
  let previousIndex;
  let contiguousSince = -1;
  for (const step of transcript.steps) {
    if (previousIndex !== undefined && step.stepIndex !== previousIndex + 1) {
      contiguousSince = step.stepIndex;
      turn = step.stepIndex;
    }
    previousIndex = step.stepIndex;
    if (step.backgroundRestart) {
      running.clear();
      turn = step.stepIndex;
      continue;
    }
    if (step.isTurnInput && /^(?:REJECTED|CANCELLED|CANCELED)$/.test(step.status)) continue;
    if (step.isTurnInput) {
      turn = step.turnId ?? step.stepIndex;
      continue;
    }
    const planner = step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL';
    if (planner && step.turnId) turn = step.turnId;
    const key = step.turnId ?? turn;
    if (planner && isNativeActiveStatus(step.status)) {
      running.set(key, step);
      continue;
    }
    const pending = running.get(key);
    const sameTurn = pending && ((step.turnId && step.turnId === pending.turnId) ||
      (transcript.complete && pending.stepIndex >= contiguousSince));
    if (sameTurn && (turnEnded.test(step.type) || turnEnded.test(step.status) || endStep.test(step.type) || (planner &&
        (FAILED_STEP_STATUSES.has(step.status) || step.status === 'REJECTED' ||
          (SUCCEEDED_STEP_STATUSES.has(step.status) && !step.hasToolCalls))))) {
      running.delete(key);
    }
  }
  return running.size > 0;
}

function inspectAntigravityTranscript(candidates, native) {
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
      host: 'antigravity',
      path: candidates[0] || '',
      bytes: 0,
      lineCount: 0,
      lastStepIndex: -1,
      latestContextTokens: 0,
      maxContextTokensSeen: 0,
      firstUserRequest: '',
      hasExplicitCompactStep: false,
      hasCompletedCompaction: false,
      lastCompactStepIndex: -1,
      lastModelStepIndex: -1,
      lastCompactModelStepIndex: -1,
      compactionRunning: false,
      model: undefined,
      lastStepType: undefined,
      lastStepStatus: undefined,
      lastStepHasToolCalls: false,
      lastStepCreatedAtMs: 0,
      terminalStepIndex: -1,
      terminalCreatedAtMs: 0,
      lifecycleEvents: [],
      ...(native ? { conversationId: native.conversationId, complete: false, steps: [], explicitInputs: [] } : {}),
    };
  }

  const lines = readRes.text.split(/\r?\n/).filter(Boolean);
  let lastStepIndex = -1;
  let maxContextTokensSeen = 0;
  let firstUserRequest = '';
  let lastModelStepIndex = -1;
  let lastCompactionStatusStepIndex = -1;
  let compactionRunning = false;
  let lastTokenStepIndex = -1;
  let lastNonCompactTokens = 0;
  let model;
  let lastStepType;
  let lastStepStatus;
  let lastStepHasToolCalls = false;
  let lastStepCreatedAtMs = 0;
  let terminalStepIndex = -1;
  let terminalCreatedAtMs = 0;
  const completedModelSteps = [];
  const compactEntries = [];
  const confirmed = new Map();
  const tokenReadings = [];
  const lifecycleEvents = [];
  const nativeSteps = native && new Map();
  let complete = true;
  let foreignConversation = false;
  let firstExplicitInput;

  for (const [lineIndex, line] of lines.entries()) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      complete = false;
      continue;
    }
    if (!entry || typeof entry !== 'object') {
      complete = false;
      continue;
    }
    const typeStr = String(entry.type || '').toUpperCase();
    const stepIndex = typeof entry.step_index === 'number' ? entry.step_index : Math.max(lastStepIndex + 1, lineIndex);
    const status = typeof entry.status === 'string' && entry.status.trim() ? entry.status.trim().toUpperCase() : undefined;
    const hasToolCalls = Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0;
    const rawTs = entry.created_at ?? entry.timestamp ?? entry.createdAt;
    const parsedTs =
      typeof rawTs === 'string' ? Date.parse(rawTs) : typeof rawTs === 'number' ? rawTs : Number.NaN;
    const stepTs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0;
    const summary = recoverySummary(entry.content);
    const backgroundRestart = (entry.source === 'SYSTEM' || entry.source === 'SYSTEM_SDK') &&
      (typeStr === 'SYSTEM_MESSAGE' || typeStr === 'EPHEMERAL_MESSAGE' || (typeStr === 'USER_INPUT' && !summary)) &&
      typeof entry.content === 'string' && appBackgroundRestart.test(entry.content);

    if (nativeSteps) {
      const foreignRow = [entry.conversation_id, entry.conversationId].some(id => id != null && id !== native.conversationId);
      foreignConversation ||= foreignRow;
      if (foreignRow || !Number.isSafeInteger(entry.step_index) || entry.step_index < 0 || !typeStr) {
        complete = false;
        continue;
      }
      const source = entry.source;
      const isTurnInput = typeStr === 'USER_INPUT' && !summary;
      const turnId = normalizeAppTurnId(entry.turn_id ?? entry.turnId);
      nativeSteps.set(stepIndex, {
        stepIndex, type: typeStr, status, source, timestampMs: stepTs, hasToolCalls,
        ...(isTurnInput ? { isTurnInput: true } : {}),
        ...(isTurnInput && source === 'USER_EXPLICIT' ? { text: appPromptText(entry.content) } : {}),
        ...(typeStr === 'USER_INPUT' && summary && (source === 'SYSTEM' || source === 'SYSTEM_SDK') &&
          isSucceededStepStatus(status) && { recoverySummarySig: textSignature(summary) }),
        ...(turnId ? { turnId } : {}),
        ...(source === 'MODEL' && typeof entry.model === 'string' ? { model: entry.model } : {}),
        ...(backgroundRestart && { backgroundRestart: true }),
      });
    }

    const isStepAdvance = stepIndex >= lastStepIndex;
    if (isStepAdvance) {
      lastStepIndex = stepIndex;
      lastStepType = typeStr || undefined;
      lastStepStatus = status;
      lastStepHasToolCalls = hasToolCalls;
      if (stepTs > 0) {
        lastStepCreatedAtMs = stepTs;
      }
    }

    if (entry.source === 'USER_EXPLICIT' && typeStr === 'USER_INPUT') {
      firstExplicitInput ??= typeof entry.content === 'string' ? entry.content : '';
      if (!firstUserRequest) firstUserRequest = extractInitialUserGoal(entry.content);
    }

    const isCompactRecord =
      typeStr === 'CHECKPOINT' ||
      typeStr.includes('COMPACT') ||
      typeStr.includes('SUMMARY');

    if (typeStr === 'USER_INPUT' && !summary) {
      if (!backgroundRestart && !/^(?:REJECTED|CANCELLED|CANCELED)$/.test(status)) {
        lifecycleEvents.push({ stepIndex, kind: 'user', timestampMs: stepTs, explicit: entry.source === 'USER_EXPLICIT',
          compactInput: /^\/compact\b/i.test(appPromptText(entry.content)) });
      }
    } else if (
      FAILED_STEP_STATUSES.has(status) ||
      /^(?:TURN_ABORTED|TASK_ABORTED|CANCELLED|CANCELED|FAILED|ABORTED)$/.test(typeStr)
    ) {
      if (!isCompactRecord) {
        lifecycleEvents.push({ stepIndex, kind: 'aborted', timestampMs: stepTs,
          nativeTurnId: normalizeAppTurnId(entry.turn_id ?? entry.turnId),
          toolStep: typeStr === 'TOOL_RESULT' || typeStr === 'TOOL_CALL' });
      }
    } else if (typeStr === 'PLANNER_RESPONSE' && status === 'DONE' && !hasToolCalls) {
      if (stepIndex >= terminalStepIndex) {
        terminalStepIndex = stepIndex;
        terminalCreatedAtMs = stepTs;
      }
      lifecycleEvents.push({ stepIndex, kind: 'terminal', timestampMs: stepTs });
    }

    if ((isCompactRecord || backgroundRestart) && stepIndex >= lastCompactionStatusStepIndex) {
      lastCompactionStatusStepIndex = stepIndex;
      compactionRunning = isCompactRecord && isNativeActiveStatus(status);
    }

    if (!isCompactRecord && typeStr === 'PLANNER_RESPONSE' && isSucceededStepStatus(status)) {
      completedModelSteps.push(stepIndex);
      lastModelStepIndex = Math.max(lastModelStepIndex, stepIndex);
      if (stepIndex >= lastCompactionStatusStepIndex) {
        compactionRunning = false;
      }
    }

    const isExplicitCompact =
      isSucceededStepStatus(status) &&
      !compactionRunning &&
      (isCompactRecord || Boolean(summary));

    if (isExplicitCompact) {
      compactEntries.push({ stepIndex, summarySig: textSignature(summary) });
    }
    if (entry.source === 'SYSTEM' && typeStr === 'CHECKPOINT' && Number.isSafeInteger(entry.step_index)) {
      if (status === 'DONE') confirmed.set(stepIndex, entry.id || entry.step_id || `step:${stepIndex}`);
      else confirmed.delete(stepIndex);
    }

    const inTok = typeof entry.input_tokens === 'number' ? entry.input_tokens : 0;
    const cacheTok = typeof entry.cache_read_tokens === 'number' ? entry.cache_read_tokens : 0;
    const ctx = inTok + cacheTok;
    if (ctx > maxContextTokensSeen) {
      maxContextTokensSeen = ctx;
    }
    if (ctx > 0 && !isCompactRecord && !isExplicitCompact && !FAILED_STEP_STATUSES.has(status) && !IN_PROGRESS_STEP_STATUSES.has(status)) {
      tokenReadings.push({ stepIndex, tokens: ctx });
      if (stepIndex >= lastTokenStepIndex) {
        lastTokenStepIndex = stepIndex;
        lastNonCompactTokens = ctx;
      }
    }

    if (typeof entry.model === 'string' && entry.model.trim()) {
      model = entry.model.trim();
    }
  }

  let lastCompactStepIndex = -1;
  let lastCompactSummarySig;
  for (const item of compactEntries) {
    if (item.stepIndex >= lastCompactStepIndex) {
      lastCompactStepIndex = item.stepIndex;
      lastCompactSummarySig = item.summarySig;
    }
  }
  let lastCompactModelStepIndex = -1;
  if (lastCompactStepIndex >= 0) {
    for (const modelStep of completedModelSteps) {
      if (modelStep <= lastCompactStepIndex && modelStep > lastCompactModelStepIndex) {
        lastCompactModelStepIndex = modelStep;
      }
    }
  }
  const latestContextTokens =
    lastCompactStepIndex >= 0 && lastCompactStepIndex >= lastTokenStepIndex ? 0 : lastNonCompactTokens;
  let preCompactContextTokens = 0;
  let preCompactTokenStepIndex = -1;
  for (const reading of tokenReadings) {
    if (reading.stepIndex < lastCompactStepIndex && reading.stepIndex >= preCompactTokenStepIndex) {
      preCompactTokenStepIndex = reading.stepIndex;
      preCompactContextTokens = reading.tokens;
    }
  }

  let nativeEvidence;
  if (nativeSteps) {
    const ordered = [...nativeSteps.values()].sort((a, b) => a.stepIndex - b.stepIndex);
    const explicit = ordered.filter(step => step.text !== undefined);
    const steps = ordered.filter(step => step.stepIndex > native.afterStepIndex);
    const terminal = ordered.findLast(step => step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL' &&
      step.status === 'DONE' && !step.hasToolCalls);
    terminalStepIndex = terminal?.stepIndex ?? -1;
    terminalCreatedAtMs = terminal?.timestampMs ?? 0;
    nativeEvidence = {
      conversationId: native.conversationId, complete, steps,
      ...(foreignConversation && { foreignConversation }),
      explicitInputs: steps.filter(step => step.text !== undefined),
      firstExplicitInput: explicit[0],
      lastExplicitInput: explicit.findLast(step => !rejectedAppInput(step)),
    };
  }

  return {
    exists: true,
    host: 'antigravity',
    path: found,
    bytes: readRes.size ?? Buffer.byteLength(readRes.text, 'utf8'),
    lineCount: lines.length,
    lastStepIndex,
    latestContextTokens,
    lastTokenStepIndex,
    preCompactContextTokens,
    maxContextTokensSeen,
    firstUserRequest,
    hasExplicitCompactStep: lastCompactStepIndex >= 0,
    hasCompletedCompaction: lastCompactStepIndex >= 0 && !compactionRunning,
    lastCompactStepIndex,
    lastCompactModelStepIndex,
    lastCompactSummarySig,
    lastModelStepIndex,
    compactionRunning,
    model,
    lastStepType,
    lastStepStatus,
    lastStepHasToolCalls,
    lastStepCreatedAtMs,
    terminalStepIndex,
    terminalCreatedAtMs,
    lifecycleEvents,
    firstExplicitInput,
    confirmedCheckpoints: [...confirmed].sort(([a], [b]) => a - b).map(([stepIndex, id]) => ({ stepIndex, id: String(id) })),
    ...nativeEvidence,
  };
}

function normalizePathKey(p) {
  if (!p || typeof p !== 'string') return '';
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function positiveInteger(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function contextWatermark(tokens, host = 'antigravity', nativeWindow, env = process.env) {
  const config = loadUserRoleConfig(env);
  const valid = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
  const window = valid(config.contextWindowTokens?.[host]) ?? valid(nativeWindow) ?? CONTEXT_WINDOWS[host];
  const hardLimit = valid(config.hardContextTokens?.[host]) ?? HARD_CONTEXT_TOKENS[host];
  const hard = tokens > (window ? Math.min(hardLimit, Number(BigInt(window) * 85n / 100n)) : hardLimit);
  const used = (tokens / 10000).toFixed(1);
  const reading = window
    ? `${used}万/${window / 10000}万，${Math.round(tokens / window * 100)}%，余 ${(Math.max(0, window - tokens) / 10000).toFixed(1)}万`
    : `${used}万/未知，余 未知`;
  return { hard, window, reading, soft: tokens > HIGH_CONTEXT_TOKENS[host] };
}

export function highContextWarning(contextTokens, host = 'antigravity', nativeWindow, env = process.env, accepted = false) {
  const { hard, soft, reading } = contextWatermark(contextTokens, host, nativeWindow, env);
  if (hard) return `上下文超线（${reading}）：${accepted ? '本轮结束自动压缩，要留的现在写 keep，禁让用户执行 /compact。' : '当前步骤收口后立即写 keep 自调 compact_switch_compact 压缩，禁让用户执行 /compact。'}`;
  return soft ? `上下文偏高（${reading}）：手头这步做完后，只把后续所需写入 keep 自调 compact_switch_compact 压缩，禁让用户执行 /compact；没做完别压。` : '';
}

export function normalizeConstraints(value) {
  if (!Array.isArray(value) || value.some(text => typeof text !== 'string' || !text.trim())) {
    throw new TypeError('constraints 须为非空白字符串数组，可用空数组清除。');
  }
  return [...new Set(value)];
}

export function recordConfirmedCompactions(state, checkpoints = []) {
  const ids = new Set(state.confirmedCheckpointIds ?? []);
  const unseen = checkpoints.filter(({ id }) => !ids.has(id));
  for (const { id } of unseen) ids.add(id);
  if (unseen.length) {
    state.confirmedCheckpointIds = [...ids];
    state.confirmedCompactionCount = ids.size;
  }
  return unseen.at(-1);
}

export function claimCompactionReminder(state, checkpoint) {
  if (!checkpoint || state.lastConfirmedRecoveryId === checkpoint.id) return '';
  state.lastConfirmedRecoveryId = checkpoint.id;
  const count = state.confirmedCompactionCount;
  return count >= 3 ? `【换窗提醒】本会话已累计压缩 ${count} 次，继续长跑易失忆；建议完成当前交接后另开新会话。` : '';
}

export function claimCodexRecovery(id, env, transcript) {
  if (!transcript.confirmedCheckpoints?.length) return {};
  const known = new Set(loadSessionState(id, env, 'codex').confirmedCheckpointIds);
  if (transcript.confirmedCheckpoints.every(({ id: checkpoint }) => known.has(checkpoint))) return {};
  try {
    return updateSessionTransaction(id, env, 'codex', state => {
      const checkpoint = recordConfirmedCompactions(state, transcript.confirmedCheckpoints);
      if (!checkpoint) return;
      return { reminder: claimCompactionReminder(state, checkpoint),
        snapshot: claimDispatchedRecovery(state, 'codex', transcript, checkpoint) };
    }) ?? {};
  } catch (error) {
    if (!isReadOnlyStateError(error)) throw error;
    return {};
  }
}

function nextHighWaterWarningTokens(state, contextTokens, host) {
  if (contextTokens <= HIGH_CONTEXT_TOKENS[host]) return 0;
  const warned = state.highWaterWarnedTokens || 0;
  return !warned || contextTokens - warned >= HIGH_CONTEXT_WARNING_INTERVAL ? contextTokens : warned;
}

export function updateHighWaterWarning(state, contextTokens, host, nativeWindow, env) {
  if (contextWatermark(contextTokens, host, nativeWindow, env).hard) {
    if (state.hardWaterWarned && contextTokens - state.highWaterWarnedTokens < HIGH_CONTEXT_WARNING_INTERVAL) return '';
    state.hardWaterWarned = true;
    state.highWaterWarnedTokens = contextTokens;
    return highContextWarning(contextTokens, host, nativeWindow, env);
  }
  delete state.hardWaterWarned;
  const next = nextHighWaterWarningTokens(state, contextTokens, host);
  if (next === (state.highWaterWarnedTokens || 0)) return '';
  state.highWaterWarnedTokens = next;
  return next ? highContextWarning(contextTokens, host, nativeWindow, env) : '';
}

export function resolveCodexHome(env = process.env) {
  const explicit = env.CODEX_HOME?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveHomeDir(env), '.codex');
}

function collectCodexRolloutFiles(dir, out = []) {
  try {
    if (!fs.existsSync(dir)) return out;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectCodexRolloutFiles(full, out);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          out.push({ path: full, name: entry.name, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {
          // ignore race-deleted file
        }
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return out;
}

function peekCodexRolloutMeta(filePath) {
  const readRes = safeReadTextFile(filePath);
  if (!readRes.ok) return null;
  const lines = readRes.text.split(/\r?\n/);
  let threadId = '';
  let cwd = '';
  const limit = Math.min(lines.length, 30);
  for (let i = 0; i < limit; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'session_meta' && obj.payload) {
        threadId = String(obj.payload.session_id || obj.payload.id || threadId).trim();
        if (typeof obj.payload.cwd === 'string' && obj.payload.cwd) cwd = obj.payload.cwd;
      } else if (obj.type === 'turn_context' && typeof obj.payload?.cwd === 'string' && obj.payload.cwd) {
        cwd = obj.payload.cwd;
      }
      if (threadId && cwd) break;
    } catch {
      continue;
    }
  }
  return { threadId, cwd, readRes };
}

/**
  * Inspect Codex CLI / App rollout `.jsonl` under `~/.codex/sessions/`:
  * - Matches by explicit `threadId` (`CODEX_THREAD_ID`, e.g. `rollout-*<threadId>.jsonl`) OR by `cwd === process.cwd()`
  * - Reads last `event_msg` (`payload.type === 'token_count'`) `payload.info.last_token_usage.input_tokens`
  *   (OpenAI Responses `input_tokens` ALREADY includes `cached_input_tokens` — never double-add!)
  * - Extracts model (`thread_settings_applied` / `turn_context`), first user prompt, and turn completion (`task_complete`).
  */
export function inspectCodexTranscript({
  threadId,
  cwd = process.cwd(),
  explicitPath,
  env = process.env,
} = {}) {
  const managed = isFutureAideManagedCli(env);
  const cleanThreadId =
    typeof threadId === 'string' &&
    isSafeConversationId(threadId.trim()) &&
    threadId.trim() !== 'default-session' &&
      threadId.trim() !== 'codex-default' && (!managed || threadId.trim() !== futureAideSessionKey(env))
      ? threadId.trim()
      : managed
        ? resolveFutureAideTurnSession(env, 'codex').sessionId || ''
        : env.CODEX_THREAD_ID?.trim() || '';

  let targetPath = '';
  let readRes = null;
  const matchesThread = (name) => {
    if (!cleanThreadId) return false;
    const filename = name.toLowerCase();
    const id = cleanThreadId.toLowerCase();
    if (!managed) return filename.startsWith('rollout-') && filename.endsWith(`-${id}.jsonl`);
    const match = /^rollout-\d{4}-\d{2}-\d{2}t\d{2}-\d{2}-\d{2}(?:\.\d+)?z?-(.+)\.jsonl$/.exec(filename);
    return match?.[1] === id;
  };

  if (typeof explicitPath === 'string' && explicitPath && (!managed || matchesThread(path.basename(explicitPath)))) {
    const res = safeReadTextFile(path.resolve(explicitPath));
    if (res.ok) {
      targetPath = path.resolve(explicitPath);
      readRes = res;
    }
  }

  if (!readRes && (!managed || cleanThreadId)) {
    const sessionsRoot = path.join(resolveCodexHome(env), 'sessions');
    const files = collectCodexRolloutFiles(sessionsRoot).sort((a, b) => b.mtimeMs - a.mtimeMs);

    if (cleanThreadId) {
      const matched = files.find(f => matchesThread(f.name));
      if (matched) {
        const res = safeReadTextFile(matched.path);
        if (res.ok) {
          targetPath = matched.path;
          readRes = res;
        }
      }
    }

    if (!readRes && !managed && (cleanThreadId || cwd)) {
      const wantCwd = normalizePathKey(cwd);
      const scanLimit = Math.min(files.length, 35);
      for (let i = 0; i < scanLimit; i += 1) {
        const peeked = peekCodexRolloutMeta(files[i].path);
        if (!peeked) continue;
        if (cleanThreadId && peeked.threadId && peeked.threadId === cleanThreadId) {
          targetPath = files[i].path;
          readRes = peeked.readRes;
          break;
        }
        if (!cleanThreadId && peeked.cwd && normalizePathKey(peeked.cwd) === wantCwd) {
          targetPath = files[i].path;
          readRes = peeked.readRes;
          break;
        }
      }
    }
  }

  if (!targetPath || !readRes) {
    return {
      exists: false,
      host: 'codex',
      threadId: cleanThreadId || undefined,
      path: '',
      bytes: 0,
      lineCount: 0,
      lastStepIndex: -1,
      latestContextTokens: 0,
      maxContextTokensSeen: 0,
      firstUserRequest: '',
      hasExplicitCompactStep: false,
      hasCompletedCompaction: false,
      lastCompactStepIndex: -1,
      model: undefined,
      cwd: undefined,
      lastStepType: undefined,
      lastStepStatus: undefined,
      lastStepHasToolCalls: false,
      lastStepCreatedAtMs: 0,
      terminalStepIndex: -1,
      terminalCreatedAtMs: 0,
      activeTurnId: undefined,
      terminalTurnId: undefined,
      lifecycleEvents: [],
    };
  }

  const lines = readRes.text.split(/\r?\n/).filter(Boolean);
  let resolvedThreadId = cleanThreadId || undefined;
  let resolvedCwd;
  let lastStepIndex = -1;
  let latestContextTokens = 0;
  let preCompactContextTokens = 0;
  let maxContextTokensSeen = 0;
  let firstUserRequest = '';
  let lastCompactStepIndex = -1;
  let hasCompletedCompaction = false;
  let model;
  let lastStepType;
  let lastStepStatus;
  let lastStepHasToolCalls = false;
  let lastStepCreatedAtMs = 0;
  let terminalStepIndex = -1;
  let terminalCreatedAtMs = 0;
  let activeTurnId;
  let terminalTurnId;
  let contextWindowTokens;
  const confirmedCheckpoints = [];
  const lifecycleEvents = [];
  function markCompaction(stepIndex, completed = false) {
    if (stepIndex < lastCompactStepIndex) return;
    preCompactContextTokens = latestContextTokens || preCompactContextTokens;
    lastCompactStepIndex = stepIndex;
    hasCompletedCompaction = completed;
    if (completed) latestContextTokens = 0;
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    let entry;
    try {
      entry = JSON.parse(lines[idx]);
    } catch {
      continue;
    }

    const stepIdx = typeof entry.ordinal === 'number' ? entry.ordinal : idx;
    if (stepIdx >= lastStepIndex) {
      lastStepIndex = stepIdx;
    }

    const rawTs = entry.timestamp ?? entry.created_at;
    const parsedTs =
      typeof rawTs === 'string' ? Date.parse(rawTs) : typeof rawTs === 'number' ? rawTs : Number.NaN;
    const stepTs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0;
    if (stepTs > 0) {
      lastStepCreatedAtMs = stepTs;
    }

    const topType = String(entry.type || '');
    const payload = entry.payload || {};
    const subType = String(payload.type || '');
    const rawStatus = String(payload.status ?? entry.status ?? '').trim().toUpperCase();
    const rawTurnId = payload.turn_id ?? entry.turn_id;
    const eventTurnId = typeof rawTurnId === 'string' && rawTurnId.trim() ? rawTurnId.trim() : undefined;
    if (eventTurnId) {
      activeTurnId = eventTurnId;
    }

    const isAbortedEvent =
      /^(?:turn|task)_(?:aborted|cancell?ed|failed)$/i.test(subType) ||
      /^(?:turn|task)_(?:aborted|cancell?ed|failed)$/i.test(topType) ||
      FAILED_STEP_STATUSES.has(rawStatus);

    if (isAbortedEvent) {
      lastStepType = 'TURN_ABORTED';
      lastStepStatus = rawStatus || 'ABORTED';
      lastStepHasToolCalls = false;
      lifecycleEvents.push({ stepIndex: stepIdx, kind: 'aborted', turnId: eventTurnId || activeTurnId, timestampMs: stepTs });
      continue;
    }

    if (topType === 'session_meta') {
      const sid = String(payload.session_id || payload.id || '').trim();
      if (sid) resolvedThreadId = sid;
      if (typeof payload.cwd === 'string' && payload.cwd) resolvedCwd = payload.cwd;
      if (typeof payload.model === 'string' && payload.model.trim()) model = payload.model.trim();
    } else if (topType === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd) resolvedCwd = payload.cwd;
      if (typeof payload.model === 'string' && payload.model.trim()) model = payload.model.trim();
    } else if (topType === 'event_msg') {
      if (subType === 'thread_settings_applied') {
        const m = payload.thread_settings?.model;
        if (typeof m === 'string' && m.trim()) model = m.trim();
      } else if (subType === 'token_count') {
        const window = payload.info?.model_context_window;
        if (Number.isSafeInteger(window) && window > 0) contextWindowTokens = window;
        // OpenAI Responses `input_tokens` ALREADY includes `cached_input_tokens`! Do NOT add them together.
        const inTok = payload.info?.last_token_usage?.input_tokens;
        if (typeof inTok === 'number' && inTok > 0) {
          latestContextTokens = inTok;
          if (inTok > maxContextTokensSeen) maxContextTokensSeen = inTok;
        }
      } else if (subType === 'user_message' && typeof payload.message === 'string') {
        const cleaned = extractInitialUserGoal(payload.message);
        if (!firstUserRequest && cleaned) firstUserRequest = cleaned;
        if (/^\s*\/compact\b/i.test(payload.message.trim())) {
          markCompaction(stepIdx);
        }
        lifecycleEvents.push({ stepIndex: stepIdx, kind: 'user', turnId: eventTurnId, timestampMs: stepTs,
          explicit: true, compactInput: /^\s*\/compact\b/i.test(payload.message) });
      } else if (subType === 'item_completed' && payload.item?.type === 'UserMessage') {
        const blocks = Array.isArray(payload.item.content) ? payload.item.content : [];
        const joined = blocks
          .map((b) => (typeof b?.text === 'string' ? b.text : ''))
          .filter(Boolean)
          .join('\n');
        const cleaned = extractInitialUserGoal(joined);
        if (!firstUserRequest && cleaned) firstUserRequest = cleaned;
        if (/^\s*\/compact\b/i.test(joined.trim())) {
          markCompaction(stepIdx);
        }
        lifecycleEvents.push({ stepIndex: stepIdx, kind: 'user', turnId: eventTurnId, timestampMs: stepTs,
          explicit: true, compactInput: /^\s*\/compact\b/i.test(joined) });
      } else if (subType === 'task_started' || subType === 'turn_started') {
        const window = payload.model_context_window;
        if (Number.isSafeInteger(window) && window > 0) contextWindowTokens = window;
        lastStepType = 'TASK_STARTED';
        lastStepStatus = 'RUNNING';
        lastStepHasToolCalls = true;
        lifecycleEvents.push({ stepIndex: stepIdx, kind: 'started', turnId: eventTurnId || activeTurnId, timestampMs: stepTs });
      } else if (subType === 'task_complete' || subType === 'turn_complete') {
        lastStepType = 'TASK_COMPLETE';
        lastStepStatus = 'DONE';
        lastStepHasToolCalls = false;
        terminalStepIndex = stepIdx;
        terminalCreatedAtMs = stepTs;
        terminalTurnId = eventTurnId || activeTurnId;
        lifecycleEvents.push({ stepIndex: stepIdx, kind: 'terminal', turnId: terminalTurnId, timestampMs: stepTs });
      } else if (subType === 'context_compacted' || subType === 'compacted') {
        markCompaction(stepIdx, true);
      }
    } else if (topType === 'compacted') {
      markCompaction(stepIdx, true);
      confirmedCheckpoints.push({ stepIndex: stepIdx, id: String(entry.id ?? payload.id ?? `record:${idx}`) });
    } else if (topType === 'response_item') {
      if (subType === 'function_call' || subType === 'custom_tool_call') {
        lastStepType = 'TOOL_CALL';
        lastStepStatus = 'RUNNING';
        lastStepHasToolCalls = true;
      } else if (subType === 'message' && payload.role === 'user') {
        const blocks = Array.isArray(payload.content) ? payload.content : [];
        const joined = blocks
          .map((b) => (typeof b?.text === 'string' ? b.text : ''))
          .filter(Boolean)
          .join('\n');
        const cleaned = extractInitialUserGoal(joined);
        if (!firstUserRequest && cleaned) firstUserRequest = cleaned;
        lifecycleEvents.push({ stepIndex: stepIdx, kind: 'user', turnId: eventTurnId, timestampMs: stepTs,
          explicit: !/^\s*<(?:environment_context|permissions instructions)>/.test(joined),
          compactInput: /^\s*\/compact\b/i.test(joined) });
      }
    }
  }

  return {
    exists: true,
    host: 'codex',
    threadId: resolvedThreadId,
    cwd: resolvedCwd,
    path: targetPath,
    bytes: readRes.size ?? Buffer.byteLength(readRes.text, 'utf8'),
    lineCount: lines.length,
    lastStepIndex,
    latestContextTokens,
    preCompactContextTokens,
    maxContextTokensSeen,
    firstUserRequest,
    hasExplicitCompactStep: lastCompactStepIndex >= 0,
    hasCompletedCompaction,
    lastCompactStepIndex,
    model,
    lastStepType,
    lastStepStatus,
    lastStepHasToolCalls,
    lastStepCreatedAtMs,
    terminalStepIndex,
    terminalCreatedAtMs,
    activeTurnId,
    terminalTurnId,
    contextWindowTokens,
    confirmedCheckpoints,
    lifecycleEvents,
  };
}

export function isClaudeSessionId(id) {
  return typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

export function sameClaudePath(a, b) {
  return typeof a === 'string' && path.isAbsolute(a) &&
    typeof b === 'string' && path.isAbsolute(b) && path.relative(a, b) === '';
}

export function startClaudeTurn(prompt) {
  return { id: crypto.randomUUID(), promptSignature: textSignature(prompt) };
}

export function resolveClaudeCallerSession({ cwd, env = process.env, pid = process.ppid }) {
  // The stdio environment is fixed at launch. Claude refreshes this per-process record on /clear and /resume.
  const config = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(resolveHomeDir(env), '.claude'));
  if (Number.isSafeInteger(pid) && pid > 0) {
    const record = safeReadTextFile(path.join(config, 'sessions', `${pid}.json`));
    if (record.ok) {
      try {
        const current = JSON.parse(record.text);
        if (current.pid === pid && sameClaudePath(current.cwd, cwd) && isClaudeSessionId(current.sessionId)) {
          return current.sessionId;
        }
      } catch { /* ignore incomplete registration */ }
    }
  }
  const id = env.CLAUDE_CODE_SESSION_ID;
  if (isClaudeSessionId(id) && !loadSessionState(id, env, 'claude').claudeLaunch?.closed) return id;
}

export function resolveClaudeTranscriptPath({ id, cwd, explicitPath, env, home }) {
  if (!isClaudeSessionId(id) || !path.isAbsolute(cwd)) return;
  const config = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  const projects = path.join(config, 'projects');
  let canonical = cwd;
  try { canonical = fs.realpathSync.native(cwd); } catch { /* missing workspace */ }
  const custom = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME;
  const encoded = custom && /^[A-Za-z0-9_-]+$/.test(custom)
    ? custom : canonical.replace(/[^a-zA-Z0-9-]/g, '-');
  if (explicitPath) {
    const relative = path.relative(projects, explicitPath).split(path.sep);
    if (relative.length === 2 && !['..', '.'].includes(relative[0]) &&
        relative[1].toLowerCase() === `${id.toLowerCase()}.jsonl` && path.isAbsolute(explicitPath)) {
      return explicitPath;
    }
    return;
  }
  return path.join(projects, encoded, `${id}.jsonl`);
}

export function inspectClaudeTranscript({ id, cwd, explicitPath, env, home }) {
  const file = resolveClaudeTranscriptPath({ id, cwd, explicitPath, env, home });
  const view = {
    exists: false, path: file, bytes: 0, lineCount: 0, firstUserRequest: '',
    latestContextTokens: 0, maxContextTokensSeen: 0,
    lastStepIndex: -1, lastCompactStepIndex: -1, terminalStepIndex: -1, lifecycleEvents: [], confirmedCheckpoints: [],
  };
  if (!file) return view;
  let source;
  try { source = fs.readFileSync(file, 'utf8'); } catch { return view; }
  view.exists = true;
  view.bytes = Buffer.byteLength(source);
  const lines = source.split(/\r?\n/);
  if (!source.endsWith('\n')) lines.pop();
  let lastAssistant;
  const inputByRowId = new Map();
  for (const [stepIndex, line] of lines.entries()) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.sessionId !== id || row.isSidechain || (row.cwd && !sameClaudePath(row.cwd, cwd))) continue;
    view.validSession = true;
    view.lastStepIndex = stepIndex;
    view.lastStepCreatedAtMs = Date.parse(row.timestamp) || 0;
    if (row.type === 'system' && row.subtype === 'compact_boundary' && row.uuid) {
      view.hasCompletedCompaction = true;
      view.lastCompactStepIndex = stepIndex;
      view.compactBoundary = row.uuid;
      view.confirmedCheckpoints.push({ id: row.uuid, stepIndex });
      view.compactTrigger = row.compactMetadata?.trigger;
      view.preCompactContextTokens = row.compactMetadata?.preTokens;
      view.latestContextTokens = 0;
      continue;
    }
    if (row.type === 'user' && !row.isCompactSummary) {
      const content = row.message?.content;
      const value = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : '';
      if (row.isMeta === true && /^\[Request interrupted by user(?: for tool use)?\]\s*$/.test(value)) {
        const owner = row.parentUuid && inputByRowId.get(row.parentUuid);
        if (owner && (!view.lastStepCreatedAtMs || !owner.at || view.lastStepCreatedAtMs >= owner.at)) {
          view.lifecycleEvents.push({ kind: 'aborted', stepIndex, sourceInputStepIndex: owner.stepIndex,
            sourceInputId: owner.id, timestampMs: view.lastStepCreatedAtMs });
          if (owner === view.lastClaudeInput) view.lastCancelledStepIndex = stepIndex;
        }
        continue;
      }
      if (!row.isMeta && value && !value.startsWith('<command-name>') && !value.startsWith('<local-command-')) {
        view.lastClaudeInput = { stepIndex, id: row.uuid, at: view.lastStepCreatedAtMs, signature: textSignature(value) };
        lastAssistant = undefined;
        view.lastClaudeAssistantStepIndex = undefined;
        view.terminalStepIndex = -1;
        view.terminalCreatedAtMs = undefined;
        if (row.uuid) inputByRowId.set(row.uuid, view.lastClaudeInput);
        view.firstUserRequest ||= value;
        view.lifecycleEvents.push({ kind: 'user', stepIndex, timestampMs: view.lastStepCreatedAtMs });
        continue;
      }
    }
    const owner = row.parentUuid ? inputByRowId.get(row.parentUuid) : view.lastClaudeInput;
    const belongsToInput = Boolean(owner && owner === view.lastClaudeInput &&
      (!owner.at || !view.lastStepCreatedAtMs || view.lastStepCreatedAtMs >= owner.at));
    // Only a timestamp consistent with the originating input can extend a cancellation's parent chain.
    if (row.uuid && owner?.at && view.lastStepCreatedAtMs >= owner.at) inputByRowId.set(row.uuid, owner);
    if (row.type === 'assistant') {
      if (view.lastClaudeInput && !belongsToInput) continue;
      if (belongsToInput) {
        view.lastClaudeAssistantStepIndex = stepIndex;
        lastAssistant = !row.isApiErrorMessage && row.message?.stop_reason === 'end_turn'
          ? { stepIndex, at: view.lastStepCreatedAtMs } : undefined;
        if (lastAssistant) view.lastCompletedClaudeInputStepIndex = owner.stepIndex;
      }
      const usage = row.message?.usage;
      const used = (usage?.input_tokens || 0) + (usage?.cache_creation_input_tokens || 0) +
        (usage?.cache_read_input_tokens || 0) + (usage?.output_tokens || 0);
      if (used > 0) {
        view.latestContextTokens = used;
        view.maxContextTokensSeen = Math.max(view.maxContextTokensSeen, used);
        view.model = row.message.model;
        view.lastTokenStepIndex = stepIndex;
      }
    }
    if (row.type === 'system' && row.subtype === 'turn_duration' && belongsToInput &&
        (row.parentUuid || lastAssistant)) {
      view.terminalStepIndex = stepIndex;
      view.terminalCreatedAtMs = view.lastStepCreatedAtMs;
      view.lastCompletedClaudeInputStepIndex = owner.stepIndex;
    }
  }
  view.lineCount = lines.filter(Boolean).length;
  view.lastAssistant = lastAssistant;
  return view;
}

export function bindClaudeTurnInput(turn, transcript) {
  const input = transcript.lastClaudeInput;
  if (!turn || !input?.signature || input.signature !== turn.promptSignature) return;
  const step = turn.inputStepIndex ?? transcript.lifecycleEvents.find(row =>
    row.kind === 'user' && row.stepIndex > (turn.beforeInputStep ?? -1))?.stepIndex;
  return input.stepIndex === step ? input : undefined;
}

export function resolveClaudeExecutable(env = process.env) {
  const home = resolveHomeDir(env);
  const localAppData = resolveLocalAppData(env);
  const regular = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  const explicit = env.COMPACT_SWITCH_CLAUDE_EXE?.trim();
  if (explicit && regular(explicit)) return path.resolve(explicit);
  const local = path.join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (regular(local)) return local;
  if (process.platform === 'win32') {
    const data = path.join(localAppData, 'Claude-Data');
    const dirs = dir => {
      try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()); }
      catch { return []; }
    };
    const candidates = [];
    for (const install of dirs(data)) {
      const code = path.join(data, install.name, 'claude-code');
      for (const version of dirs(code)) {
        const root = path.join(code, version.name);
        for (const build of dirs(root)) {
          const file = path.join(root, build.name, 'claude.exe');
          if (regular(file)) candidates.push({ file, version: version.name });
        }
      }
    }
    candidates.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
    if (candidates.length) return candidates[0].file;
  }
  return process.platform === 'win32' ? 'claude.exe' : 'claude';
}

export function inspectHostTranscript({
  host = 'antigravity',
  conversationId,
  cwd = process.cwd(),
  explicitPath,
  env = process.env,
} = {}) {
  if (host === 'codex') {
    return inspectCodexTranscript({ threadId: conversationId, cwd, explicitPath, env });
  }
  if (host === 'claude') {
    const launch = isClaudeSessionId(conversationId)
      ? loadSessionState(conversationId, env, host).claudeLaunch : undefined;
    const local = launch && sameClaudePath(launch.cwd, cwd) ? launch : undefined;
    const view = inspectClaudeTranscript({
      id: conversationId, cwd, explicitPath: explicitPath ?? local?.transcriptPath,
      env, home: resolveHomeDir(env),
    });
    if (local && sameClaudePath(local.transcriptPath, view.path)) {
      view.activeTurnId = local.turn?.id;
      view.claudeTurn = local.turn;
    }
    return view;
  }
  return inspectTranscript(conversationId, explicitPath, env);
}

/**
  * Locate real `agy.exe` (preferring `%LOCALAPPDATA%\agy\bin\agy.exe` directly to avoid broken `.cmd` wrappers).
  */
export function resolveAgyExecutable(env = process.env) {
  const explicit = env.COMPACT_SWITCH_AGY_EXE?.trim();
  if (explicit && isRegularFile(explicit)) return path.resolve(explicit);

  if (process.platform === 'win32') {
    const localCandidate = path.join(resolveLocalAppData(env), 'agy', 'bin', 'agy.exe');
    if (isRegularFile(localCandidate)) return localCandidate;
  }

  const homeBin = path.join(
    resolveHomeDir(env),
    '.local',
    'bin',
    process.platform === 'win32' ? 'agy.cmd' : 'agy'
  );
  if (isRegularFile(homeBin)) return homeBin;
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

/**
  * Locate latest `codex.exe` under `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` sorted by mtime descending,
  * falling back to `CODEX_CLI_PATH` or `codex` on PATH.
  */
export function resolveCodexExecutable(env = process.env) {
  const explicit = env.COMPACT_SWITCH_CODEX_EXE?.trim();
  if (explicit && isRegularFile(explicit)) return path.resolve(explicit);

  if (process.platform === 'win32') {
    const binRoot = path.join(resolveLocalAppData(env), 'OpenAI', 'Codex', 'bin');
    try {
      if (fs.existsSync(binRoot) && fs.statSync(binRoot).isDirectory()) {
        const candidates = [];
        for (const d of fs.readdirSync(binRoot, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const exe = path.join(binRoot, d.name, 'codex.exe');
          if (isRegularFile(exe)) {
            candidates.push({ exe, mtimeMs: fs.statSync(exe).mtimeMs });
          }
        }
        if (candidates.length > 0) {
          candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
          return candidates[0].exe;
        }
      }
    } catch {
      // fall through
    }
  }

  const cliPathEnv = env.CODEX_CLI_PATH?.trim();
  if (cliPathEnv && isRegularFile(cliPathEnv)) return path.resolve(cliPathEnv);

  return process.platform === 'win32' ? 'codex.exe' : 'codex';
}

export function boardTop(text, limit = BOARD_LIMIT) {
  const original = String(text || '');
  const lines = original.split(/\r?\n/);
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
  const complete = end === lines.length;
  const top = complete ? original : lines.slice(0, end).join('\n').trimEnd();
  const chars = [...top];
  if (chars.length <= limit) return { text: top, isCut: false, complete, chars: chars.length };
  return {
    text: `${chars.slice(0, limit).join('')}\n${CUT_NOTE}`,
    isCut: true,
    complete: false,
    chars: limit,
  };
}

export function resolveSessionRole(state, env = process.env) {
  return state.role || (isFutureAideManagedCli(env) ? resolveDefaultCallerRole(env) : undefined);
}

export function resolveSessionBoard(state, env = process.env) {
  return [state.board, env.COMPACT_SWITCH_BOARD, env.FUTUREAIDE_CALLER_BOARD]
    .map(value => typeof value === 'string' ? value.trim() : '')
    .find(file => file && !file.includes('\0') && isRegularFile(file));
}

export function readRoleRecoveryFiles(role, env = process.env, { fallbackToEntry = true } = {}) {
  return readResolvedRoleRecoveryFiles(role, resolveRoleFiles(role, env), fallbackToEntry);
}

function readResolvedRoleRecoveryFiles(role, resolved, fallbackToEntry = true) {
  const { configured, note, skillRoot, rolePath, roleError, entryPath, entryError } = resolved;
  const roleLabel = `角色卡 ${role}`;
  if (!configured) return [{ label: roleLabel, ok: false, error: note || '未配置角色目录' }];

  const read = (label, file, error) => error ? { label, ok: false, error } :
    file && { label, path: file, ...safeReadTextFile(file, skillRoot, { versioned: true }) };
  const card = read(roleLabel, rolePath, roleError);
  const indexPath = path.join(skillRoot, 'SKILL.md');
  if (entryError) return [read('入口', entryPath, entryError), card].filter(Boolean);
  if (entryPath && path.relative(indexPath, entryPath) && (!rolePath || path.relative(rolePath, entryPath))) {
    const entry = read('入口', entryPath);
    if (entry.error !== '文件不存在') return [entry, card].filter(Boolean);
    const index = read('入口', indexPath);
    if (!index.ok) return [index.error === '文件不存在' ? entry : index, card].filter(Boolean);
    return [card, !card?.ok && fallbackToEntry && index].filter(Boolean);
  }
  return [card, !card?.ok && fallbackToEntry && read('入口', entryPath)].filter(Boolean);
}

function projectRootForBoard(board) {
  const directory = path.dirname(path.resolve(board));
  for (let current = directory; ; current = path.dirname(current)) {
    const name = path.basename(current);
    if ((process.platform === 'win32' ? name.toLowerCase() : name) === 'docs') return path.dirname(current);
    if (current === path.dirname(current)) return directory;
  }
}

function mapText(value) {
  return typeof value === 'string' ? value
    .replace(/(["'\x60])(?:file:\/\/\/?|[a-z]:[\\/]|[\\/])[^\r\n]*?\1/giu, '〔路径〕')
    .replace(/(\b(?!file:)[a-z][a-z0-9+.-]+:\/\/[^\s"'“”‘’\x60<>()\[\]，。；、]+)|(?<![\w./\\])(?:file:\/\/\/?|[a-z]:[\\/]|[\\/])[^\s"'“”‘’\x60<>()\[\]，。；、]+/giu,
      (_match, url) => url && /^https?:\/\//i.test(url) ? url : '〔路径〕')
    .replace(/(?<![0-9a-f])(?:[0-9a-f]{16,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f])/gi, '〔标识〕')
    .replace(/[\s\p{Cc}\u2028\u2029]+/gu, ' ').trim() : '';
}

const mapNodeCategories = new Map([
  ['indigo', [0, '定案']], ['violet', [0, '硬约束']], ['rose', [0, '硬约束']],
  ['amber', [1, '卡点']], ['blue', [2, '在途']], ['emerald', [4, '已验']],
]);

function projectMapOutline({ canvas, nodes, name }) {
  const title = mapText(canvas.title) || name;
  const summary = mapText(canvas.summary);
  const groups = new Map(nodes.filter(node => node.kind === 'group' && node.id)
    .map(node => [node.id, mapText(node.title)]));
  const rows = nodes.map(node => {
    const [priority, label] = mapNodeCategories.get(node.color) ?? [3, node.kind === 'group' ? '分组' : '待办'];
    const group = groups.get(node.group);
    const text = [mapText(node.title), mapText(node.summary), mapText(node.badge)].filter(Boolean).join(' · ');
    return { priority, text: label + '｜' + (group ? group + ' / ' : '') + text };
  }).sort((a, b) => a.priority - b.priority);
  const heading = [title, summary].filter(Boolean).join(' — ');
  const all = [heading, ...rows.map(row => row.text)];
  if (all.length <= 24 && all.reduce((size, line) => size + line.length + 1, -1) <= 1200) {
    return { text: all.join('\n'), complete: true };
  }
  if (rows.length && heading.length > 200) all[0] = heading.slice(0, 199).replace(/[\uD800-\uDBFF]$/u, '') + '…';

  let verified = rows.filter(row => row.priority === 4).length;
  const folded = () => '已验｜另有 ' + verified + ' 项';
  const lines = [];
  let available = 1200;
  for (const [i, line] of all.entries()) {
    const isVerified = i > 0 && rows[i - 1].priority === 4;
    if (isVerified) verified--;
    const reserve = verified > 0 ? folded().length + 1 : 0;
    const room = available - reserve;
    if (lines.length >= (reserve ? 23 : 24) || room < 2 || (isVerified && line.length > room)) {
      if (isVerified) verified++;
      break;
    }
    const part = line.length <= room ? line : line.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
    lines.push(part);
    available -= part.length + 1;
    if (part !== line) break;
  }
  if (verified) lines.push(folded());
  return { text: lines.join('\n'), complete: false };
}

function selectProjectMap(maps, board) {
  if (!maps.length) return;
  board = board.trimStart().replaceAll('\\', '/');
  const byRecency = (a, b) => b.mtimeMs - a.mtimeMs ||
    (a.shortPath < b.shortPath ? -1 : a.shortPath > b.shortPath ? 1 : 0);
  const first = board.split(/\r?\n/, 1)[0];
  const phase = /(?:^|[^a-z0-9_])(grill|plan|doing|end)(?![a-z0-9_])/iu.exec(first);
  const gate = phase?.[1].toLowerCase();
  let references = board;
  if (phase) {
    const end = phase.index + phase[0].length;
    const start = end - phase[1].length;
    const before = first.slice(0, start);
    const after = first.slice(end);
    const statusWord = /^\s*(?:#{1,6}\s*)?$|[-·]\s*$|(?:阶段|关口|stage|phase)\s*[:：=]?\s*$/iu.test(before) ||
      /^\s*(?:阶段|关口|关|stage\b|phase\b)/iu.test(after);
    if (statusWord && !/["'\x60“‘「『《〈【[(（]/u.test(before.slice(-1))) {
      references = board.slice(0, start) + ' ' + board.slice(end);
    }
  }
  const names = new Map();
  for (const map of maps) {
    for (const name of new Set([map.name, mapText(map.canvas.title)].filter(Boolean))) {
      names.set(name, (names.get(name) || 0) + 1);
    }
  }
  const pointer = (name, text = board) => {
    if (!name) return false;
    const continuesName = /[\p{L}\p{N}_./·-]/u;
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
      const end = at + name.length;
      const sentenceEnd = text[end] === '.' && (end + 1 === text.length || /\s/u.test(text[end + 1]));
      if ((!continuesName.test(text.charAt(at - 1)) || text.endsWith('.map/maps/', at)) &&
          (!continuesName.test(text.charAt(end)) || sentenceEnd)) return true;
    }
    return false;
  };
  const rank = map => {
    const stem = map.shortPath.slice(0, -5);
    if (pointer(map.shortPath) || map.folder && pointer(stem)) return 5;
    if ([map.name, mapText(map.canvas.title)].some(name => names.get(name) === 1 &&
        (pointer(name + '.json') || pointer(name, name.toLowerCase() === gate ? references : board)))) return 4;
    if (!gate) return 0;
    const exact = map.name === gate || map.name.startsWith(gate + '·');
    const inStage = map.folder && first.includes(map.folder);
    if (exact && inStage) return 3;
    if (exact && map.folder) return 2;
    if (exact || new RegExp('(?:^|[^a-z0-9_])' + gate + '(?![a-z0-9_])', 'i').test(map.name)) return inStage ? 2 : 1;
    return 0;
  };
  const ranked = maps.map(map => ({ map, rank: rank(map) }));
  const highest = Math.max(...ranked.map(row => row.rank));
  if (highest) return ranked.filter(row => row.rank === highest).map(row => row.map).sort(byRecency)[0];
  const specific = maps.filter(map => map.name !== '总览');
  return specific.length === 1 ? specific[0] : maps.sort(byRecency)[0];
}

function readProjectMap(projectRoot, board, workspaceRoot) {
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) return;
  try {
    const maps = path.join(projectRoot, '.map', 'maps');
    if (!fs.lstatSync(maps, { throwIfNoEntry: false })?.isDirectory()) return;
    const directory = fs.realpathSync(maps);
    const relative = typeof workspaceRoot === 'string' && path.isAbsolute(workspaceRoot)
      ? path.relative(workspaceRoot, projectRoot) : undefined;
    const inWorkspace = relative !== undefined && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    const expected = inWorkspace ? path.join(fs.realpathSync(workspaceRoot), relative) : projectRoot;
    if (path.relative(path.join(expected, '.map', 'maps'), directory)) return;
    const candidates = [];
    let scanned = 0;
    function scan(folder) {
      const entries = fs.readdirSync(path.join(directory, folder), { withFileTypes: true });
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        if (scanned >= 32) break;
        const { name } = entry;
        if (name.startsWith('.') || entry.isSymbolicLink() || mapText(name) !== name.replace(/ +/g, ' ')) continue;
        if (!folder && entry.isDirectory()) {
          try { scan(name); } catch { /* Unreadable folder. */ }
          continue;
        }
        if (!entry.isFile() || !name.endsWith('.json')) continue;
        scanned++;
        const shortPath = folder ? folder + '/' + name : name;
        const file = path.join(directory, shortPath);
        let fd;
        try {
          // Check the opened file's identity before reading through a possibly renamed directory.
          const expected = fs.lstatSync(file);
          if (!expected.isFile() || expected.size > 256 * 1024 || path.relative(file, fs.realpathSync(file))) continue;
          fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size > 256 * 1024) continue;
          const raw = Buffer.alloc(stat.size + 1);
          const count = fs.readSync(fd, raw);
          if (count !== stat.size) continue;
          const source = raw.subarray(0, count);
          const canvas = JSON.parse(source.toString('utf8').replace(/^\uFEFF/, ''));
          const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes.filter(node =>
            node && (mapText(node.title) || mapText(node.summary) || mapText(node.badge))) : [];
          if (!nodes.length && !mapText(canvas?.summary)) continue;
          candidates.push({ name: name.slice(0, -5), folder, shortPath, canvas, nodes, source, mtimeMs: stat.mtimeMs });
        } catch { /* Incomplete or unreadable canvas. */ }
        finally { if (fd !== undefined) fs.closeSync(fd); }
      }
    }
    scan('');
    const selected = selectProjectMap(candidates, board);
    if (selected) return { shortPath: selected.shortPath, ...projectMapOutline(selected),
      version: crypto.createHash('sha256').update(selected.source).digest('hex').slice(0, 8) };
  } catch { /* The catalog is optional. */ }
}

export function buildWorkspaceRecovery(state, env = process.env, {
  includePaths = false, fallbackToEntry = true, workspaceRoot,
} = {}) {
  const blocks = [];
  const parts = [];
  let hasStage = false;
  const role = resolveSessionRole(state, env);
  const roleFiles = role && resolveRoleFiles(role, env);
  const completeness = complete => complete ? '完整' : '节选';
  const add = (label, file, displayName, text, version, complete = true, chars = [...text].length, note) => {
    const name = includePaths ? file : displayName;
    blocks.push(`――― ${label}（${name}｜版本 ${version}｜${completeness(complete)}）―――\n${text}`);
    parts.push({ label, path: file, displayName, version, complete, chars, ok: true, ...(note && { note }) });
  };
  const relative = file => path.relative(roleFiles.skillRoot, file).split(path.sep).join('/');
  if (roleFiles) {
    for (const { label, path: file, ok, text, error, version } of readResolvedRoleRecoveryFiles(role, roleFiles, fallbackToEntry)) {
      if (ok) add(label, file, relative(file), text, version);
      else parts.push({ label, ...(file ? { path: file } : {}), chars: 0, ok: false, note: error });
    }
  }

  const board = resolveSessionBoard(state, env);
  let boardText = '';
  if (board) {
    const boardRes = safeReadTextFile(board, undefined, { versioned: true });
    if (boardRes.ok) {
      boardText = boardRes.text;
      const rolePath = parts.find(part => part.ok && part.label === `角色卡 ${role}`)?.path;
      const firstLine = boardRes.text.trimStart().split(/\r?\n/, 1)[0];
      const stage = /-(grill|plan|doing|end)(?=阶段|[^\p{L}\p{N}_-]|$)/u.exec(firstLine)?.[1];
      if (rolePath && stage) {
        const stagePath = path.join(roleFiles.skillRoot, 'team', role.trim(), `${stage}.md`);
        const stageRes = safeReadTextFile(stagePath, roleFiles.skillRoot, { versioned: true });
        if (stageRes.ok && stageRes.text.trim()) {
          const label = `阶段单关 ${role}/${stage}`;
          add(label, stagePath, relative(stagePath), stageRes.text, stageRes.version);
          hasStage = true;
        }
      }
      const limit = positiveInteger(env.COMPACT_SWITCH_BOARD_LIMIT, BOARD_LIMIT);
      const top = boardTop(boardRes.text, limit);
      add('看板顶', board, path.basename(board), top.text, boardRes.version, top.complete, top.chars,
        top.isCut ? `超过 ${limit} 字已截断` : undefined);
    } else {
      parts.push({ label: '看板顶', path: board, chars: 0, ok: false, note: boardRes.error });
    }
  } else if (state.board) {
    parts.push({ label: '看板顶', path: state.board, chars: 0, ok: false, note: '看板须为普通文件，不能是目录' });
  }
  const map = readProjectMap(board ? projectRootForBoard(board) : workspaceRoot, boardText, workspaceRoot);
  if (map) add('项目活图', map.shortPath, map.shortPath, map.text, map.version, map.complete);
  const files = parts.filter(part => part.ok).map(({ label, displayName, version, complete }) =>
    `${label}（${displayName}，版本 ${version}，${completeness(complete)}）`);
  if (files.length) blocks.unshift(`【已原样注入文件清单】角色：${role || '未绑'}｜${files.join('；')}`);
  return { blocks, parts, hasStage };
}

export function buildResidentPayload(state, env = process.env, {
  includeContinuePrompt = true,
  restore = false,
  transcript,
  includeWorkspacePaths = false,
  workspaceRoot,
} = {}) {
  const blocks = [];
  const parts = [];
  const recorded = state.lastRecoveryTokenUsage;
  const compactionRecovery = restore && (recorded || state.compactionCount > 0 || transcript?.hasCompletedCompaction);
  const keepChars = state.keep ? [...state.keep].length : 0;

  const effectiveGoal = state.goal || (compactionRecovery && !keepChars && !isFutureAideManagedCli(env) ? state.autoGoal : undefined);
  if (effectiveGoal) {
    blocks.push(`${GOAL_MARK}\n${effectiveGoal}`);
    parts.push({ label: '总目标', chars: [...effectiveGoal].length, ok: true });
  }

  if (state.constraints?.length) {
    const text = state.constraints.join('\n');
    blocks.push(`${CONSTRAINTS_MARK}\n${text}`);
    parts.push({ label: '用户硬约束与禁做项', chars: [...text].length, ok: true });
  }

  if (keepChars) {
    blocks.push(`${KEEP_MARK}\n${state.keep}`);
    parts.push({ label: '自留原话(keep)', chars: keepChars, ok: true });
  }

  if (includeContinuePrompt && state.pendingContinuePrompt) {
    blocks.push(`【压缩前预设的压后续跑指令】\n${state.pendingContinuePrompt}`);
    parts.push({ label: '压后续跑指令', chars: [...state.pendingContinuePrompt].length, ok: true });
  }

  const workspace = buildWorkspaceRecovery(state, env, { includePaths: includeWorkspacePaths, workspaceRoot });
  blocks.push(...workspace.blocks);
  parts.push(...workspace.parts);

  const recovery = recorded && !(transcript?.lastCompactStepIndex > recorded.observedStepIndex) ? recorded : undefined;
  const current = recovery?.afterTokenStepIndex !== undefined &&
    !(transcript?.lastTokenStepIndex > recovery.afterTokenStepIndex)
    ? 0
    : transcript?.latestContextTokens ?? state.lastContextTokens;
  const fullText = blocks.join('\n\n');
  return { text: fullText, parts, totalChars: [...fullText].length, currentContextTokens: current ?? 0 };
}

export function cleanContinuePrompt(continuePrompt) {
  return typeof continuePrompt === 'string' && continuePrompt.trim()
    ? continuePrompt.trim()
    : '请按恢复的【压缩前要求原样保留的话】中的“下一步第一件事”直接继续推进';
}

export function buildCompactSlashCommand({ host = 'antigravity', continuePrompt } = {}) {
  const cleanContinue = cleanContinuePrompt(continuePrompt).replace(/\s+/g, ' ');

  if (host === 'codex') {
    return `/compact 请在摘要中重点保留本会话总目标、用户硬约束、已完成进展与未竟事项。压缩完成后第一步请立即调用 compact_switch_status({ restore: true }) 原样取回磁盘锁存的完整【总目标 + 用户硬约束 + keep 自留原话 + 角色卡 + 看板顶】，随后${cleanContinue}（刚完成原地压缩恢复，切勿立即再次重复调用 compact_switch_compact）。`;
  }

  if (host === 'claude') {
    return `/compact 请在摘要中重点保留本会话总目标、用户硬约束、已完成进展与未竟事项。压缩完成后会自动恢复已保存的内容，${cleanContinue}（切勿立即再次调用 compact_switch_compact）。`;
  }

  return `/compact 请在摘要中重点保留本会话总目标、用户硬约束、已完成进展与未竟事项。压缩完成后 PreInvocation 钩子会自动注回总目标、用户硬约束与 keep 原话，${cleanContinue}（刚完成原地压缩恢复，切勿立即再次重复调用 compact_switch_compact）。`;
}

export function buildHandoverPrompt({ conversationId, state, env = process.env, workspaceRoot }) {
  const resident = buildResidentPayload(state, env, { workspaceRoot });
  const ownerId = antigravityOwnerIdFor(conversationId);
  const adoptHint = ownerId
    ? `若原会话派有 FutureAide 团队成员且当前环境装有 \`futureaide_team\` 工具，首步可调用 \`futureaide_team({ action: "adopt", target: "${ownerId}" })\` 将原会话名下的运行中/空闲成员、worktree 与团队黑板整包过户到本会话（若未派团队或返回 \`agent-not-found\` 则忽略）。`
    : '';
  return [
    `【压缩开关 · 主动换新接力会话】（接棒自原会话 \`${conversationId}\`）`,
    resident.text ||
      `${GOAL_MARK}\n${state.goal || '（未记录）'}\n\n${KEEP_MARK}\n${state.keep || ''}`,
    ...(adoptHint ? [adoptHint] : []),
    '请直接从上方【压缩前要求原样保留的话】中的“下一步第一件事”无缝继续推进，无需重复寒暄。',
  ].join('\n\n');
}

/**
 * Contract for the sidecar's app-handover.mjs export:
 * resumeInNewConversation({ conversationId, ticket, state, evidence, env })
 *   -> Promise<{ status: 'completed' | 'waiting' | 'superseded', newConversationId?: string, reason?: string }>
 * state is the job's immutable recovery snapshot. evidence carries
 * { owner, transcript, conversation } (native transcript and GetConversation for the source ID).
 */
export function buildAppHandoverPrompt({ job }) {
  const { conversationId, opRef, state } = job;
  if (!isAppConversationId(conversationId) || !APP_JOB_ID_RE.test(opRef)) throw new TypeError('Invalid App handover source');
  const continuePrompt = typeof state.continuePrompt === 'string' && state.continuePrompt.trim()
    ? state.continuePrompt
    : cleanContinuePrompt();
  // Older jobs may already have sent this exact body. Keep their wire text stable.
  const legacyGoal = job.createIntent || job.targetAttempt ? state.autoGoal : undefined;
  const goal = job.handoverGoal ?? (state.goal || legacyGoal);
  return [
    `${APP_HANDOVER_HEADER}\n原会话无法原地压缩，已自动换新会话接续`,
    `${GOAL_MARK}\n${goal || '（未记录）'}`,
    ...(state.constraints?.length ? [`${CONSTRAINTS_MARK}\n${state.constraints.join('\n')}`] : []),
    `${KEEP_MARK}\n${state.keep ?? ''}`,
    ...(job.handoverWorkspace ? [job.handoverWorkspace] : []),
    `【压缩前预设的压后续跑指令】\n${continuePrompt}`,
  ].join('\n\n');
}

function appHandoverPromptForAttempt(job, attempt) {
  const prompt = buildAppHandoverPrompt({ job });
  if (attempt.plain) return appPromptText(prompt);
  const marker = attempt.count ? ` attempt=${attempt.count}` : '';
  const header = `${APP_HANDOVER_HEADER} source=${job.conversationId} ref=${job.opRef}${marker}`;
  return appPromptText(header + prompt.slice(APP_HANDOVER_HEADER.length));
}

export function normalizeAppCompactModel(model) {
  if (typeof model !== 'string') return undefined;
  const id = model.trim();
  return id === 'flash_lite' ? 'gemini-3.5-flash-lite' : id || undefined;
}

function isNarrowAppHandover(job) {
  return job.routingPolicy === 3 || job.createIntent?.mode === 'empty';
}

function appHandoverAttempts(job) {
  if (!isNarrowAppHandover(job)) return [{ count: 0, watermark: -1 }];
  const journal = job.targetAttempt;
  const count = journal?.count ?? 0;
  if (!Number.isSafeInteger(count) || count < 0 || count > 3) return [];
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const oldPosition = journal.attempts?.[index];
    const attempt = appDeliveryAttempt(journal, number) ?? (oldPosition?.count === undefined ? oldPosition : undefined);
    if (attempt) return { ...attempt, count: number, watermark: attempt.watermark ?? attempt.firstWatermark };
    return { count: number, ...(!journal.attempts && number < count && {
      watermark: journal.firstWatermark, through: journal.watermark,
    }) };
  });
}

export function readAppHandoverInputs(job, transcript) {
  const receipts = [];
  let otherInput;
  if (!transcript.complete) return { receipts, otherInput };
  const remaining = appHandoverAttempts(job).filter(attempt => Number.isSafeInteger(attempt.watermark) &&
    (!attempt.plain || !['not_sent', 'rejected'].includes(attempt.outcome)))
    .map(attempt => ({ attempt, text: appHandoverPromptForAttempt(job, attempt) }));
  // Identical prompts consume one attempt per native input. A missing receipt
  // still blocks settlement even when a later send used the same watermark.
  for (const input of transcript.steps) {
    if (!input.isTurnInput) continue;
    const index = remaining.findIndex(({ attempt, text }) => input.text === text &&
      input.stepIndex > attempt.watermark && (attempt.through === undefined || input.stepIndex <= attempt.through));
    if (index === -1) {
      otherInput ??= input;
      continue;
    }
    const [{ attempt }] = remaining.splice(index, 1);
    receipts.push({ input, attempt });
  }
  return { receipts, otherInput, missingPlain: remaining.some(({ attempt }) => attempt.plain) };
}

function appTargetInputPosition(transcript, { receipts, otherInput }, attemptNo) {
  const input = receipts.find(({ attempt }) => attempt.count === attemptNo)?.input;
  if (input && (!otherInput || otherInput.stepIndex > input.stepIndex) &&
    hasAppNativePrefixThrough(transcript, input.stepIndex)) return input;
}

function registerAppHandoverTarget({ conversationId, ticket, owner, newConversationId, prompt, attemptNo, hook, env, nowMs }) {
  if (!isAppConversationId(newConversationId) || newConversationId === conversationId) {
    return { status: 'target_conflict' };
  }
  return withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    if (prompt === undefined) {
      const status = appJobWriteStatus(job, owner);
      if (status !== 'ok' && !(status === 'finished' && sameAppJobOwner(job.owner, owner) && job.newConversationId)) {
        return { status, job };
      }
    }
    if (!job.owner || job.createIntent?.opRef !== job.opRef) return { status: 'intent_mismatch' };
    const narrow = isNarrowAppHandover(job);
    if (narrow && (job.createIntent.mode !== 'empty' || job.executionConversationId !== newConversationId)) {
      return { status: 'target_conflict', job };
    }
    if (narrow && job.receiptRequired && job.receiptConfirmedAtMs === undefined) return { status: 'receipt_unconfirmed', job };
    if (narrow && readRawSessionState(conversationId, env, 'antigravity', false).paused) return { status: 'source_paused', job };
    const attempt = narrow ? appDeliveryAttempt(job.targetAttempt, attemptNo) : { count: 0 };
    if (!attempt) return { status: 'intent_mismatch', job };
    const expectedPrompt = appHandoverPromptForAttempt(job, attempt);
    if (prompt !== undefined && prompt !== expectedPrompt) return { status: 'intent_mismatch' };
    if (job.newConversationId && job.newConversationId !== newConversationId) return { status: 'target_conflict' };
    if (job.finishedAtMs !== undefined && !job.newConversationId) return { status: 'finished', job };
    if (narrow && !job.newConversationId) {
      const native = readAppCompactTranscript({ conversationId: newConversationId, env });
      const delivery = readAppHandoverInputs(job, native);
      const input = appTargetInputPosition(native, delivery, attemptNo);
      if (hook) {
        const beforeInput = job.targetAttempt.count === attemptNo &&
          ((native.missing || (native.complete && native.lastStepIndex === -1)) ||
            (hasAppNativePrefixThrough(native, native.lastStepIndex) && native.lastStepIndex === attempt.watermark &&
              !delivery.otherInput));
        const deliveredHere = input && readAppCompactTurn(native, input).latest;
        if (!deliveredHere && !(hook.trusted && beforeInput)) return { status: 'intent_mismatch', job };
      } else {
        if (input?.status !== 'DONE') return { status: 'target_turn_pending', job };
        const planner = readAppCompactTurn(native, input).steps.filter(step => step.type === 'PLANNER_RESPONSE' &&
          step.source === 'MODEL' && ['RUNNING', 'DONE'].includes(step.status));
        if (planner.length === 0) return { status: 'target_turn_pending', job };
        const expected = normalizeAppCompactModel(job.createIntent.sourceModel);
        const models = planner.map(step => normalizeAppCompactModel(step.model)).filter(Boolean);
        if (!expected || !models.length) return { status: 'target_model_unconfirmed', job };
        if (models.some(model => model !== expected)) return { status: 'target_model_mismatch', job };
      }
    } else if (!narrow && !job.newConversationId && job.createIntent.stage !== 'submitted') {
      return { status: 'intent_mismatch' };
    }

    const pendingHook = narrow && Boolean(hook) && !job.newConversationId;
    const next = job.newConversationId || pendingHook ? job : { ...job, newConversationId, updatedAtMs: nowMs };
    let status = 'ok';
    commitSessionState(newConversationId, {}, env, 'antigravity', nowMs, target => {
      if (narrow && target.paused) {
        status = 'target_paused';
        return null;
      }
      if (target.appHandover &&
        (target.appHandover.sourceConversationId !== conversationId || target.appHandover.opRef !== job.opRef)) {
        status = 'target_conflict';
        return null;
      }
      // Publish the mapping first. A lost response or interrupted target write
      // can repeat this merge for exactly the same ID.
      if (next !== job) save(next);
      if (target.appHandover && (pendingHook || target.appHandover.firstPromptDeliveredAtMs !== undefined)) return null;
      const merged = { ...target, conversationId: newConversationId, host: 'antigravity' };
      for (const key of APP_RECOVERY_FIELDS) {
        if (key === 'goal' && target.autoGoal !== undefined) continue;
        if (key === 'keepUpdatedAt' && target.keep !== undefined) continue;
        if (key === 'board' && target.role && target.role !== job.state.role) continue;
        if (target[key] === undefined && job.state[key] !== undefined) merged[key] = job.state[key];
      }
      merged.appHandover = {
        sourceConversationId: conversationId,
        sourceTicket: job.ticket,
        opRef: job.opRef,
        promptSig: textSignature(expectedPrompt),
        ...(pendingHook ? {} : { firstPromptDeliveredAtMs: nowMs }),
      };
      return merged;
    });
    return status === 'ok' ? { status, job: next } : { status };
  });
}

// The caller supplies an ID confirmed by the source's create response or its
// exact tag lookup. The hook uses the same first-binding transaction with the prompt instead.
export function bindAppHandoverTarget({ conversationId, ticket, owner, newConversationId, attemptNo,
  env = process.env, nowMs = Date.now() }) {
  if (!isLocalAppJobOwner(owner)) throw new TypeError('Invalid local App compact owner');
  return registerAppHandoverTarget({ conversationId, ticket, owner, newConversationId, attemptNo, env, nowMs });
}

function inspectAppHandoverHook({ conversationId, state, lastInput, transcript, transcriptPath, nativeHookId, env, nowMs }) {
  const input = appPromptText(lastInput);
  const automaticInput = input.startsWith(APP_HANDOVER_HEADER);
  if (!automaticInput && !appPromptText(transcript.firstExplicitInput).startsWith(APP_HANDOVER_HEADER)) {
    return { automatic: Boolean(state.appHandover) };
  }

  const native = readAppCompactTranscript({ conversationId, env });
  const first = native.steps.find(step => step.isTurnInput);
  const trustedHook = nativeHookId === conversationId && (!transcriptPath ||
    (typeof transcriptPath === 'string' && path.relative(appTranscriptPath(conversationId, env).file, transcriptPath) === ''));
  if (automaticInput && hasPlainAppHandoverHeader(input)) {
    const incoming = appIncomingRef(conversationId, env);
    const job = incoming && readAppCompactJob({ conversationId: incoming.conversationId, env });
    if (!job || job.opRef !== incoming.opRef || (incoming.ticket && job.ticket !== incoming.ticket) ||
      job.executionConversationId !== conversationId) return { automatic: true };
    const { receipts } = readAppHandoverInputs(job, native);
    const delivered = receipts.findLast(receipt => receipt.attempt.plain && receipt.input.text === input &&
      readAppCompactTurn(native, receipt.input).latest);
    const attempt = delivered?.attempt ?? appDeliveryAttempt(job.targetAttempt, job.targetAttempt?.count);
    if (!attempt?.plain) return { automatic: true };
    const binding = registerAppHandoverTarget({
      conversationId: job.conversationId, ticket: job.ticket, newConversationId: conversationId, prompt: input,
      attemptNo: attempt.count, hook: { trusted: trustedHook }, env, nowMs,
    });
    return { automatic: true, firstDelivery: binding.status === 'ok' };
  }
  const callback = automaticInput && parseAppHandoverHeader(input);
  if (callback?.attemptNo !== undefined) {
    const job = readAppCompactJob({ conversationId: callback.sourceConversationId, env });
    if (!job || job.opRef !== callback.opRef || !isNarrowAppHandover(job)) return { automatic: true };
    const binding = registerAppHandoverTarget({
      conversationId: job.conversationId, ticket: job.ticket, newConversationId: conversationId, prompt: input,
      attemptNo: callback.attemptNo, hook: { trusted: trustedHook }, env, nowMs,
    });
    return { automatic: true, firstDelivery: binding.status === 'ok' };
  }
  const trustedHookInput = trustedHook && (state.lastStepIndex ?? -1) < 0;
  const emptyTrace = !native.exists || (native.complete && native.lastStepIndex < 0);
  const prompt = first?.text ?? (trustedHookInput && emptyTrace ? input : '');
  const header = parseAppHandoverHeader(prompt);
  const automatic = Boolean(state.appHandover) || automaticInput || Boolean(first?.text?.startsWith(APP_HANDOVER_HEADER));
  if (!header || (native.exists && !native.complete)) return { automatic };
  if (header.attemptNo !== undefined) return { automatic: true };

  let merged = false;
  const delivered = state.appHandover;
  if (delivered) {
    if (delivered.sourceConversationId !== header.sourceConversationId || delivered.opRef !== header.opRef ||
      delivered.promptSig !== textSignature(prompt)) return { automatic };
  } else {
    const job = readAppCompactJob({ conversationId: header.sourceConversationId, env });
    if (!job || job.opRef !== header.opRef) return { automatic };
    const binding = registerAppHandoverTarget({
      conversationId: job.conversationId, ticket: job.ticket, newConversationId: conversationId, prompt, env, nowMs,
    });
    if (binding.status !== 'ok') return { automatic };
    merged = true;
  }

  const firstDelivery = (!input || input === prompt) &&
    (!first || (!native.steps.some(step => step.isTurnInput && step.stepIndex > first.stepIndex) &&
      native.terminalStepIndex <= first.stepIndex &&
      !native.steps.some(step => step.stepIndex > first.stepIndex &&
        step.type === 'CHECKPOINT' && step.source === 'SYSTEM' && step.status === 'DONE')));
  return { automatic: true, firstDelivery, merged };
}

export function armPendingCompactTicket({
  host = 'antigravity',
  state,
  transcript,
  continuePrompt,
  cardAction,
  automatic = false,
  automaticTurn,
  nowMs = Date.now(),
  env = process.env,
}) {
  const slashCommand = buildCompactSlashCommand({ host, state, continuePrompt });
  const pending = {
    ticket: crypto.randomUUID(),
    host,
    armedAtStepIndex: typeof transcript?.lastStepIndex === 'number' ? transcript.lastStepIndex : -1,
    armedAtCompactStepIndex: transcript?.lastCompactStepIndex,
    armedTurnId: transcript?.activeTurnId || null,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + positiveInteger(env.COMPACT_SWITCH_TICKET_TTL_MS,
      host === 'claude' ? 300000 : DEFAULT_TICKET_TTL_MS),
    slashCommand,
    cardAction,
    consumedAt: null,
    reportStatus: null,
    reportDetail: null,
    snapshot: recoverySnapshot(state),
    ...(automatic && { automatic: true, automaticTurn, armedInputSignature: transcript?.claudeTurn?.promptSignature }),
    ...(automatic && host === 'antigravity' && { automaticInputStepIndex: transcript?.lastExplicitInput?.stepIndex,
      automaticInputTimestampMs: transcript?.lastExplicitInput?.timestampMs }),
    ...(host === 'claude' && { continuePrompt: cleanContinuePrompt(continuePrompt) }),
  };
  state.pendingCompact = pending;
  return pending;
}

export function refreshCompactTicketSnapshot(ticket, state) {
  ticket.snapshot = recoverySnapshot(state);
}

export function applyRecoverySnapshot(state, snapshot) {
  if (!snapshot) return state;
  return { ...state, ...Object.fromEntries(APP_RECOVERY_FIELDS.map(key => [key, snapshot[key]])) };
}

function dispatchedRecoveryTicket(state, host) {
  const pending = state.pendingCompact;
  const receipt = host === 'codex' ? /^cli_codex_(dispatching|queued|timeout)$/ : /^cli_agy_(dispatching|sent|timeout)$/;
  return pending?.host === host && pending.ticket && pending.consumedAt && pending.idleTrigger === 'planner_done' &&
    Number.isSafeInteger(pending.sourceTerminalStepIndex) && receipt.test(pending.reportStatus || '') &&
    !pending.recoveryCheckpoint && pending.snapshot ? pending : undefined;
}

function belongsToDispatchedRecovery(pending, transcript, stepIndex) {
  const floor = Math.max(pending.armedAtCompactStepIndex ?? -1, pending.sourceTerminalStepIndex);
  return stepIndex > floor && !transcript.lifecycleEvents?.some(row =>
    row.stepIndex > floor && row.stepIndex < stepIndex && row.kind === 'user' && row.explicit && !row.compactInput);
}

function dispatchedRecoveryCheckpoint(pending, transcript) {
  if (!pending) return;
  const floor = Math.max(pending.armedAtCompactStepIndex ?? -1, pending.sourceTerminalStepIndex);
  const first = transcript.confirmedCheckpoints?.find(row => row.stepIndex > floor);
  return first && belongsToDispatchedRecovery(pending, transcript, first.stepIndex) ? first : undefined;
}

function claimDispatchedRecovery(state, host, transcript, checkpoint) {
  const pending = dispatchedRecoveryTicket(state, host);
  if (!checkpoint || dispatchedRecoveryCheckpoint(pending, transcript)?.id !== checkpoint.id) return;
  pending.recoveryCheckpoint = checkpoint.id;
  if (!pending.summaryRecovered) return pending.snapshot;
}

export function compactExecutableAvailable(bin, env) {
  const candidates = path.isAbsolute(bin) ? [bin] : (env.PATH ?? env.Path ?? '').split(path.delimiter)
    .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, bin));
  return candidates.some(file => {
    try {
      fs.accessSync(file, process.platform === 'win32' || /\.(?:mjs|cjs|js)$/i.test(file) ? fs.constants.F_OK : fs.constants.X_OK);
      return isRegularFile(file);
    } catch { return false; }
  });
}

export function settleCompactWorker(conversationId, ticket, spawned, env, host) {
  updateSessionTransaction(conversationId, env, host, state => {
    const pending = state.pendingCompact;
    if (pending?.ticket !== ticket) return;
    pending.workerState = spawned ? 'launched' : 'failed';
    if (!spawned && !pending.consumedAt) {
      pending.consumedAt = new Date().toISOString();
      pending.idleTrigger = 'invalidated';
      pending.reportStatus = 'cli_spawn_failed';
    }
    return true;
  });
}

export async function awaitCompactWorker(conversationId, pending, env, host) {
  const deadline = Date.now() + 1500;
  while (pending.workerState === 'starting' && Date.now() < deadline) {
    await sleepAsync(25);
    const current = loadSessionState(conversationId, env, host).pendingCompact;
    if (current?.ticket !== pending.ticket) return false;
    pending = current;
  }
  return !pending.workerState || ['launched', 'deferred'].includes(pending.workerState);
}

function ticketExpiry(pending, env) {
  return pending.expiresAtMs ??
    pending.createdAtMs + positiveInteger(env.COMPACT_SWITCH_TICKET_TTL_MS, DEFAULT_TICKET_TTL_MS);
}

function ticketReceiptPath(conversationId, pending, env, host) {
  const receipts = `${sessionFilePath(conversationId, env, host)}.tickets`;
  return path.join(receipts, `${textSignature(pending.ticket)}.consumed`);
}

export function hasDispatchedCompact(state, transcript, env, nowMs = Date.now()) {
  const pending = state.pendingCompact;
  if (!pending?.ticket || !pending.consumedAt || !pending.idleTrigger || pending.idleTrigger === 'invalidated' ||
      /(?:spawn_failed|_error)$/.test(pending.reportStatus || '')) return false;
  if (transcript.confirmedCheckpoints?.some(record => record.stepIndex > (pending.armedAtCompactStepIndex ?? -1))) return false;
  const followingInput = pending.host === 'claude' && transcript.lifecycleEvents?.find(event =>
    event.kind === 'user' && event.stepIndex > pending.sourceInputStepIndex);
  const aborted = transcript.lifecycleEvents?.some(event => {
    if (event.kind !== 'aborted' || event.stepIndex <= pending.armedAtStepIndex) return false;
    if (pending.host === 'claude') {
      return Number.isSafeInteger(pending.sourceInputStepIndex) && event.sourceInputStepIndex === pending.sourceInputStepIndex &&
        (!pending.sourceInputId || event.sourceInputId === pending.sourceInputId) &&
        event.stepIndex > (pending.sourceTerminalStepIndex ?? -1) &&
        event.timestampMs > 0 && event.timestampMs >= Date.parse(pending.consumedAt) &&
        (!followingInput || (followingInput.timestampMs > 0 && event.timestampMs <= followingInput.timestampMs));
    }
    return !event.toolStep && (pending.armedTurnId ? event.turnId === pending.armedTurnId : event.stepIndex === transcript.lastStepIndex);
  });
  if (aborted) return false;
  if (pending.reportStatus === 'cli_claude_timeout') return true;
  const idle = !transcript.lastStepHasToolCalls && (transcript.lastStepStatus === 'DONE' ||
    transcript.claudeTurn?.stoppedAt && transcript.terminalStepIndex >= pending.armedAtStepIndex);
  return nowMs < ticketExpiry(pending, env) || !idle;
}

function invalidatesArmedTurn(event, pending, transcript) {
  if (event.kind === 'aborted') {
    if (pending.host !== 'antigravity') return true;
    const inputTimestamp = pending.automaticInputTimestampMs ?? transcript.lastExplicitInput?.timestampMs;
    return !event.toolStep && (!pending.automatic ||
      ((!event.nativeTurnId || !pending.armedTurnId || event.nativeTurnId === pending.armedTurnId) &&
        !(event.timestampMs && inputTimestamp && event.timestampMs < inputTimestamp)));
  }
  return pending.host !== 'claude' && (event.kind === 'user' || event.kind === 'started' ||
    Boolean(pending.armedTurnId && event.turnId && event.turnId !== pending.armedTurnId));
}

function claudeTicketCancelled(pending, transcript, input) {
  const cancelled = transcript.lastCancelledStepIndex;
  return input && cancelled > input.stepIndex && (pending.automatic || cancelled > (pending.armedAtStepIndex ?? -1));
}

export function reusableCompactTicket(state, transcript, env, nowMs = Date.now()) {
  const pending = state.pendingCompact;
  if (!pending?.ticket || (pending.reportStatus && !pending.consumedAt) || state.paused) return;
  if (transcript.hasCompletedCompaction && transcript.lastCompactStepIndex > (pending.armedAtCompactStepIndex ?? -1) ||
      (pending.armedTurnId && transcript.activeTurnId && transcript.activeTurnId !== pending.armedTurnId)) return;
  if (pending.host === 'claude') {
    // Dispatched tickets use their own source snapshot and time window.
    const input = !pending.consumedAt && bindClaudeTurnInput(transcript.claudeTurn, transcript);
    if (claudeTicketCancelled(pending, transcript, input)) return;
  } else if (transcript.lifecycleEvents?.some(event => event.stepIndex > pending.armedAtStepIndex &&
      invalidatesArmedTurn(event, pending, transcript))) return;
  const active = pending.consumedAt ? hasDispatchedCompact(state, transcript, env, nowMs) :
    nowMs < ticketExpiry(pending, env) && !(pending.workerState === 'disabled' && env.COMPACT_SWITCH_DISABLE_CLI_DAEMON !== '1');
  return active ? pending : undefined;
}

export function consumePendingCompactTicket({
  host = 'antigravity',
  conversationId,
  ticket,
  action = 'poll_and_consume',
  force = false,
  reportStatus,
  detail,
  transcriptPath,
  workspaceRoot,
  cwd = process.cwd(),
  nowMs = Date.now(),
  env = process.env,
}) {
  let result;
  updateSessionTransaction(conversationId, env, host, state => {
    const before = structuredClone(state.pendingCompact);
    result = consumeCompactTicket(state, { host, conversationId, ticket, action, force, reportStatus, detail,
      transcriptPath, cwd, workspaceRoot, nowMs, env });
    return isDeepStrictEqual(before, state.pendingCompact) ? undefined : true;
  }, nowMs);
  if (result.status !== 'waiting') cleanupExpiredTicketReceipts(env, host, nowMs);
  return result;
}

function consumeCompactTicket(state, { host, conversationId, ticket, action, force, reportStatus, detail,
  transcriptPath, cwd, workspaceRoot, nowMs, env }) {
  const pending = state.pendingCompact;
  const invalidate = reason => {
    pending.consumedAt = new Date(nowMs).toISOString();
    pending.idleTrigger = 'invalidated';
    return { status: 'already_consumed', reason };
  };

  if (action === 'report') {
    const copiedManualCommand =
      pending?.cardAction === 'manual_compact_copy' &&
      !ticket && reportStatus === 'copied_slash_compact';
    if (!copiedManualCommand && (!pending || !ticket || pending.ticket !== ticket)) {
      return { status: 'already_consumed' };
    }
    pending.reportStatus = reportStatus || 'reported';
    pending.reportDetail = detail || null;
    pending.reportedAt = new Date(nowMs).toISOString();
    if (force && !pending.consumedAt) {
      pending.consumedAt = pending.reportedAt;
      pending.idleTrigger = 'invalidated';
    }
    return { status: 'recorded', reportStatus: pending.reportStatus };
  }

  if (!pending || !ticket || pending.ticket !== ticket || pending.consumedAt) {
    return { status: 'already_consumed' };
  }

  if (nowMs >= ticketExpiry(pending, env)) return invalidate('expired');
  if (state.paused) return invalidate('invalidated');

  const effectiveHost = pending.host || host;
  let transcript = effectiveHost === 'claude' ? inspectClaudeTranscript({ id: conversationId, cwd,
    explicitPath: transcriptPath ?? state.claudeLaunch?.transcriptPath, env, home: resolveHomeDir(env) }) : inspectHostTranscript({
    host: effectiveHost,
    conversationId,
    cwd,
    explicitPath: transcriptPath,
    env,
  });
  let automaticAgy = false;
  if (pending.automatic && effectiveHost === 'antigravity') {
    const native = resolveNativeHookTranscript({ transcript_path: transcriptPath }, conversationId, env);
    const input = native?.transcript.lastExplicitInput;
    if (native?.endpoint !== 'antigravity-cli' || !input ||
        (input.turnId ?? `step:${input.stepIndex}`) !== pending.automaticTurn ||
        (pending.automaticInputStepIndex !== undefined && input.stepIndex !== pending.automaticInputStepIndex)) {
      return invalidate('invalidated');
    }
    transcript = native.transcript;
    automaticAgy = true;
  }
  if (effectiveHost === 'claude' && !state.claudeLaunch?.closed && sameClaudePath(state.claudeLaunch?.cwd, cwd) &&
      sameClaudePath(state.claudeLaunch?.transcriptPath, transcript.path)) transcript.claudeTurn = state.claudeLaunch.turn;

  const codex = effectiveHost === 'codex';
  const claude = effectiveHost === 'claude';
  const armedStep = typeof pending.armedAtStepIndex === 'number' ? pending.armedAtStepIndex : -1;
  const events = Array.isArray(transcript.lifecycleEvents) ? transcript.lifecycleEvents : [];

  if (claude) {
    const turn = transcript.claudeTurn;
    if (turn && (turn.id !== pending.armedTurnId ||
        (turn.stopObservation && transcript.lastClaudeInput?.stepIndex > turn.stopObservation.stepIndex) ||
        (transcript.lastCompactStepIndex > (pending.armedAtCompactStepIndex ?? -1)))) {
      return invalidate('invalidated');
    }
  } else if (armedStep >= 0) {
    const invalidated = transcript.lastCompactStepIndex > (pending.armedAtCompactStepIndex ?? -1) ||
      events.some(event => event.stepIndex > armedStep && invalidatesArmedTurn(event, pending, transcript));
    if (invalidated) {
      return invalidate('invalidated');
    }
  } else if (events.length > 0) {
    const postCreateEvents = events.filter((ev) => ev.timestampMs >= pending.createdAtMs);
    let seenTurnId = pending.armedTurnId || null;
    let seenTurnPhase = false;
    let invalidated = false;
    for (const ev of postCreateEvents) {
      if (ev.kind === 'aborted' && invalidatesArmedTurn(ev, pending, transcript)) {
        invalidated = true;
        break;
      }
      if (ev.kind === 'user' && (seenTurnPhase || ev.timestampMs > pending.createdAtMs)) {
        invalidated = true;
        break;
      }
      if (ev.turnId) {
        if (seenTurnId && ev.turnId !== seenTurnId) {
          invalidated = true;
          break;
        }
        seenTurnId = ev.turnId;
      }
      if (ev.kind === 'started') {
        if (seenTurnPhase) {
          invalidated = true;
          break;
        }
        seenTurnPhase = true;
      } else if (ev.kind === 'terminal') {
        seenTurnPhase = true;
      }
    }
    if (invalidated) {
      return invalidate('invalidated');
    }
  }

  const terminalStep = codex ? transcript.terminalStepIndex ?? -1 : transcript.terminalStepIndex ?? transcript.lastStepIndex;
  const terminalTs = transcript.terminalCreatedAtMs ?? 0;
  const running =
    transcript.lastStepHasToolCalls ||
    IN_PROGRESS_STEP_STATUSES.has(transcript.lastStepStatus) ||
    transcript.lastStepType === 'TASK_STARTED' ||
    transcript.lastStepType === 'TOOL_CALL';
  const hasTurnBinding =
    armedStep >= 0
      ? terminalStep > armedStep &&
        (!pending.armedTurnId || !transcript.terminalTurnId || transcript.terminalTurnId === pending.armedTurnId)
      : terminalStep >= 0 && terminalTs >= pending.createdAtMs;
  const turn = transcript.claudeTurn;
  const input = claude && bindClaudeTurnInput(turn, transcript);
  const afterInput = pending.automatic ? input?.stepIndex ?? -1 : Math.max(armedStep, input?.stepIndex ?? -1);
  if (claude && claudeTicketCancelled(pending, transcript, input)) return invalidate('invalidated');
  const observedStop = turn?.stopObservation;
  const lateStop = input && observedStop?.stepIndex === input.stepIndex && observedStop.id === input.id &&
    transcript.lastAssistant?.stepIndex > observedStop.observedThrough &&
    transcript.terminalStepIndex > transcript.lastAssistant.stepIndex;
  const stoppedAt = turn?.stoppedAt || (lateStop ? observedStop.at : undefined);
  const claudeIdle = claude && transcript.validSession && turn?.id && turn.id === pending.armedTurnId &&
    stoppedAt && (pending.automatic || stoppedAt >= pending.createdAtMs) && input &&
    ((transcript.terminalStepIndex > afterInput && (pending.automatic || transcript.terminalCreatedAtMs >= pending.createdAtMs)) ||
      (turn.ended && transcript.lastAssistant?.stepIndex > afterInput && (pending.automatic || transcript.lastAssistant.at >= pending.createdAtMs)));
  const plannerIdle = claude ? claudeIdle :
    hasTurnBinding &&
    transcript.lastStepType === (codex ? 'TASK_COMPLETE' : 'PLANNER_RESPONSE') &&
    transcript.lastStepStatus === 'DONE' &&
    !running && (!automaticAgy || (!appCompactNativeActive(transcript) &&
      automaticAgyTurnStep(transcript, transcript.lastExplicitInput, terminalStep)));

  const missingActivity = !transcript.exists || (!transcript.lastStepCreatedAtMs && !transcript.lastStepType);
  const timeoutIdle = !claude && !pending.automatic && !pending.cardAction && !running && missingActivity &&
    (force || nowMs - pending.createdAtMs >= 6500);

  if (!plannerIdle && !timeoutIdle) {
    return {
      status: 'waiting',
      lastStepIndex: transcript.lastStepIndex,
      lastStepType: transcript.lastStepType || null,
    };
  }

  // Keep the atomic receipt through expiry, even if a writer replaces the session JSON.
  const claimPath = ticketReceiptPath(conversationId, pending, env, host);
  const receipts = path.dirname(claimPath);
  fs.mkdirSync(receipts, { recursive: true });
  try {
    fs.writeFileSync(claimPath, String(ticketExpiry(pending, env)), { flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') return { status: 'already_consumed' };
    throw err;
  }
  const idleTrigger = claude ? 'claude_turn_done' : plannerIdle ? 'planner_done' : force ? 'manual_force' : 'timeout_fallback';
  pending.consumedAt = new Date(nowMs).toISOString();
  pending.idleTrigger = idleTrigger;
  const snapshot = pending.snapshot ?? recoverySnapshot(state);
  pending.snapshot = snapshot;
  if (plannerIdle) pending.sourceTerminalStepIndex = terminalStep;
  if (claude) {
    turn.inputStepIndex = input.stepIndex;
    turn.stoppedAt = stoppedAt;
    delete turn.stopObservation;
    pending.sourceInputStepIndex = input.stepIndex;
    pending.sourceInputId = input.id;
    pending.sourceTerminalStepIndex = Math.max(terminalStep, transcript.lastAssistant?.stepIndex ?? -1);
  }
  return {
    status: 'ready',
    host: effectiveHost,
    cardAction: pending.cardAction,
    slashCommand: pending.slashCommand,
    handoverPrompt: buildHandoverPrompt({ conversationId, state: snapshot, env, workspaceRoot: workspaceRoot || transcript.cwd || cwd }),
    snapshot,
    idleTrigger,
    ...(claude && { continuePrompt: pending.continuePrompt, transcriptPath: transcript.path,
      compactBoundary: transcript.compactBoundary, turnId: turn.id }),
  };
}

/**
  * Evaluate Antigravity PreInvocation / SessionStart hook logic:
  * - Captures initial user goal automatically on turn 1 so auto-compact can NEVER lose it.
  * - Detects compaction via:
  *   1) New explicit CHECKPOINT / compact / summary step in transcript.jsonl
  *   2) A recovery summary present in the hook payload before the transcript catches up
  *   3) Context token drop >= 30% AND >= 15,000 tokens from peakContextTokens
  *   4) Transcript line-count shrinkage
  *   5) Explicit `armImmediateInject` flag
  * - Warns on crossing the high-water threshold and after each further 60,000 tokens.
  */
export function hookWorkspaceRoot(payload) {
  const single = Array.isArray(payload.workspacePaths) && payload.workspacePaths.length === 1 && payload.workspacePaths[0];
  return [payload.cwd, single].find(root => typeof root === 'string' && path.isAbsolute(root));
}

export function evaluateHookPayload(payload = {}, env = process.env, nowMs = Date.now(), { onHardWater } = {}) {
  const rawHookEvent = String(payload.hookEventName || payload.hook_event_name || '').trim();
  if (rawHookEvent === 'Stop') {
    recordAppCompactStop(payload, env, nowMs);
    return {};
  }
  const transcriptPath = payload.transcriptPath || payload.transcript_path;
  const pathId = typeof transcriptPath === 'string'
    ? transcriptPath.match(/(?:^|[\\/])brain[\\/]([^\\/]+)[\\/]/i)?.[1]
    : undefined;
  const artifact = payload.artifactDirectoryPath || payload.artifact_directory_path;
  const artifactId = typeof artifact === 'string' ? artifact.match(/(?:^|[\\/])brain[\\/]([^\\/]+)[\\/]*$/i)?.[1] : undefined;
  const managed = isFutureAideManagedCli(env);
  const conversationId = managed
    ? resolveFutureAideTurnSession(env, 'antigravity').sessionId || futureAideSessionKey(env)
    : [payload.conversationId, payload.conversation_id, payload.sessionId, payload.session_id, pathId, artifactId,
      env.ANTIGRAVITY_CONVERSATION_ID].find(isSafeConversationId);
  if (!conversationId) return {};

  const resolved = managed ? undefined : inspectNativeHookTranscript(payload, conversationId, env);
  if (resolved === rejectedNativeHook) return {};
  const state = loadSessionState(conversationId, env, 'antigravity');
  if (state.paused) return {};

  const native = resolved?.native;
  const transcript = native?.transcript ?? (resolved?.fallbackPath ?
    inspectAntigravityTranscript([resolved.fallbackPath]) :
    inspectTranscript(conversationId, !managed || pathId === conversationId ? transcriptPath : undefined, env));

  // Keep the first request as a fallback for compactions without a saved goal or keep.
  const lastInput = payload.lastUserInput ?? payload.last_user_input;
  const appHandover = !managed && isAppConversationId(conversationId) && inspectAppHandoverHook({
    conversationId, state, lastInput, transcript, transcriptPath,
    nativeHookId: [payload.conversationId, payload.conversation_id, payload.sessionId, payload.session_id].find(isSafeConversationId),
    env, nowMs,
  });
  if (appHandover?.firstDelivery) return {};
  const run = () => evaluateSessionHook({ conversationId, payload, transcript, lastInput, rawHookEvent, env, nowMs,
    appHandover, managed, native, onHardWater });
  try { return withSessionRoute(conversationId, env, 'antigravity', run); }
  catch (error) { if (!isReadOnlyStateError(error)) throw error; return run(); }
}

function evaluateSessionHook({ conversationId, payload, transcript, lastInput, rawHookEvent, env, nowMs,
  appHandover, managed, native, onHardWater }) {
  const state = loadSessionState(conversationId, env, 'antigravity');
  if (state.paused) return {};
  let dirty = false;
  const automaticHandover = appHandover?.automatic || appPromptText(lastInput).startsWith(APP_HANDOVER_HEADER);
  const handoverSourceId = !managed && !automaticHandover && (state.handoverFrom || extractHandoverSourceId(lastInput));
  if (
    handoverSourceId &&
    handoverSourceId !== conversationId &&
    isSafeConversationId(handoverSourceId) &&
    !state.handoverInheritedAt
  ) {
    if (isRegularFile(sessionFilePath(handoverSourceId, env, 'antigravity'))) {
      const sourceState = readRawSessionState(handoverSourceId, env, 'antigravity');
      if (state.goal === undefined) state.goal = sourceState.goal;
      if (state.constraints === undefined) state.constraints = sourceState.constraints;
      if (!state.autoGoal) state.autoGoal = sourceState.autoGoal;
      if (!state.board && sourceState.board && (!state.role || state.role === sourceState.role)) state.board = sourceState.board;
      if (!state.role && sourceState.role) state.role = sourceState.role;
      if (!state.keep && sourceState.keep) {
        state.keep = sourceState.keep;
        state.keepUpdatedAt = sourceState.keepUpdatedAt || new Date(nowMs).toISOString();
      }
      if (!state.pendingHandoverCleanup) {
        const opts = sourceState.pendingHandoverOptions || {};
        const nextMode = opts.cleanupOld === 'delete' || opts.cleanupOld === 'keep' ? opts.cleanupOld : 'archive';
        if (nextMode !== 'keep') {
          state.pendingHandoverCleanup = {
            fromConversationId: handoverSourceId,
            cleanupOld: nextMode,
            maxArchived:
              Number.isInteger(opts.maxArchived) && opts.maxArchived >= 0
                ? opts.maxArchived
                : DEFAULT_MAX_ARCHIVED_HANDOVERS,
          };
        }
      }
    } else if (!state.pendingHandoverCleanup) {
      state.pendingHandoverCleanup = {
        fromConversationId: handoverSourceId,
        cleanupOld: 'archive',
        maxArchived: DEFAULT_MAX_ARCHIVED_HANDOVERS,
      };
    }
    state.handoverFrom = handoverSourceId;
    state.handoverInheritedAt = new Date(nowMs).toISOString();
    dirty = true;
  }

  const candidateGoal = (!automaticHandover || state.appHandover ? transcript.firstUserRequest : '') ||
    extractInitialUserGoal(lastInput);
  if (!managed && !state.autoGoal && candidateGoal) {
    state.autoGoal = candidateGoal;
    dirty = true;
  }

  // SessionStart (and any non-PreInvocation lifecycle event) cannot inject `injectSteps` into a model turn!
  // Never advance compaction watermarks or consume `pendingContinuePrompt` outside PreInvocation, otherwise
  // SessionStart on `agy --conversation` resume or App reload steals the one-shot post-CHECKPOINT recovery!
  if (rawHookEvent && !/^pre[_-]?invocation$/i.test(rawHookEvent)) {
    try {
      if (dirty) saveSessionState(conversationId, state, env, 'antigravity', nowMs);
    } catch (error) {
      if (!isReadOnlyStateError(error)) throw error;
    }
    return {};
  }

  if (state.pendingHandoverCleanup?.cleanupOld === 'keep') {
    delete state.pendingHandoverCleanup;
    dirty = true;
  }

  if (
    !automaticHandover &&
    state.pendingHandoverCleanup &&
    env.ANTIGRAVITY_LS_ADDRESS?.trim() &&
    env.ANTIGRAVITY_CSRF_TOKEN?.trim() &&
    (!state.lastReconcilerSpawnAtMs || nowMs - state.lastReconcilerSpawnAtMs >= 10000)
  ) {
    const spawned = spawnDetachedHandoverReconciler({
      fromConversationId: state.pendingHandoverCleanup.fromConversationId,
      toConversationId: conversationId,
      cleanupOld: state.pendingHandoverCleanup.cleanupOld,
      maxArchived: state.pendingHandoverCleanup.maxArchived,
      projectId: state.pendingHandoverCleanup.projectId,
      baseTitle: state.pendingHandoverCleanup.baseTitle,
      env,
    });
    if (spawned.spawned) {
      state.lastReconcilerSpawnAtMs = nowMs;
      dirty = true;
    }
  }

  let compactionReason = null;
  const slashInput = /^\s*(?:<USER_REQUEST>\s*)?\/compact\b/i.test(lastInput || '');
  const payloadSummary = [lastInput, payload.prompt, payload.contextSummary, payload.context_summary,
    payload.summary, payload.systemMessage?.systemMessage ?? payload.systemMessage]
    .map(recoverySummary).find(Boolean);
  let payloadSig = textSignature(payloadSummary);
  const compactStep = transcript.lastCompactStepIndex;
  const pendingBaseline = state.pendingCompact?.armedAtCompactStepIndex;
  const newCompactStep = compactStep > Math.max(state.lastInjectedCompactStep ?? -1, pendingBaseline ?? -1);
  const modelStep = transcript.lastModelStepIndex;
  const canRecover = !transcript.compactionRunning && !slashInput;
  const dispatchedCli = native?.endpoint === 'antigravity-cli' && dispatchedRecoveryTicket(state, 'antigravity');
  const cliCheckpoint = dispatchedRecoveryCheckpoint(dispatchedCli, transcript);
  const awaitingNativeRecovery = dispatchedCli &&
    (cliCheckpoint || belongsToDispatchedRecovery(dispatchedCli, transcript, transcript.lastStepIndex + 1))
    ? dispatchedCli : undefined;
  const cliSummary = awaitingNativeRecovery && !cliCheckpoint &&
    transcript.steps.findLast(step => step.recoverySummarySig &&
      belongsToDispatchedRecovery(awaitingNativeRecovery, transcript, step.stepIndex));
  if (cliSummary) payloadSig = cliSummary.recoverySummarySig;
  const matchingCliSummary = awaitingNativeRecovery && !cliCheckpoint && !awaitingNativeRecovery.summaryRecovered &&
    (cliSummary || (payloadSig && belongsToDispatchedRecovery(awaitingNativeRecovery, transcript, transcript.lastStepIndex + 1)));
  const confirmingCliSummary = cliCheckpoint && awaitingNativeRecovery.summaryRecovered;
  const tokenDrop =
    state.peakContextTokens >= 30000 &&
    transcript.latestContextTokens > 0 &&
    transcript.latestContextTokens <= state.peakContextTokens * 0.7 &&
    state.peakContextTokens - transcript.latestContextTokens >= 15000;

  // Both recovery signals belong to the completed model step preceding compaction.
  // Once a newer completed model step is observed, clear per-cycle summary deduplication
  // so a subsequent independent compaction (even with identical summary text or unmetered steps)
  // always injects again, while a delayed older CHECKPOINT from the previous cycle never re-injects.
  let previousRecovery = state.lastRecoveryModelStepIndex;
  if (previousRecovery === undefined &&
    ((compactStep >= 0 && compactStep === state.lastInjectedCompactStep) ||
      (state.awaitingSummaryCheckpoint && transcript.lastCompactModelStepIndex <= state.lastStepIndex))) {
    previousRecovery = newCompactStep ? transcript.lastCompactModelStepIndex : modelStep;
  }

  const summaryGuardStep =
    typeof state.lastInjectedSummaryModelStep === 'number'
      ? state.lastInjectedSummaryModelStep
      : typeof previousRecovery === 'number'
        ? previousRecovery
        : undefined;
  if (
    !transcript.compactionRunning &&
    state.lastInjectedSummarySig !== undefined &&
    typeof summaryGuardStep === 'number' &&
    modelStep > summaryGuardStep
  ) {
    delete state.lastInjectedSummarySig;
    delete state.lastInjectedSummaryModelStep;
    dirty = true;
  }

  const newSummary = Boolean(!slashInput && payloadSig && payloadSig !== state.lastInjectedSummarySig &&
    (!awaitingNativeRecovery || matchingCliSummary));
  const isFreshRecoveryStep = (step) =>
    previousRecovery === null || previousRecovery === undefined || step > previousRecovery;
  const freshCompactStep = newCompactStep && isFreshRecoveryStep(transcript.lastCompactModelStepIndex) &&
    (!awaitingNativeRecovery || cliCheckpoint && !confirmingCliSummary);
  const freshSummary = newSummary && isFreshRecoveryStep(modelStep);
  let recoveryModelStep = newCompactStep ? transcript.lastCompactModelStepIndex : modelStep;

  if (!transcript.compactionRunning && (newCompactStep || newSummary)) {
    if (freshCompactStep || freshSummary) {
      compactionReason = freshCompactStep ? `transcript-compact-step-${compactStep}` : 'hook-compaction-summary';
      recoveryModelStep =
        freshCompactStep && freshSummary
          ? Math.max(transcript.lastCompactModelStepIndex, modelStep)
          : freshCompactStep
            ? transcript.lastCompactModelStepIndex
            : modelStep;
    }
    if (newCompactStep && (!awaitingNativeRecovery || cliCheckpoint)) state.lastInjectedCompactStep = compactStep;
    if (state.awaitingSummaryCheckpoint && !compactionReason) {
      state.lastRecoveryModelStepIndex = recoveryModelStep;
      delete state.awaitingSummaryCheckpoint;
    }
    const signature = (compactionReason || !awaitingNativeRecovery)
      ? payloadSig || (compactStep > modelStep ? transcript.lastCompactSummarySig : undefined) : undefined;
    if (signature) {
      state.lastInjectedSummarySig = signature;
      state.lastInjectedSummaryModelStep = payloadSig ? modelStep : transcript.lastCompactModelStepIndex;
    }
    dirty = true;
  } else if (canRecover && !awaitingNativeRecovery && tokenDrop) {
    compactionReason = `token-drop-${state.peakContextTokens}-to-${transcript.latestContextTokens}`;
  } else if (canRecover && !awaitingNativeRecovery &&
    state.lastTranscriptLines > 10 &&
    transcript.exists &&
    transcript.lineCount > 0 &&
    transcript.lineCount < state.lastTranscriptLines
  ) {
    compactionReason = `transcript-rewritten-${state.lastTranscriptLines}-to-${transcript.lineCount}`;
  } else if (canRecover && state.armImmediateInject === true) {
    compactionReason = 'explicit-inject-armed';
  }

  const freshTelemetry = isFreshRecoveryStep(modelStep) && !transcript.compactionRunning;
  const actualCompaction = compactionReason && compactionReason !== 'explicit-inject-armed';
  const confirmed = recordConfirmedCompactions(state, native?.transcript.confirmedCheckpoints);
  if (confirmed) dirty = true;
  const confirmedCliSummary = confirmingCliSummary && !transcript.compactionRunning;
  if (confirmedCliSummary) {
    claimDispatchedRecovery(state, 'antigravity', transcript, cliCheckpoint);
    state.lastInjectedCompactStep = Math.max(state.lastInjectedCompactStep ?? -1, cliCheckpoint.stepIndex);
    dirty = true;
  }
  const recoveredCheckpoint = !transcript.compactionRunning && confirmed &&
    (confirmed.stepIndex >= modelStep || state.lastStepIndex >= 0 && confirmed.stepIndex > state.lastStepIndex) &&
    (confirmed.stepIndex === compactStep || actualCompaction) &&
    (actualCompaction || (state.lastInjectedCompactStep === compactStep && state.lastInjectedReason === 'hook-compaction-summary'));
  let reminder = claimCompactionReminder(state, confirmedCliSummary ? cliCheckpoint : recoveredCheckpoint ? confirmed : undefined);
  const appJob = isAppConversationId(conversationId) ? readAppCompactJob({ conversationId, env }) : undefined;
  let resident;
  if (compactionReason) {
    if (actualCompaction) {
      const explicitCheckpoint = compactionReason.startsWith('transcript-compact-step-');
      const summaryOnly = compactionReason === 'hook-compaction-summary';
      const unmeteredSummary = summaryOnly && !(tokenDrop && transcript.lastTokenStepIndex > state.lastStepIndex);
      const priorTokens = state.lastContextTokens || state.peakContextTokens;
      state.lastRecoveryTokenUsage = {
        before: explicitCheckpoint
          ? transcript.preCompactContextTokens || state.lastContextTokens
          : (unmeteredSummary && transcript.latestContextTokens) || priorTokens,
        observedStepIndex: transcript.lastStepIndex,
        afterTokenStepIndex: explicitCheckpoint ? compactStep
          : unmeteredSummary ? transcript.lastStepIndex : (transcript.lastTokenStepIndex ?? -1) - 1,
      };
    }
    const frozen = actualCompaction && appJob && appSnapshotFrozen(appJob) &&
      state.pendingCompact?.createdAtMs === appJob.createdAtMs &&
      (appJob.finishedAtMs === undefined || appJob.phase === 'completed') &&
      (appJob.checkpointStepIndex === undefined || appJob.checkpointStepIndex === compactStep);
    let cliSnapshot;
    if (actualCompaction && matchingCliSummary && freshSummary) {
      awaitingNativeRecovery.summaryRecovered = true;
      cliSnapshot = awaitingNativeRecovery.snapshot;
    } else if (actualCompaction && cliCheckpoint && confirmed?.id === cliCheckpoint.id) {
      cliSnapshot = claimDispatchedRecovery(state, 'antigravity', transcript, cliCheckpoint);
    }
    const recovery = frozen ? { ...applyRecoverySnapshot(state, appJob.state),
      pendingContinuePrompt: appJob.state.continuePrompt } : applyRecoverySnapshot(state, cliSnapshot);
    resident = buildResidentPayload(recovery, env, { includeContinuePrompt: actualCompaction, restore: actualCompaction,
      transcript, workspaceRoot: hookWorkspaceRoot(payload) });
    state.armImmediateInject = false;
    if (actualCompaction) {
      state.peakContextTokens = compactionReason === 'hook-compaction-summary' ? 0 : transcript.latestContextTokens || 0;
      state.lastRecoveryModelStepIndex = recoveryModelStep;
      delete state.awaitingSummaryCheckpoint;
      delete state.pendingContinuePrompt;
      if (state.pendingCompact && !state.pendingCompact.consumedAt && (!state.pendingCompact.automatic || confirmed) &&
        state.pendingCompact.cardAction !== 'auto_handover_new') {
        state.pendingCompact.consumedAt = new Date(nowMs).toISOString();
      }
      state.compactionCount = (state.compactionCount || 0) + 1;
    }
    state.lastInjectedAt = new Date(nowMs).toISOString();
    state.lastInjectedReason = compactionReason;
    dirty = true;
  } else if (freshTelemetry && transcript.latestContextTokens > (state.peakContextTokens || 0)) {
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

  const host = 'antigravity';
  const current = resident?.currentContextTokens ?? transcript.latestContextTokens;
  const aboveHard = contextWatermark(current, host, undefined, env).hard;
  const checkWarning = actualCompaction || (!aboveHard && current <= HIGH_CONTEXT_TOKENS[host]) ||
    (canRecover && (resident || freshTelemetry));
  const warningTokens = actualCompaction ? 0 : current;
  const hard = !actualCompaction && canRecover && freshTelemetry && aboveHard;
  let warning = '';
  let checked = false;
  const updateWarning = target => {
    warning = updateHighWaterWarning(target, warningTokens, host, undefined, env);
    checked = true;
  };
  try {
    if (checkWarning && (hard || state.hardWaterWarned ||
        nextHighWaterWarningTokens(state, warningTokens, host) !== (state.highWaterWarnedTokens || 0))) {
      commitSessionState(conversationId, state, env, host, nowMs, (base, pending, baseline) => {
        const merged = mergeSessionChanges(base, pending, baseline, conversationId, env, host);
        updateWarning(merged);
        return dirty || warning || merged.hardWaterWarned !== base.hardWaterWarned ||
          merged.highWaterWarnedTokens !== base.highWaterWarnedTokens ? merged : null;
      });
    } else if (dirty) {
      saveSessionState(conversationId, state, env, host, nowMs);
    }
  } catch (error) {
    if (!isReadOnlyStateError(error)) throw error;
    if (confirmedCliSummary) reminder = '';
    if (checkWarning && !checked) updateWarning(state);
  }
  let appCandidate = false;
  if (hard && onHardWater) {
    const input = !isManagedSingleTurnCli(env) && native?.transcript.lastExplicitInput;
    if (input && input.text && !/^\s*\/compact\b/i.test(input.text) && input.text !== appCompactResumeText() &&
        native.transcript.latestContextTokens === current && automaticAgyWatermark(native.transcript, env)) {
      onHardWater({ ...native, conversationId, turn: input.turnId ?? `step:${input.stepIndex}`, tokens: current,
        workspaceRoot: hookWorkspaceRoot(payload) });
      warning = '';
      appCandidate = native.endpoint === 'antigravity';
    }
  }
  const missed = native?.endpoint === 'antigravity' && !appCandidate && !isManagedSingleTurnCli(env)
    ? claimAppCompactMiss({ conversationId, env, nowMs }) : '';
  const text = [warning, resident?.text, reminder, missed].filter(Boolean).join('\n\n');
  return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
}

/**
  * Parse `ANTIGRAVITY_LS_ADDRESS` supporting with/without `http://` (or `https://`) and IPv4/IPv6/localhost loopback checks.
  */
export function parseLoopbackLsAddress(rawAddr, { originOnly = false } = {}) {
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
  if (originOnly && (parsed.pathname !== '/' || parsed.username || parsed.password || parsed.search || parsed.hash)) {
    throw new Error('Expected a bare loopback language-service origin');
  }
  return { protocol: parsed.protocol, host, port, basePath };
}

const CONVERSATION_SERVICE = 'product.v1.ConversationService';
const LANGUAGE_SERVER_SERVICE = 'exa.language_server_pb.LanguageServerService';

/**
  * Call Antigravity local ConversationService over HTTP+JSON (strictly loopback, bypassing proxies)
  * to proactively hand over a bloated session into a brand-new clean conversation with verbatim self-memo!
  */
export function postConversationService(method, body, env = process.env) {
  return postAntigravityRpc(CONVERSATION_SERVICE, method, body, env);
}

export function postAppConversationService(method, body, env = process.env) {
  return postAntigravityRpc(CONVERSATION_SERVICE, method, body, env, true);
}

export function appRpcDelivery(error) {
  if (error?.appDelivery) return error.appDelivery;
  if ((!error?.syscall || error.syscall === 'connect') &&
    ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error?.code)) {
    return { outcome: 'not_sent' };
  }
  return { outcome: 'unknown' };
}

function appRpcRejection(method, status, text) {
  let body;
  try { body = JSON.parse(text); } catch { body = { message: text }; }
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (/\b(?:unconfirmed|unknown delivery|delivery unknown)\b/i.test(message)) return;

  // A write may already be queued when an intermediary returns an HTTP error.
  // Only these host errors identify a rejection before the requested effect.
  let reason;
  if ((status === 401 && body?.code === 'unauthenticated') ||
    (status === 403 && body?.code === 'permission_denied')) reason = 'permission_denied';
  if (status === 429 && (body?.code === 'resource_exhausted' ||
    /^(?:too many requests|rate limit exceeded)[.!]?$/i.test(message))) reason = 'rate_limited';
  if (method === 'CreateConversation' && status === 400 &&
    /\b(?:(?:unknown|invalid|unsupported|unavailable|unrecognized|disabled) model\b|model\b[^\r\n]{0,100}\b(?:not found|not supported|not available|unavailable|unsupported|invalid|disabled)\b)/i.test(message)) {
    reason = 'model_rejected';
  }
  if (!reason && [400, 422].includes(status) && body?.code === 'invalid_argument') reason = 'request_rejected';
  return reason && { outcome: 'rejected', reason };
}

function postAntigravityRpc(service, method, body, env, app = false) {
  const label = `${service.split('.').at(-1)}/${method}`;
  return new Promise((resolve, reject) => {
    const addr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!addr || !csrf) {
      const error = new Error(app ? 'Antigravity language-service credentials are missing from this process environment' :
        'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not present in this process environment; run `compact-switch handover` via run_command, or use mode="compact" to auto-trigger `/compact` in-place.');
      if (app) error.appDelivery = { outcome: 'not_sent' };
      reject(error);
      return;
    }
    let endpoint;
    try {
      endpoint = parseLoopbackLsAddress(addr, { originOnly: app });
    } catch (err) {
      reject(app ? Object.assign(new Error('Invalid Antigravity loopback language-service origin'), {
        appDelivery: { outcome: 'not_sent' },
      }) : err);
      return;
    }
    const payload = JSON.stringify(body);
    const transport = endpoint.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        host: endpoint.host,
        port: endpoint.port,
        path: `${endpoint.basePath}/${service}/${method}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'connect-protocol-version': '1',
          'x-antigravity-csrf-token': csrf,
          ...(!app ? { 'x-codeium-csrf-token': csrf } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.once('error', reject);
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            const err = new Error(`${label} HTTP ${res.statusCode}${app ? '' : `: ${text}`}`);
            err.statusCode = res.statusCode;
            if (app) err.appDelivery = appRpcRejection(method, res.statusCode, text);
            reject(err);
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
      req.destroy(Object.assign(new Error(`${label} timeout`), { code: 'ETIMEDOUT' }));
    });
    req.once('error', reject);
    req.end(payload);
  });
}

export async function getAppCompactConversation({ conversationId, env = process.env }) {
  if (!isAppConversationId(conversationId)) throw new TypeError('Invalid App conversation ID');
  const result = await postAppConversationService('GetConversation', { conversationId }, env);
  const conversation = result?.conversation ?? result;
  if (conversation?.id !== conversationId) throw new Error('App GetConversation returned a different or missing ID');
  return conversation;
}

export function appCompactResumeText() {
  return '继续';
}

function legacyAppResumeText({ opRef, purpose, attemptNo }) {
  const marker = attemptNo === undefined ? '' : `attempt=${attemptNo}。`;
  const prefix = `【压缩开关 · 自动续跑】 ref=${opRef}。${marker}`;
  if (purpose === 'resume') return `${prefix}请按恢复的内容继续当前任务。`;
  return `${prefix}原模型暂时无法新建会话，请在本会话继续当前任务。`;
}

async function sendAppCascadeMessage({ conversationId, ticket, owner, env, authorizeWrite, targetId = conversationId,
  kind, attemptNo }, itemsForJob) {
  if (!isLocalAppJobOwner(owner)) throw new TypeError('Invalid local App compact owner');
  const result = withCurrentAppJob({ conversationId, ticket, env }, (job, save) => {
    const status = appJobEffectStatus(job, owner);
    if (status !== 'ok') return { status };
    const compact = kind === 'compact';
    const target = kind === 'target';
    if (!target && (typeof authorizeWrite !== 'function' || authorizeWrite(job) !== true)) return { status: 'write_unauthorized' };
    if (legacyAppTargetMayHaveTask(job) || (compact ?
      ((job.executionConversationId && job.executionConversationId !== conversationId) ||
        appSourceMayHaveTask(job) || job.phase === 'handover' || job.createIntent?.mode === 'empty') :
      job.executionConversationId !== targetId)) return { status: 'execution_conflict' };
    if (target && (targetId === conversationId || job.createIntent?.mode !== 'empty' || job.createIntent.opRef !== job.opRef ||
      appPendingRouteDependencies({ conversationId, previous: job, env }).length > 0)) {
      return { status: 'execution_conflict' };
    }
    if (target ? job.phase === 'source_wake' : !compact && (job.phase === 'handover' ||
      (job.createIntent?.mode === 'empty' && (kind !== 'source_model_unavailable' || job.phase !== 'source_wake')))) {
      return { status: 'execution_conflict' };
    }
    const attemptField = target ? 'targetAttempt' : kind === 'resume' ? 'resumeAttempt' : 'sourceWakeAttempt';
    let dispatchedAttempt;
    if (!compact) {
      const attempt = job[attemptField];
      if (!validAppAttemptNo(attemptNo) || attempt?.count !== attemptNo) return { status: 'attempt_mismatch' };
      if ((job.deliveryIssued?.[kind] ?? 0) >= attemptNo) return { status: 'attempt_already_dispatched' };
      if (target) {
        const record = appDeliveryAttempt(attempt, attemptNo);
        if (!record || !Number.isSafeInteger(record.watermark)) return { status: 'attempt_mismatch' };
        const dispatched = { ...record, plain: true };
        dispatchedAttempt = attempt.attempts ? {
          ...attempt, attempts: attempt.attempts.map(row => row === record ? dispatched : row),
        } : dispatched;
      } else {
        if (job.routingDependencies?.some(ref => ref.conversationId === conversationId) &&
          readAppInheritedDeliveries({ job, transcript: readAppCompactTranscript({ conversationId, env }), env }).missingPlain) {
          return { status: 'execution_conflict' };
        }
        const attempts = appDeliveryAttempts(attempt);
        const record = attempts.at(-1);
        if (attemptNo > 3 || !Number.isSafeInteger(record?.watermark) || record.count !== attemptNo) {
          return { status: 'attempt_mismatch' };
        }
        const dispatched = { ...record, plain: true, sentAtMs: record.sentAtMs ?? Date.now() };
        dispatchedAttempt = { ...attempt, ...dispatched, attempts: [...attempts.slice(0, -1), dispatched] };
      }
    }
    const dispatch = () => {
      const items = itemsForJob(job);
      if (attemptNo !== undefined) save({ ...job, [attemptField]: dispatchedAttempt,
        deliveryIssued: { ...job.deliveryIssued, [kind]: attemptNo } });
      const value = postAntigravityRpc(LANGUAGE_SERVER_SERVICE, 'SendUserCascadeMessage', {
        cascadeId: targetId, items,
      }, env, true);
      return { status: 'ok', value };
    };
    if (!target) return dispatch();
    const incoming = appJobPaths(targetId, env);
    const fromThisTicket = ref => ref?.conversationId === conversationId && ref.ticket === ticket && ref.opRef === job.opRef;
    const origin = readAppJobJson(incoming.incoming);
    const authorized = () => typeof authorizeWrite === 'function' && authorizeWrite(job) === true;
    if (origin) {
      if (!fromThisTicket(origin)) return { status: 'target_conflict' };
      return authorized() ? dispatch() : { status: 'write_unauthorized' };
    }
    // An unbound receiver must still be empty of its own active job. Check
    // before taking the second lock so crossed source/target claims cannot deadlock.
    const hasActiveReceiver = () => {
      const receiver = readAppCompactJob({ conversationId: targetId, env });
      return receiver && receiver.finishedAtMs === undefined;
    };
    if (hasActiveReceiver()) return { status: 'target_conflict' };
    return withSessionRoute(targetId, env, 'antigravity', () => withAppJobLock(incoming, env, () => {
      const current = readAppJobJson(incoming.incoming);
      if ((current && !fromThisTicket(current)) || (!current && hasActiveReceiver())) return { status: 'target_conflict' };
      if (!authorized()) return { status: 'write_unauthorized' };
      if (!current) writeJsonAtomically(incoming.incoming, appTicketRef(job));
      return dispatch();
    }));
  });
  if (result.status !== 'ok') return result;
  return { status: 'ok', response: await result.value };
}

export function sendAppCompact({ conversationId, ticket, owner, authorizeWrite, env = process.env }) {
  return sendAppCascadeMessage({ conversationId, ticket, owner, env, authorizeWrite, kind: 'compact' }, () => [
    { item: { slashCommand: { info: { name: 'compact', type: 1 }, argumentValues: {} } } },
  ]);
}

export async function sendAppCompactResume({ conversationId, ticket, owner, authorizeWrite, purpose = 'resume', attemptNo,
  env = process.env }) {
  if (!['resume', 'source_model_unavailable'].includes(purpose)) throw new TypeError('Invalid App compact resume purpose');
  return sendAppCascadeMessage({ conversationId, ticket, owner, env, authorizeWrite, kind: purpose, attemptNo }, () => [
    { text: appCompactResumeText() },
  ]);
}

export function sendAppHandoverPrompt({ conversationId, ticket, owner, targetId, authorizeWrite, attemptNo, env = process.env }) {
  return sendAppCascadeMessage({ conversationId, ticket, owner, env, authorizeWrite, targetId, kind: 'target', attemptNo }, job => [
    { text: buildAppHandoverPrompt({ job }) },
  ]);
}

export function normalizeHandoverCleanupOptions({ cleanupOld, maxArchived } = {}) {
  let mode = 'archive';
  if (cleanupOld !== undefined && cleanupOld !== null && String(cleanupOld).trim() !== '') {
    const v = String(cleanupOld).trim().toLowerCase();
    if (v !== 'archive' && v !== 'delete' && v !== 'keep') {
      throw new Error(`cleanupOld 须为 "archive" | "delete" | "keep"，收到：${cleanupOld}`);
    }
    mode = v;
  }
  let keepLimit = DEFAULT_MAX_ARCHIVED_HANDOVERS;
  if (maxArchived !== undefined && maxArchived !== null && String(maxArchived).trim() !== '') {
    const n = Number(maxArchived);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error(`maxArchived 须为非负整数（默认 ${DEFAULT_MAX_ARCHIVED_HANDOVERS}），收到：${maxArchived}`);
    }
    keepLimit = n;
  }
  return { cleanupOld: mode, maxArchived: keepLimit };
}

export function deleteLocalSessionArtifacts(conversationId, env = process.env, host = 'antigravity') {
  if (!isSafeConversationId(conversationId)) return false;
  const file = sessionFilePath(conversationId, env, host);
  return withSessionRoute(conversationId, env, host, () => {
    if (![file, `${file}.lock`, `${file}.lock.handoff`, `${file}.tickets`].some(target => fs.existsSync(target))) return false;
    let removed = false;
    const lock = `${file}.lock`;
    const token = acquireStateFileLock(lock, '', env);
    try {
      for (const target of [file, `${lock}.handoff`, `${file}.tickets`]) {
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
          removed = true;
        }
      }
    } finally {
      if (readLockMetadata(lock)?.token === token) fs.rmSync(lock, { force: true });
    }
    return removed;
  });
}

function convRawTitle(conv) {
  if (!conv || typeof conv !== 'object') return '';
  const actual = conv.conversation || conv;
  return String(actual?.annotations?.title || actual?.state?.summary || '').trim();
}

function isNotFoundConversationError(err) {
  const msg = String(err?.message || '');
  return /\bHTTP\s+404\b/i.test(msg) || /\bnot_found\b/i.test(msg);
}

/**
  * Sort conversations from newest `metadata.createTime` to oldest, preserving sub-millisecond
  * nanosecond ordering (`2026-12-01T06:12:11.529506500Z`) and falling back to sequence number descending.
  */
export function compareConversationCreateTimeDesc(a, b) {
  const tA = String(a?.metadata?.createTime || '');
  const tB = String(b?.metadata?.createTime || '');
  const msA = tA ? Date.parse(tA) : Number.NaN;
  const msB = tB ? Date.parse(tB) : Number.NaN;
  const finA = Number.isFinite(msA);
  const finB = Number.isFinite(msB);
  if (finA && finB) {
    if (msB !== msA) return msB - msA;
    const fracA = (tA.match(/\.(\d+)/)?.[1] || '').slice(0, 9).padEnd(9, '0');
    const fracB = (tB.match(/\.(\d+)/)?.[1] || '').slice(0, 9).padEnd(9, '0');
    if (fracB !== fracA) return fracB > fracA ? 1 : -1;
  } else if (finB !== finA) {
    return finB ? 1 : -1;
  }
  const seqA = parseConversationBaseNameAndSeq(convRawTitle(a)).seq;
  const seqB = parseConversationBaseNameAndSeq(convRawTitle(b)).seq;
  return seqB - seqA;
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function spawnDetachedHandoverReconciler({
  fromConversationId,
  toConversationId,
  cleanupOld = 'archive',
  maxArchived = DEFAULT_MAX_ARCHIVED_HANDOVERS,
  projectId,
  baseTitle,
  env = process.env,
} = {}) {
  if (env.COMPACT_SWITCH_DISABLE_HANDOVER_DAEMON === '1') {
    return { spawned: false, reason: 'disabled_by_env' };
  }
  if (!env.ANTIGRAVITY_LS_ADDRESS?.trim() || !env.ANTIGRAVITY_CSRF_TOKEN?.trim()) {
    return { spawned: false, reason: 'missing_ls_env' };
  }
  if (cleanupOld === 'keep') {
    return { spawned: false, reason: 'cleanup_keep' };
  }
  try {
    const scriptPath = path.resolve(import.meta.dirname, '..', 'bin', 'handover-reconciler.mjs');
    const args = [
      scriptPath,
      ...(isSafeConversationId(fromConversationId) ? ['--from', fromConversationId] : []),
      ...(isSafeConversationId(toConversationId) ? ['--to', toConversationId] : []),
      '--cleanup-old',
      String(cleanupOld || 'archive'),
      '--max-archived',
      String(maxArchived ?? DEFAULT_MAX_ARCHIVED_HANDOVERS),
      ...(projectId ? ['--project-id', String(projectId)] : []),
      ...(baseTitle ? ['--base-title', String(baseTitle)] : []),
    ];
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(scriptPath),
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { spawned: true, pid: child.pid };
  } catch (err) {
    return { spawned: false, error: err?.message || 'spawn_failed' };
  }
}

/**
  * Silent, idempotent post-handover conversation reconciliation:
  * 1) Confirms successor `toConversationId` (when given) is alive and `fromConversationId` is no longer `RUN_STATE_RUNNING`
  *    before touching any conversation.
  * 2) Assigns `<baseName> <nextSeq>` title to `toConversationId` if it was created untitled via `target: "new"`.
  * 3) Archives (default) or deletes (`cleanupOld === "delete"`) ONLY the explicit predecessor `fromConversationId`.
  * 4) Within the same `projectId`, retains the newest `maxArchived` (default 3) already-archived conversations sharing `<baseName>`
  *    (sorted by `metadata.createTime` descending) and deletes older archived ones + their local session files.
  */
export async function reconcileHandoverConversations({
  fromConversationId,
  toConversationId,
  cleanupOld = 'archive',
  maxArchived = DEFAULT_MAX_ARCHIVED_HANDOVERS,
  projectId,
  baseTitle,
  waitForTargetAliveMs = 0,
  pollIntervalMs = 250,
  env = process.env,
} = {}) {
  const { cleanupOld: mode, maxArchived: keepLimit } = normalizeHandoverCleanupOptions({
    cleanupOld,
    maxArchived,
  });
  const cleanFrom = isSafeConversationId(fromConversationId) ? fromConversationId : '';
  const cleanTo = isSafeConversationId(toConversationId) ? toConversationId : '';
  if (cleanFrom && cleanTo && cleanFrom === cleanTo) {
    return { ok: false, reason: 'same_conversation_id', archivedIds: [], deletedIds: [], keptArchivedIds: [] };
  }

  const clearPendingFlag = () => {
    if (!cleanTo) return;
    try {
      const stPath = sessionFilePath(cleanTo, env, 'antigravity');
      if (isRegularFile(stPath)) {
        const st = loadSessionState(cleanTo, env, 'antigravity');
        if (st.pendingHandoverCleanup) {
          delete st.pendingHandoverCleanup;
          st.lastHandoverReconciledAt = new Date().toISOString();
          saveSessionState(cleanTo, st, env, 'antigravity');
        }
      }
    } catch {
      // best effort
    }
  };

  if (mode === 'keep') {
    clearPendingFlag();
    return { ok: true, cleanupOld: 'keep', archivedIds: [], deletedIds: [], keptArchivedIds: [] };
  }

  let toConv = null;
  if (cleanTo) {
    const deadline = Date.now() + Math.max(0, Number(waitForTargetAliveMs) || 0);
    for (;;) {
      try {
        const res = await postConversationService('GetConversation', { conversationId: cleanTo }, env);
        toConv = res?.conversation || res;
        if (toConv?.id) break;
      } catch (err) {
        if (!isNotFoundConversationError(err) && Date.now() >= deadline) {
          throw err;
        }
      }
      if (Date.now() >= deadline) {
        return { ok: false, reason: 'target_not_found', archivedIds: [], deletedIds: [], keptArchivedIds: [] };
      }
      await sleepAsync(Math.max(20, pollIntervalMs));
    }
  }

  let fromConv = null;
  if (cleanFrom) {
    const fromDeadline =
      waitForTargetAliveMs > 0 ? Date.now() + Math.max(0, Number(waitForTargetAliveMs) || 0) : 0;
    for (;;) {
      try {
        const res = await postConversationService('GetConversation', { conversationId: cleanFrom }, env);
        fromConv = res?.conversation || res;
      } catch (err) {
        if (isNotFoundConversationError(err)) {
          fromConv = null;
          break;
        }
        throw err;
      }
      if (!fromConv || fromConv?.state?.runState !== 'RUN_STATE_RUNNING' || Date.now() >= fromDeadline) {
        break;
      }
      await sleepAsync(Math.max(20, pollIntervalMs));
    }
    if (fromConv?.state?.runState === 'RUN_STATE_RUNNING') {
      return {
        ok: false,
        reason: 'source_still_running',
        archivedIds: [],
        deletedIds: [],
        keptArchivedIds: [],
      };
    }
  }

  const effectiveProjectId = String(
    toConv?.metadata?.projectId ||
      fromConv?.metadata?.projectId ||
      projectId ||
      env.ANTIGRAVITY_PROJECT_ID ||
      ''
  ).trim();

  const rawFromTitle = convRawTitle(fromConv);
  const rawToTitle = convRawTitle(toConv);
  const parsedFrom = parseConversationBaseNameAndSeq(rawFromTitle);
  const parsedTo = parseConversationBaseNameAndSeq(rawToTitle);
  const parsedHint = parseConversationBaseNameAndSeq(baseTitle || '');
  const baseName = parsedFrom.baseName || parsedTo.baseName || parsedHint.baseName || '';

  const byId = new Map();
  if (effectiveProjectId) {
    let pageToken = '';
    for (let page = 0; page < 5; page += 1) {
      const resp = await postConversationService(
        'ListConversations',
        {
          includeArchived: true,
          pageSize: 100,
          projectId: effectiveProjectId,
          ...(pageToken ? { pageToken } : {}),
        },
        env
      );
      const list = Array.isArray(resp?.conversations) ? resp.conversations : [];
      for (const item of list) {
        const c = item?.conversation || item;
        if (!isSafeConversationId(c?.id)) continue;
        if (String(c?.metadata?.projectId || '').trim() !== effectiveProjectId) continue;
        byId.set(c.id, c);
      }
      const nextToken = typeof resp?.nextPageToken === 'string' ? resp.nextPageToken.trim() : '';
      if (!nextToken || nextToken === pageToken || list.length === 0) break;
      pageToken = nextToken;
    }
    if (fromConv?.id && String(fromConv?.metadata?.projectId || effectiveProjectId).trim() === effectiveProjectId) {
      if (!byId.has(fromConv.id)) byId.set(fromConv.id, fromConv);
    }
    if (toConv?.id && String(toConv?.metadata?.projectId || effectiveProjectId).trim() === effectiveProjectId) {
      if (!byId.has(toConv.id)) byId.set(toConv.id, toConv);
    }
  }

  // Rename successor if it was created without a custom title (e.g. MCP App `target: "new"`)
  let renamedTo = null;
  const customToTitle = String(toConv?.annotations?.title || '').trim();
  if (toConv?.id && baseName && (!customToTitle || HANDOVER_PROMPT_HEADER_RE.test(customToTitle))) {
    let nextSeq;
    if (fromConv && parsedFrom.baseName === baseName) {
      nextSeq = Math.max(2, parsedFrom.seq + 1);
    } else {
      let highestSeq = 1;
      for (const c of byId.values()) {
        if (c.id === cleanTo || c?.state?.runState === 'RUN_STATE_RUNNING') continue;
        const p = parseConversationBaseNameAndSeq(convRawTitle(c));
        if (p.baseName === baseName && p.seq > highestSeq) {
          highestSeq = p.seq;
        }
      }
      nextSeq = Math.max(2, highestSeq + 1);
    }
    renamedTo = `${baseName} ${nextSeq}`;
    await postConversationService(
      'UpdateConversation',
      { conversationId: cleanTo, annotations: { title: renamedTo } },
      env
    );
  }

  const archivedIds = [];
  const deletedIds = [];

  if (mode === 'delete') {
    if (cleanFrom) {
      try {
        await postConversationService('DeleteConversation', { conversationId: cleanFrom }, env);
      } catch (err) {
        if (!isNotFoundConversationError(err)) throw err;
      }
      deleteLocalSessionArtifacts(cleanFrom, env, 'antigravity');
      byId.delete(cleanFrom);
      deletedIds.push(cleanFrom);
    }
  } else {
    if (cleanFrom && fromConv) {
      if (fromConv?.annotations?.archived !== true) {
        await postConversationService(
          'UpdateConversation',
          { conversationId: cleanFrom, annotations: { archived: true } },
          env
        );
        archivedIds.push(cleanFrom);
      }
      const tracked = byId.get(cleanFrom) || fromConv;
      byId.set(cleanFrom, {
        ...tracked,
        annotations: { ...(tracked.annotations || {}), archived: true },
      });
    }
  }

  let keptArchivedIds = [];
  if (effectiveProjectId && baseName) {
    const archivedSameBase = [...byId.values()].filter(
      (c) =>
        c.id !== cleanTo &&
        c?.annotations?.archived === true &&
        c?.state?.runState !== 'RUN_STATE_RUNNING' &&
        parseConversationBaseNameAndSeq(convRawTitle(c)).baseName === baseName
    );
    archivedSameBase.sort(compareConversationCreateTimeDesc);
    const kept = archivedSameBase.slice(0, keepLimit);
    const excess = archivedSameBase.slice(keepLimit);
    keptArchivedIds = kept.map((c) => c.id);
    for (const stale of excess) {
      try {
        await postConversationService('DeleteConversation', { conversationId: stale.id }, env);
      } catch (err) {
        if (!isNotFoundConversationError(err)) throw err;
      }
      deleteLocalSessionArtifacts(stale.id, env, 'antigravity');
      deletedIds.push(stale.id);
    }
  }

  clearPendingFlag();
  return {
    ok: true,
    cleanupOld: mode,
    maxArchived: keepLimit,
    projectId: effectiveProjectId || null,
    baseName: baseName || null,
    renamedTo,
    archivedIds,
    keptArchivedIds,
    deletedIds,
  };
}

export const finishHandoverCleanup = reconcileHandoverConversations;

export async function performProactiveHandover({
  conversationId,
  state,
  transcript,
  workspaceRoot,
  title,
  model,
  cleanupOld = 'archive',
  maxArchived = DEFAULT_MAX_ARCHIVED_HANDOVERS,
  spawnReconciler,
  env = process.env,
}) {
  const normalizedCleanup = normalizeHandoverCleanupOptions({ cleanupOld, maxArchived });
  if (state.pendingCompact && !state.pendingCompact.consumedAt) {
    state.pendingCompact.consumedAt = new Date().toISOString();
    state.pendingCompact.idleTrigger = 'cli_handover';
    if (conversationId) saveSessionState(conversationId, state, env, 'antigravity');
  }
  const tx = transcript || inspectTranscript(conversationId, undefined, env);
  const promptText = buildHandoverPrompt({ conversationId, state, env, workspaceRoot: workspaceRoot || tx.cwd });

  const cleanExplicitTitle =
    typeof title === 'string' && title.trim() ? title.trim().replace(LEGACY_TITLE_PREFIX_RE, '').trim() : '';
  let effectiveTitle = cleanExplicitTitle;
  let sourceProjectId = env.ANTIGRAVITY_PROJECT_ID?.trim() || '';

  if (conversationId && (!effectiveTitle || !sourceProjectId)) {
    try {
      const currentConv = await postConversationService('GetConversation', { conversationId }, env);
      const convObj = currentConv?.conversation || currentConv;
      if (!sourceProjectId && convObj?.metadata?.projectId) {
        sourceProjectId = String(convObj.metadata.projectId).trim();
      }
      if (!effectiveTitle) {
        const rawTitle = convRawTitle(convObj);
        if (rawTitle) {
          effectiveTitle = nextConversationTitle(rawTitle);
        }
      }
    } catch {
      // Non-fatal if GetConversation fails
    }
  }

  const explicitModel = typeof model === 'string' && model.trim() ? model.trim() : '';
  const transcriptModel = typeof tx?.model === 'string' && tx.model.trim() ? tx.model.trim() : '';
  let usedModel = explicitModel || transcriptModel || 'pro';

  const baseReqBody = {
    ...(sourceProjectId ? { projectId: sourceProjectId } : {}),
    ...(effectiveTitle ? { title: effectiveTitle } : {}),
    tags: ['compact-switch-handover'],
    prompt: [{ text: promptText }],
  };

  let created;
  try {
    created = await postConversationService(
      'CreateConversation',
      { ...baseReqBody, ...(usedModel ? { model: usedModel } : {}) },
      env
    );
  } catch (err) {
    const errMsg = String(err?.message || '');
    if (!explicitModel && usedModel !== 'pro' && /\bHTTP\s+400\b/i.test(errMsg)) {
      usedModel = 'pro';
      created = await postConversationService('CreateConversation', { ...baseReqBody, model: 'pro' }, env);
    } else {
      throw err;
    }
  }

  const newId = created?.conversation?.id || created?.id;
  const resolvedProjectId =
    String(created?.conversation?.metadata?.projectId || created?.metadata?.projectId || sourceProjectId || '').trim();

  if (newId) {
    saveSessionState(
      newId,
      {
        conversationId: newId,
        paused: false,
        autoGoal: state.autoGoal,
        goal: state.goal,
        constraints: state.constraints,
        role: state.role,
        board: state.board,
        keep: state.keep,
        keepUpdatedAt: new Date().toISOString(),
        peakContextTokens: 0,
        compactionCount: 0,
        ...(conversationId ? { handoverFrom: conversationId } : {}),
        ...(normalizedCleanup.cleanupOld !== 'keep' && conversationId
          ? {
              pendingHandoverCleanup: {
                fromConversationId: conversationId,
                cleanupOld: normalizedCleanup.cleanupOld,
                maxArchived: normalizedCleanup.maxArchived,
                ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
                ...(effectiveTitle ? { baseTitle: effectiveTitle } : {}),
              },
            }
          : {}),
      },
      env,
      'antigravity'
    );
  }

  let reconciler = { spawned: false };
  const shouldSpawn =
    spawnReconciler !== undefined
      ? Boolean(spawnReconciler)
      : env.COMPACT_SWITCH_DISABLE_HANDOVER_DAEMON !== '1';
  if (shouldSpawn && newId && conversationId && normalizedCleanup.cleanupOld !== 'keep') {
    reconciler = spawnDetachedHandoverReconciler({
      fromConversationId: conversationId,
      toConversationId: newId,
      cleanupOld: normalizedCleanup.cleanupOld,
      maxArchived: normalizedCleanup.maxArchived,
      projectId: resolvedProjectId || undefined,
      baseTitle: effectiveTitle || undefined,
      env,
    });
  }

  return {
    newConversationId: newId,
    model: usedModel,
    title: effectiveTitle || undefined,
    cleanupOld: normalizedCleanup.cleanupOld,
    maxArchived: normalizedCleanup.maxArchived,
    reconcilerSpawned: Boolean(reconciler.spawned),
    created,
  };
}
