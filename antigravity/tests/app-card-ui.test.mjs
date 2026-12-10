import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

const cardHtml = await readFile(new URL('../ui/compact-card.html', import.meta.url), 'utf8');

async function browserPath() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const candidates = process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).flatMap(dir => ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
        .map(file => path.join(dir, file)))
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  for (const file of candidates) {
    if (await access(file).then(() => true, () => false)) return file;
  }
  throw Error('Set CHROME_BIN to a Chromium browser executable to run the card UI test.');
}

async function until(read, accept, description, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (accept(value)) return value;
    await sleep(10);
  } while (Date.now() < deadline);
  assert.fail(description + ' — last observation ' + JSON.stringify(value));
}

// Only the disposable browser profile is opened through DevTools.
async function openBrowser(t) {
  const executable = await browserPath();
  const profile = await mkdtemp(path.join(tmpdir(), 'compact-card-'));
  const child = spawn(executable, ['--headless', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--disable-sync',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
  { windowsHide: true, stdio: 'ignore' });
  const closed = once(child, 'close');
  let socket;
  let command;
  t.after(async () => {
    if (socket?.readyState === WebSocket.OPEN) {
      await command('Browser.close').catch(() => {});
      socket.close();
    }
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill(), 2000);
      try { await closed; } finally { clearTimeout(timer); }
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  const port = await until(
    () => readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').then(s => s.split('\n')[0], () => ''),
    p => /^\d+$/.test(p), 'DevTools startup', 15000);
  const page = await until(async () => {
    const pages = await fetch('http://127.0.0.1:' + port + '/json/list')
      .then(r => r.json()).catch(() => []);
    return pages.find(target => target.type === 'page');
  }, target => Boolean(target?.webSocketDebuggerUrl), 'DevTools page', 15000);
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open');
  let id = 0;
  command = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timeout = setTimeout(() => finish(Error('DevTools timeout: ' + method)), 5000);
    function finish(error, result) {
      clearTimeout(timeout);
      socket.removeEventListener('message', receive);
      socket.removeEventListener('close', onClose);
      if (error) reject(error);
      else resolve(result);
    }
    const onClose = () => finish(Error('Browser closed'));
    function receive(event) {
      const message = JSON.parse(event.data);
      if (message.id !== requestId) return;
      finish(message.error && Error(message.error.message), message.result);
    }
    socket.addEventListener('message', receive);
    socket.addEventListener('close', onClose);
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
  return async expression => {
    const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
    return result.result.value;
  };
}

// Runs in the parent page. The iframe executes the unmodified resource and bundled MCP client.
function mountCard(html, serverTools) {
  const frame = document.createElement('iframe');
  frame.width = '390';
  const calls = [];
  const pending = [];
  let tick;
  let now = Date.now();
  let ready = false;
  const post = payload => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...payload }, '*');
  window.onmessage = ({ data, source }) => {
    if (source !== frame.contentWindow) return;
    if (data.method === 'ui/initialize') {
      post({ id: data.id, result: { protocolVersion: data.params.protocolVersion,
        hostInfo: { name: 'Test host', version: '1' }, hostCapabilities: serverTools ? { serverTools: {} } : {},
        hostContext: { displayMode: 'inline' } } });
    } else if (data.method === 'ui/notifications/initialized') {
      const win = frame.contentWindow;
      const nativeTimeout = win.setTimeout.bind(win);
      win.Date.now = () => now;
      win.setTimeout = (callback, ms, ...args) => {
        if (ms !== 1000) return nativeTimeout(callback, ms, ...args);
        if (tick) throw Error('Overlapping poll timers');
        tick = callback;
      };
      Object.defineProperty(win.navigator, 'clipboard', {
        value: { writeText: async text => { window.fixture.copied = text; } }, configurable: true,
      });
      ready = true;
    } else if (data.method === 'tools/call') {
      calls.push(data.params);
      pending.push(data.id);
    }
  };
  document.body.replaceChildren(frame);
  frame.srcdoc = html;
  window.fixture = {
    get ready() { return ready; },
    get sleeping() { return Boolean(tick); },
    calls,
    result: params => post({ method: 'ui/notifications/tool-result', params }),
    teardown: () => post({ id: 'end', method: 'ui/resource-teardown', params: {} }),
    reply(result, index = 0) {
      const [id] = pending.splice(index, 1);
      if (id === undefined) throw Error('No pending request');
      post({ id, result });
    },
    advance(ms) {
      now += ms;
      const callback = tick;
      tick = undefined;
      callback?.();
    },
    click() { frame.contentDocument.querySelector('button').click(); },
    view() {
      const root = frame.contentDocument.getElementById('card-root');
      return { title: root.querySelector('.cs-title').innerText, reason: root.querySelector('.cs-sub')?.innerText || '',
        buttons: Array.from(root.querySelectorAll('button'), b => b.innerText), tone: root.className };
    },
  };
}

