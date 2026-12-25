import { chromium } from 'playwright-core';
import fs from 'fs';
const exe = fs.readdirSync(process.env.HOME + '/.cache/ms-playwright')
  .find(d => d.startsWith('chromium_headless'));
const path = `${process.env.HOME}/.cache/ms-playwright/${exe}/chrome-headless-shell-linux64/chrome-headless-shell`;
const base = process.env.HOME + '/workspace/drebolapp/android/';
const url = 'file://' + base + 'app/src/main/assets/www/index.html';

const servers = [
  { tag: '🇪🇺⚡️ Автовыбор', type: 'авто', host: null, port: null },
  { tag: '🇫🇮 Финляндия-1', type: 'vless', host: 'fi.drbl.tech', port: 24568 },
  { tag: '🇫🇮 Финляндия-2', type: 'cdn', host: 'app.drbl.tech', port: 443 },
  { tag: '🇫🇮 Финляндия-3', type: 'hysteria2', host: 'fi.drbl.tech', port: 443 },
  { tag: '🇩🇪 Германия-1', type: 'vless', host: 'denode1.drbl.tech', port: 34568 },
  { tag: '🇩🇪 Германия-2', type: 'cdn', host: 'static.drbl.tech', port: 443 },
  { tag: '🇩🇪 Германия-3', type: 'hysteria2', host: 'denode1.drbl.tech', port: 443 },
  { tag: '🇫🇷 Франция-1', type: 'vless', host: 'fr.drbl.tech', port: 64568 },
  { tag: '🇫🇷 Франция-2', type: 'cdn', host: 'stream.drbl.tech', port: 443 },
  { tag: '🇫🇷 Франция-3', type: 'hysteria2', host: 'fr.drbl.tech', port: 443 },
];
const account = {
  user: { first_name: 'максим', username: 'pratokwau' },
  subscription: {
    end_date: '2027-10-02T00:00:00Z', days_left: 280, is_trial: false,
    device_limit: 6, traffic_limit_gb: null, traffic_used_gb: 0, status: 'active',
  },
};

function bridgeScript(mode) {
  return `
  window.AndroidBridge = { call(method, arg, id) {
    const servers = ${JSON.stringify(servers)};
    const account = ${JSON.stringify(account)};
    let result = { ok: true };
    if (method === 'authState') result = ${mode === 'main'
      ? '{ account, servers, connectedTag: null, connectedAt: null, hasSession: true }'
      : '{ account: null, servers: [], connectedTag: null, connectedAt: null, hasSession: false }'};
    if (method === 'getSettings') result = { ruDirect: true, autoUpdateCheck: true, version: '0.2.0', arch: 'android' };
    if (method === 'savedUrl') result = '';
    setTimeout(() => window.__cb(id, JSON.stringify({ ok: true, result })), 30);
  }};
  `;
}

const b = await chromium.launch({ executablePath: path });
fs.mkdirSync(base + 'qa-0.2.0', { recursive: true });
for (const mode of ['welcome', 'main']) {
  const p = await b.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  p.on('pageerror', e => errors.push(String(e)));
  await p.addInitScript(bridgeScript(mode));
  await p.goto(url, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1600);
  await p.screenshot({ path: `${base}qa-0.2.0/shot-${mode}.png` });
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  console.log(mode, 'overflow', overflow, 'errors', errors);
  if (mode === 'main') {
    await p.click('#settings-btn');
    await p.waitForTimeout(900);
    await p.screenshot({ path: `${base}qa-0.2.0/shot-settings.png` });
  }
  await p.close();
}
await b.close();
