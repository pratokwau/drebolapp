import { chromium } from '../../drebol-site/node_modules/playwright-core/index.mjs';
import fs from 'fs';

const exeDir = fs.readdirSync(process.env.HOME + '/.cache/ms-playwright').find(d => d.startsWith('chromium_headless'));
const exe = `${process.env.HOME}/.cache/ms-playwright/${exeDir}/chrome-headless-shell-linux64/chrome-headless-shell`;
const OUT = process.env.HOME + '/workspace/drebolapp/qa-0.3.2';
const URL = 'file://' + process.env.HOME + '/workspace/drebolapp/renderer/index.html';

const TAGS = ['⚡️ Автовыбор','🇫🇮 Финляндия - 1','🇫🇮 Финляндия - 2','🇫🇮 Финляндия - 3',
  '🇩🇪 Германия - 1','🇩🇪 Германия - 2','🇩🇪 Германия - 3',
  '🇫🇷 Франция - 1','🇫🇷 Франция - 2','🇫🇷 Франция - 3'];
const PINGS = { '⚡️ Автовыбор': 38, '🇫🇮 Финляндия - 1': 41, '🇫🇮 Финляндия - 2': 57,
  '🇫🇮 Финляндия - 3': 44, '🇩🇪 Германия - 1': 72, '🇩🇪 Германия - 2': 89,
  '🇩🇪 Германия - 3': 76, '🇫🇷 Франция - 1': 96, '🇫🇷 Франция - 2': 112, '🇫🇷 Франция - 3': 101 };

function mockInit(cfg) {
  const servers = cfg.tags.map(tag => ({ tag, type: tag.endsWith('- 3') ? 'hysteria2' : 'vless' }));
  const connectedAt = cfg.connectedTag ? Date.now() - 3723000 : null;
  const account = cfg.account ? {
    user: { first_name: 'maxim' },
    subscription: { end_date: '2027-10-02', days_left: 280, device_limit: 6, status: 'active' },
  } : null;
  window.__trafficCb = null;
  window.drebol = {
    authState: async () => ({ account, servers: account ? servers : [],
      connectedTag: cfg.connectedTag, connectedAt }),
    authStart: async () => {}, authCancel: async () => {}, logout: async () => {},
    loadSubscription: async () => ({ servers }),
    refreshSubscription: async () => ({ account, servers, connectedTag: cfg.connectedTag, connectedAt }),
    pingServers: async () => cfg.pings,
    connect: async (tag) => ({ connectedTag: tag, connectedAt: connectedAt || Date.now() }),
    disconnect: async () => {},
    state: async () => ({ connectedTag: cfg.connectedTag, connectedAt }),
    savedUrl: async () => null,
    getSettings: async () => ({ ruDirect: true, autoLaunch: false, autoUpdateCheck: true, version: '0.3.2', arch: 'arm64' }),
    setSetting: async (k, v) => ({ ruDirect: true, autoLaunch: false, autoUpdateCheck: true,
      version: '0.3.2', arch: 'arm64', [k]: v, connectedTag: cfg.connectedTag, connectedAt }),
    checkUpdate: async () => ({ current: '0.3.2', latest: '0.3.2', available: false }),
    downloadUpdate: async () => ({ version: '0.3.2' }),
    onStatus: () => {}, onAuth: () => {},
    onTraffic: (cb) => { window.__trafficCb = cb; },
    onUpdateAvailable: () => {},
    openLink: () => {},
  };
}

