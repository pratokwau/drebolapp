import { chromium } from '/home/hatch/workspace/drebol-app-page/node_modules/playwright-core/index.mjs';
import fs from 'fs';
const exe = fs.readdirSync(process.env.HOME + '/.cache/ms-playwright').find(d => d.startsWith('chromium_headless'));
const path = `${process.env.HOME}/.cache/ms-playwright/${exe}/chrome-headless-shell-linux64/chrome-headless-shell`;
const url = 'file://' + process.env.HOME + '/workspace/drebolapp/renderer/index.html';
const servers = ['🇪🇺⚡️ Автовыбор','🇫🇮 Финляндия-1','🇫🇮 Финляндия-2','🇫🇮 Финляндия-3','🇩🇪 Германия-1','🇩🇪 Германия-2','🇩🇪 Германия-3','🇫🇷 Франция-1','🇫🇷 Франция-2','🇫🇷 Франция-3']
  .map(tag => ({ tag, type: 'vless', host: 'fi.drbl.tech', port: 443 }));
const account = { user: { first_name: 'максим', username: 'pratokwau' },
  subscription: { end_date: '2027-10-02T00:00:00Z', days_left: 280, is_trial: false, device_limit: 6, traffic_limit_gb: null, traffic_used_gb: 0, status: 'active' } };
function bridge(mode) { return `
  const servers = ${JSON.stringify(servers)}, account = ${JSON.stringify(account)};
  window.drebol = {
    authState: async () => ${mode === 'main' ? '({account, servers, connectedTag:null, connectedAt:null, hasSession:true})' : '({account:null, servers:[], hasSession:false})'},
    authStart: async () => ({waiting:true}), authCancel: async () => ({}), logout: async () => ({}),
    onAuth: () => {}, loadSubscription: async () => ({servers}), refreshSubscription: async () => ({account, servers}),
    pingServers: async () => ({}), connect: async () => ({}), disconnect: async () => ({}),
    state: async () => ({servers}), savedUrl: async () => '', onStatus: () => {}, onTraffic: () => {},
    getSettings: async () => ({ruDirect:true, autoLaunch:false, autoUpdateCheck:true, version:'0.1.0', arch:'x64', platform:'windows'}),
    setSetting: async () => ({ruDirect:true, autoLaunch:false, autoUpdateCheck:true, version:'0.1.0', arch:'x64', platform:'windows'}),
    checkUpdate: async () => ({current:'0.1.0', latest:'0.1.0', available:false}),
    downloadUpdate: async () => ({}), onUpdateAvailable: () => {}, openLink: async () => ({}),
  };`; }
const browser = await chromium.launch({ executablePath: path });
for (const mode of ['welcome', 'main']) {
  const page = await browser.newPage({ viewport: { width: 420, height: 700 } });
  await page.addInitScript(bridge(mode));
  page.on('pageerror',e=>console.log('PAGEERR',e.message)); page.on('console',m=>console.log('CONSOLE',m.text())); await page.goto(url); console.log('drebol', await page.evaluate(()=>typeof window.drebol)); await page.waitForTimeout(1200);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await page.screenshot({ path: `${process.env.HOME}/workspace/drebolapp/windows/qa-0.1.0/shot-${mode}.png` });
  console.log(mode, 'overflow', overflow);
  if (mode === 'main') {
    await page.click('#settings-btn'); await page.waitForTimeout(600);
    await page.screenshot({ path: `${process.env.HOME}/workspace/drebolapp/windows/qa-0.1.0/shot-settings.png` });
    console.log('settings gear', await page.textContent('#settings-btn'));
  }
  await page.close();
}
await browser.close();
