import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const methods = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const controls = new Set(['if', 'for', 'while', 'with', 'switch', 'catch']);
const prefixWords = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'new', 'in', 'instanceof', 'of', 'else', 'do']);
const punctuators = /^(?:>>>=|===|!==|>>>|\*\*=|<<=|>>=|&&=|\|\|=|\?\?=|\.\.\.|=>|\+\+|--|\?\.|\*\*|<<|>>|&&|\|\||\?\?|[=<>!+\-*/%&|^]=|.)/su;
const assignment = /^(?:=|[+\-*/%&|^]=|<<=|>>=|>>>=|\*\*=|&&=|\|\|=|\?\?=|\+\+|--)$/;
const word = /^(?:[$_\p{ID_Start}]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))(?:[$\u200c\u200d\p{ID_Continue}]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))*/u;
const number = /^(?:0[xbo][\da-f_]+n?|\d[\d_]*(?:\.[\d_]*)?(?:e[+-]?[\d_]+)?n?|\.\d[\d_]*(?:e[+-]?[\d_]+)?)/i;
const brackets = { '(': ')', '[': ']', '{': '}' };

function unquote(text) {
  return text.slice(1, -1).replace(/\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|(\r\n|[\s\S]))/gi,
    (_escape, point, unit, byte, character) => {
      const hex = point ?? unit ?? byte;
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      if (/[\r\n\u2028\u2029]/.test(character)) return '';
      return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' })[character] ?? character;
    });
}

function tokenize(source) {
  let offset = 0;
  const lineBreak = /[\r\n\u2028\u2029]/;
  const fail = (message, start = offset) => { throw new SyntaxError(message + ' at offset ' + start); };

  function quoted(quote) {
    const start = offset++;
    while (offset < source.length) {
      const char = source[offset++];
      if (char === quote) return unquote(source.slice(start, offset));
      if (lineBreak.test(char)) break;
      if (char === '\\') offset += source.startsWith('\r\n', offset) ? 2 : 1;
    }
    fail('Unclosed string', start);
  }

  function regexp() {
    const start = offset++;
    let inClass = false;
    while (offset < source.length) {
      const char = source[offset++];
      if (lineBreak.test(char)) break;
      if (char === '\\') offset++;
      else if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) {
        while (offset < source.length && /[$_\p{ID_Continue}]/u.test(source[offset])) offset++;
        return;
      }
    }
    fail('Unclosed regular expression', start);
  }

  function template() {
    const start = offset++;
    const substitutions = [];
    while (offset < source.length) {
      const char = source[offset++];
      if (char === '`') return substitutions;
      if (char === '\\') offset++;
      else if (char === '$' && source[offset] === '{') {
        offset++;
        substitutions.push(group('}', true));
      }
    }
    fail('Unclosed template', start);
  }

  function group(close, expression = false) {
    const tokens = [];
    let regexAllowed = true;
    while (offset < source.length) {
      const start = offset;
      const char = source[offset];
      if (char === close) {
        offset++;
        return tokens;
      }
      if (/\s/u.test(char)) offset++;
      else if (source.startsWith('//', offset) || (offset === 0 && source.startsWith('#!'))) {
        while (offset < source.length && !lineBreak.test(source[offset])) offset++;
      } else if (source.startsWith('/*', offset)) {
        const end = source.indexOf('*/', offset + 2);
        if (end < 0) fail('Unclosed comment');
        offset = end + 2;
      } else {
        const previous = tokens.at(-1);
        const precededByMember = previous?.value === '.' || previous?.value === '?.';
        let token;
        if (char === '"' || char === "'") {
          token = { kind: 'string', value: quoted(char) };
          regexAllowed = false;
        } else if (char === '`') {
          token = { kind: 'template', substitutions: template() };
          regexAllowed = false;
        } else if (char === '/' && regexAllowed) {
          regexp();
          token = { kind: 'regexp' };
          regexAllowed = false;
        } else if (Object.hasOwn(brackets, char)) {
          const control = char === '(' && controls.has(previous?.value) &&
            !['.', '?.'].includes(tokens.at(-2)?.value);
          const block = char === '{' && ((!previous && !expression) || previous?.control ||
            [';', 'else', 'do', 'try', 'finally'].includes(previous?.value) || previous?.block ||
            previous?.value === '(' || previous?.value === '=>');
          const functionBody = block && previous?.value === '(' && !previous.control;
          const functionName = tokens.at(-2)?.kind === 'word' ? tokens.at(-2)?.value : undefined;
          let beforeFunction = functionName === 'function' || !functionName ? -3 : -4;
          if (tokens.at(beforeFunction)?.value === 'async') beforeFunction--;
          const leading = tokens.at(beforeFunction);
          const functionExpression = functionBody && (['=', '(', ',', ':', 'return'].includes(leading?.value) ||
            (expression && !leading));
          offset++;
          const items = group(brackets[char], char !== '{' || !block);
          token = { kind: 'group', value: char, items, control, block };
          regexAllowed = control || (block && previous?.value !== '=>' && !functionExpression);
        } else if (')]}'.includes(char)) {
          fail('Unexpected closing bracket');
        } else {
          const remaining = source.slice(offset);
          const identifier = word.exec(remaining)?.[0];
          const numeric = identifier ? undefined : number.exec(remaining)?.[0];
          const raw = identifier ?? numeric ?? punctuators.exec(remaining)[0];
          const value = identifier?.includes('\\') ? unquote('"' + identifier + '"') : raw;
          offset += raw.length;
          token = { kind: identifier ? 'word' : numeric ? 'number' : 'punctuation', value };
          regexAllowed = identifier ? !precededByMember && prefixWords.has(value) :
            !numeric && !['.', '?.', '++', '--'].includes(value);
        }
        tokens.push({ ...token, start, end: offset });
      }
    }
    if (close) fail('Missing ' + close);
    return tokens;
  }

  return group();
}