test('embedded compact card in an isolated browser', { timeout: 50000 }, async t => {
  const evaluate = await openBrowser(t);
  const run = (method, ...args) => evaluate('fixture.' + method + '(' + args.map(a => JSON.stringify(a)).join(',') + ')');
  const wait = (expression, predicate = Boolean) => until(() => evaluate(expression), predicate, expression);
  const mount = async (tools = true) => {
    await evaluate('(' + mountCard + ')(' + JSON.stringify(cardHtml) + ',' + tools + ')');
    await wait('fixture.ready');
  };
  const callCount = count => wait('fixture.calls.length', n => n === count);
  const view = async (title, reason) => {
    const state = await wait('fixture.view()', v => v.title === title && (reason === undefined || v.reason === reason));
    return state;
  };
  const result = (details, legacy = false) => run('result', legacy
    ? { structuredContent: details, content: [] }
    : { _meta: { 'compact-switch/card-result': details }, content: [{ type: 'text', text: '停止后自动压缩续跑' }] });
  const queued = (ticket = 'T', conversationId = 'C', legacy = false) =>
    result({ cardAction: 'app_auto_compact', appStatus: 'queued', conversationId, ticket }, legacy);
  const poll = (body, index = 0, textOnly = false) => run('reply', {
    ...(textOnly ? {} : { structuredContent: body }), content: [{ type: 'text', text: JSON.stringify(body) }],
  }, index);
  const nextPoll = async (count, ms = 1000) => {
    await wait('fixture.sleeping');
    await run('advance', ms);
    await callCount(count);
  };
  const stopped = async count => {
    await run('advance', 91 * 60000);
    // The new task also lets any postMessage from the previous browser task arrive.
    await evaluate('new Promise(resolve => setTimeout(resolve, 20))');
    assert.equal(await evaluate('fixture.calls.length'), count);
    assert.equal(await evaluate('fixture.sleeping'), false);
  };
  const waiting = '等待本轮结束并核实 CHECKPOINT 落盘…';
  const checkpoint = '已确认压缩落盘（CHECKPOINT）';
  const unverified = '压缩已落盘，未能核实续跑结果';

  await t.test('idle, resume input and transcript waits survive 45 and 90 minutes', async () => {
    await mount();
    await queued();
    await callCount(1);
    let count = 1;
    for (const [reasonCode, reasonText, elapsed] of [
      ['waiting_for_idle', '会话尚未空闲', 46 * 60000],
      ['waiting_for_resume_input', '正在查证续跑消息', 45 * 60000],
      ['waiting_for_transcript', '正在等待会话记录', 1000],
    ]) {
      await poll({ status: 'waiting', terminal: false, reasonCode, reasonText, reason: '兼容文案' });
      assert.match((await view(waiting, reasonText)).tone, /tone-waiting/);
      await nextPoll(++count, elapsed);
    }
    const reason = '原回合执行达到90分钟，本次排队已结束';
    await poll({ status: 'not_applied', terminal: true, reasonCode: 'original_turn_timeout', reasonText: reason });
    await view('压缩未生效（未落盘 CHECKPOINT）', reason);
    const calls = await evaluate('fixture.calls');
    for (const request of calls) {
      assert.equal(request.name, 'compact_switch_consume_ticket');
      assert.deepEqual(request.arguments, { action: 'poll_app_job', conversationId: 'C', ticket: 'T' });
    }
    await stopped(4);
  });

  await t.test('read errors preserve evidence, polling recovers, duplicate notifications share the ticket', async () => {
    await mount();
    await queued();
    await callCount(1);
    await run('reply', { content: [{ type: 'text', text: 'unreadable' }] });
    await view('未能核实 CHECKPOINT 落盘');
    await nextPoll(2);
    await poll({ status: 'confirmed', terminal: false, outcome: 'checkpoint' });
    await view(checkpoint, '正在核实续跑结果');
    await queued();
    await nextPoll(3);
    await run('reply', { isError: true, content: [] });
    await view(unverified);
    await nextPoll(4);
    await poll({ status: 'waiting', terminal: false });
    await view('压缩已落盘，正在核实续跑结果', '未能核实最新进展');
    await nextPoll(5);
    const reason = '转写证据不足，未能核验本次结果';
    await poll({ status: 'not_applied', terminal: true, reasonCode: 'waiting_for_transcript', reasonText: reason });
    await view('压缩已落盘，续跑未能核实', reason);
    await queued();
    await stopped(5);
  });

  for (const [reasonCode, reason, status, title, flags] of [
    ['resumed_in_place', '已在原会话恢复续跑', 'confirmed', '压缩已落盘，已在原会话续跑', { outcome: 'checkpoint' }],
    ['resumed_naturally', '已由后台消息唤醒并恢复原任务', 'confirmed', '压缩已落盘，已由后台唤醒续跑', { outcome: 'checkpoint' }],
    ['resumed_in_new_conversation', '已确认新会话接续', 'confirmed', '已确认换新会话接力', { outcome: 'handover' }],
    ['user_intervened', '本轮结束前已由你接手', 'not_applied', '已由你接手', {}],
    ['user_intervened', '用户在续跑完成前接手', 'not_applied', '压缩已落盘，已由你接手', { landed: true }],
    ['turn_aborted', '原回合已取消', 'not_applied', '本次自动压缩已停止', {}],
    ['source_archived', '原会话已归档', 'not_applied', '本次自动压缩已停止', {}],
    ['paused', '本次恢复已暂停', 'not_applied', '本次自动压缩已停止', {}],
    ['waiting_for_resume_input', '未能核验历史续跑输入', 'not_applied', '压缩未生效（未落盘 CHECKPOINT）', {}],
    ['waiting_for_transcript', '转写证据不足，未能核验本次结果', 'not_applied', '压缩已落盘，续跑未能核实', { landed: true }],
    ['waiting_for_new_turn', '续跑输入已落盘，未核实模型回复', 'not_applied', '压缩已落盘，续跑未能核实', { landed: true }],
    ['prior_source_delivery', '此前的续跑已到达，本次请求已停止', 'not_applied', '压缩未生效（未落盘 CHECKPOINT）', {}],
    ['unknown_future_code', '新的核实结果 <b>正文</b>', 'not_applied', '压缩已落盘，续跑未能核实', { landed: true }],
  ]) {
    await t.test(reasonCode + ' — ' + title, async () => {
      await mount();
      await queued();
      await callCount(1);
      await poll({ status, terminal: true, reasonCode, reasonText: reason, reason: '兼容文案', ...flags });
      assert.deepEqual((await view(title, reason)).buttons, []);
      await stopped(1);
    });
  }

  await t.test('refused orders show the reason and next action without polling', async () => {
    await mount();
    for (const [reasonCode, reasonText, action] of [
      ['opt_in_required', '宿主未授权执行器', '请在宿主中授权执行器'],
      ['permission_denied', '宿主拒绝授权', '请检查宿主授权'],
      ['keep_missing', '缺少本次压缩所需的保存内容', '请填写本次要保存的内容'],
      ['executor_upgrade_pending', '执行器正在升级，请在宿主重载后重试', ''],
      ['future_reason', '由宿主说明的新原因', ''],
    ]) {
      await result({ cardAction: 'app_auto_compact', appStatus: 'unavailable', reasonCode, reasonText });
      await view('自动压缩暂不可用', [reasonText, action].filter(Boolean).join('。'));
    }
    await stopped(0);
  });

  await t.test('legacy envelopes, text-only poll, absent reasons and the manual copy button', async () => {
    await mount();
    await result({ cardAction: 'app_auto_compact', appStatus: 'unavailable' }, true);
    await view('自动压缩暂不可用', '先别结束本轮，继续干活，稍后再调');
    await result({ cardAction: 'app_auto_compact', appStatus: 'unavailable', reason: 'opt_in_required' }, true);
    await view('自动压缩暂不可用', '宿主未授权执行器。请在宿主中授权执行器');
    await queued('T', 'C', true);
    await callCount(1);
    await poll({ status: 'not_applied', terminal: true, reason: '未能核实原回合最终回复' }, 0, true);
    await view('压缩未生效（未落盘 CHECKPOINT）', '未能核实原回合最终回复');
    await queued('T2');
    await callCount(2);
    await poll({ status: 'confirmed', terminal: true, outcome: 'checkpoint' });
    await view(checkpoint, '');
    await queued('T3');
    await callCount(3);
    await poll({ status: 'not_applied', terminal: true, landed: true });
    await view(unverified);
    await result({ cardAction: 'manual_compact_copy', keepChars: 4 }, true);
    await wait('fixture.view().buttons', buttons => buttons.includes('复制 /compact'));
    await run('click');
    await wait('fixture.view().buttons', buttons => buttons.includes('✓ 已复制 /compact'));
    assert.equal(await evaluate('fixture.copied'), '/compact');
  });

  await t.test('missing capabilities and malformed queued keys cannot poll', async () => {
    await mount(false);
    await queued();
    await view('未能核实 CHECKPOINT 落盘');
    await stopped(0);
    await mount();
    await queued('');
    await view('未能核实 CHECKPOINT 落盘');
    await queued('T', 42);
    await stopped(0);
  });

  await t.test('switching either key discards late replies; disconnect retains only current evidence', async () => {
    await mount();
    await queued();
    await callCount(1);
    await queued('T', 'C2');
    await callCount(2);
    await queued('T2', 'C2');
    await callCount(3);
    await poll({ status: 'confirmed', terminal: false, outcome: 'checkpoint' }, 2);
    await view(checkpoint);
    await poll({ status: 'not_applied', terminal: true, reason: '过时回包' }, 1);
    await poll({ status: 'confirmed', terminal: true, outcome: 'handover' });
    await nextPoll(4);
    assert.equal((await evaluate('fixture.view()')).title, checkpoint);
    await run('teardown');
    await view(unverified);
    await poll({ status: 'confirmed', terminal: true, outcome: 'handover' });
    await stopped(4);
    await view(unverified);
  });
});
