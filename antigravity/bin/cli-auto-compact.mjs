#!/usr/bin/env node
// Detached CLI auto-compact daemon for headless / terminal sessions without MCP App iframe UI:
// - Antigravity CLI (`agy`): waits until current turn's final PLANNER_RESPONSE is DONE, atomically consumes
//   the single-use ticket, and invokes `agy.exe --conversation <convId> -p "/compact ..."`.
// - Codex CLI (`codex`): waits until current turn's `task_complete` event lands in rollout `.jsonl`, atomically
//   consumes the single-use ticket, and invokes `codex.exe queue --thread <threadId> --message "/compact ..." --resume`.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import {
  consumePendingCompactTicket,
  isManagedSingleTurnCli,
  resolveAgyExecutable,
  resolveCodexExecutable,
} from '../src/core.mjs';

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

function runExecFile(bin, args, options) {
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
    execFile(
      actualBin,
      actualArgs,
      {
        ...options,
        windowsHide: true,
        timeout: 180000,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}${stderr ? `: ${String(stderr).trim().slice(0, 240)}` : ''}`));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

export async function runCliAutoCompact({
  host = 'antigravity',
  id,
  ticket,
  cwd = process.cwd(),
  transcriptPath,
  env = process.env,
} = {}) {
  if (isManagedSingleTurnCli(env)) return { ok: false, reason: 'managed_cli' };
  if (!id || !ticket) {
    return { ok: false, reason: 'missing_id_or_ticket' };
  }

  const rawPollMs = env.COMPACT_SWITCH_CLI_POLL_MS;
  const pollMs =
    rawPollMs !== undefined && String(rawPollMs).trim() !== '' ? Number(rawPollMs) : 650;
  const rawMaxPolls = env.COMPACT_SWITCH_CLI_MAX_POLLS;
  const maxPolls =
    rawMaxPolls !== undefined && String(rawMaxPolls).trim() !== '' ? Number(rawMaxPolls) : 60;

  let slashCommand = '';
  let idleTrigger = '';

  for (let attempt = 1; attempt <= maxPolls; attempt += 1) {
    await sleep(attempt === 1 ? Math.min(350, pollMs) : pollMs);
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
      slashCommand = res.slashCommand;
      idleTrigger = res.idleTrigger || 'ready';
      break;
    }
  }

  if (!slashCommand) {
    consumePendingCompactTicket({
      host,
      conversationId: id,
      ticket,
      action: 'report',
      reportStatus: 'cli_poll_timeout',
      detail: `Exceeded ${maxPolls} idle polls`,
      force: true,
      cwd,
      env,
    });
    return { ok: false, reason: 'poll_timeout' };
  }

  try {
    if (host === 'codex') {
      const codexBin = resolveCodexExecutable(env);
      await runExecFile(
        codexBin,
        ['queue', '--thread', id, '--message', slashCommand, '--resume'],
        { cwd, env }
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
      { cwd, env }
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
      reportStatus: host === 'codex' ? 'cli_codex_error' : 'cli_agy_error',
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