function* javascriptFiles(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
      yield* javascriptFiles(file);
    } else if (entry.isFile() && /\.(?:[cm]?js)$/.test(entry.name)) {
      yield file;
    }
  }
}

const marks = (token, value) => token?.value === value && (token.kind === 'punctuation' || token.kind === 'group');
const nameOf = token => ['word', 'string'].includes(token?.kind) ? token.value : undefined;

function split(tokens, separator = ',') {
  const items = [[]];
  for (const token of tokens) {
    if (marks(token, separator)) items.push([]);
    else items.at(-1).push(token);
  }
  return items;
}

function moduleOf(token) {
  if (token?.kind !== 'string') return;
  const module = token.value.replace(/^node:/, '');
  if (module === 'child_process' || module === 'util') return { module };
}

function member(origin, name) {
  if (origin && !origin.name && name) return name === 'default' ? origin : { ...origin, name };
}

function collectScopes(tokens, source) {
  const lists = [];
  const bindings = (scope, pattern, value) => {
    if (pattern?.kind === 'word') scope.names.set(pattern.value, value);
    if (marks(pattern, '{')) {
      for (const [key, colon, local] of split(pattern.items)) {
        const name = marks(key, '[') && key.items.length === 1 && key.items[0].kind === 'string'
          ? key.items[0].value : nameOf(key);
        bindings(scope, marks(colon, ':') ? local : key, { ...value, property: name });
      }
    }
    if (marks(pattern, '[')) {
      for (const [local] of split(pattern.items)) bindings(scope, local, {});
    }
  };

  function visit(items, scope, parameters = []) {
    lists.push({ items, scope });
    for (const param of parameters) bindings(scope, param, {});
    for (let i = 0; i < items.length; i++) {
      const token = items[i];
      const next = items[i + 1];
      if (token.kind === 'word' && token.value === 'import' && !marks(next, '(') &&
          !marks(next, '.') && next?.kind !== 'string') {
        let from = i + 1;
        while (items[from] && (items[from].kind === 'word' || [',', '*', '{'].some(mark => marks(items[from], mark)))) {
          if (items[from].value === 'from' && items[from + 1]?.kind === 'string') break;
          from++;
        }
        const origin = moduleOf(items[from + 1]);
        for (const [kind, as, local] of split(items.slice(i + 1, from))) {
          if (marks(kind, '{')) {
            for (const [imported, alias, specifier] of split(kind.items)) {
              bindings(scope, alias?.value === 'as' ? specifier : imported, { origin: member(origin, nameOf(imported)) });
            }
          } else {
            bindings(scope, as?.value === 'as' ? local : kind, { origin });
          }
        }
      }
      if (token.kind === 'word' && ['const', 'let', 'var'].includes(token.value)) {
        for (let start = i + 1; items[start];) {
          const pattern = items[start];
          if (pattern.kind !== 'word' && !marks(pattern, '{') && !marks(pattern, '[')) break;
          const initialized = marks(items[start + 1], '=');
          let end = start + (initialized ? 2 : 1);
          if (initialized) {
            while (items[end] && !marks(items[end], ',') && !marks(items[end], ';')) {
              const before = items[end - 1];
              const after = items[end];
              if (end > start + 2 && after.kind === 'word' &&
                  (before.kind !== 'punctuation' || before.value === '++' || before.value === '--') &&
                  /[\r\n]/.test(source.slice(before.end, after.start))) break;
              end++;
            }
          }
          bindings(scope, pattern, { scope, expression: initialized ? items.slice(start + 2, end) : [],
            constant: token.value === 'const' });
          if (!marks(items[end], ',')) break;
          start = end + 1;
        }
      }
      if (token.kind === 'word' && token.value === 'function' && next?.kind === 'word' &&
          marks(items[i + 2], '(') && marks(items[i + 3], '{')) {
        bindings(scope, next, { scope, factory: items[i + 3], constant: true });
      }
      if (token.kind === 'group') {
        const block = marks(token, '{');
        const before = items[i - 1];
        const params = marks(before, '=>') ? items[i - 2] : before;
        const functionBody = block && (marks(before, '=>') || (marks(params, '(') && !params.control) ||
          (params?.control && items[i - 2]?.value === 'catch'));
        const parameters = !functionBody ? [] : marks(params, '(') ? split(params.items).map(part => part[0]) : [params];
        visit(token.items, block ? { names: new Map(), parent: scope } : scope, parameters);
      }
      for (const interpolation of token.substitutions ?? []) visit(interpolation, scope);
    }
  }
  visit(tokens, { names: new Map() });
  return lists;
}

