import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { installAntigravityCompactSwitch } from '../install.mjs';
import { editCompactSwitchSidecar, enableAppCompactSidecar } from '../install-sidecar-config.mjs';

const name = 'compact-switch/app-auto-compact';
function fixture(t, text) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-config-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const file = path.join(homeDir, '.gemini', 'config', 'config.json');
  if (text !== undefined) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  return { homeDir, file };
}

test('creates a missing config and is idempotent', t => {
  const { homeDir, file } = fixture(t);
  assert.equal(enableAppCompactSidecar({ homeDir }).changed, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sidecars[name].enabled, true);
  const before = fs.statSync(file);
  assert.equal(enableAppCompactSidecar({ homeDir }).changed, false);
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
});

test('full installation writes the Antigravity and Codex skills without overwriting a shared skill', t => {
  const { homeDir } = fixture(t);
  const skillFile = path.join('skills', 'compact-switch', 'SKILL.md');
  const sharedSkill = path.join(homeDir, '.agents', skillFile);
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  fs.mkdirSync(path.dirname(sharedSkill), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'));
  fs.writeFileSync(sharedSkill, 'the existing shared skill\n');

  const result = installAntigravityCompactSwitch({ homeDir, localAppData });
  assert.equal(result.codexMounted, true);
  assert.match(fs.readFileSync(result.codexConfigPath, 'utf8'), /\[mcp_servers\.compact-switch\]/);
  assert.deepEqual(fs.readFileSync(result.codexSkillPath), fs.readFileSync(path.join(result.targetRoot, skillFile)));
  assert.equal(fs.readFileSync(sharedSkill, 'utf8'), 'the existing shared skill\n');
});

test('preserves BOM, CRLF, nested data and unrelated bytes; backups are exact', t => {
  const source = '\ufeff{\r\n  "other": {"enabled": false, "text": "中文😀"},\r\n  "sidecars": {\r\n    "other/x": { "enabled": false },\r\n    "compact-switch/app-auto-compact": { "enabled" : false, "nested": {"enabled": false} }\r\n  }\r\n}\r\n';
  const { homeDir, file } = fixture(t, source);
  const result = enableAppCompactSidecar({ homeDir });
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), source);
  assert.equal(fs.readFileSync(file, 'utf8'), source.replace('"enabled" : false', '"enabled" : true'));
  assert.equal(enableAppCompactSidecar({ homeDir }).changed, false);
  assert.equal(fs.readdirSync(path.dirname(result.backupPath)).length, 1);
});

test('adds missing structures and preserves existing entry members', t => {
  for (const source of ['{}', '{"sidecars":{}}', '{"sidecars":{"compact-switch/app-auto-compact":{"x":{"a":1}}}}']) {
    const { homeDir, file } = fixture(t, source);
    enableAppCompactSidecar({ homeDir });
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(value.sidecars[name].enabled, true);
    if (source.includes('"x"')) assert.deepEqual(value.sidecars[name].x, { a: 1 });
  }
});

test('namespace helper adds and removes one entry without touching others', () => {
  const source = '{\r\n "sidecars": {"other/a": {"x":1}, "compact-switch/a": {"v":"多字节"}, "compact-switch/b": {"v":2}}\r\n}';
  const removed = editCompactSwitchSidecar(source, 'compact-switch/a', undefined);
  assert.deepEqual(JSON.parse(removed).sidecars, { 'other/a': { x: 1 }, 'compact-switch/b': { v: 2 } });
  const added = editCompactSwitchSidecar(removed, 'compact-switch/c', { enabled: true });
  assert.equal(JSON.parse(added).sidecars['compact-switch/c'].enabled, true);
  assert.throws(() => editCompactSwitchSidecar(source, 'other/a', undefined));
});

