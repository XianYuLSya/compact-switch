#!/usr/bin/env node
// Persistent JSON-RPC transport. Reload the tool implementation when its installed files change.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const coreUrl = new URL('./core.mjs', import.meta.url);
const runtimeUrl = new URL('./mcp-runtime.mjs', import.meta.url);
const cardPath = process.env.COMPACT_SWITCH_CARD_HTML?.trim()
  ? path.resolve(process.env.COMPACT_SWITCH_CARD_HTML.trim())
  : fileURLToPath(new URL('../ui/compact-card.html', import.meta.url));

let runtime;
let currentCodeSignature;
let attemptedCodeSignature;
let cardSignature;
let revision = 0;
let initialized = false;
let clientSupportsMcpUi = false;
const subscribedUris = new Set();

function sendJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function signature(file) {
  const stats = fs.statSync(file, { throwIfNoEntry: false });
  return stats ? `${stats.mtimeMs}-${stats.size}` : 'missing';
}

async function refreshRuntime() {
  const codeSignature = `${signature(coreUrl)}:${signature(runtimeUrl)}`;
  const nextCardSignature = signature(cardPath);
  let changed = Boolean(runtime) && nextCardSignature !== cardSignature;

  if (codeSignature !== attemptedCodeSignature) {
    attemptedCodeSignature = codeSignature;
    const stamp = ++revision;
    try {
      const [core, modules] = await Promise.all([
        import(`${coreUrl.href}?v=${stamp}`),
        import(`${runtimeUrl.href}?v=${stamp}`),
      ]);
      const next = modules.createMcpRuntime(core);
      changed ||= Boolean(runtime) && codeSignature !== currentCodeSignature;
      runtime = next;
      currentCodeSignature = codeSignature;
    } catch (err) {
      if (!runtime) {
        attemptedCodeSignature = undefined;
        throw err;
      }
      process.stderr.write(`compact-switch reload error: ${err.message}\n`);
    }
  }

  cardSignature = nextCardSignature;
  if (initialized && changed) {
    for (const uri of subscribedUris) {
      if (uri.split('?')[0] === runtime.cardUri) {
        sendJsonRpc({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } });
      }
    }
    sendJsonRpc({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
    sendJsonRpc({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }
}

async function dispatchMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  await refreshRuntime();
  if (msg.method === 'notifications/initialized') {
    initialized = true;
    return;
  }
  if (msg.id === undefined) return;

  const reply = (result) => sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      clientSupportsMcpUi = Boolean(msg.params?.capabilities?.extensions?.['io.modelcontextprotocol/ui']);
      reply({
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: {
          tools: { listChanged: true },
          resources: { subscribe: true, listChanged: true },
        },
        serverInfo: { name: 'compact-switch', version: runtime.version },
      });
      break;
    case 'ping':
      reply({});
      break;
    case 'resources/subscribe':
      if (typeof msg.params?.uri === 'string') subscribedUris.add(msg.params.uri);
      reply({});
      break;
    case 'resources/unsubscribe':
      subscribedUris.delete(msg.params?.uri);
      reply({});
      break;
    case 'resources/list':
      reply(runtime.listResources());
      break;
    case 'resources/read':
      reply(runtime.readResource(msg.params?.uri, cardPath));
      break;
    case 'tools/list':
      reply({ tools: runtime.tools });
      break;
    case 'tools/call':
      try {
        reply(await runtime.handleToolCall(msg.params?.name, msg.params?.arguments ?? {}, msg, { clientSupportsMcpUi }));
      } catch (err) {
        reply({ isError: true, content: [{ type: 'text', text: `compact-switch error: ${err.message}` }] });
      }
      break;
    default:
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
  }
}

let rawBuffer = Buffer.alloc(0);
let dispatchChain = Promise.resolve();

function enqueueDispatch(msgObj) {
  dispatchChain = dispatchChain.then(() => dispatchMessage(msgObj)).catch((err) => {
    if (msgObj?.id !== undefined) {
      sendJsonRpc({ jsonrpc: '2.0', id: msgObj.id, error: { code: err.code || -32603, message: err.message } });
    }
  });
}

process.stdin.on('data', (chunk) => {
  const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  rawBuffer = rawBuffer.length === 0 ? bufChunk : Buffer.concat([rawBuffer, bufChunk]);

  while (rawBuffer.length > 0) {
    // Strip leading CR/LF whitespace between frames
    let start = 0;
    while (start < rawBuffer.length && (rawBuffer[start] === 0x0d || rawBuffer[start] === 0x0a)) {
      start += 1;
    }
    if (start > 0) {
      rawBuffer = rawBuffer.subarray(start);
    }
    if (rawBuffer.length === 0) break;

    // Detect LSP header block (e.g. `Content-Type: ...` or `Content-Length: ...` in any order)
    const headPreview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('latin1');
    if (/^[A-Za-z][A-Za-z0-9-]*\s*:/.test(headPreview)) {
      let sepIdx = rawBuffer.indexOf('\r\n\r\n');
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = rawBuffer.indexOf('\n\n');
        sepLen = 2;
      }
      if (sepIdx === -1) break;

      const headerBlock = rawBuffer.subarray(0, sepIdx).toString('latin1');
      const m = headerBlock.match(/^Content-Length:\s*(\d+)/im);
      if (!m) {
        rawBuffer = rawBuffer.subarray(sepIdx + sepLen);
        continue;
      }
      const contentLen = Number.parseInt(m[1], 10);
      const bodyStart = sepIdx + sepLen;
      if (rawBuffer.length < bodyStart + contentLen) break;

      const jsonStr = rawBuffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
      rawBuffer = rawBuffer.subarray(bodyStart + contentLen);
      try {
        enqueueDispatch(JSON.parse(jsonStr));
      } catch {
        // ignore malformed frame body
      }
      continue;
    }

    // Otherwise parse newline-delimited JSON
    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx === -1) break;
    const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      enqueueDispatch(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }
});


let refreshQueued = false;
setInterval(() => {
  if (!initialized || refreshQueued) return;
  refreshQueued = true;
  dispatchChain = dispatchChain.then(refreshRuntime).catch((err) => {
    process.stderr.write(`compact-switch reload error: ${err.message}\n`);
  }).finally(() => { refreshQueued = false; });
}, 500).unref();