function lookup(scope, name) {
  for (let at = scope; at; at = at.parent) {
    if (at.names.has(name)) return at.names.get(name);
  }
}

function propertyAt(items, at) {
  if ((marks(items[at], '.') || marks(items[at], '?.')) && items[at + 1]?.kind === 'word') {
    return { name: items[at + 1].value, end: at + 2 };
  }
  const index = marks(items[at], '?.') ? at + 1 : at;
  const key = items[index];
  if (marks(key, '[')) return { name: key.items.length === 1 && key.items[0].kind === 'string' ?
    key.items[0].value : undefined, end: index + 1 };
}

function scan(source) {
  const lists = collectScopes(tokenize(source), source);
  const calls = new Map();
  const mutations = new Map();

  function originOf(items, scope, start = 0, seen = new Set(), record = false) {
    let at = start;
    if (items[at]?.value === 'await' && items[at]?.kind === 'word') at++;
    const base = items[at++];
    let origin;
    if (marks(base, '(')) {
      origin = originOf(base.items, scope, 0, seen).origin;
    } else if (base?.kind === 'word') {
      const binding = lookup(scope, base.value);
      if (binding && !seen.has(binding)) {
        const initial = binding.origin ?? (binding.expression &&
          originOf(binding.expression, binding.scope, 0, new Set([...seen, binding])).origin);
        origin = binding.property ? member(initial, binding.property) : initial;
      } else if (!binding && ['require', 'import', 'process'].includes(base.value)) {
        origin = { loader: base.value };
      }
    }
    while (origin) {
      const property = propertyAt(items, at);
      if (property) {
        origin = origin.loader === 'process' && property.name === 'getBuiltinModule'
          ? { loader: 'getBuiltinModule' } : member(origin, property.name);
        at = property.end;
        continue;
      }
      const call = items[at + (marks(items[at], '?.') ? 1 : 0)];
      if (!marks(call, '(')) break;
      at = items.indexOf(call, at) + 1;
      const [argument] = split(call.items);
      if (origin.loader && origin.loader !== 'process') {
        origin = argument.length === 1 ? moduleOf(argument[0]) : undefined;
      } else if (origin.module === 'util' && origin.name === 'promisify') {
        origin = originOf(argument, scope, 0, seen).origin;
      } else {
        if (record && origin.module === 'child_process' && methods.has(origin.name)) {
          calls.set(call, { start: items[start].start, scope, method: origin.name });
        }
        break;
      }
    }
    return { origin, end: at };
  }

  function optionBinding(token, scope) {
    let binding = token?.kind === 'word' && lookup(scope, token.value);
    const seen = new Set();
    while (binding?.constant && !binding.property && binding.expression?.length === 1 && binding.expression[0].kind === 'word') {
      if (seen.has(binding)) return;
      seen.add(binding);
      binding = lookup(binding.scope, binding.expression[0].value);
    }
    return binding || undefined;
  }

  for (const { items, scope } of lists) {
    for (let i = 0; i < items.length; i++) {
      if (marks(items[i - 1], '.') || marks(items[i - 1], '?.')) continue;
      originOf(items, scope, i, new Set(), true);
      const binding = optionBinding(items[i], scope);
      if (!binding) continue;
      const property = propertyAt(items, i + 1);
      const op = property && items[property.end];
      const before = items[i - 1]?.value;
      const write = property && (assignment.test(op?.value) || ['delete', '++', '--'].includes(before));
      if (write && (property.name === undefined || property.name === 'windowsHide')) {
        const value = items[property.end + 1];
        const following = items[property.end + 2];
        const staysTrue = property.name === 'windowsHide' && marks(op, '=') &&
          value?.kind === 'word' && value.value === 'true' &&
          (!following || marks(following, ';') || marks(following, ',') ||
            (following.kind === 'word' && /[\r\n]/.test(source.slice(value.end, following.start))));
        if (!staysTrue) {
          const writes = mutations.get(binding) ?? [];
          writes.push(items[i].start);
          mutations.set(binding, writes);
        }
      }
    }
  }

  function options(items, scope, before, seen = new Set()) {
    if (!items?.length) return;
    const [first, second] = items;
    if (items.length === 1 && marks(first, '(')) return options(first.items, scope, before, seen);
    if (items.length === 1 && marks(first, '{')) {
      let hide;
      for (const property of split(first.items)) {
        const [key, colon, value] = property;
        if (!key) continue;
        if (marks(key, '...')) {
          const spread = options(property.slice(1), scope, before, seen);
          if (!spread) hide = false;
          else if (spread.hide !== undefined) hide = spread.hide;
          continue;
        }
        const methodKey = ['get', 'set', 'async'].includes(nameOf(key)) && marks(value, '(') ? colon : key;
        const name = marks(methodKey, '[')
          ? methodKey.items.length === 1 && methodKey.items[0].kind === 'string' ? methodKey.items[0].value : undefined
          : nameOf(methodKey);
        if (name === 'windowsHide' || name === undefined) {
          hide = name === 'windowsHide' && marks(colon, ':') &&
            value?.kind === 'word' && value.value === 'true' && property.length === 3;
        }
      }
      return { hide };
    }
    if (first.kind !== 'word') return;
    const binding = optionBinding(first, scope);
    if (!binding?.constant || binding.property || seen.has(binding)) return;
    const next = new Set([...seen, binding]);
    if (items.length === 1 && binding.expression) {
      const object = options(binding.expression, binding.scope, binding.expression[0]?.start ?? before, next);
      if ((mutations.get(binding) ?? []).some(position => position < before)) return { hide: false };
      return object;
    }
    if (items.length !== 2 || !marks(second, '(')) return;
    const expression = binding.expression ?? [];
    const arrow = expression.findIndex(token => marks(token, '=>'));
    const body = binding.factory ?? expression[arrow + 1];
    if (!body || (!binding.factory && arrow < 0)) return;
    if (!marks(body, '{')) return options(expression.slice(arrow + 1), binding.scope, before, next);
    if (body.items[0]?.value === 'return') {
      const [returned] = split(body.items.slice(1), ';');
      return options(returned, binding.scope, before, next);
    }
  }

  const violations = [];
  for (const [call, { start, scope, method }] of calls) {
    const [, second, third] = split(call.items);
    const optionPosition = second?.[0]?.start ?? call.start;
    const secondOptions = options(second, scope, optionPosition);
    const chosen = method === 'exec' || method === 'execSync' || !third || secondOptions
      ? secondOptions : options(third, scope, third[0]?.start ?? call.start);
    if (chosen?.hide !== true) {
      const lines = source.slice(0, start).split(/\r\n|[\r\n\u2028\u2029]/);
      violations.push({ line: lines.length, column: lines.at(-1).length + 1, method });
    }
  }
  return { checked: calls.size, violations };
}

