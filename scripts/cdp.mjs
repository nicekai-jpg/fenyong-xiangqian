// 极简 CDP 驱动（Node 内置 WebSocket，零依赖）：启动无头 Chrome、拿页面句柄、
// eval / 截屏 / 发按键 / 收 console 报错。供 scripts/verify.mjs 使用。
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { writeFileSync } from 'node:fs';

const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let nextPort = 9400 + Math.floor(Math.random() * 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = request(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(2000, () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

export async function openPage(url, { width = 1600, height = 900, timeout = 20000 } = {}) {
  const port = nextPort++;
  const profile = `/tmp/cdp-profile-${port}-${Date.now()}`;
  const proc = spawn(CHROME, [
    '--headless=new', '--hide-scrollbars', '--mute-audio', '--enable-gpu', '--use-angle=metal',
    '--no-first-run', '--no-default-browser-check', '--enable-unsafe-swiftshader',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
    `--remote-debugging-port=${port}`, url,
  ], { stdio: 'ignore' });

  let target = null;
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const list = await httpJson(`http://127.0.0.1:${port}/json/list`);
      const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pages.length) { target = pages[0]; break; }
    } catch { /* 还没起来 */ }
    await sleep(120);
  }
  if (!target) { proc.kill(); throw new Error('Chrome 页面目标启动超时'); }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let id = 0;
  const pending = new Map();
  const errors = [];
  const consoleErrors = [];
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      errors.push(d.exception?.description || d.text || 'unknown exception');
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

  // 等游戏真正启动（main.js 模块执行完 + 世界已建）
  let ready = false;
  const t1 = Date.now();
  while (Date.now() - t1 < timeout) {
    try {
      const r = await send('Runtime.evaluate', { expression: '!!(window.__dsh && window.__dsh.game)', returnByValue: true });
      if (r.result?.value) { ready = true; break; }
    } catch { /* ignore */ }
    await sleep(120);
  }
  if (!ready) {
    try { await send('Page.captureScreenshot', { format: 'png' }); } catch {}
    ws.close(); proc.kill();
    throw new Error('游戏未启动（window.__dsh 不存在）');
  }

  const api = {
    port,
    errors,
    consoleErrors,
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    },
    async json(expression) { return JSON.parse(await api.eval(`JSON.stringify(${expression})`)); },
    async screenshot(path) {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path, Buffer.from(r.data, 'base64'));
      return path;
    },
    async wait(ms) { await sleep(ms); },
    /** 按住某个键 ms 毫秒（例如 Space 喷射 / ArrowRight 前进） */
    async holdKey(key, ms) {
      const code = { Space: 'Space', ArrowRight: 'ArrowRight', ArrowLeft: 'ArrowLeft', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', KeyP: 'KeyP', Enter: 'Enter', KeyM: 'KeyM' }[key] || key;
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: key === 'Space' ? 32 : 0 });
      await sleep(ms);
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: key === 'Space' ? 32 : 0 });
    },
    async pressKey(key) { await api.holdKey(key, 30); },
    /** 底层 CDP 直发（例如 Input.dispatchMouseEvent：真鼠标拖拽，测擦除类动作题） */
    async send(method, params = {}) { return send(method, params); },
    async close() {
      try { ws.close(); } catch {}
      await sleep(60);
      try { proc.kill('SIGKILL'); } catch {}
    },
  };
  return api;
}
