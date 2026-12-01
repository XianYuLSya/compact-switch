import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

test('preserves BOM, CRLF, nested data and unrelated bytes; backups are exact', { skip: process.platform !== 'win32' }, t => {
  const source = '\ufeff{\r\n  "other": {"enabled": false, "text": "中文😀"},\r\n  "sidecars": {\r\n    "other/x": { "enabled": false },\r\n    "compact-switch/app-auto-compact": { "enabled" : false, "nested": {"enabled": false} }\r\n  }\r\n}\r\n';
  const { homeDir, file } = fixture(t, source);
  const result = enableAppCompactSidecar({ homeDir });
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), source);
  assert.equal(fs.readFileSync(file, 'utf8'), source.replace('"enabled" : false', '"enabled" : true'));
  assert.equal(enableAppCompactSidecar({ homeDir }).changed, false);
  assert.equal(fs.readdirSync(path.dirname(result.backupPath)).length, 1);
});

test('adds missing structures and preserves existing entry members', { skip: process.platform !== 'win32' }, t => {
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

test('merges an update made immediately before atomic replacement and retains it', { skip: process.platform !== 'win32' }, t => {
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
  if (process.platform !== 'win32') {
    assert.throws(() => enableAppCompactSidecar({ homeDir, beforeCommit: () => fs.writeFileSync(file, rival) }), /unsupported/);
    assert.equal(fs.readFileSync(file, 'utf8'), rival);
    return;
  }
  const result = enableAppCompactSidecar({ homeDir, beforeCommit: () => fs.writeFileSync(file, rival) });
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), rival);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(value.other, 'new');
  assert.equal(value.sidecars[name].enabled, true);
});

test('an invalid displaced revision remains recoverable', { skip: process.platform !== 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{}');
  assert.throws(() => enableAppCompactSidecar({ homeDir, beforeCommit: () => fs.writeFileSync(file, '{') }));
  const backups = path.join(path.dirname(file), '.compact-switch-backups');
  assert.equal(fs.readFileSync(path.join(backups, fs.readdirSync(backups)[0]), 'utf8'), '{');
});

test('other platforms refuse to replace existing configuration', { skip: process.platform === 'win32' }, t => {
  const { homeDir, file } = fixture(t, '{"a":1}');
  assert.throws(() => enableAppCompactSidecar({ homeDir }), /unsupported/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
});
