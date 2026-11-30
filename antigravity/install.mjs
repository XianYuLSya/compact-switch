#!/usr/bin/env node
// Installer for Antigravity compact-switch plugin -> ~/.gemini/config/plugins/compact-switch/
// Generates mcp_config.json with resolved Node executable & script path so GUI sessions always find Node.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = path.dirname(fileURLToPath(import.meta.url));

export function installAntigravityCompactSwitch({
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
  nodeExec = process.execPath,
} = {}) {
  const targetRoot = path.join(homeDir, '.gemini', 'config', 'plugins', 'compact-switch');
  const copyRelFiles = [
    'plugin.json',
    'assets/logo.svg',
    'src/core.mjs',
    'src/mcp-server.mjs',
    'hooks/hook-runner.mjs',
    'bin/compact-cli.mjs',
    'skills/compact-switch/SKILL.md',
  ];

  fs.mkdirSync(targetRoot, { recursive: true });
  for (const rel of copyRelFiles) {
    const from = path.join(SRC_ROOT, ...rel.split('/'));
    const to = path.join(targetRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }

  // Write hooks.json using explicit nodeExec so Windows cmd /c works regardless of GUI PATH
  const hookCmd = `"${nodeExec}" hooks/hook-runner.mjs`;
  const hooksJson = {
    'compact-switch-guard': {
      SessionStart: [{ type: 'command', command: hookCmd, timeout: 5 }],
      PreInvocation: [{ type: 'command', command: hookCmd, timeout: 5 }],
    },
  };
  fs.writeFileSync(path.join(targetRoot, 'hooks.json'), JSON.stringify(hooksJson, null, 2) + '\n', 'utf8');

  // Write mcp_config.json with absolute paths
  const mcpServerPath = path.join(targetRoot, 'src', 'mcp-server.mjs');
  const mcpConfig = {
    mcpServers: {
      'compact-switch': {
        command: nodeExec,
        args: [mcpServerPath],
      },
    },
  };
  fs.writeFileSync(path.join(targetRoot, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');

  return { ok: true, targetRoot, nodeExec };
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
  const res = installAntigravityCompactSwitch();
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}
