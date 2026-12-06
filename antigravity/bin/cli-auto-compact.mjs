#!/usr/bin/env node
// Detached CLI auto-compact daemon for headless / terminal sessions without MCP App iframe UI:
// - Antigravity CLI (`agy`): waits until current turn's final PLANNER_RESPONSE is DONE, atomically consumes
//   the single-use ticket, and invokes `agy.exe --conversation <convId> -p "/compact ..."`.
// - Codex CLI (`codex`): waits until current turn's `task_complete` event lands in rollout `.jsonl`, atomically
//   consumes the single-use ticket, and invokes `codex.exe queue --thread <threadId> --message "/compact ..." --resume`.
// - Claude Code: waits for the source turn's Stop hook and transcript tail, then checks for
//   an actual native compact boundary before resuming the source or starting a clean session.
//   It never launches `claude` while a live interactive process (Desktop, terminal) holds the session.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import {
  cleanContinuePrompt,
  consumePendingCompactTicket,
  findLiveClaudeSessionHolder,
  inspectHostTranscript,
  isManagedSingleTurnCli,
  resolveAgyExecutable,
  resolveClaudeExecutable,
  resolveCodexExecutable,
  updateClaudeSessionState,
} from '../src/core.mjs';

const CLI_DEADLINE_MS = 300_000;

