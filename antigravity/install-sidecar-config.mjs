import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const APP = 'compact-switch/app-auto-compact';
const MAX_REPLACEMENT_ATTEMPTS = 8;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON.parse validates the document; this small scanner retains source offsets.
function parseDocument(text) {
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  JSON.parse(text.slice(start));
  let i = start;
  const ws = () => { while (/[\x20\t\r\n]/.test(text[i] || '\0')) i++; };
  function string() {
    const begin = i++;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i++] === '"') return JSON.parse(text.slice(begin, i));
    }
    throw new Error('Invalid JSON string');
  }
  function value() {
    ws(); const begin = i;
    if (text[i] === '{') {
      i++; ws(); const members = []; const keys = new Set();
      while (text[i] !== '}') {
        const keyStart = i; const key = string();
        if (keys.has(key)) throw new Error('Duplicate JSON key');
        keys.add(key); ws(); i++; const node = value(); ws();
        const end = i; let comma = null;
        if (text[i] === ',') { comma = i++; ws(); }
        members.push({ key, keyStart, node, end, comma });
      }
      i++; return { begin, end: i, members };
    }
    if (text[i] === '[') {
      i++; ws(); while (text[i] !== ']') { value(); ws(); if (text[i] === ',') { i++; ws(); } } i++;
    } else if (text[i] === '"') string();
    else { while (i < text.length && !/[\s,}\]]/.test(text[i])) i++; }
    return { begin, end: i };
  }
  return value();
}