async function settle(p) {
  const vp = p.viewportSize();
  await p.mouse.move(vp.width - 8, 10);
  await p.evaluate(() => document.activeElement && document.activeElement.blur());
  await p.waitForTimeout(400);
}
async function metrics(p, name) {
  const m = await p.evaluate(() => {
    const out = {
      inner: [innerWidth, innerHeight],
      docScrollW: document.documentElement.scrollWidth,
      bodyScrollW: document.body.scrollWidth,
      overflowX: document.documentElement.scrollWidth - innerWidth,
      fonts: {
        unbounded: document.fonts.check('800 21px Unbounded'),
        manrope: document.fonts.check('400 14px Manrope'),
        manrope800: document.fonts.check('800 14px Manrope'),
        h1: getComputedStyle(document.querySelector('.logo h1')).fontFamily,
        body: getComputedStyle(document.body).fontFamily,
        loaded: [...document.fonts].map(f => f.family + '/' + f.weight + '/' + f.status),
      },
      gear: (() => { const r = document.getElementById('settings-btn').getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height }; })(),
      status: document.getElementById('status').textContent,
      selected: document.querySelector('.server.selected .name')?.textContent || null,
      live: document.querySelector('.server.live .name')?.textContent || null,
      connectBtn: document.getElementById('connect').textContent,
      compact: document.body.classList.contains('compact'),
      statsHidden: document.getElementById('stats').hidden,
      speedDown: document.getElementById('speed-down').textContent,
      speedUp: document.getElementById('speed-up').textContent,
      connTime: document.getElementById('conn-time').textContent,
      totalDown: document.getElementById('total-down')?.textContent,
      totalUp: document.getElementById('total-up')?.textContent,
      versionLine: document.getElementById('version-line').textContent,
      rects: Object.fromEntries(['settings-back','status','connect'].map(id => {
        const r = document.getElementById(id).getBoundingClientRect();
        return [id, [r.x, r.y, r.width, r.height].map(v => Math.round(v))];
      }).concat([['bottom-bar', (() => { const r = document.querySelector('.bottom-bar').getBoundingClientRect();
        return [r.x, r.y, r.width, r.height].map(v => Math.round(v)); })()]])),
      serversScroll: (() => { const s = document.getElementById('servers');
        return { scrollTop: s.scrollTop, scrollH: s.scrollHeight, clientH: s.clientHeight }; })(),
      outOfViewport: [], clipped: [],
    };
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (el.id === 'snow') continue;
      if (r.right > innerWidth + 0.5 || r.left < -0.5 || r.bottom > innerHeight + 0.5 || r.top < -0.5) {
        out.outOfViewport.push({ tag: el.tagName, id: el.id, cls: el.className,
          text: (el.textContent || '').trim().slice(0, 40),
          rect: [r.x, r.y, r.width, r.height].map(v => Math.round(v)) });
      }
      if (el.children.length === 0 && el.textContent.trim() &&
          el.scrollWidth > el.clientWidth + 1) {
        out.clipped.push({ tag: el.tagName, id: el.id, cls: el.className,
          text: el.textContent.trim().slice(0, 50),
          scrollW: el.scrollWidth, clientW: el.clientWidth });
      }
    }
    return out;
  });
  console.log('=== ' + name + ' ===');
  console.log(JSON.stringify(m, null, 1));
  return m;
}

const b = await chromium.launch({ executablePath: exe });
async function page(cfg, w = 420, h = 700) {
  const p = await b.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 2 });
  p.on('pageerror', e => console.log('PAGEERROR', String(e)));
  p.on('console', msg => { if (msg.type() === 'error') console.log('CONSOLE-ERR', msg.text()); });
  await p.addInitScript(mockInit, { tags: TAGS, pings: PINGS, ...cfg });
  await p.goto(URL);
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(900);
  return p;
}

// 1. welcome
let p = await page({ account: false, connectedTag: null });
await settle(p); await p.screenshot({ path: OUT + '/shot-welcome.png' });
await metrics(p, 'welcome 420x700');
await p.close();

// 2. main disconnected + ping
p = await page({ account: true, connectedTag: null });
await p.click('#ping-btn');
await p.waitForTimeout(600);
await settle(p); await p.screenshot({ path: OUT + '/shot-main.png' });
await metrics(p, 'main 420x700');

// 5. compact header on scroll (same page)
await p.evaluate(() => { document.getElementById('servers').scrollTop = 300; });
await p.waitForTimeout(800);
await settle(p); await p.screenshot({ path: OUT + '/shot-compact.png' });
await metrics(p, 'compact 420x700');
await p.close();

// 3. connected
p = await page({ account: true, connectedTag: '🇫🇮 Финляндия - 1' });
await p.click('#ping-btn');
await p.waitForTimeout(400);
await metrics(p, 'connected-initial-selection');
await p.evaluate(() => {
  const row = [...document.querySelectorAll('.server')]
    .find(el => el.textContent.includes('Финляндия - 1'));
  row.click();
});
await p.waitForTimeout(500);
await p.evaluate(() => window.__trafficCb && window.__trafficCb({ down: 5.42 * 1024 * 1024, up: 812 * 1024, totalDown: 1.48 * 1024 * 1024 * 1024, totalUp: 213 * 1024 * 1024 }));
await p.waitForTimeout(300);
await settle(p); await p.screenshot({ path: OUT + '/shot-connected.png' });
await metrics(p, 'connected 420x700');

// 4. settings (from connected main)
await p.click('#settings-btn');
await p.waitForTimeout(700);
await settle(p); await p.screenshot({ path: OUT + '/shot-settings.png' });
await metrics(p, 'settings 420x700');
await p.close();

// 4b. settings from disconnected main (does it fit without stats?)
p = await page({ account: true, connectedTag: null });
await p.click('#settings-btn');
await p.waitForTimeout(700);
await settle(p); await p.screenshot({ path: OUT + '/shot-settings-disconnected.png' });
await metrics(p, 'settings-disconnected 420x700');
await p.close();

// 6. min width main
p = await page({ account: true, connectedTag: null }, 360, 560);
await p.click('#ping-btn');
await p.waitForTimeout(600);
await settle(p); await p.screenshot({ path: OUT + '/shot-main-360.png' });
await metrics(p, 'main 360x560');
await p.close();

await b.close();
console.log('DONE');
