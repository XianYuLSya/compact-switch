import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import babelTraverse from '@babel/traverse';

const traverse = babelTraverse.default;
const root = fileURLToPath(new URL('../../', import.meta.url));
const methods = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);

function* javascriptFiles(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
      yield* javascriptFiles(file);
    } else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) {
      yield file;
    }
  }
}

function propertyName(key, computed) {
  if (!computed && key.isIdentifier()) return key.node.name;
  if (key.isStringLiteral()) return key.node.value;
}

function bindingFor(identifier) {
  if (identifier.isIdentifier()) return identifier.scope.getBinding(identifier.node.name);
}

function builtinModule(source) {
  if (!source?.isStringLiteral()) return;
  const module = source.node.value.replace(/^node:/, '');
  if (module === 'child_process' || module === 'util') return { module };
}

// Follow module bindings rather than names like exec, which are also used for RegExp calls.
function builtinReference(expr) {
  if (expr.isIdentifier()) {
    const binding = bindingFor(expr);
    if (!binding) return;
    const declaration = binding.path;
    if (declaration.parentPath.isImportDeclaration()) {
      const origin = builtinModule(declaration.parentPath.get('source'));
      if (!origin || !declaration.isImportSpecifier()) return origin;
      return { ...origin, name: propertyName(declaration.get('imported'), false) };
    }
    if (binding.constant && declaration.isVariableDeclarator()) {
      const origin = builtinReference(declaration.get('init'));
      const id = declaration.get('id');
      if (!origin || id.isIdentifier()) return origin;
      if (id.isObjectPattern() && !origin.name) {
        const property = id.get('properties').find(item =>
          item.isObjectProperty() && item.get('value').node === binding.identifier);
        if (property) return { ...origin, name: propertyName(property.get('key'), property.node.computed) };
      }
    }
  } else if (expr.isMemberExpression() || expr.isOptionalMemberExpression()) {
    const origin = builtinReference(expr.get('object'));
    const name = propertyName(expr.get('property'), expr.node.computed);
    if (origin && !origin.name && name) return name === 'default' ? origin : { ...origin, name };
  } else if (expr.isAwaitExpression()) {
    return builtinReference(expr.get('argument'));
  } else if (expr.isImportExpression()) {
    return builtinModule(expr.get('source'));
  } else if (expr.isCallExpression()) {
    const callee = expr.get('callee');
    const [argument] = expr.get('arguments');
    if (callee.isIdentifier({ name: 'require' }) && !bindingFor(callee)) return builtinModule(argument);
    const wrapper = builtinReference(callee);
    if (argument && wrapper?.module === 'util' && wrapper.name === 'promisify') {
      return builtinReference(argument);
    }
  }
}

function returnedOptions(factory) {
  if (!factory?.isFunction()) return;
  const body = factory.get('body');
  if (!body.isBlockStatement()) return body;
  const [statement, ...others] = body.get('body');
  if (others.length === 0 && statement?.isReturnStatement()) return statement.get('argument');
}

function optionValue(expr) {
  const binding = bindingFor(expr);
  if (binding?.kind === 'const' && binding.constant && binding.path.get('id').isIdentifier()) {
    return optionValue(binding.path.get('init'));
  }
  if (expr.isCallExpression()) {
    const factory = bindingFor(expr.get('callee'));
    if (factory?.constant && factory.path.isFunctionDeclaration()) return returnedOptions(factory.path);
    if (factory?.kind === 'const' && factory.constant) return returnedOptions(factory.path.get('init'));
  }
  return expr;
}

function windowsHideOption(expr) {
  const options = expr && optionValue(expr);
  if (!options?.isObjectExpression()) return false;
  let value;
  for (const property of options.get('properties')) {
    if (property.isSpreadElement()) {
      value = windowsHideOption(property.get('argument')) ?? value;
    } else {
      const name = propertyName(property.get('key'), property.node.computed);
      if (name === 'windowsHide' || name === undefined) {
        value = name === 'windowsHide' && property.isObjectProperty() && property.get('value').isBooleanLiteral({ value: true });
      }
    }
  }
  return value;
}

function callOptions(call, method) {
  const [, second, third] = call.get('arguments');
  if (method === 'exec' || method === 'execSync' || !third) return second;
  // spawn and execFile variants accept either (file, options) or (file, args, options).
  return optionValue(second)?.isObjectExpression() ? second : third;
}

test('all child_process calls in the repository explicitly hide Windows consoles', t => {
  const violations = [];
  let checked = 0;
  const files = [...javascriptFiles(root)];
  for (const file of files) {
    const relative = path.relative(root, file);
    const ast = parse(fs.readFileSync(file, 'utf8'), {
      sourceType: 'unambiguous', sourceFilename: relative, createImportExpressions: true,
    });
    traverse(ast, {
      'CallExpression|OptionalCallExpression'(call) {
        const origin = builtinReference(call.get('callee'));
        if (origin?.module !== 'child_process' || !methods.has(origin.name)) return;
        checked++;
        if (windowsHideOption(callOptions(call, origin.name)) !== true) {
          const { line, column } = call.node.loc.start;
          violations.push(`${relative}:${line}:${column + 1} ${origin.name} requires windowsHide: true`);
        }
      },
    });
  }
  t.diagnostic(`Checked ${checked} child_process calls across ${files.length} JavaScript files`);
  assert.ok(checked > 0, 'The scan must find child_process calls');
  assert.deepEqual(violations, [], violations.join('\n'));
});