function parseCliArgs(argv) {
  const opts = {
    host: 'antigravity',
    id: '',
    ticket: '',
    cwd: process.cwd(),
    transcriptPath: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host') opts.host = String(argv[++i] || 'antigravity').trim().toLowerCase();
    else if (a === '--id') opts.id = String(argv[++i] || '').trim();
    else if (a === '--ticket') opts.ticket = String(argv[++i] || '').trim();
    else if (a === '--cwd') opts.cwd = path.resolve(String(argv[++i] || process.cwd()));
    else if (a === '--transcript') opts.transcriptPath = path.resolve(String(argv[++i] || ''));
  }
  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runExecFile(bin, args, options, onStarted) {
  return new Promise((resolve, reject) => {
    const isJsScript = /\.(?:mjs|cjs|js)$/i.test(bin);
    const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
    const actualBin = isJsScript
      ? process.execPath
      : isCmd
        ? process.env.ComSpec || 'cmd.exe'
        : bin;
    const actualArgs = isJsScript
      ? [bin, ...args]
      : isCmd
        ? ['/d', '/c', bin, ...args]
        : args;
    const child = execFile(
      actualBin,
      actualArgs,
      {
        ...options,
        windowsHide: true,
        timeout: options.timeout,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(new Error(`${err.message}${stderr ? `: ${String(stderr).trim().slice(0, 240)}` : ''}`),
            { code: err.code, killed: err.killed }));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
    if (child.pid) onStarted?.();
  });
}

function claudeRunEnv(env, stage, ticket) {
  const child = {
    ...env,
    COMPACT_SWITCH_CLAUDE_STAGE: stage,
    COMPACT_SWITCH_CLAUDE_RECOVERY_TICKET: ticket,
    COMPACT_SWITCH_DISABLE_CLI_DAEMON: '1',
  };
  delete child.CLAUDECODE;
  delete child.CLAUDE_CODE_SESSION_ID;
  return child;
}

async function runClaudeCompact({ id, ticket, ready, cwd, env, deadline }) {
  const bin = resolveClaudeExecutable(env);
  const view = () => inspectHostTranscript({
    host: 'claude', conversationId: id, explicitPath: ready.transcriptPath, cwd, env,
  });
  const source = view();
  const binding = state => state.pendingCompact?.ticket === ticket && state.pendingCompact.consumedAt &&
    state.claudeLaunch?.turn?.id === ready.turnId;
  if (source.claudeTurn?.id !== ready.turnId || source.compactBoundary !== ready.compactBoundary ||
      !updateClaudeSessionState(id, env, state => binding(state) ? true : undefined)) {
    return { ok: false, reason: 'source_changed' };
  }
  // A resumed copy cannot reach a live owner's in-memory conversation; it would only fork the transcript.
  if (findLiveClaudeSessionHolder({ id, env })) return { ok: false, reason: 'live_session' };

  async function invoke(sessionArgs, prompt, stage) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error('Claude CLI deadline exceeded before launch');
    return runExecFile(bin, [...sessionArgs, '--output-format', 'json',
      ...(stage === 'compact' ? [] : ['--disable-slash-commands']), '-p', prompt],
    { cwd, env: claudeRunEnv(env, stage, ticket), timeout });
  }

  try {
    await invoke(['--resume', id], ready.slashCommand, 'compact');
  } catch (err) {
    if (err.killed) return { ok: false, reason: 'cli_timeout' };
    if (typeof err.code === 'string') throw new Error('Claude compact could not be launched', { cause: err });
    // Some versions return a nonzero status for a rejected /compact. Check the session log.
  }
  const after = view();
  const native = after.compactBoundary && after.compactBoundary !== source.compactBoundary &&
    after.lastCompactStepIndex > source.lastCompactStepIndex && after.compactTrigger === 'manual';
  if (after.claudeTurn?.id !== ready.turnId) return { ok: false, reason: 'source_changed' };
  if (findLiveClaudeSessionHolder({ id, env })) return { ok: false, reason: 'live_session' };

  const stage = native ? 'resume' : 'clean';
  const targetId = native ? id : randomUUID();
  const delivery = { ticket, stage, cwd, boundary: native ? after.compactBoundary : undefined };
  const resident = updateClaudeSessionState(id, env, state => {
    if (!binding(state)) return;
    if (native) state.claudeDelivery = { ...delivery, snapshot: ready.snapshot };
    return ready.snapshot;
  });
  if (!resident) return { ok: false, reason: 'source_changed' };
  if (!native) {
    updateClaudeSessionState(targetId, env, state => {
      Object.assign(state, resident, { claudeDelivery: delivery });
      return true;
    });
  }

  const sessionArgs = native ? ['--resume', id] : ['--session-id', targetId];
  let result;
  try {
    const { stdout } = await invoke(sessionArgs, cleanContinuePrompt(ready.continuePrompt), stage);
    result = JSON.parse(stdout);
  } catch (err) {
    const reason = err.killed || Date.now() >= deadline ? 'cli_timeout' : 'continuation_failed';
    return { ok: false, reason, targetId, stage };
  }
  const injected = updateClaudeSessionState(targetId, env, state =>
    Boolean(state.claudeDelivery?.ticket === ticket && state.claudeDelivery.delivered));
  if (result?.type !== 'result' || result.is_error || result.session_id !== targetId || !injected) {
    return { ok: false, reason: 'continuation_unverified', targetId, stage };
  }
  return { ok: true, host: 'claude', bin, targetId, stage, slashCommand: ready.slashCommand };
}

export async function runCliAutoCompact({
  host = 'antigravity',
  id,
  ticket,
  cwd = process.cwd(),
  transcriptPath,
  env = process.env,
  timeoutMs = CLI_DEADLINE_MS,
} = {}) {
  if (isManagedSingleTurnCli(env)) return { ok: false, reason: 'managed_cli' };
  if (!id || !ticket) {
    return { ok: false, reason: 'missing_id_or_ticket' };
  }

  const rawPollMs = env.COMPACT_SWITCH_CLI_POLL_MS;
  const pollMs = Number(rawPollMs) > 0 ? Math.min(Number(rawPollMs), CLI_DEADLINE_MS) : 650;
  const rawMaxPolls = env.COMPACT_SWITCH_CLI_MAX_POLLS;
  const maxPolls =
    rawMaxPolls !== undefined && String(rawMaxPolls).trim() !== '' ? Number(rawMaxPolls) :
      host === 'claude' ? Infinity : 60;
  const deadline = Date.now() + Math.min(timeoutMs, CLI_DEADLINE_MS);

  let ready;

  for (let attempt = 1; attempt <= maxPolls && Date.now() < deadline; attempt += 1) {
    await sleep(Math.min(deadline - Date.now(), attempt === 1 ? Math.min(350, pollMs) : pollMs));
    if (Date.now() >= deadline) break;
    const res = consumePendingCompactTicket({
      host,
      conversationId: id,
      ticket,
      action: 'poll_and_consume',
      transcriptPath,
      cwd,
      env,
    });

    if (res.status === 'already_consumed') {
      return { ok: false, reason: 'already_consumed' };
    }
    if (res.status === 'ready') {
      ready = res;
      break;
    }
  }

  if (!ready?.slashCommand) {
    consumePendingCompactTicket({
      host,
      conversationId: id,
      ticket,
      action: 'report',
      reportStatus: 'cli_poll_timeout',
      detail: `No completed turn within the idle wait (${CLI_DEADLINE_MS / 1000}s cap)`,
      force: true,
      cwd,
      env,
    });
    return { ok: false, reason: 'poll_timeout' };
  }

  const { slashCommand, idleTrigger = 'ready' } = ready;
  const reportDispatch = () => {
    const executor = host === 'codex' ? 'codex' : 'agy';
    try {
      consumePendingCompactTicket({ host, conversationId: id, ticket, action: 'report', cwd, env,
        reportStatus: `cli_${executor}_dispatching` });
    } catch {
      // The final process result can still record a receipt if the state briefly was unavailable.
    }
  };
  try {
    if (host === 'claude') {
      const result = await runClaudeCompact({ id, ticket, ready, cwd, env, deadline });
      consumePendingCompactTicket({
        host, conversationId: id, ticket, action: 'report', cwd, env,
        reportStatus: result.ok ? `cli_claude_${result.stage}_continued` :
          result.reason === 'cli_timeout' ? 'cli_claude_timeout' : 'cli_claude_error',
        detail: [result.reason, result.targetId].filter(Boolean).join(' ') || idleTrigger,
      });
      return result;
    }
    if (host === 'codex') {
      const codexBin = resolveCodexExecutable(env);
      await runExecFile(
        codexBin,
        ['queue', '--thread', id, '--message', slashCommand, '--resume'],
        { cwd, env, timeout: Math.max(1, Math.min(180000, deadline - Date.now())) },
        reportDispatch
      );
      consumePendingCompactTicket({
        host,
        conversationId: id,
        ticket,
        action: 'report',
        reportStatus: 'cli_codex_queued',
        detail: `${codexBin} (${idleTrigger})`,
        cwd,
        env,
      });
      return { ok: true, host: 'codex', bin: codexBin, slashCommand };
    }

    const agyBin = resolveAgyExecutable(env);
    await runExecFile(
      agyBin,
      ['--conversation', id, '-p', slashCommand],
      { cwd, env, timeout: Math.max(1, Math.min(180000, deadline - Date.now())) },
      reportDispatch
    );
    consumePendingCompactTicket({
      host,
      conversationId: id,
      ticket,
      action: 'report',
      reportStatus: 'cli_agy_sent',
      detail: `${agyBin} (${idleTrigger})`,
      cwd,
      env,
    });
    return { ok: true, host: 'antigravity', bin: agyBin, slashCommand };
  } catch (err) {
    consumePendingCompactTicket({
      host,
      conversationId: id,
      ticket,
      action: 'report',
      reportStatus: `cli_${host === 'antigravity' ? 'agy' : host}_${err?.killed ? 'timeout' : 'error'}`,
      detail: err?.message || 'exec failed',
      cwd,
      env,
    });
    return { ok: false, reason: 'exec_error', error: err?.message };
  }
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
  const opts = parseCliArgs(process.argv.slice(2));
  await runCliAutoCompact({ ...opts, env: process.env }).catch(() => {});
}