const member = (node, key) => node.members?.find(item => item.key === key);
const replace = (text, from, to, replacement) => text.slice(0, from) + replacement + text.slice(to);
function insert(text, node, key, json) {
  const last = node.members.at(-1);
  const prefix = last ? ',' : '';
  const multiline = text.slice(node.begin, node.end).includes('\n');
  if (!multiline) return replace(text, node.end - 1, node.end - 1, `${prefix}${last ? ' ' : ''}${JSON.stringify(key)}: ${json}`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const closing = text.lastIndexOf('\n', node.end - 1) + 1;
  const closeIndent = /^[ \t]*/.exec(text.slice(closing))[0];
  const indent = last ? /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', last.keyStart) + 1))[0] : closeIndent + '  ';
  const at = last ? last.end : node.begin + 1;
  return replace(text, at, at, `${prefix}${eol}${indent}${JSON.stringify(key)}: ${json}`);
}

/** Edit only a compact-switch sidecar entry, preserving all unrelated source text. */
export function editCompactSwitchSidecar(text, name, entry) {
  if (typeof text !== 'string' || typeof name !== 'string' || !/^compact-switch\/[A-Za-z0-9._-]+$/.test(name)) throw new Error('Invalid sidecar name or document');
  if (entry !== undefined && !object(entry)) throw new Error('Sidecar entry must be an object');
  const root = parseDocument(text);
  if (!root.members) throw new Error('Config root must be an object');
  const sidecars = member(root, 'sidecars');
  if (!sidecars) return entry === undefined ? text : insert(text, root, 'sidecars', JSON.stringify({ [name]: entry }));
  if (!sidecars.node.members) throw new Error('sidecars must be an object');
  const found = member(sidecars.node, name);
  if (!found) return entry === undefined ? text : insert(text, sidecars.node, name, JSON.stringify(entry));
  if (entry !== undefined) return replace(text, found.node.begin, found.node.end, JSON.stringify(entry));
  const members = sidecars.node.members; const index = members.indexOf(found);
  if (found.comma !== null) return replace(text, found.keyStart, found.comma + 1, '');
  if (index) return replace(text, members[index - 1].comma, found.end, '');
  return replace(text, found.keyStart, found.end, '');
}

export function enabledSidecarConfig(text) {
  const root = parseDocument(text);
  if (!root.members) throw new Error('Config root must be an object');
  const sidecars = member(root, 'sidecars');
  if (!sidecars) return editCompactSwitchSidecar(text, APP, { enabled: true });
  if (!sidecars.node.members) throw new Error('sidecars must be an object');
  const entry = member(sidecars.node, APP);
  if (!entry) return editCompactSwitchSidecar(text, APP, { enabled: true });
  if (!entry.node.members) throw new Error('App sidecar entry must be an object');
  const enabled = member(entry.node, 'enabled');
  if (!enabled) return insert(text, entry.node, 'enabled', 'true');
  if (text.slice(enabled.node.begin, enabled.node.end) === 'true') return text;
  return replace(text, enabled.node.begin, enabled.node.end, 'true');
}

function readOptional(file) {
  try { return fs.readFileSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function decode(bytes) {
  if (bytes === null) return '{}';
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\ufeff' + text : text;
}
function same(a, b) { return a === null ? b === null : b !== null && a.equals(b); }
function removeTemporary(file) {
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// ReplaceFile preserves the destination's security attributes and captures the
// actual displaced file in the same operation. No config bytes enter argv/output.
function replaceWindows(tmp, target, backup) {
  const script = '$ErrorActionPreference="Stop"; [System.IO.File]::Replace($env:CS_REPLACE_SOURCE,$env:CS_REPLACE_TARGET,$env:CS_REPLACE_BACKUP,$false)';
  const systemRoot = process.env.SystemRoot;
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: {
      SystemRoot: systemRoot,
      CS_REPLACE_SOURCE: tmp,
      CS_REPLACE_TARGET: target,
      CS_REPLACE_BACKUP: backup,
    },
    stdio: 'ignore', timeout: 15000, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error('Atomic config replacement failed; retained backups may be inspected');
}

function restoreWindows(target, backupDir, { published, displaced }) {
  for (let attempt = 0; attempt < MAX_REPLACEMENT_ATTEMPTS; attempt++) {
    const tmp = path.join(path.dirname(target), `.compact-switch-${randomUUID()}.tmp`);
    const backup = path.join(backupDir, `config-${randomUUID()}.json`);
    try {
      fs.writeFileSync(tmp, displaced, { flag: 'wx', mode: 0o600 });
      if (!same(readOptional(target), published)) return;
      replaceWindows(tmp, target, backup);
      const previous = fs.readFileSync(backup);
      if (same(previous, published)) return;
      // A writer arrived between the read and ReplaceFile. Its exact bytes
      // now take precedence, and the next swap still checks what we published.
      published = displaced;
      displaced = previous;
    } finally { removeTemporary(tmp); }
  }
  throw new Error('Config changed repeatedly during restoration; displaced versions retained in backup directory');
}

/** Call during installation. beforeCommit is an optional synchronous conflict-test hook. */
export function enableAppCompactSidecar({ homeDir = os.homedir(), beforeCommit, plannedBytes } = {}) {
  const dir = path.join(homeDir, '.gemini', 'config');
  const target = path.join(dir, 'config.json');
  const backupDir = path.join(dir, '.compact-switch-backups');
  let expected = readOptional(target);
  const checkPlan = bytes => {
    if (plannedBytes !== undefined && !same(bytes, plannedBytes)) throw new Error('Sidecar config changed after backup');
  };
  checkPlan(expected);
  let source = expected;
  let changed = false;
  const backupPaths = [];
  let hook = beforeCommit;
  let recovery;
  try {
    for (let attempt = 0; attempt < MAX_REPLACEMENT_ATTEMPTS; attempt++) {
      const text = decode(source);
      const updated = enabledSidecarConfig(text);
      if (updated === text && source !== null && same(source, expected)) return { changed, backupPath: backupPaths[0] ?? null, backupPaths };
      const output = Buffer.from(updated);
      parseDocument(updated);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = path.join(dir, `.compact-switch-${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(tmp, output, { flag: 'wx', mode: 0o600 });
        hook?.(); hook = null;
        if (expected === null) {
          try { fs.linkSync(tmp, target); } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            expected = readOptional(target); checkPlan(expected); source = expected;
            continue;
          }
        } else {
          fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
          const backup = path.join(backupDir, `config-${randomUUID()}.json`);
          if (process.platform === 'win32') {
            const current = readOptional(target);
            if (!same(current, expected)) {
              if (recovery) throw new Error('Config changed during reconciliation; displaced versions retained in backup directory');
              checkPlan(current);
              source = current; expected = current;
              continue;
            }
            replaceWindows(tmp, target, backup);
            backupPaths.push(backup);
            const displaced = fs.readFileSync(backup);
            changed = true;
            if (!same(displaced, expected)) {
              // Keep the replaced bytes available for restoration if rebasing fails.
              recovery = { published: output, displaced };
              checkPlan(displaced);
              if (!same(readOptional(target), output)) throw new Error('Config changed during reconciliation; displaced versions retained in backup directory');
              source = displaced; expected = output;
              continue;
            }
            recovery = undefined;
          } else {
            // POSIX rename is atomic, but does not offer compare-and-swap. Retain
            // a private copy, detect changes immediately before rename, and rebase.
            fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
            fs.chmodSync(backup, 0o600);
            backupPaths.push(backup);
            const current = readOptional(target);
            if (!same(current, expected) || !same(fs.readFileSync(backup), expected)) {
              checkPlan(current);
              source = current; expected = current;
              continue;
            }
            fs.chmodSync(tmp, fs.statSync(target).mode & 0o777);
            fs.renameSync(tmp, target);
          }
        }
        changed = true;
        if (!same(readOptional(target), output)) throw new Error('Config changed after publication; displaced versions retained in backup directory');
        return { changed, backupPath: backupPaths[0] ?? null, backupPaths };
      } finally { removeTemporary(tmp); }
    }
    throw new Error('Config changed repeatedly; displaced versions retained in backup directory');
  } catch (error) {
    if (recovery) {
      try {
        restoreWindows(target, backupDir, recovery);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], 'Config reconciliation and restoration failed; displaced versions retained in backup directory');
      }
    }
    throw error;
  }
}