test('all child_process calls in the repository explicitly hide Windows consoles', t => {
  const violations = [];
  let checked = 0;
  const files = [...javascriptFiles(root)];
  for (const file of files) {
    const relative = path.relative(root, file);
    let result;
    try {
      result = scan(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(relative + ': ' + error.message, { cause: error });
    }
    checked += result.checked;
    for (const { line, column, method } of result.violations) {
      violations.push(relative + ':' + line + ':' + column + ' ' + method + ' requires windowsHide: true');
    }
  }
  t.diagnostic('Checked ' + checked + ' child_process calls across ' + files.length + ' JavaScript files');
  assert.ok(checked > 0, 'The scan must find child_process calls');
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('built-in loaders resolve namespace calls, aliases, destructuring and promisify', () => {
  for (const [setup, call, method] of [
    ["import {spawn as run} from 'child_process';", 'run', 'spawn'],
    ['import * as cp from "node:child_process";', 'cp["spawnSync"]', 'spawnSync'],
    ["import cp from 'node:child_process';", 'cp?.execFile?.', 'execFile'],
    ["const {execFileSync: run} = require('child_process');", 'run', 'execFileSync'],
    ["const cp = require('node:child_process');", 'cp.exec', 'exec'],
    ["const {execSync: run} = process.getBuiltinModule('node:child_process');", 'run', 'execSync'],
    ["const cp = process['getBuiltinModule']('child_process'); const {spawn: run} = cp;", 'run', 'spawn'],
    ["const cp = await import('node:child_process');", 'cp.default.spawn', 'spawn'],
    ["import {promisify as p} from 'node:util'; import {execFile} from 'node:child_process';", 'p(execFile)', 'execFile'],
    [String.raw`const cp = require("child_\u0070rocess");`, 'cp.spawn', 'spawn'],
    [String.raw`import { sp\u0061wn } from "child_process";`, 'spawn', 'spawn'],
  ]) {
    assert.equal(scan(setup + call + '(command);').violations[0]?.method, method, call);
    assert.equal(scan(setup + call + '(command, {windowsHide: true});').violations.length, 0, call);
  }
});

test('the lexer ignores literal text and balances nested template substitutions', () => {
  const source = [
    "import { spawn } from 'child_process';",
    "// spawn('comment'); }",
    "/* ] spawn('comment') ; */",
    String.raw`const single = 'escaped \' spawn("string") }';`,
    String.raw`const double = "escaped \" spawn('string') ]";`,
    String.raw`if (ready) /[\/}]{2}spawn\('regex'\)/.test(value);`,
    "if (ready) {} /spawn/.test(value);",
    "const division = left / right / spawn('division', {windowsHide: true});",
    "const render = `spawn('text') \\\${ignored} ${ {x: `escaped \\` ${spawn('nested')}`} }`;",
    "const after = spawn('after', [], {windowsHide: true});",
  ].join('\n');
  assert.equal(scan(source).checked, 3);
  assert.deepEqual(scan(source).violations.map(({ line, method }) => [line, method]), [[9, 'spawn']]);
});

test('reassignment and object spread require an effective windowsHide of true', () => {
  const setup = "const { spawn } = require('node:child_process'); const opts = {windowsHide: true}; ";
  for (const code of [
    "opts.windowsHide = false; spawn('x', [], opts);",
    "const alias = opts; alias['windowsHide'] = false; spawn('x', [], opts);",
    "delete opts.windowsHide; spawn('x', [], opts);",
    "spawn('x', [], {...opts, windowsHide: false});",
    "spawn('x', [], {...opts, ...{['windowsHide']: false}});",
    "spawn('x', [], {...opts, get windowsHide() { return false; }});",
    "spawn('x', [], {windowsHide: true, ...unknown});",
  ]) {
    assert.equal(scan(setup + code).violations.length, 1, code);
  }
  for (const code of [
    "spawn('x', [], opts); opts.windowsHide = false;",
    "opts.windowsHide = true; spawn('x', opts);",
    "spawn('x', [], {...opts, ...{cwd: '.'}});",
    "const copy = {...opts}; opts.windowsHide = false; spawn('x', [], copy);",
    "opts.windowsHide = false; spawn('x', [], {...opts, windowsHide: true});",
    "const options = () => ({windowsHide: true}); spawn('x', options());",
    "function options() { return {windowsHide: true}; } spawn('x', options());",
  ]) {
    assert.deepEqual(scan(setup + code).violations, [], code);
  }
});

test('a local non-builtin binding and lookalike member calls are ignored', () => {
  const code = [
    "import {exec} from 'node:child_process';",
    "{ const exec = value => value; exec('local'); }",
    "function unrelated(exec) { exec('parameter'); }",
    "/x/.exec('text'); object.exec('method');",
    "exec('builtin');",
  ].join('\n');
  assert.deepEqual(scan(code), { checked: 1, violations: [{ line: 5, column: 1, method: 'exec' }] });
});