test('rejects invalid and ambiguous config without changing it', t => {
  for (const source of ['{', '{"sidecars":null}', '{"sidecars":{},"sidecars":{}}', '{"sidecars":{"compact-switch/app-auto-compact":false}}']) {
    const { homeDir, file } = fixture(t, source);
    assert.throws(() => enableAppCompactSidecar({ homeDir }));
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
});

test('merges an update made immediately before atomic replacement and retains it', t => {
  const { homeDir, file } = fixture(t, '{"other":1}');
  const result = enableAppCompactSidecar({ homeDir, beforeCommit: () => fs.writeFileSync(file, '{"other":2}') });
  assert.equal(fs.readFileSync(result.backupPaths[0], 'utf8'), '{"other":2}');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(value.other, 2);
  assert.equal(value.sidecars[name].enabled, true);
});

test('exclusive first publication does not overwrite a file created at the commit point', t => {
  const { homeDir, file } = fixture(t);
  const rival = '{"other":"new"}';
  const result = enableAppCompactSidecar({ homeDir, beforeCommit: () => fs.writeFileSync(file, rival) });
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), rival);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(value.other, 'new');
  assert.equal(value.sidecars[name].enabled, true);
});

test('rejects an invalid config introduced before commit and leaves its bytes active', t => {
  const { homeDir, file } = fixture(t, '{}');
  const concurrent = Buffer.from('\ufeff{\r\n "sidecars": null,\r\n "other": {"text":"updated"}\r\n}\r\n');
  assert.throws(() => enableAppCompactSidecar({
    homeDir, beforeCommit: () => fs.writeFileSync(file, concurrent),
  }), /sidecars must be an object/);
  assert.deepEqual(fs.readFileSync(file), concurrent);
});

function interposeWindowsSwaps(t, file, ...revisions) {
  const spawnSync = childProcess.spawnSync;
  const spawn = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (options?.env?.CS_REPLACE_TARGET === file && revisions.length) {
      fs.writeFileSync(file, revisions.shift());
    }
    return spawnSync(command, args, { ...options, windowsHide: true });
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
}

function readBackups(file) {
  const backups = path.join(path.dirname(file), '.compact-switch-backups');
  return fs.readdirSync(backups).map(name => fs.readFileSync(path.join(backups, name)));
}

test('merges a Windows revision displaced after the preflight read', { skip: process.platform !== 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{"other":1}');
  const concurrent = Buffer.from('\ufeff{\r\n "other":2,\r\n "sidecars":{"other/x":{"enabled":false}}\r\n}\r\n');
  interposeWindowsSwaps(t, file, concurrent);
  const result = enableAppCompactSidecar({ homeDir });
  assert.deepEqual(fs.readFileSync(result.backupPaths[0]), concurrent);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(concurrent.toString().replace(
    '{"other/x":{"enabled":false}}', '{"other/x":{"enabled":false}, "compact-switch/app-auto-compact": {"enabled":true}}',
  )));
});

test('restores an invalid revision displaced by a Windows swap byte for byte', { skip: process.platform !== 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{"old":1}');
  const concurrent = Buffer.from('\ufeff{\r\n "sidecars": null,\r\n "other": {"text":"updated"}\r\n}\r\n');
  interposeWindowsSwaps(t, file, concurrent);
  assert.throws(() => enableAppCompactSidecar({ homeDir }), /sidecars must be an object/);
  assert.deepEqual(fs.readFileSync(file), concurrent);
  assert.ok(readBackups(file).some(bytes => bytes.equals(concurrent)));
});

test('preserves the newest writer when it races the Windows restoration', { skip: process.platform !== 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{"old":1}');
  const concurrent = Buffer.from('{"sidecars":null,"other":"before publication"}\r\n');
  const latest = Buffer.from('\ufeff{\r\n "other": "during restoration"\r\n}\r\n');
  interposeWindowsSwaps(t, file, concurrent, latest);
  assert.throws(() => enableAppCompactSidecar({ homeDir }), /sidecars must be an object/);
  assert.deepEqual(fs.readFileSync(file), latest);
  const backups = readBackups(file);
  assert.ok(backups.some(bytes => bytes.equals(concurrent)));
  assert.ok(backups.some(bytes => bytes.equals(latest)));
});
