// Drebol VPN for macOS — прототип 0.1.0
// Свой интерфейс (Electron), внутри готовое ядро sing-box.
// Подписка Drebol запрашивается как SFA (sing-box клиент): панель Remnawave
// отдаёт готовый sing-box JSON с серверами FI/DE/FR и Автовыбором.
// Подключение прототипа — системный прокси macOS на mixed-inbound sing-box
// (127.0.0.1:2412). TUN/NetworkExtension — следующий шаг, ему нужны
// подпись Apple Developer и entitlement.
const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const PROXY_PORT = 2412;
let win = null;
let core = null;          // процесс sing-box
let config = null;        // sing-box JSON из подписки
let servers = [];         // [{tag, type}]
let connectedTag = null;
let proxyService = null;  // сетевой сервис, на котором включили прокси

const userDir = () => app.getPath('userData');
const settingsFile = () => path.join(userDir(), 'settings.json');

function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); }
  catch { return {}; }
}
function writeSettings(s) {
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}
function hwid() {
  const s = readSettings();
  if (!s.hwid) { s.hwid = 'drebol-mac-' + crypto.randomBytes(6).toString('hex'); writeSettings(s); }
  return s.hwid;
}

function corePath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'core', 'sing-box'),
    path.join(__dirname, 'core', 'sing-box'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

function fetchSubscription(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'SFA/1.11.0', 'x-hwid': hwid() },
      timeout: 20000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchSubscription(res.headers.location));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Панель ответила ' + res.statusCode));
        try { resolve(JSON.parse(body)); }
        catch { reject(new Error('Подписка отдала не sing-box конфиг. Проверь ссылку.')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Тайм-аут запроса подписки')));
    req.on('error', reject);
  });
}

function parseServers(cfg) {
  const out = (cfg.outbounds || []).filter(
    (o) => o.tag && !['selector', 'urltest', 'direct', 'block', 'dns'].includes(o.type));
  return out.map((o) => ({ tag: o.tag, type: o.type }));
}

function buildRunConfig(cfg, tag) {
  const c = JSON.parse(JSON.stringify(cfg));
  // Прототип без root: TUN убираем, остаётся mixed-inbound для системного прокси.
  c.inbounds = (c.inbounds || []).filter((i) => i.type !== 'tun');
  if (!c.inbounds.some((i) => i.type === 'mixed')) {
    c.inbounds.push({ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: PROXY_PORT });
  } else {
    c.inbounds.forEach((i) => { if (i.type === 'mixed') { i.listen = '127.0.0.1'; i.listen_port = PROXY_PORT; } });
  }
  const selector = (c.outbounds || []).find((o) => o.type === 'selector');
  if (selector) selector.default = tag;
  c.route = c.route || {};
  c.route.auto_detect_interface = true;
  // Bootstrap-резолвер доменов нод — системный DNS Мака: надёжнее, чем
  // UDP до 1.1.1.1, который часть провайдеров режет.
  if (c.dns && Array.isArray(c.dns.servers)) {
    c.dns.servers = c.dns.servers.map((s) =>
      s.tag === 'local' ? { tag: 'local', type: 'local' } : s);
  }
  if (c.experimental) delete c.experimental.clash_api;
  c.log = { level: 'info', timestamp: true };
  return c;
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000 }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout || '') });
    });
  });
}

// Активный сетевой сервис: тот, через который идёт default route.
async function activeService() {
  const route = await run('/sbin/route', ['-n', 'get', 'default']);
  const iface = (route.out.match(/interface:\s*(\S+)/) || [])[1];
  const list = await run('/usr/sbin/networksetup', ['-listallhardwareports']);
  const blocks = list.out.split('\n\n');
  for (const b of blocks) {
    const port = (b.match(/Hardware Port:\s*(.+)/) || [])[1];
    const dev = (b.match(/Device:\s*(\S+)/) || [])[1];
    if (port && dev === iface) return port.trim();
  }
  return 'Wi-Fi';
}

