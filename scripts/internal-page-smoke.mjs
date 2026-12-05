import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const browser = process.env.BROWSER_PATH || process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const root = fileURLToPath(new URL('../', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'website-restrict-internal-'));
const child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--enable-unsafe-extension-debugging', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const connections = [];
async function connect(url) {
  const socket = new WebSocket(url), pending = new Map();
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  connections.push(socket);
  let sequence = 0;
  socket.onmessage = event => {
    const response = JSON.parse(event.data), entry = pending.get(response.id);
    if (!entry) return;
    clearTimeout(entry.timeout); pending.delete(response.id);
    if (response.error) entry.reject(new Error(response.error.message)); else entry.resolve(response.result);
  };
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timeout }); socket.send(JSON.stringify({ id, method, params }));
  });
}
let browserCall;
try {
  let port;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; break; } catch { await delay(150); }
  }
  assert.ok(port, 'Browser debugging endpoint started');
  const endpoint = `http://127.0.0.1:${port}`;
  const version = await (await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(10000) })).json();
  browserCall = await connect(version.webSocketDebuggerUrl);
  const { id } = await browserCall('Extensions.loadUnpacked', { path: root });
  let worker;
  for (let attempt = 0; attempt < 50; attempt++) {
    const targets = await (await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(10000) })).json();
    worker = targets.find(target => target.type === 'service_worker' && target.url === `chrome-extension://${id}/background.js`);
    if (worker) break;
    await delay(100);
  }
  assert.ok(worker, 'Project service worker found');
  const call = await connect(worker.webSocketDebuggerUrl);
  async function evaluate(expression) {
    const response = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  }
  await evaluate('chrome.storage.local.set({enabled:true,rules:[{id:"internal-test",domain:"vivaldi://extensions",type:"always",enabled:true}]})');
  for (const url of ['vivaldi://extensions/', 'chrome://extensions/']) {
    const tabId = await evaluate(`chrome.tabs.create({url:${JSON.stringify(url)},active:true}).then(tab=>tab.id)`);
    let actual;
    for (let attempt = 0; attempt < 50; attempt++) {
      actual = await evaluate(`chrome.tabs.get(${tabId}).then(tab=>tab.url)`);
      if (actual?.includes('/blocked.html?site=')) break;
      await delay(100);
    }
    assert.match(actual || '', /\/blocked.html\?site=/, `Internal navigation redirected: ${url}`);
    console.log(`Redirected ${url}`);
  }
  assert.equal(await evaluate('chrome.declarativeNetRequest.getDynamicRules().then(rules=>rules.length)'), 0, 'No internal URLs in network rules');
  await evaluate('chrome.storage.local.set({enabled:false})');
  const tabId = await evaluate('chrome.tabs.create({url:"chrome://extensions/",active:true}).then(tab=>tab.id)');
  await delay(500);
  assert.doesNotMatch(await evaluate(`chrome.tabs.get(${tabId}).then(tab=>tab.url)`), /blocked.html/);
  console.log(`Internal-page smoke passed: redirect, browser aliases and global pause. ${version.Browser}`);
} finally {
  if (browserCall) await browserCall('Browser.close').catch(() => {});
  connections.forEach(socket => socket.close());
  child.kill();
}
