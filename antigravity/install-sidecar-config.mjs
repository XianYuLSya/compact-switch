import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const APP = 'compact-switch/app-auto-compact';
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

function enable(text) {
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

/** Call during installation. beforeCommit is an optional synchronous conflict-test hook. */
export function enableAppCompactSidecar({ homeDir = os.homedir(), beforeCommit } = {}) {
  const dir = path.join(homeDir, '.gemini', 'config');
  const target = path.join(dir, 'config.json');
  let original;
  try { original = fs.readFileSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; original = null; }
  const source = original === null ? '{}' : new TextDecoder('utf-8', { fatal: true }).decode(original);
  // TextDecoder normally consumes BOM; keep it as part of the source.
  const text = original?.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\ufeff' + source : source;
  const updated = enable(text);
  if (updated === text && original !== null) return { changed: false };
  parseDocument(updated);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let backupPath = null;
  if (original !== null) {
    const backupDir = path.join(dir, '.compact-switch-backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    backupPath = path.join(backupDir, `config-${randomUUID()}.json`);
    fs.writeFileSync(backupPath, original, { flag: 'wx', mode: 0o600 });
    if (!fs.readFileSync(backupPath).equals(original)) throw new Error('Backup verification failed');
  }
  const tmp = path.join(dir, `.compact-switch-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, updated, { flag: 'wx', mode: 0o600 });
    if (original !== null) fs.chmodSync(tmp, fs.statSync(target).mode & 0o777);
    beforeCommit?.();
    let current;
    try { current = fs.readFileSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; current = null; }
    if (original === null ? current !== null : current === null || !current.equals(original)) throw new Error('Config changed concurrently');
    fs.renameSync(tmp, target);
    if (!fs.readFileSync(target).equals(Buffer.from(updated))) throw new Error('Config readback mismatch');
    parseDocument(fs.readFileSync(target, 'utf8'));
  } finally { try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  return { changed: true, backupPath };
}