async function setSystemProxy(on) {
  if (process.platform !== 'darwin') return;
  if (on) {
    proxyService = await activeService();
    await run('/usr/sbin/networksetup', ['-setwebproxy', proxyService, '127.0.0.1', String(PROXY_PORT)]);
    await run('/usr/sbin/networksetup', ['-setsecurewebproxy', proxyService, '127.0.0.1', String(PROXY_PORT)]);
    await run('/usr/sbin/networksetup', ['-setsocksfirewallproxy', proxyService, '127.0.0.1', String(PROXY_PORT)]);
    await run('/usr/sbin/networksetup', ['-setwebproxystate', proxyService, 'on']);
    await run('/usr/sbin/networksetup', ['-setsecurewebproxystate', proxyService, 'on']);
    await run('/usr/sbin/networksetup', ['-setsocksfirewallproxystate', proxyService, 'on']);
  } else if (proxyService) {
    await run('/usr/sbin/networksetup', ['-setwebproxystate', proxyService, 'off']);
    await run('/usr/sbin/networksetup', ['-setsecurewebproxystate', proxyService, 'off']);
    await run('/usr/sbin/networksetup', ['-setsocksfirewallproxystate', proxyService, 'off']);
    proxyService = null;
  }
}

function sendStatus() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('vpn:status', { connectedTag, servers });
  }
}

async function stopCore() {
  await setSystemProxy(false);
  if (core) {
    const p = core; core = null; connectedTag = null;
    p.kill('SIGTERM');
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 3000);
  } else {
    connectedTag = null;
  }
  sendStatus();
}

async function startCore(tag) {
  if (!config) throw new Error('Сначала загрузи подписку');
  await stopCore();
  const runCfg = buildRunConfig(config, tag);
  const cfgFile = path.join(userDir(), 'sing-box.json');
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify(runCfg, null, 2), { mode: 0o600 });

  const bin = corePath();
  if (!fs.existsSync(bin)) throw new Error('Ядро sing-box не найдено в приложении');
  try { fs.chmodSync(bin, 0o755); } catch {}

  core = spawn(bin, ['run', '-c', cfgFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  core.stdout.on('data', (d) => { log += d; });
  core.stderr.on('data', (d) => { log += d; });

  const exited = new Promise((resolve) => core.once('exit', (code) => resolve(code)));
  const ready = new Promise((resolve) => setTimeout(() => resolve('ready'), 1800));
  const result = await Promise.race([exited, ready]);
  if (result !== 'ready') {
    core = null;
    const tail = log.trim().split('\n').slice(-3).join(' ');
    throw new Error('sing-box не стартовал. ' + tail);
  }
  core.once('exit', async () => {
    if (connectedTag) { connectedTag = null; core = null; await setSystemProxy(false); sendStatus(); }
  });
  connectedTag = tag;
  await setSystemProxy(true);
  sendStatus();
  return { connectedTag };
}

ipcMain.handle('sub:saved', () => readSettings().subUrl || '');
ipcMain.handle('sub:load', async (_e, url) => {
  const clean = String(url || '').trim();
  if (!/^https:\/\/(sub|key)\.drbl\.tech\//.test(clean)) {
    throw new Error('Нужна ссылка подписки Drebol: https://sub.drbl.tech/…');
  }
  config = await fetchSubscription(clean);
  servers = parseServers(config);
  if (!servers.length) throw new Error('В подписке нет серверов');
  const s = readSettings(); s.subUrl = clean; writeSettings(s);
  sendStatus();
  return { servers };
});
ipcMain.handle('vpn:connect', async (_e, tag) => startCore(tag));
ipcMain.handle('vpn:disconnect', async () => { await stopCore(); return { connectedTag }; });
ipcMain.handle('vpn:state', () => ({ connectedTag, servers }));

function createWindow() {
  win = new BrowserWindow({
    width: 420, height: 640, resizable: false,
    title: 'Drebol VPN',
    backgroundColor: '#1a1a1a',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', async () => { await stopCore(); app.quit(); });
app.on('before-quit', async (e) => {
  if (core) { e.preventDefault(); await stopCore(); app.quit(); }
});
